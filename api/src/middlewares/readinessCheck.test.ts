import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readinessCheck } from "./readinessCheck";

const run = async (readyState: number, command = vi.fn(async () => ({}))) => {
  vi.spyOn(mongoose, "connection", "get").mockReturnValue({
    readyState,
    db: { command },
  } as never);
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  await readinessCheck({} as never, { status } as never, vi.fn());
  return status.mock.calls[0];
};

describe("readinessCheck", () => {
  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is ready when MongoDB answers", async () => {
    expect(await run(1)).toEqual([200]);
  });

  it("is unavailable while disconnected", async () => {
    expect(await run(0)).toEqual([503]);
  });

  it("is unavailable when the ping fails", async () => {
    const command = vi.fn().mockRejectedValue(new Error("not primary"));
    expect(await run(1, command)).toEqual([503]);
  });

  it("is unavailable when MongoDB never answers", async () => {
    const command = vi.fn(() => new Promise<never>(() => {}));
    expect(await run(1, command)).toEqual([503]);
  });
});
