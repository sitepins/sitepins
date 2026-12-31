import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerShutdown } from "./shutdown";

type TListener = (...args: unknown[]) => void;

describe("registerShutdown", () => {
  const listeners = new Map<string, TListener>();
  const exit = vi.fn();
  const close = vi.fn(async () => {});

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(process, "on").mockImplementation(((
      event: string,
      listener: TListener,
    ) => {
      listeners.set(event, listener);
      return process;
    }) as never);
    vi.spyOn(process, "exit").mockImplementation(exit as never);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    registerShutdown(close);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("closes once and exits cleanly on a stop signal", async () => {
    listeners.get("SIGTERM")!();
    listeners.get("SIGINT")!();
    await vi.advanceTimersByTimeAsync(0);

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("closes and exits with an error after an uncaught exception", async () => {
    listeners.get("uncaughtException")!(new Error("boom"));
    await vi.advanceTimersByTimeAsync(0);

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  it("keeps running after an unhandled rejection", async () => {
    listeners.get("unhandledRejection")!(new Error("boom"));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(close).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("exits anyway when closing hangs", async () => {
    close.mockReturnValueOnce(new Promise(() => {}));
    listeners.get("SIGTERM")!();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(exit).toHaveBeenCalledWith(1);
  });
});
