import { logger } from "@/lib/logger";

const FORCE_EXIT_MS = 10_000;

export const registerShutdown = (close: () => Promise<void>): void => {
  let isClosing = false;

  const shutdown = async (exitCode: number) => {
    if (isClosing) return;
    isClosing = true;
    setTimeout(() => process.exit(1), FORCE_EXIT_MS).unref();
    try {
      await close();
      logger.info("[-] server closed");
    } catch (error) {
      logger.error("[-] Error while closing the server", error);
    }
    process.exit(exitCode);
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      logger.info(`[-] ${signal} received, shutting down`);
      void shutdown(0);
    });
  }

  // Only logged: exiting would disconnect every open editor.
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled promise rejection", reason);
  });
  process.on("uncaughtException", (error) => {
    logger.error("Uncaught exception, shutting down", error);
    void shutdown(1);
  });
};
