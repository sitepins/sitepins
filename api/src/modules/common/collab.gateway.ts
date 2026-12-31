import { logger } from "@/lib/logger";
import type { Hocuspocus } from "@hocuspocus/server";
import type { IncomingMessage, Server } from "http";
import { RawData, WebSocket, WebSocketServer } from "ws";

export const COLLAB_PATH = "/api/v1/editor/collab";

const CLOSE_RESTART = 1012;
const CLOSE_BAD_REQUEST = 1008;

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : new Uint8Array(data);

const toWebRequest = (request: IncomingMessage): Request => {
  const protocol = request.headers["x-forwarded-proto"] || "http";
  const host = request.headers.host || "localhost";
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    for (const item of [value ?? []].flat()) headers.append(key, item);
  }
  return new Request(`${protocol}://${host}${request.url}`, { headers });
};

export function initCollabGateway(
  httpServer: Server,
  hocuspocus: Pick<Hocuspocus, "handleConnection">,
): { close: () => void } {
  const wss = new WebSocketServer({ noServer: true });

  wss.on("connection", (ws: WebSocket, request: IncomingMessage) => {
    // Without this listener a malformed frame ends the process.
    ws.on("error", (error) => {
      logger.warn("Collaboration socket error", { message: error.message });
    });

    try {
      const connection = hocuspocus.handleConnection(ws, toWebRequest(request));
      if (!connection) return;

      ws.on("message", (data: RawData) => {
        connection.handleMessage(toBytes(data));
      });
      ws.on("close", (code, reason) => {
        connection.handleClose({ code, reason: reason?.toString() ?? "" });
      });
    } catch (error) {
      logger.error("Collaboration socket was refused", error);
      ws.close(CLOSE_BAD_REQUEST);
    }
  });

  httpServer.on("upgrade", (request, socket, head) => {
    if (!request.url?.startsWith(COLLAB_PATH)) return;
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  return {
    close: () => {
      wss.close();
      for (const client of wss.clients) client.close(CLOSE_RESTART);
    },
  };
}
