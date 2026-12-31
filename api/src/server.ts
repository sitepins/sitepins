import app from "@/app";
import { allowedOrigins } from "@/config/cors-options";
import config from "@/config/variables";
import { logger } from "@/lib/logger";
import { getSessionUserId } from "@/lib/sessionUser";
import { initPresenceGateway } from "@/modules/common/presence.gateway";
import { Hocuspocus } from "@hocuspocus/server";
import http from "http";
import { Server as IOServer } from "socket.io";
import { auth } from "./auth";
import { authDemo } from "./auth-demo";
import { dbConnect } from "./lib/dbConnect";
import { isOrgMember } from "./lib/orgAccess";
import { registerShutdown } from "./lib/shutdown";
import { authenticateSocket } from "./lib/socketAuth";
import { initCollabGateway } from "./modules/common/collab.gateway";
import { initEditorGateway } from "./modules/common/editor.gateway";

// Collaborative document names are the editor pathname:
// "/org-<orgId>/<projectId>/…". (localePrefix is "never", so there is no
// locale segment.) App URLs prefix the bare org id with "org-", which must be
// stripped before comparing against Organization.org_id.
const orgIdFromDocumentName = (documentName: string): string | undefined => {
  const segment = documentName.split("/").filter(Boolean)[0];
  return segment?.startsWith("org-") ? segment.slice(4) : segment;
};

const hocuspocus = new Hocuspocus({
  timeout: 30000,
  debounce: 5000,
  maxDebounce: 30000,
  async onAuthenticate({ requestHeaders, documentName }) {
    // Try both auth issuers (app + demo) – the WebSocket handshake doesn't
    // tell us which cookie prefix was used. Mirrors socketAuth.ts.
    let session = await auth.api.getSession({ headers: requestHeaders });
    let userId = getSessionUserId(session);

    if (!userId) {
      session = await authDemo.api.getSession({ headers: requestHeaders });
      userId = getSessionUserId(session);
    }

    if (!userId) {
      // Log cookie names (not values) to help diagnose prefix mismatches
      const cookieHeader =
        typeof requestHeaders.get === "function"
          ? requestHeaders.get("cookie")
          : (requestHeaders as unknown as Record<string, string>)["cookie"];
      const cookieNames = cookieHeader
        ? cookieHeader.split(";").map((c: string) => c.trim().split("=")[0])
        : [];
      logger.warn(
        `[onAuthenticate] Unauthorized for "${documentName}". ` +
          `Cookie names: [${cookieNames.join(", ")}]`,
      );
      throw new Error("Unauthorized");
    }

    // Document-level access control: the user must belong to the org that
    // owns this document. Without this any authenticated user could open any
    // tenant's file by its name.
    const orgId = orgIdFromDocumentName(documentName);
    if (!(await isOrgMember(userId, orgId))) {
      throw new Error("Forbidden");
    }

    // Return value is merged into context, available in all other hooks
    return {
      user: { user_id: userId },
    };
  },

  // async onConnect({ documentName }) {
  //   console.log(`[+] "${documentName}" is connected`);
  // },

  // async onDisconnect({ documentName }) {
  //   console.log(`[-] "${documentName}" is disconnected`);
  // },
});

export async function startServer() {
  try {
    await dbConnect();

    // Config sanity: the web app's server-to-server calls (e.g. project
    // preview) authenticate with INTERNAL_API_SECRET. If it's unset in
    // production those calls silently fall back to session auth and break, so
    // surface the misconfiguration loudly at boot rather than at request time.
    if (config.env === "production" && !config.internal_secret) {
      logger.warn(
        "[!] INTERNAL_API_SECRET is not set — internal server-to-server calls (project preview) will fail. Set it to the same value in both api/.env and app/.env.",
      );
    }

    const httpServer = http.createServer(app);

    const io = new IOServer(httpServer, {
      cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST"],
        credentials: true,
      },
    });

    // Reject unauthenticated sockets before any room can be joined.
    io.use(authenticateSocket);

    initPresenceGateway(io);
    initEditorGateway(io);

    const collab = initCollabGateway(httpServer, hocuspocus);

    httpServer.listen(config.port, () => {
      logger.info(
        `[+] Server (${process.env.NODE_ENV}) running on port ${config.port}`,
      );
      logger.info(
        `[+] Hocuspocus at ws://localhost:${config.port}/api/v1/editor/collab`,
      );
    });

    registerShutdown(
      () =>
        new Promise<void>((resolve) => {
          collab.close();
          // Also closes the HTTP server.
          void io.close(() => resolve());
        }),
    );
  } catch (error) {
    logger.error("[-] Error starting server", error);
    process.exit(1);
  }
}

// Start immediately when run as the entrypoint. A hosted deployment can
// instead import { startServer } after registering its own routes/providers.
if (require.main === module) {
  startServer();
}
