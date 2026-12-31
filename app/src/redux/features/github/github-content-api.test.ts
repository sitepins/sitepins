import { store } from "@/redux/store";
import { TConfig } from "@/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetConfig,
  setCursorOffset,
  setRawMode,
  updateConfig,
} from "../config/slice";
import { githubApi, githubCommitApi, githubContentApi } from "../github";

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { getSession: async () => null },
}));

let requests: { path: string; url: URL; cache?: RequestCache }[];
let commitDates: string[];
const failing = new Set<string>();

const files = Array.from({ length: 40 }, (_, i) => `content/post-${i}.md`);

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace("/repos/acme/site", "");
  requests.push({ path, url, cache: init?.cache });

  if (path === "/commits") {
    return respond(
      commitDates.map((date) => ({ sha: date, commit: { author: { date } } })),
    );
  }
  if (path === "/contents/big.json") {
    const sha = "big-sha";
    return respond({
      type: "file",
      size: 2e6,
      encoding: "none",
      content: "",
      sha,
    });
  }
  if (path === "/git/blobs/big-sha") {
    if (failing.has("big-sha")) return respond({ message: "Error" }, 500);
    return respond({ content: btoa('{"big":true}'), encoding: "base64" });
  }
  if (path.startsWith("/git/trees/")) {
    return respond({
      truncated: false,
      tree: files.map((file) => ({ path: file, type: "blob", sha: file })),
    });
  }
  return respond(
    files.map((file) => ({ path: file, type: "file", sha: file })),
  );
};

const count = (path: string) =>
  requests.filter((request) => request.path.startsWith(path)).length;

beforeEach(() => {
  requests = [];
  commitDates = ["2026-03-01T00:00:00Z", "2025-01-01T00:00:00Z"];
  failing.clear();
  vi.stubGlobal("fetch", fakeFetch);
  store.dispatch(githubApi.util.resetApiState());
  store.dispatch(resetConfig());
  store.dispatch(
    updateConfig({
      token: "token",
      owner: "acme",
      repoName: "site",
      branch: "main",
      provider: "Github",
      content: "content",
      media: "public",
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("lists a folder without asking for each file's history", async () => {
  const { data } = await store.dispatch(
    githubContentApi.endpoints.getGitHubContent.initiate({
      owner: "acme",
      repo: "site",
      path: "content",
      ref: "main",
    }),
  );
  expect(data.files).toHaveLength(files.length);
  expect(requests).toHaveLength(1);
});

describe("getGitHubTrees", () => {
  const openTree = () => {
    const { config } = store.getState() as { config: TConfig };
    return store.dispatch(
      githubContentApi.endpoints.getGitHubTrees.initiate({
        owner: config.owner,
        repo: config.repoName,
        tree_sha: config.branch,
        recursive: "1",
        config,
      }),
    );
  };

  it("keeps the cached tree when unrelated config changes", async () => {
    await openTree();
    store.dispatch(setRawMode(true));
    store.dispatch(setCursorOffset(42));
    store.dispatch(updateConfig({ snippets: [] }));
    await openTree();
    expect(count("/git/trees/")).toBe(1);
  });

  it.each([{ content: "posts" }, { media: "images" }, { token: "renewed" }])(
    "loads the tree again after %o",
    async (change) => {
      await openTree();
      store.dispatch(updateConfig(change));
      await openTree();
      expect(count("/git/trees/")).toBe(2);
    },
  );

  it("revalidates instead of defeating the HTTP cache", async () => {
    await openTree();
    expect(requests[0].cache).toBe("no-cache");
    expect(requests[0].url.search).not.toContain("_nocache");
  });
});

describe("getGitHubCommits", () => {
  it("puts a new commit first when the list is fetched again", async () => {
    const args = { owner: "acme", repo: "site", sha: "main", path: files[0] };
    const query = store.dispatch(
      githubCommitApi.endpoints.getGitHubCommits.initiate(args),
    );
    await query;
    commitDates = ["2026-12-30T00:00:00Z", ...commitDates];
    const { data } = await query.refetch();
    expect(data?.[0].commit.author?.date).toBe("2026-12-30T00:00:00Z");
  });
});

describe("a file over 1 MB", () => {
  const open = () =>
    store.dispatch(
      githubContentApi.endpoints.getGitHubContent.initiate({
        owner: "acme",
        repo: "site",
        path: "big.json",
        ref: "main",
      }),
    );

  it("opens with its real content", async () => {
    expect((await open()).data).toEqual({
      data: '{"big":true}',
      sha: "big-sha",
    });
  });

  it("fails instead of opening empty", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    failing.add("big-sha");
    const { data, isError } = await open();
    expect(isError).toBe(true);
    expect(data).toBeUndefined();
  });
});
