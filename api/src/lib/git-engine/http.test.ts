import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttp } from "./http";

const fetchImpl = vi.fn();
const http = createHttp({
  baseUrl: "https://git.test",
  headers: {},
  fetchImpl,
});

const reply = (status: number, headers?: Record<string, string>) =>
  new Response(JSON.stringify({ message: `status ${status}` }), {
    status,
    headers,
  });

const settle = async <T>(request: Promise<T>) => {
  const result = request.then(
    (value) => ({ value, error: undefined }),
    (error) => ({ value: undefined, error }),
  );
  await vi.runAllTimersAsync();
  return result;
};

beforeEach(() => {
  vi.useFakeTimers();
  fetchImpl.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createHttp", () => {
  it.each([
    ["a 503", () => Promise.resolve(reply(503))],
    ["a 429", () => Promise.resolve(reply(429))],
    [
      "a dropped connection",
      () => Promise.reject(new TypeError("fetch failed")),
    ],
  ])("retries a read after %s", async (_reason, fail) => {
    fetchImpl.mockImplementationOnce(fail).mockResolvedValueOnce(reply(200));
    const { value } = await settle(http("GET", "/tree"));
    expect(value?.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("gives up after three attempts", async () => {
    fetchImpl.mockImplementation(async () => reply(503));
    const { error } = await settle(http("GET", "/tree"));
    expect(error).toMatchObject({ status: 502 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("reports a host that never answers", async () => {
    fetchImpl.mockRejectedValue(new DOMException("timeout", "TimeoutError"));
    const { error } = await settle(http("GET", "/tree"));
    expect(error).toMatchObject({ status: 504, code: "upstream" });
  });

  it("never repeats a write", async () => {
    fetchImpl.mockImplementation(async () => reply(503));
    await settle(http("POST", "/commits", {}));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("doesn't retry when the host asks for a long wait", async () => {
    fetchImpl.mockImplementation(async () =>
      reply(429, { "retry-after": "60" }),
    );
    await settle(http("GET", "/tree"));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("puts a time limit on every request", async () => {
    fetchImpl.mockImplementation(async () => reply(200));
    await settle(http("GET", "/tree"));
    expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});
