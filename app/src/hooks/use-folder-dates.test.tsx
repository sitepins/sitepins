import { gitBlobSha } from "@/lib/utils/git-utils";
import {
  selectFileMetadata,
  upsertFileMetadata,
} from "@/redux/features/config/meta-slice";
import { updateConfig } from "@/redux/features/config/slice";
import { publishedMetadata } from "@/redux/features/git/file-dates";
import { githubContentApi } from "@/redux/features/github";
import { gitlabContentApi } from "@/redux/features/gitlab";
import { AppStore, makeStore } from "@/redux/store";
import { TFiles } from "@/types";
import { renderToString } from "react-dom/server";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFolderDates } from "./use-folder-dates";

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { getSession: async () => null },
}));

const NEW = "2026-03-01T00:00:00Z";
const OLD = "2025-01-01T00:00:00Z";
const paths = Array.from({ length: 40 }, (_, i) => `blog/post-${i}.md`);

let store: AppStore;
let batches: number;
let singles: string[];
let running: number;
let mostRunning: number;
const failing = new Set<string>();

const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const batchAnswer = (query: string, isGitLab: boolean) => {
  const aliases = [...query.matchAll(/(f\d+): .*?path: "([^"]+)"/g)];
  const answers = aliases.map(([, alias, path]) => {
    if (failing.has(path)) return [alias, isGitLab ? null : { nodes: [] }];
    return [
      alias,
      isGitLab
        ? { lastCommit: { committedDate: NEW } }
        : { nodes: [{ authoredDate: NEW }, { authoredDate: OLD }] },
    ];
  });
  const result = Object.fromEntries(answers);
  return isGitLab
    ? { data: { project: { repository: result } } }
    : { data: { repository: { object: result } } };
};

const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  running += 1;
  mostRunning = Math.max(mostRunning, running);
  await new Promise((resolve) => setTimeout(resolve, 1));
  running -= 1;

  if (url.pathname.endsWith("/graphql")) {
    batches += 1;
    if (failing.has("batch")) return respond({ message: "Error" }, 502);
    const isGitLab = url.href === "https://gitlab.com/api/graphql";
    return respond(batchAnswer(JSON.parse(String(init?.body)).query, isGitLab));
  }
  const path = url.searchParams.get("path") ?? "";
  singles.push(path);
  if (failing.has(path)) return respond({ message: "Error" }, 500);
  return respond(
    [NEW, OLD].map((date) => ({
      committed_date: date,
      commit: { author: { date } },
    })),
  );
};

const file = (path: string, sha = path): TFiles =>
  ({ name: path, path: `content/${path}`, sha, isFile: true }) as TFiles;
const list = paths.map((path) => file(path));

const isWaiting = (files = list, sort = "updated-desc") => {
  let waiting: boolean | undefined;
  const Probe = ({ onRender }: { onRender: (value: boolean) => void }) => {
    onRender(useFolderDates(files, sort));
    return null;
  };
  renderToString(
    <Provider store={store}>
      <Probe onRender={(value) => (waiting = value)} />
    </Provider>,
  );
  return waiting;
};

const dateOf = (path: string) =>
  selectFileMetadata(store.getState())[`acme/site/main/${path}`];

const providers = {
  Github: (files: TFiles[], _withCreated = false) =>
    store.dispatch(
      githubContentApi.endpoints.getGitHubFileDates.initiate({
        owner: "acme",
        repo: "site",
        ref: "main",
        files: files.map(({ path, sha }) => ({
          path: path.replace("content/", ""),
          sha,
        })),
      }),
    ),
  Gitlab: (files: TFiles[], withCreated = false) =>
    store.dispatch(
      gitlabContentApi.endpoints.getGitLabFileDates.initiate({
        id: "acme/site",
        project: "acme/site",
        ref: "main",
        withCreated,
        files: files.map(({ path, sha }) => ({
          path: path.replace("content/", ""),
          sha,
        })),
      }),
    ),
};

beforeEach(() => {
  store = makeStore();
  batches = 0;
  singles = [];
  running = 0;
  mostRunning = 0;
  failing.clear();
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(["Github", "Gitlab"] as const)("dates on %s", (provider) => {
  const load = providers[provider];

  beforeEach(() => {
    store.dispatch(
      updateConfig({
        token: "token",
        owner: "acme",
        repoName: "site",
        branch: "main",
        provider,
      }),
    );
  });

  it("keeps the list waiting until its dates are known", async () => {
    expect(isWaiting()).toBe(true);
    await load(list);
    expect(isWaiting()).toBe(false);
    expect(dateOf(paths[39])).toMatchObject({
      sha: paths[39],
      commitDate: NEW,
    });
  });

  it("asks for many files per request", async () => {
    await load(list);
    expect(batches).toBe(provider === "Github" ? 2 : 4);
    expect(singles).toEqual([]);
  });

  it("asks file by file, a few at a time, when that request fails", async () => {
    failing.add("batch");
    await load(list);
    expect(singles).toHaveLength(paths.length);
    expect(mostRunning).toBeLessThanOrEqual(8);
    expect(dateOf(paths[39]).commitDate).toBe(NEW);
  });

  it("still dates the other files when one lookup fails", async () => {
    failing.add(paths[0]);
    await load(list);
    expect(singles).toEqual([paths[0]]);
    expect(dateOf(paths[0])).toBeUndefined();
    expect(dateOf(paths[1]).commitDate).toBe(NEW);
  });

  it("finds the first commit when sorting by created", async () => {
    await load(list, true);
    expect(isWaiting(list, "created-desc")).toBe(false);
    expect(dateOf(paths[5]).createdDate).toBe(OLD);
  });

  it("does not wait again for a file that only changed", async () => {
    await load(list);
    expect(isWaiting([...list.slice(1), file(paths[0], "edited")])).toBe(false);
  });

  it("does not wait when sorting by name", () => {
    expect(isWaiting(list, "title-asc")).toBe(false);
  });

  it("does not wait when there is nothing to put in order", () => {
    expect(isWaiting([])).toBe(false);
    expect(isWaiting([list[0]])).toBe(false);
  });
});

describe("after publishing", () => {
  const prefix = "acme/site/main";
  const known = {
    [`${prefix}/a.md`]: { sha: "old", commitDate: OLD, createdDate: OLD },
    [`${prefix}/a.png`]: { sha: "old", commitDate: OLD, createdDate: OLD },
  };

  it("dates the file now and keeps when it was created", () => {
    store.dispatch(upsertFileMetadata(known));
    store.dispatch(
      upsertFileMetadata(
        publishedMetadata([{ path: "a.md", content: "New" }], known, prefix),
      ),
    );
    const entry = dateOf("a.md");
    expect(entry.sha).toBe(gitBlobSha("New"));
    expect(entry.createdDate).toBe(OLD);
    expect(Date.parse(entry.commitDate!)).toBeGreaterThan(Date.parse(NEW));
  });

  it("leaves out files it cannot vouch for", () => {
    const updates = publishedMetadata(
      [
        { path: "a.md", delete: true },
        { path: "never-listed.md", content: "x" },
        { path: "a.png", content: "aGk=" },
      ],
      known,
      prefix,
    );
    expect(Object.keys(updates)).toEqual([`${prefix}/a.png`]);
    expect(updates[`${prefix}/a.png`].sha).toBeNull();
  });
});
