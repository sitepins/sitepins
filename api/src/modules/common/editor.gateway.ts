import { isOrgMember } from "@/lib/orgAccess";
import { onSocketEvent, readStrings } from "@/lib/socketHandler";
import { Server as IOServer, Socket } from "socket.io";
import { forgetHead } from "../agent/agent.cache";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type CommitBroadcast = {
  file: string;
  action: string;
  user_id: string;
  user_name: string;
  committed_at: string;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getRoomKey(org_id: string, project_id: string, file: string): string {
  return `${org_id}:${project_id}:${file}`;
}

const readFile = (payload: unknown) => {
  const file = readStrings(payload, ["org_id", "project_id", "file"]);
  if (!file) return null;
  return {
    ...file,
    roomKey: getRoomKey(file.org_id, file.project_id, file.file),
  };
};

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------

let gatewayIo: IOServer | undefined;

export type TExternalCommit = {
  file: string;
  action: string;
  user_id: string;
  user_name: string;
  via: string;
  commit_sha: string;
};

/**
 * Tells editors open on these files that the repository changed outside the
 * shared document (an AI agent). Unlike `commit:completed`, the editor must not
 * treat its own content as saved.
 */
export function broadcastExternalCommit(
  org_id: string,
  project_id: string,
  commits: TExternalCommit[],
): void {
  if (!gatewayIo) return;
  const committed_at = new Date().toISOString();
  for (const commit of commits) {
    gatewayIo
      .to(getRoomKey(org_id, project_id, commit.file))
      .emit("commit:external", { ...commit, committed_at });
  }
}

export function initEditorGateway(io: IOServer): void {
  gatewayIo = io;
  io.on("connection", (socket: Socket) => {
    const openFiles = new Set<string>();

    // Join a file room — must be called by the client before emitting "commit".
    // Membership is verified server-side so a client can't join another
    // organization's room by guessing ids.
    onSocketEvent(socket, "join-editor", async (payload) => {
      const file = readFile(payload);
      if (!file) return;

      openFiles.add(file.roomKey);
      const userId = socket.data.user?.user_id;
      let isMember = false;
      try {
        isMember = await isOrgMember(userId, file.org_id);
      } finally {
        if (!isMember) openFiles.delete(file.roomKey);
      }
      if (!isMember || !openFiles.has(file.roomKey)) return;
      socket.join(file.roomKey);
    });

    // Leave a file room — called when the user navigates away
    onSocketEvent(socket, "leave-editor", (payload) => {
      const file = readFile(payload);
      if (!file) return;
      openFiles.delete(file.roomKey);
      socket.leave(file.roomKey);
    });

    // Broadcast a successful commit to all OTHER users in the room. Identity
    // comes from the authenticated session, never from the client payload, so
    // commit notifications can't be spoofed.
    onSocketEvent(socket, "commit", (payload) => {
      const target = readFile(payload);
      const action = readStrings(payload, ["action"])?.action;
      const user = socket.data.user;

      if (!target || !action || !user?.user_id) {
        socket.emit("commit:error", { message: "Invalid payload." });
        return;
      }

      const { project_id, file, roomKey } = target;

      // Only members currently in the room receive the broadcast, and the
      // sender must be in the room (joined via join-editor, which checked
      // membership) to reach it.
      if (!socket.rooms.has(roomKey)) {
        socket.emit("commit:error", { message: "Not joined to this file." });
        return;
      }

      const broadcast: CommitBroadcast = {
        file,
        action,
        user_id: user.user_id,
        user_name: user.full_name || "Unknown",
        committed_at: new Date().toISOString(),
      };

      forgetHead(project_id);

      // Excludes the sender — they already show their own success toast
      socket.to(roomKey).emit("commit:completed", broadcast);
    });

    onSocketEvent(socket, "disconnect", () => openFiles.clear());
  });
}
