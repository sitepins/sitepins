import { upsertFileMetadata } from "@/redux/features/config/meta-slice";
import { updateConfig } from "@/redux/features/config/slice";
import { AppStore, makeStore } from "@/redux/store";
import { TFiles } from "@/types";
import { renderToString } from "react-dom/server";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DirectoryView from "./directory-view";

const { search, row } = vi.hoisted(() => ({
  search: { current: "" },
  row: ({ file }: { file: { name: string } }) => `row:${file.name}`,
}));

vi.mock("@/lib/auth/auth-client", () => ({
  authClient: { getSession: async () => null },
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search.current),
  redirect: vi.fn(),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("@/components/search", () => ({ default: () => "[search]" }));
vi.mock("./add-file", () => ({ default: () => null }));
vi.mock("./sort-select", () => ({
  DEFAULT_SORT: "updated-desc",
  SortSelect: () => "[sort]",
}));
vi.mock("./file-row", () => ({ default: row }));
vi.mock("./code-file-row", () => ({ default: row }));

const dates = {
  "a.md": "2025-01-01",
  "b.md": "2026-06-01",
  "c.md": "2026-01-01",
};
const treesData = {
  trees: [
    {
      name: "root",
      path: "content/blog",
      children: Object.keys(dates).map((name) => ({
        name,
        path: `content/blog/${name}`,
        sha: name,
        isFile: true,
      })),
    },
  ] as TFiles[],
};

let store: AppStore;

const render = (isCodePath: boolean) => {
  const html = renderToString(
    <Provider store={store}>
      <DirectoryView
        currentPath="blog"
        normalizedContentRoot="blog"
        isCodePath={isCodePath}
        params={{ file: ["blog"], orgId: "org", projectId: "project" }}
        treesData={treesData}
      />
    </Provider>,
  );
  return {
    rows: [...html.matchAll(/row:([\w.]+)/g)].map(([, name]) => name),
    hasToolbar: html.includes("[search]") && html.includes("[sort]"),
  };
};

describe.each([
  ["Github", false],
  ["Github", true],
  ["Gitlab", false],
  ["Gitlab", true],
] as const)("list on %s (code: %s)", (provider, isCodePath) => {
  beforeEach(() => {
    search.current = "";
    store = makeStore();
    store.dispatch(
      updateConfig({
        token: "token",
        owner: "acme",
        repoName: "site",
        branch: "main",
        content: "blog",
        provider,
      }),
    );
  });

  it("shows no rows before it knows their order", () => {
    expect(render(isCodePath)).toEqual({ rows: [], hasToolbar: true });
  });

  it("shows the newest first once it does", () => {
    store.dispatch(
      upsertFileMetadata(
        Object.fromEntries(
          Object.entries(dates).map(([name, commitDate]) => [
            `acme/site/main/blog/${name}`,
            { sha: name, commitDate },
          ]),
        ),
      ),
    );
    expect(render(isCodePath).rows).toEqual(["b.md", "c.md", "a.md"]);
  });

  it("shows a list sorted by name at once", () => {
    search.current = "sort=title-desc";
    expect(render(isCodePath).rows).toEqual(["c.md", "b.md", "a.md"]);
  });
});
