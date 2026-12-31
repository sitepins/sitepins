import { gitBlobSha } from "@/lib/utils/git-utils";

export const ORIGINAL = "---\ntitle: Hello\n---\n\nBody\n";
export const EDITED = "---\ntitle: Hello, edited\n---\n\nBody\n";
export const THEIRS =
  "---\ntitle: Hello\n---\n\nBody\n\nAppended by a developer.\n";

const b64 = (s: string) => Buffer.from(s, "utf-8").toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString("utf-8");

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

// ---------------------------------------------------------------------------
// In-memory GitHub, enough of the REST API for updateGitHubFiles.
// ---------------------------------------------------------------------------

type GhCommit = { tree: string; parents: string[] };

export const createFakeGitHub = (initial: Record<string, string>) => {
  const blobs = new Map<string, string>();
  const trees = new Map<string, Map<string, string>>();
  const commits = new Map<string, GhCommit>();
  let seq = 0;
  let head: string | null = null;

  const writeTree = (entries: Map<string, string>) => {
    const sha = `tree${++seq}`;
    trees.set(sha, entries);
    return sha;
  };
  const writeCommit = (tree: string, parents: string[]) => {
    const sha = `commit${++seq}`;
    commits.set(sha, { tree, parents });
    return sha;
  };
  const writeBlob = (content: string) => {
    const sha = gitBlobSha(content);
    blobs.set(sha, content);
    return sha;
  };
  const headTree = () =>
    new Map(head ? trees.get(commits.get(head)!.tree)! : []);

  /** Simulates someone else pushing to the branch. */
  const push = (changes: Record<string, string | null>) => {
    const entries = headTree();
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) entries.delete(path);
      else entries.set(path, writeBlob(content));
    }
    head = writeCommit(writeTree(entries), head ? [head] : []);
    return head;
  };

  const isAncestor = (ancestor: string, sha: string): boolean => {
    if (ancestor === sha) return true;
    return (commits.get(sha)?.parents ?? []).some((p) =>
      isAncestor(ancestor, p),
    );
  };

  const fileAt = (ref: string, path: string) => {
    const commit = commits.get(ref === "main" ? (head ?? "") : ref);
    const sha = commit ? trees.get(commit.tree)!.get(path) : undefined;
    return sha ? { sha, content: blobs.get(sha)! } : null;
  };

  push(initial);

  const state = {
    beforeRefUpdate: undefined as (() => void) | undefined,
    failBlobs: false,
    /** Tree creations allowed before every later one fails, e.g. 1 fails the second batch. */
    failTreesAfter: undefined as number | undefined,
    failContentWrites: new Set<string>(),
    /** Applies the next Contents API write but answers 502. */
    loseContentResponse: false,
    requests: [] as string[],
    treesCreated: 0,
    truncateTree: false,
    treeEntries: [] as { path: string; mode: string; sha: string | null }[],
    refUpdates: [] as Record<string, unknown>[],
    contentReads: [] as string[],
    contentWrites: [] as Record<string, unknown>[],
  };

  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const route = decodeURIComponent(url.pathname).replace(
      "/repos/acme/site",
      "",
    );
    state.requests.push(`${method} ${route}`);

    if (route === "/user") return json(200, { login: "editor" });

    if (method === "GET" && route === "/branches/main") {
      if (!head) return json(404, { message: "Branch not found" });
      const tree = commits.get(head)!.tree;
      return json(200, {
        name: "main",
        commit: { sha: head, commit: { tree: { sha: tree } } },
      });
    }

    if (route.startsWith("/contents/")) {
      const path = route.slice("/contents/".length);
      const current = fileAt("main", path);
      if (method === "GET") {
        state.contentReads.push(path);
        const file = fileAt(url.searchParams.get("ref") ?? "main", path);
        if (!file) return json(404, { message: "Not Found" });
        return json(200, {
          type: "file",
          sha: file.sha,
          encoding: "base64",
          content: b64(file.content),
        });
      }
      state.contentWrites.push({ method, path, ...body });
      if (state.failContentWrites.has(path))
        return json(422, { message: `Cannot write ${path}` });
      if (current?.sha !== body.sha)
        return json(409, { message: `${path} does not match ${body.sha}` });
      const sha = push({
        [path]: method === "DELETE" ? null : unb64(body.content),
      });
      if (state.loseContentResponse) {
        state.loseContentResponse = false;
        return json(502, { message: "Bad Gateway" });
      }
      return json(200, {
        content: method === "DELETE" ? null : { sha: fileAt(sha, path)!.sha },
        commit: { sha },
      });
    }

    if (method === "GET" && route.startsWith("/git/trees/")) {
      const sha = route.slice("/git/trees/".length);
      const entries = trees.get(commits.get(sha)?.tree ?? sha);
      if (!entries) return json(404, { message: "Not Found" });
      const folders = new Set(
        [...entries.keys()].flatMap((path) =>
          path
            .split("/")
            .slice(0, -1)
            .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
        ),
      );
      return json(200, {
        truncated: state.truncateTree,
        tree: [
          ...[...folders].map((path) => ({
            path,
            type: "tree",
            mode: "040000",
            sha: `folder-${path}`,
          })),
          ...[...entries].map(([path, blob]) => ({
            path,
            type: "blob",
            mode: path.endsWith(".sh") ? "100755" : "100644",
            sha: blob,
          })),
        ],
      });
    }

    if (method === "POST" && route === "/git/blobs") {
      if (state.failBlobs)
        return json(403, { message: "Resource not accessible" });
      return json(201, { sha: writeBlob(body.content) });
    }

    if (method === "POST" && route === "/git/trees") {
      if (
        state.failTreesAfter !== undefined &&
        state.treesCreated >= state.failTreesAfter
      )
        return json(403, { message: "Resource not accessible" });
      state.treesCreated++;
      const entries = new Map(body.base_tree ? trees.get(body.base_tree)! : []);
      for (const entry of body.tree) {
        if (entry.sha === null) entries.delete(entry.path);
        else entries.set(entry.path, entry.sha);
        state.treeEntries.push(entry);
      }
      return json(201, { sha: writeTree(entries) });
    }

    if (method === "POST" && route === "/git/commits") {
      const sha = writeCommit(body.tree, body.parents ?? []);
      return json(201, { sha, tree: { sha: body.tree } });
    }

    if (method === "PATCH" && route === "/git/refs/heads/main") {
      state.refUpdates.push(body);
      const hook = state.beforeRefUpdate;
      state.beforeRefUpdate = undefined;
      hook?.();
      if (!body.force && head && !isAncestor(head, body.sha)) {
        return json(422, { message: "Update is not a fast forward" });
      }
      head = body.sha;
      return json(200, { object: { sha: head } });
    }

    return json(404, { message: `Unhandled ${method} ${route}` });
  };

  return {
    fetch,
    push,
    state,
    fileAt,
    paths: () => [...headTree().keys()].sort(),
    head: () => head!,
    parentsOf: (sha: string) => commits.get(sha)!.parents,
  };
};

