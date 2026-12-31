import { GitEngineError, upstreamError } from "./errors";

export type THttpResponse<T> = { status: number; headers: Headers; data: T };

export type THttp = <T>(
  method: string,
  path: string,
  body?: unknown,
) => Promise<THttpResponse<T | null>>;

const READ_TIMEOUT_MS = 20_000;
const WRITE_TIMEOUT_MS = 60_000;
const RETRY_DELAYS_MS = [500, 2_000];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isTemporary = (res: Response) =>
  (res.status === 429 || res.status >= 500) &&
  Number(res.headers.get("retry-after") ?? 0) <= 2;

/** Never put the token in a URL; it travels only in headers. */
export const createHttp = ({
  baseUrl,
  headers,
  fetchImpl = fetch,
  onRequest,
}: {
  baseUrl: string;
  headers: Record<string, string>;
  fetchImpl?: typeof fetch;
  onRequest?: () => void;
}): THttp => {
  const send = async (method: string, path: string, body?: unknown) => {
    const isRead = method === "GET" || method === "HEAD";
    const delays = isRead ? RETRY_DELAYS_MS : [];
    for (let attempt = 0; ; attempt++) {
      onRequest?.();
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          ...headers,
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(
          isRead ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS,
        ),
      }).catch(() => null);
      if (res && !(attempt < delays.length && isTemporary(res))) return res;
      if (!res && attempt >= delays.length) {
        throw new GitEngineError(
          "The git host didn't respond. Try again.",
          504,
          "upstream",
        );
      }
      await sleep(delays[attempt]);
    }
  };

  return async <T>(method: string, path: string, body?: unknown) => {
    const res = await send(method, path, body);
    if (res.status === 404 && method !== "POST" && method !== "PATCH") {
      return { status: 404, headers: res.headers, data: null };
    }
    if (!res.ok) {
      throw upstreamError(res.status, await res.text().catch(() => ""));
    }
    if (method === "HEAD" || res.status === 204) {
      return { status: res.status, headers: res.headers, data: null };
    }
    return {
      status: res.status,
      headers: res.headers,
      data: (await res.json()) as T,
    };
  };
};

export const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

export const diffTrees = (
  before: Map<string, string>,
  after: Map<string, string>,
): Set<string> => {
  const changed = new Set<string>();
  for (const [path, sha] of before) {
    if (after.get(path) !== sha) changed.add(path);
  }
  for (const path of after.keys()) {
    if (!before.has(path)) changed.add(path);
  }
  return changed;
};
