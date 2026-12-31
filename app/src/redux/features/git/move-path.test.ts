import { AppStore, makeStore } from "@/redux/store";
import { createFakeGitHub, createFakeGitLab } from "@/test/fake-git-hosts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateConfig } from "../config/slice";
import { githubCommitApi } from "../github";
import { gitlabCommitApi, gitlabContentApi } from "../gitlab";
import { planMove } from "./move-path";

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { getSession: async () => null },
}));
vi.mock("@/components/ui/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

let store: AppStore;

const useHost = (
  provider: "Github" | "Gitlab",
  fetch: typeof globalThis.fetch,
) => {
  vi.stubGlobal("fetch", fetch);
  store.dispatch(
    updateConfig({
      token: "app-token",
      owner: "acme",
      repoName: "site",
      branch: "main",
      provider,
      content: "content",
    }),
  );
};

const manyFiles = (count: number, folder = "content") =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${folder}/post-${String(i).padStart(3, "0")}.md`,
      `Post ${i}\n`,
    ]),
  );

beforeEach(() => {
  store = makeStore();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("planMove", () => {
  const entries = [
    { path: "blog", type: "tree" },
    { path: "blog/a.md", type: "blob" },
    { path: "blog/deep", type: "tree" },
    { path: "blog/deep/b.md", type: "blob" },
    { path: "blog-old/c.md", type: "blob" },
  ];

  it("moves files only, and leaves folders that share a prefix alone", () => {
    const moves = planMove(entries, { from: "/blog/", to: "news" });
    expect(moves.map(({ from, to }) => [from, to])).toEqual([
      ["blog/a.md", "news/a.md"],
      ["blog/deep/b.md", "news/deep/b.md"],
    ]);
  });

  it.each([
    ["the target exists", { from: "blog", to: "blog/deep" }],
    ["the name did not change", { from: "blog", to: "blog" }],
    ["the source is missing", { from: "nope", to: "news" }],
    ["the new name is empty", { from: "blog", to: "" }],
  ])("refuses when %s", (_reason, args) => {
    expect(() => planMove(entries, args)).toThrow();
  });
});

describe("moveGitHubPath", () => {
  const move = (args: { from: string; to: string; copy?: boolean }) =>
    store.dispatch(
      githubCommitApi.endpoints.moveGitHubPath.initiate({
        owner: "acme",
        repo: "site",
        branch: "main",
        message: "Move",
        isFolder: true,
        ...args,
      }),
    );

  it("renames a nested folder without reading or uploading any file", async () => {
    const gh = createFakeGitHub({
      "blog/a.md": "A",
      "blog/deep/run.sh": "#!/bin/sh",
      "other.md": "Other",
    });
    useHost("Github", gh.fetch);
    const before = gh.fileAt("main", "blog/a.md")!.sha;

    const result = await move({ from: "blog", to: "news" });

    expect(result.error).toBeUndefined();
    expect(result.data?.count).toBe(2);
    expect(gh.paths()).toEqual(["news/a.md", "news/deep/run.sh", "other.md"]);
    expect(gh.fileAt("main", "news/a.md")!.sha).toBe(before);
    expect(gh.state.contentReads).toEqual([]);
    expect(
      gh.state.treeEntries.find((entry) => entry.path === "news/deep/run.sh")
        ?.mode,
    ).toBe("100755");
  });

  it("keeps the original when duplicating", async () => {
    const gh = createFakeGitHub({ "blog/a.md": "A" });
    useHost("Github", gh.fetch);

    await move({ from: "blog", to: "blog-copy", copy: true });

    expect(gh.paths()).toEqual(["blog-copy/a.md", "blog/a.md"]);
  });

  it("includes a file someone pushed while the rename was running", async () => {
    const gh = createFakeGitHub({ "blog/a.md": "A" });
    useHost("Github", gh.fetch);
    gh.state.beforeRefUpdate = () => gh.push({ "blog/late.md": "Late" });

    const result = await move({ from: "blog", to: "news" });

    expect(result.error).toBeUndefined();
    expect(gh.paths()).toEqual(["news/a.md", "news/late.md"]);
    expect(gh.state.refUpdates.some((update) => update.force)).toBe(false);
  });

  it("refuses to merge into an existing folder", async () => {
    const gh = createFakeGitHub({ "blog/a.md": "A", "news/b.md": "B" });
    useHost("Github", gh.fetch);

    const result = await move({ from: "blog", to: "news" });

    expect(result.error).toMatchObject({
      message: expect.stringContaining("already exists"),
    });
    expect(gh.paths()).toEqual(["blog/a.md", "news/b.md"]);
  });

  it("refuses when GitHub cuts the file list short", async () => {
    const gh = createFakeGitHub({ "blog/a.md": "A" });
    useHost("Github", gh.fetch);
    gh.state.truncateTree = true;

    const result = await move({ from: "blog", to: "news" });

    expect(result.error).toBeDefined();
    expect(gh.paths()).toEqual(["blog/a.md"]);
  });
});

describe("moveGitLabPath", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
  const move = (args: {
    from: string;
    to: string;
    copy?: boolean;
    isFolder?: boolean;
  }) =>
    store.dispatch(
      gitlabCommitApi.endpoints.moveGitLabPath.initiate({
        id: "acme/site",
        branch: "main",
        message: "Move",
        isFolder: true,
        ...args,
      }),
    );

  it("renames every file of a folder larger than one page", async () => {
    const gl = createFakeGitLab(manyFiles(250, "blog"));
    useHost("Gitlab", gl.fetch);

    const result = await move({ from: "blog", to: "news" });

    expect(result.data?.count).toBe(250);
    expect(gl.paths().every((path) => path.startsWith("news/"))).toBe(true);
    expect(gl.read("news/post-249.md")).toBe("Post 249\n");
    expect(gl.state.fileReads).toEqual([]);
  });

  it("duplicates text and binary files byte for byte", async () => {
    const gl = createFakeGitLab({
      "blog/a.md": "Café\n",
      "blog/doc.pdf": PNG,
      "blog/pic.png": PNG,
    });
    useHost("Gitlab", gl.fetch);

    const result = await move({ from: "blog", to: "blog-copy", copy: true });

    expect(result.error).toBeUndefined();
    expect(gl.read("blog-copy/a.md")).toBe("Café\n");
    expect(gl.bytes("blog-copy/doc.pdf")).toEqual(PNG);
    expect(gl.bytes("blog-copy/pic.png")).toEqual(PNG);
    expect(gl.read("blog/a.md")).toBe("Café\n");
  });

  it("renames a single file without listing the repository", async () => {
    const gl = createFakeGitLab({ "blog/a.md": "A" });
    useHost("Gitlab", gl.fetch);

    await move({ from: "blog/a.md", to: "blog/b.md", isFolder: false });

    expect(gl.paths()).toEqual(["blog/b.md"]);
    expect(gl.state.treeRequests).toBe(0);
  });

  it("refuses to merge into an existing folder", async () => {
    const gl = createFakeGitLab({ "blog/a.md": "A", "news/b.md": "B" });
    useHost("Gitlab", gl.fetch);

    const result = await move({ from: "blog", to: "news" });

    expect(result.error).toMatchObject({
      message: expect.stringContaining("already exists"),
    });
    expect(gl.paths()).toEqual(["blog/a.md", "news/b.md"]);
  });
});

describe("updateGitLabFiles in a repository larger than one page", () => {
  const save = (path: string, content: string) =>
    store.dispatch(
      gitlabCommitApi.endpoints.updateGitLabFiles.initiate({
        id: "acme/site",
        branch: "main",
        message: "Save",
        files: [{ path, content }],
      }),
    );

  it("updates a file past the first hundred, without listing the tree", async () => {
    const gl = createFakeGitLab(manyFiles(150));
    useHost("Gitlab", gl.fetch);

    const result = await save("content/post-140.md", "Edited\n");

    expect(result.error).toBeUndefined();
    expect(gl.read("content/post-140.md")).toBe("Edited\n");
    expect(gl.state.commitBodies[0].actions[0].action).toBe("update");
    expect(gl.state.treeRequests).toBe(0);
  });

  it("creates a file that is not there yet", async () => {
    const gl = createFakeGitLab(manyFiles(3));
    useHost("Gitlab", gl.fetch);

    await save("content/new.md", "New\n");

    expect(gl.read("content/new.md")).toBe("New\n");
    expect(gl.state.commitBodies[0].actions[0].action).toBe("create");
  });
});

describe("getGitLabTrees", () => {
  it.each([false, true])(
    "lists every page (GitLab hides the total: %s)",
    async (hideTotals) => {
      const gl = createFakeGitLab(manyFiles(320));
      useHost("Gitlab", gl.fetch);
      gl.state.hideTotals = hideTotals;

      const result = await store.dispatch(
        gitlabContentApi.endpoints.getGitLabTrees.initiate({
          id: "acme/site",
          ref: "main",
          config: store.getState().config,
        }),
      );

      expect(result.data?.files).toHaveLength(320);
      expect(gl.state.treeRequests).toBe(4);
    },
  );
});
