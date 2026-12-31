import { runWithConcurrency } from "@/lib/utils/git-utils";
import {
  encodeProjectPath,
  type TGitLabQueryArgs,
  type TGitLabQueryMeta,
} from "./gitlab-api";
import type { TGitLabTreeItem } from "./gitlab-type";

// GitLab's maximum page size.
const PER_PAGE = 100;
const PAGE_CONCURRENCY = 6;

type TQueryResult = { data?: unknown; error?: unknown; meta?: unknown };
type TQuery = (
  args: TGitLabQueryArgs,
) => TQueryResult | PromiseLike<TQueryResult>;

type TListArgs = {
  id: string | number;
  ref?: string;
  path?: string;
  recursive?: boolean;
  maxPages?: number;
};

const headersOf = (meta: unknown) =>
  (meta as TGitLabQueryMeta | undefined)?.headers ?? {};

export async function listGitLabTree(
  query: TQuery,
  { id, ref, path, recursive = true, maxPages = Infinity }: TListArgs,
): Promise<{ items: TGitLabTreeItem[]; truncated: boolean }> {
  const loadPage = async (page: number) => {
    const result = await query({
      endpoint: `/projects/${encodeProjectPath(String(id))}/repository/tree`,
      params: { path, ref, recursive, per_page: PER_PAGE, page },
    });
    if (result.error) throw result.error;
    return {
      items: (result.data ?? []) as TGitLabTreeItem[],
      headers: headersOf(result.meta),
    };
  };

  const first = await loadPage(1);
  const totalPages = Number(first.headers["x-total-pages"]) || 0;

  if (totalPages > 0) {
    const lastPage = Math.min(totalPages, maxPages);
    const pages = Array.from({ length: lastPage - 1 }, (_, i) => i + 2);
    const rest = await runWithConcurrency(pages, PAGE_CONCURRENCY, loadPage);
    return {
      items: [first, ...rest].flatMap((page) => page.items),
      truncated: totalPages > maxPages,
    };
  }

  // GitLab omits the total for large listings.
  const items = [...first.items];
  let next = Number(first.headers["x-next-page"]) || 0;
  while (next > 0 && next <= maxPages) {
    const page = await loadPage(next);
    items.push(...page.items);
    next = Number(page.headers["x-next-page"]) || 0;
  }
  return { items, truncated: next > 0 };
}
