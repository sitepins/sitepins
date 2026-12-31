import { checkMedia } from "@/lib/utils/check-media-file";
import { chunk, gitBlobSha, runWithConcurrency } from "@/lib/utils/git-utils";
import type { TFileMetaCacheEntry } from "../config/meta-slice";

const LOOKUP_CONCURRENCY = 8;

type TMetadata = Record<string, TFileMetaCacheEntry>;

export type TDatedFile = { path: string; sha: string | null };
export type TFileDates = Pick<
  TFileMetaCacheEntry,
  "commitDate" | "createdDate"
>;

type TLookup = {
  metadata: TMetadata;
  prefix: string;
  filesPerBatch: number;
  loadBatch?: (paths: string[]) => Promise<Record<string, TFileDates>>;
  loadOne: (path: string) => Promise<TFileDates | undefined>;
};

/** Looks files up in batches, then one by one for any the batches left out. */
export async function loadFileDates(
  files: TDatedFile[],
  { metadata, prefix, filesPerBatch, loadBatch, loadOne }: TLookup,
): Promise<TMetadata> {
  const dates: Record<string, TFileDates> = {};
  const paths = files.map((file) => file.path);

  if (loadBatch) {
    await runWithConcurrency(
      chunk(paths, filesPerBatch),
      LOOKUP_CONCURRENCY,
      async (batch) => Object.assign(dates, await loadBatch(batch)),
    );
  }
  await runWithConcurrency(
    paths.filter((path) => !dates[path]),
    LOOKUP_CONCURRENCY,
    async (path) => {
      const found = await loadOne(path);
      if (found) dates[path] = found;
    },
  );

  const updates: TMetadata = {};
  for (const { path, sha } of files) {
    const key = `${prefix}/${path}`;
    if (dates[path]) updates[key] = { ...metadata[key], sha, ...dates[path] };
  }
  return updates;
}

/** New entries for known files that were just published from here. */
export function publishedMetadata(
  files: { path: string; content?: string; delete?: boolean }[],
  metadata: TMetadata,
  prefix: string,
): TMetadata {
  const commitDate = new Date().toISOString();
  const updates: TMetadata = {};
  for (const file of files) {
    const key = `${prefix}/${file.path}`;
    if (!metadata[key] || file.delete || file.content === undefined) continue;
    // Media arrives as base64, so its sha has to come from the next tree.
    const sha = checkMedia(file.path) ? null : gitBlobSha(file.content);
    updates[key] = { ...metadata[key], sha, commitDate };
  }
  return updates;
}
