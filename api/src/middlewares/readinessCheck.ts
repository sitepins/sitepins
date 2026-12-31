import { logger } from "@/lib/logger";
import { RequestHandler } from "express";
import mongoose from "mongoose";
import { setTimeout as sleep } from "node:timers/promises";

const PING_TIMEOUT_MS = 2_000;

export const readinessCheck: RequestHandler = async (_req, res) => {
  try {
    const db = mongoose.connection.db;
    if (mongoose.connection.readyState !== 1 || !db) {
      throw new Error("MongoDB is not connected");
    }
    // The driver's timeoutMS doesn't fire when the server stops responding.
    const timeout = sleep(PING_TIMEOUT_MS, undefined, { ref: false }).then(
      () => {
        throw new Error("MongoDB did not answer in time");
      },
    );
    await Promise.race([db.command({ ping: 1 }), timeout]);
    res.status(200).json({ status: "ready" });
  } catch (error) {
    logger.error("Readiness check failed", error);
    res.status(503).json({ status: "unavailable" });
  }
};
