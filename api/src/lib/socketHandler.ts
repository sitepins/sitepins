import { logger } from "@/lib/logger";
import type { Socket } from "socket.io";

// Socket.IO doesn't catch listener errors, so an uncaught one ends the process.
export const onSocketEvent = (
  socket: Socket,
  event: string,
  handler: (payload: unknown) => void | Promise<void>,
): void => {
  socket.on(event, async (payload: unknown) => {
    try {
      await handler(payload);
    } catch (error) {
      logger.error(`Socket event "${event}" failed`, error);
    }
  });
};

export const readStrings = <K extends string>(
  payload: unknown,
  keys: readonly K[],
): Record<K, string> | null => {
  if (typeof payload !== "object" || payload === null) return null;
  const source = payload as Record<string, unknown>;
  const result = {} as Record<K, string>;
  for (const key of keys) {
    const value = source[key];
    if (typeof value !== "string" || !value) return null;
    result[key] = value;
  }
  return result;
};
