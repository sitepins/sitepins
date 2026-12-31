import { isOrgMember } from "@/lib/orgAccess";
import { onSocketEvent, readStrings } from "@/lib/socketHandler";
import { Server as IOServer, Socket } from "socket.io";

type PresenceUser = {
  id: string;
  name: string;
  email: string;
  image?: string;
};

// room key → Map<userId, { user, socketIds }>
const rooms = new Map<
  string,
  Map<string, { user: PresenceUser; socketIds: Set<string> }>
>();

const readFile = (payload: unknown) => {
  const file = readStrings(payload, ["orgId", "projectId", "filePath"]);
  if (!file) return null;
  const { orgId, projectId, filePath } = file;
  return { orgId, key: `presence:${orgId}:${projectId}:${filePath}` };
};

function getUsersInRoom(key: string): PresenceUser[] {
  const room = rooms.get(key);
  if (!room) return [];
  return Array.from(room.values()).map((entry) => entry.user);
}

export function initPresenceGateway(io: IOServer) {
  io.on("connection", (socket: Socket) => {
    // Track which rooms this socket has joined
    const joinedRooms = new Set<string>();

    onSocketEvent(socket, "join-file", async (payload) => {
      const file = readFile(payload);
      if (!file) return;

      // Identity comes from the session; a client payload could be spoofed.
      const authUser = socket.data.user;
      if (!authUser?.user_id) return;

      const { key } = file;
      joinedRooms.add(key);
      let isMember = false;
      try {
        isMember = await isOrgMember(authUser.user_id, file.orgId);
      } finally {
        if (!isMember) joinedRooms.delete(key);
      }
      if (!isMember || !joinedRooms.has(key)) return;

      const user: PresenceUser = {
        id: authUser.user_id,
        name: authUser.full_name || "Anonymous",
        email: authUser.email || "",
        image: authUser.image,
      };

      if (!rooms.has(key)) {
        rooms.set(key, new Map());
      }

      const room = rooms.get(key)!;
      const existing = room.get(user.id);

      if (existing) {
        existing.socketIds.add(socket.id);
      } else {
        room.set(user.id, {
          user,
          socketIds: new Set([socket.id]),
        });
      }

      socket.join(key);

      io.to(key).emit("presence-update", {
        roomKey: key,
        users: getUsersInRoom(key),
      });
    });

    onSocketEvent(socket, "leave-file", (payload) => {
      const file = readFile(payload);
      if (!file) return;
      joinedRooms.delete(file.key);
      removeSocketFromRoom(socket, file.key);
    });

    onSocketEvent(socket, "disconnect", () => {
      // Clean up all rooms this socket was in
      for (const key of joinedRooms) {
        removeSocketFromRoom(socket, key);
      }
      joinedRooms.clear();
    });

    function removeSocketFromRoom(sock: Socket, key: string) {
      const room = rooms.get(key);
      if (!room) return;

      // Find which user owns this socket
      for (const [userId, entry] of room) {
        if (entry.socketIds.has(sock.id)) {
          entry.socketIds.delete(sock.id);
          if (entry.socketIds.size === 0) {
            room.delete(userId);
          }
          break;
        }
      }

      // Clean up empty rooms
      if (room.size === 0) {
        rooms.delete(key);
      }

      sock.leave(key);

      // Broadcast updated presence
      io.to(key).emit("presence-update", {
        roomKey: key,
        users: getUsersInRoom(key),
      });
    }
  });
}