// ---------------------------------------------------------------------------
// In-memory GitLab.
// ---------------------------------------------------------------------------

type TFakeAction = {
  action: "create" | "update" | "delete" | "move";
  file_path: string;
  previous_path?: string;
  content?: string;
  encoding?: "text" | "base64";
  last_commit_id?: string;
};

export const createFakeGitLab = (initial: Record<string, string | Buffer>) => {
  const files = new Map<string, { bytes: Buffer; lastCommit: string }>();
  let seq = 0;
  const commit = (changes: Record<string, string | Buffer>) => {
    const id = `glcommit${++seq}`;
    for (const [path, content] of Object.entries(changes)) {
      files.set(path, { bytes: Buffer.from(content), lastCommit: id });
    }
    return id;
  };
  commit(initial);

  const state = {
    beforeCommit: undefined as (() => void) | undefined,
    commitBodies: [] as { actions: TFakeAction[] }[],
    hideTotals: false,
    treeRequests: 0,
    fileReads: [] as string[],
  };

  const applyActions = (actions: TFakeAction[]) => {
    const id = `glcommit${++seq}`;
    const next = new Map(files);
    for (const action of actions) {
      const { file_path: path } = action;
      const current = next.get(path);
      if (
        action.last_commit_id &&
        current?.lastCommit !== action.last_commit_id
      )
        return `The file has changed since you started editing it: ${path}`;
      if (action.action === "delete") {
        if (!current) return "A file with this name doesn't exist";
        next.delete(path);
      } else if (action.action === "move") {
        const previous = next.get(action.previous_path ?? "");
        if (!previous) return "A file with this name doesn't exist";
        if (current) return "A file with this name already exists";
        next.delete(action.previous_path!);
        next.set(path, { bytes: previous.bytes, lastCommit: id });
      } else {
        if (action.action === "create" && current)
          return "A file with this name already exists";
        if (action.action === "update" && !current)
          return "A file with this name doesn't exist";
        const encoding = action.encoding === "base64" ? "base64" : "utf-8";
        const bytes = Buffer.from(action.content ?? "", encoding);
        next.set(path, { bytes, lastCommit: id });
      }
    }
    files.clear();
    next.forEach((file, path) => files.set(path, file));
    return { id };
  };

  const listTree = (url: URL) => {
    state.treeRequests++;
    const folder = url.searchParams.get("path") ?? "";
    const prefix = folder ? `${folder}/` : "";
    const paths = [...files.keys()].filter((path) => path.startsWith(prefix));
    if (folder && paths.length === 0)
      return json(404, { message: "404 invalid revision or path Not Found" });

    const perPage = Math.min(
      Number(url.searchParams.get("per_page")) || 20,
      100,
    );
    const page = Number(url.searchParams.get("page")) || 1;
    const totalPages = Math.ceil(paths.length / perPage) || 1;
    const response = json(
      200,
      paths
        .slice((page - 1) * perPage, page * perPage)
        .map((path) => ({ path, type: "blob", mode: "100644" })),
    );
    response.headers.set("x-next-page", page < totalPages ? `${page + 1}` : "");
    if (!state.hideTotals)
      response.headers.set("x-total-pages", String(totalPages));
    return response;
  };

  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = decodeURIComponent(
      url.pathname.replace("/api/v4/projects/acme%2Fsite", ""),
    );

    if (url.pathname === "/api/v4/user")
      return json(200, { username: "editor" });

    if (route === "/repository/tree") return listTree(url);

    if (route.startsWith("/repository/files/")) {
      const path = route.slice("/repository/files/".length);
      const file = files.get(path);
      if (method === "HEAD")
        return new Response(null, { status: file ? 200 : 404 });
      state.fileReads.push(path);
      if (!file) return json(404, { message: "404 File Not Found" });
      return json(200, {
        blob_id: gitBlobSha(file.bytes.toString("utf-8")),
        last_commit_id: file.lastCommit,
        encoding: "base64",
        content: file.bytes.toString("base64"),
      });
    }

    if (method === "POST" && route === "/repository/commits") {
      const body = JSON.parse(String(init!.body));
      state.commitBodies.push(body);
      const hook = state.beforeCommit;
      state.beforeCommit = undefined;
      hook?.();
      const result = applyActions(body.actions);
      return typeof result === "string"
        ? json(400, { message: result })
        : json(201, result);
    }

    return json(404, { message: `Unhandled ${method} ${route}` });
  };

  return {
    fetch,
    commit,
    state,
    paths: () => [...files.keys()].sort(),
    bytes: (path: string) => files.get(path)?.bytes,
    read: (path: string) => files.get(path)?.bytes.toString("utf-8"),
  };
};
