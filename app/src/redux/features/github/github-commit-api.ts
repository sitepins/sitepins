import { toast } from "@/components/ui/toast";
import { BRAND_NAME } from "@/lib/brand";
import { isSiteConfigPath, schemaFolder } from "@/lib/config-dir";
import { IS_DEMO } from "@/lib/constant";
import { logger } from "@/lib/logger";
import { checkMedia } from "@/lib/utils/check-media-file";
import { parseContentJson } from "@/lib/utils/content-serializer";
import { fmDetector } from "@/lib/utils/frontmatter-detector";
import {
  createGitCommitMessage,
  delay,
  fromBase64,
  getGitAuthDetails,
  gitBlobSha,
  isTransientNetworkError,
  runWithConcurrency,
  toBase64,
} from "@/lib/utils/git-utils";
import { pathToDir } from "@/lib/utils/path-to-dir";
import { TreeCache } from "@/redux/features/git/provider-args";
import { RootState } from "@/redux/store";
import { TTree } from "@/types";
import path from "path";
import { upsertFileMetadata } from "../config/meta-slice";
import { updateConfig } from "../config/slice";
import {
  assertNoConflicts,
  CommitConflictError,
  ExpectedShas,
  findConflicts,
  isCommitConflict,
  RemoteFile,
  toConflictResult,
} from "../git/commit-conflict";
import {
  createCommitTokenSession,
  prepareCommit,
  resolveAttributionTrailer,
  TCommitIdentity,
} from "../git/commit-session";
import { publishedMetadata } from "../git/file-dates";
import { planMove, TMovePathArgs, TMoveResult } from "../git/move-path";
import { githubApi } from "./github-api";
import { githubContentApi } from "./github-content-api";
import { TGitHubOption, TGitHubPromise } from "./github-type";

// ============================================================================
// RESPONSE SHAPES
// ============================================================================

// `fetchWithBQ` hands back `unknown`, so these describe only the fields this
// module reads off each GitHub REST response.

type TGhCommitRef = {
  sha?: string;
  commit?: { message?: string; tree?: { sha?: string } };
  parents?: { sha?: string }[];
};

type TGhGitRef = { object?: { sha?: string } };

type TGhUser = {
  id?: number;
  login?: string;
  name?: string | null;
  email?: string | null;
};

const githubAccount = (data: unknown): TCommitIdentity => {
  const user = data as TGhUser;
  const noreply = user.id ? `${user.id}+${user.login}` : user.login;
  return {
    name: user.name || user.login,
    // GitHub returns null for users with a private email.
    email:
      user.email ||
      (user.login ? `${noreply}@users.noreply.github.com` : undefined),
  };
};

type TGhBranch = {
  commit?: { sha?: string; commit?: { tree?: { sha?: string } } };
};

type TGhGitCommit = { sha?: string; tree?: { sha?: string } };

type TGhContentsFile = { sha?: string; content?: string; encoding?: string };

type TGhContentsWrite = { commit?: { sha?: string } };

type TGhContentDirectory = { path?: string }[];

// Thrown values arrive as `unknown`; these read the two fields the error
// paths below care about without widening the catch back to `any`.
const errStatus = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | undefined)?.status;
  return typeof status === "number" ? status : undefined;
};

const errMessage = (error: unknown): string | undefined => {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === "string" ? message : undefined;
};

const MAX_REF_UPDATE_RETRIES = 3;

type TGhCommitStatus = {
  state?: string;
  total_count?: number;
  statuses?: unknown[];
};

// ============================================================================
// API ENDPOINTS
// ============================================================================

export const githubCommitApi = githubApi.injectEndpoints({
  overrideExisting: true,
  endpoints: (build) => ({
    /**
     * Get commit history for a repository
     */
    getGitHubCommits: build.query<
      TGitHubPromise<"GET /repos/{owner}/{repo}/commits">,
      TGitHubOption<"GET /repos/{owner}/{repo}/commits">
    >({
      query: (arg) => ({
        endpoint: "GET /repos/{owner}/{repo}/commits",
        options: arg,
      }),
      providesTags(_result, _error, _arg, _meta) {
        return [{ type: "GitHubCommit", id: "LIST" }];
      },
      serializeQueryArgs: ({
        queryArgs,
      }: {
        queryArgs: TGitHubOption<"GET /repos/{owner}/{repo}/commits">;
      }) => {
        const { owner, repo, sha, path, per_page } = queryArgs;
        return { owner, repo, sha, path, per_page };
      },
      merge(currentCache, newItems, { arg }) {
        if (!newItems || !Array.isArray(newItems)) return currentCache;
        if (!Array.isArray(currentCache) || (arg?.page ?? 1) === 1) {
          return newItems;
        }

        const existingShas = new Set(
          currentCache.map((c: { sha?: string }) => c.sha),
        );
        const filteredNewItems = newItems.filter(
          (item: { sha?: string }) => !existingShas.has(item.sha),
        );
        return [...currentCache, ...filteredNewItems];
      },
      forceRefetch({ currentArg, previousArg }) {
        return (
          currentArg?.path !== previousArg?.path ||
          currentArg?.sha !== previousArg?.sha ||
          currentArg?.page !== previousArg?.page
        );
      },
    }),

    /**
     * Get commit status for a repository reference (SHA, branch, etc.)
     */
    getGitHubCommitStatus: build.query<
      TGhCommitStatus,
      TGitHubOption<"GET /repos/{owner}/{repo}/commits/{ref}/status">
    >({
      query: (arg) => ({
        endpoint: "GET /repos/{owner}/{repo}/commits/{ref}/status",
        options: arg,
      }),
      transformResponse: (response: TGhCommitStatus) => {
        // If total_count is 0, it means no statuses/checks are configured on this repo.
        // Return a sentinel so we stop polling and do not show a pending badge.
        if (response && response.total_count === 0) {
          return { state: "no_status", statuses: [] };
        }
        return response;
      },
      providesTags: ["GitHubCommitStatus"],
    }),

    /**
     * Upload multiple files to a GitHub repository
     *
     * A single guarded text file is one Contents API write. Everything else uses
     * the low-level Git API (blobs, trees, commits) for efficient batch uploads,
     * and falls back to Contents API if Git API fails.
     *
     * Features:
     * - Automatic filtering of system files (.DS_Store, etc.)
     * - Batched uploads to avoid API limits
     * - Rate limiting between batches
     * - Automatic fallback to Contents API
     * - Proper tree SHA handling for subsequent commits
     */
    updateGitHubFiles: build.mutation<
      TGitHubPromise<"POST /repos/{owner}/{repo}/git/commits">,
      TGitHubOption<"POST /repos/{owner}/{repo}/git/commits"> & {
        // content is optional when deleting a file. Use `delete: true` to remove a file.
        files: Array<{ path: string; content?: string; delete?: boolean }>;
        message: string;
        description?: string;
        createFolder?: boolean;
        createNewBranch?: boolean;
        expectedShas?: ExpectedShas;
      }
    >({
      // @ts-ignore
      async queryFn(
        {
          owner,
          repo,
          tree: branch,
          files,
          message,
          description,
          createNewBranch: _createNewBranch,
          expectedShas,
        },
        { getState, dispatch },
        _extraOptions,
        fetchWithBQ,
      ) {
        // ============================================================================
        // STEP 1: Filter files (applies to both Git API and fallback Contents API)
        // ============================================================================
        const prepared = prepareCommit(files, message);
        if (!prepared) {
          return { data: null };
        }
        const { files: filteredFiles, message: effectiveMessage } = prepared;

        const { config: storeConfig } = getState() as RootState;

        const session = createCommitTokenSession(
          storeConfig.currentLoginUserToken,
          storeConfig.token,
        );

        // Declared out here so the Contents API fallback in `catch` can reuse it.
        let attribution: Promise<string | undefined> =
          Promise.resolve(undefined);

        // Leading `filteredFiles` already on the branch, so the fallback skips them.
        let landedCount = 0;
        let landedCommitSha: string | null = null;

        const readHead = async (): Promise<{
          commitSha: string | null;
          treeSha: string | null;
        }> => {
          let commitSha: string | null = null;
          let treeSha: string | null = null;

          try {
            const branchResult = await session.run((token) =>
              fetchWithBQ({
                endpoint: `GET /repos/{owner}/{repo}/branches/{branch}?_nocache=${Date.now()}`,
                options: {
                  owner,
                  repo,
                  branch,
                  ...(token && { token }),
                },
              }),
            );

            if (branchResult.data) {
              const branchData = branchResult.data as {
                commit: {
                  sha: string;
                  commit?: { tree?: { sha?: string } };
                  tree?: { sha?: string };
                };
              };
              commitSha = branchData.commit.sha;
              treeSha =
                branchData.commit.commit?.tree?.sha ||
                branchData.commit.tree?.sha ||
                null;
            } else if (branchResult.error) {
              const err = branchResult.error;
              if (err.status !== 404) {
                throw new Error(
                  `Failed to fetch branch info: ${err.message || err.status}`,
                );
              }
            }
          } catch (e) {
            if ((e as { status?: number })?.status !== 404) throw e;
          }

          // Fallback: fetch tree SHA from commit if missing
          if (commitSha && !treeSha) {
            try {
              const commitResult = await session.run((token) =>
                fetchWithBQ({
                  endpoint: `GET /repos/{owner}/{repo}/git/commits/{commit_sha}?_nocache=${Date.now()}`,
                  options: {
                    owner,
                    repo,
                    commit_sha: commitSha,
                    ...(token && { token }),
                  },
                }),
              );

              if (commitResult.data) {
                treeSha =
                  (commitResult.data as { tree?: { sha?: string } }).tree
                    ?.sha || null;
              }
            } catch {
              // Ignore fallback errors
            }

            if (!treeSha) {
              throw new Error(
                "Failed to retrieve repository tree. Please try again.",
              );
            }
          }

          return { commitSha, treeSha };
        };

        const readRemote =
          (ref: string | null) =>
          async (filePath: string): Promise<RemoteFile> => {
            if (!ref) return null;
            const res = await session.run((token) =>
              fetchWithBQ({
                endpoint: `GET /repos/{owner}/{repo}/contents/{path}?_nocache=${Date.now()}`,
                options: {
                  owner,
                  repo,
                  path: filePath,
                  ref,
                  ...(token && { token }),
                },
              }),
            );
            if (res.error) {
              if (errStatus(res.error) === 404) return null;
              throw new Error(
                `Failed to read ${filePath}: ${errMessage(res.error) ?? ""}`,
              );
            }
            const file = res.data as TGhContentsFile | undefined;
            if (!file?.sha) return null;
            return {
              sha: file.sha,
              content:
                file.encoding === "base64" &&
                typeof file.content === "string" &&
                !checkMedia(filePath)
                  ? fromBase64(file.content)
                  : undefined,
            };
          };

        // GitHub refuses the write when `sha` is outdated, so one request is
        // both the conflict check and the commit. Null means use the full path.
        const writeGuardedFile = async (
          identity: ReturnType<typeof getGitAuthDetails>,
        ): Promise<string | null> => {
          const [file] = filteredFiles;
          const expectedSha = expectedShas?.[file.path];
          if (
            filteredFiles.length !== 1 ||
            !expectedSha ||
            file.delete ||
            checkMedia(file.path)
          )
            return null;

          const content = file.content ?? "";
          const commitMessage = createGitCommitMessage(
            `${effectiveMessage} by ${BRAND_NAME}`,
            description,
            await attribution,
          );
          const res = await session.run((token) =>
            fetchWithBQ({
              endpoint: "PUT /repos/{owner}/{repo}/contents/{path}",
              options: {
                owner,
                repo,
                path: file.path,
                message: commitMessage,
                branch,
                sha: expectedSha,
                content: toBase64(content),
                author: identity,
                committer: identity,
                ...(token && { token }),
              },
            }),
          );
          const sha = (res.data as TGhContentsWrite | undefined)?.commit?.sha;
          if (sha) return sha;

          // A 5xx can still have applied the write.
          const newSha = gitBlobSha(content);
          if ((errStatus(res.error) ?? 500) < 500 || newSha === expectedSha)
            return null;
          const { commitSha } = await readHead();
          const remote = await readRemote(commitSha)(file.path);
          return remote?.sha === newSha ? commitSha : null;
        };

        try {
          if (IS_DEMO) {
            return { data: null };
          }

          // ============================================================================
          // STEP 2: Get user details and prepare auth info
          // ============================================================================

          attribution = resolveAttributionTrailer({
            dispatch,
            session,
            fetchUser: (token) =>
              fetchWithBQ({ endpoint: "GET /user", options: { token } }),
            mapUser: githubAccount,
          });

          const auth_details = getGitAuthDetails("Github");

          const guardedSha = await writeGuardedFile(auth_details);
          if (guardedSha) return { data: { sha: guardedSha } };

          const { commitSha: baseCommitSha, treeSha: baseTreeSha } =
            await readHead();

          await assertNoConflicts(
            expectedShas,
            filteredFiles.map((f) => f.path),
            readRemote(baseCommitSha),
          );

          const trailer = await attribution;

          // Split files into batches
          const BATCH_SIZE = baseCommitSha ? 100 : 50;
          const batches: Array<
            { path: string; content?: string; delete?: boolean }[]
          > = [];
          for (let i = 0; i < filteredFiles.length; i += BATCH_SIZE) {
            batches.push(filteredFiles.slice(i, i + BATCH_SIZE));
          }

          // Process each batch sequentially
          let lastCommitSha = baseCommitSha;
          let lastTreeSha = baseTreeSha;

          for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
            const batch = batches[batchIndex];

            // Adaptive concurrency: large uploads often fail in-browser when too many
            // concurrent requests are in-flight.
            const initialBlobConcurrency = batch.length > 25 ? 3 : 6;
            let blobConcurrency = initialBlobConcurrency;
            let batchAttempt = 0;

            // Retry the whole batch once with lower concurrency on transient failures.
            while (true) {
              // Add delay between batches to avoid rate limiting
              if (batchIndex > 0) {
                await delay(200);
              }

              // ---------------------------------------------------
              // 5.1. Create blobs for files in this batch (skip deletes)
              // Use limited concurrency with light retry to reduce 500s when uploading many files.
              // ---------------------------------------------------
              try {
                const blobs = await runWithConcurrency(
                  batch,
                  blobConcurrency,
                  async (file, fileIdx) => {
                    if (file.delete) return null;

                    const attempt = async (
                      tryIndex: number,
                    ): Promise<{ sha: string }> => {
                      try {
                        const blobResult = await session.run((token) =>
                          fetchWithBQ({
                            endpoint: "POST /repos/{owner}/{repo}/git/blobs",
                            options: {
                              owner,
                              repo,
                              content: file.content,
                              ...(checkMedia(file.path) &&
                                file.content && { encoding: "base64" }),
                              ...(token && { token }),
                            },
                          }),
                        );

                        if (!blobResult.data) {
                          const error = blobResult?.error;

                          // Check if it's a file size error
                          if (error?.status === 422) {
                            throw new Error(
                              `File "${file.path}" is too large for GitHub's blob API (limit: ~25MB). Please reduce the file size or use Git LFS for large files.`,
                            );
                          }

                          throw new Error(
                            `Failed to create blob for file ${fileIdx + 1}/${batch.length}: ${file.path} (${error?.status ?? ""} ${error?.message ?? ""})`,
                          );
                        }

                        return blobResult.data as { sha: string };
                      } catch (error) {
                        if (tryIndex < 3 && isTransientNetworkError(error)) {
                          await delay(200 * (tryIndex + 1));
                          return attempt(tryIndex + 1);
                        }

                        logger.error(
                          `Error creating blob for ${file.path} (attempt ${tryIndex + 1})`,
                          error,
                        );
                        throw error;
                      }
                    };

                    return attempt(0);
                  },
                );

                // ---------------------------------------------------
                // 5.2. Create tree for this batch (use sha: null to delete files)
                // ---------------------------------------------------
                const treeData = batch.map((file, index) => {
                  if (file.delete) {
                    return {
                      path: file.path,
                      mode: "100644",
                      sha: null,
                    };
                  }

                  const blob = blobs[index];
                  return {
                    path: file.path,
                    type: "blob",
                    mode: "100644",
                    sha: blob?.sha,
                  };
                });

                const batchMessage =
                  batches.length > 1
                    ? `${effectiveMessage} (batch ${batchIndex + 1}/${batches.length}) by ${BRAND_NAME}`
                    : `${effectiveMessage} by ${BRAND_NAME}`;

                const commitMessage = createGitCommitMessage(
                  batchMessage,
                  description,
                  trailer,
                );

                let commit: { sha: string; tree: { sha: string } };

                for (let refAttempt = 0; ; refAttempt++) {
                  const treeResult = await session.run((token) =>
                    fetchWithBQ({
                      endpoint: "POST /repos/{owner}/{repo}/git/trees",
                      options: {
                        tree: treeData,
                        owner,
                        repo,
                        ...(lastTreeSha && { base_tree: lastTreeSha }),
                        ...(token && { token }),
                      },
                    }),
                  );

                  if (!treeResult.data) {
                    const error = treeResult?.error;
                    logger.error(
                      `Failed to create tree for batch ${batchIndex + 1}:`,
                      {
                        status: error?.status,
                        message: error?.message,
                        treeSize: treeData.length,
                        baseTreeSha: lastTreeSha,
                        batchFiles: batch.map((f) => f.path),
                      },
                    );
                    throw new Error(
                      `Failed to create tree for batch ${batchIndex + 1}. ${error?.message ?? ""}`,
                    );
                  }
                  const tree = treeResult.data as { sha: string };

                  // ---------------------------------------------------
                  // 5.3. Create commit for this batch
                  // ---------------------------------------------------
                  const commitResult = await session.run((token) =>
                    fetchWithBQ({
                      endpoint: "POST /repos/{owner}/{repo}/git/commits",
                      options: {
                        owner,
                        repo,
                        message: commitMessage,
                        author: auth_details,
                        committer: auth_details,
                        tree: tree.sha,
                        ...(lastCommitSha ? { parents: [lastCommitSha] } : {}),
                        ...(token && { token }),
                      },
                    }),
                  );

                  if (!commitResult.data) {
                    throw new Error(
                      `Failed to create commit for batch ${batchIndex + 1}.`,
                    );
                  }
                  commit = commitResult.data as {
                    sha: string;
                    tree: { sha: string };
                  };

                  // ---------------------------------------------------
                  // 5.4. Update or create branch reference. No `force`:
                  // if the branch moved since it was read, this fails
                  // instead of dropping the other commit.
                  // ---------------------------------------------------
                  const refResult = await session.run((token) =>
                    lastCommitSha
                      ? fetchWithBQ({
                          endpoint:
                            "PATCH /repos/{owner}/{repo}/git/refs/{ref}",
                          options: {
                            sha: commit.sha,
                            ref: "heads/" + branch,
                            owner,
                            repo,
                            ...(token && { token }),
                          },
                        })
                      : fetchWithBQ({
                          endpoint: "POST /repos/{owner}/{repo}/git/refs",
                          options: {
                            owner,
                            repo,
                            ref: "refs/heads/" + branch,
                            sha: commit.sha,
                            ...(token && { token }),
                          },
                        }),
                  );

                  if (!refResult.error) break;

                  const head = await readHead();
                  // A 5xx can still have applied the update.
                  if (head.commitSha === commit.sha) break;

                  if (
                    head.commitSha === lastCommitSha ||
                    refAttempt >= MAX_REF_UPDATE_RETRIES
                  ) {
                    throw Object.assign(
                      new Error(
                        `Failed to update branch "${branch}". ${errMessage(refResult.error) ?? ""}`,
                      ),
                      { status: errStatus(refResult.error) },
                    );
                  }

                  // Someone else pushed: rebuild this batch on the new head.
                  lastCommitSha = head.commitSha;
                  lastTreeSha = head.treeSha;
                  await assertNoConflicts(
                    expectedShas,
                    batch.map((f) => f.path),
                    readRemote(lastCommitSha),
                  );
                }

                // Update the base SHA and tree SHA for the next batch
                lastCommitSha = commit.sha;
                lastTreeSha = commit.tree.sha;
                landedCount += batch.length;
                landedCommitSha = commit.sha;

                break;
              } catch (err) {
                if (batchAttempt < 1 && isTransientNetworkError(err)) {
                  batchAttempt++;
                  blobConcurrency = Math.max(
                    2,
                    Math.floor(blobConcurrency / 2),
                  );
                  await delay(500);
                  continue;
                }
                throw err;
              }
            }
          }

          return { data: { sha: lastCommitSha } };
        } catch (error) {
          if (error instanceof CommitConflictError) {
            return toConflictResult(error);
          }

          // ============================================================================
          // FALLBACK: Use Contents API (slower but more reliable for problematic repos)
          // ============================================================================
          logger.warn(
            "Low-level Git API failed; falling back to Contents API.",
            error,
          );

          // Author and token identity carry over from the Git API attempt.
          const auth_details = getGitAuthDetails("Github");
          const trailer = await attribution;

          const remainingFiles = filteredFiles.slice(landedCount);

          // Best effort: the expected sha sent with each write is the real guard.
          const precheck = await findConflicts(
            expectedShas,
            remainingFiles.map((f) => f.path),
            readRemote(branch),
          ).catch(() => []);
          if (precheck.length > 0) {
            return toConflictResult(new CommitConflictError(precheck));
          }

          // Split into smaller batches - Contents API has stricter limits
          const BATCH_SIZE = 10;
          const batches: Array<
            { path: string; content?: string; delete?: boolean }[]
          > = [];
          for (let i = 0; i < remainingFiles.length; i += BATCH_SIZE) {
            batches.push(remainingFiles.slice(i, i + BATCH_SIZE));
          }

          let lastCommitSha: string | null = landedCommitSha;
          let committedCount = landedCount;

          // Process each batch sequentially
          for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
            const batch = batches[batchIndex];

            // Add delay between batches to avoid rate limiting
            if (batchIndex > 0) {
              await delay(1000);
            }

            // Process each file in the batch
            for (let fileIndex = 0; fileIndex < batch.length; fileIndex++) {
              const file = batch[fileIndex];

              // Small delay between files
              if (fileIndex > 0) {
                await delay(100);
              }

              const isMedia = checkMedia(file.path);
              const contentBase64 = isMedia
                ? file.content
                : toBase64(file.content || "");

              const batchMessage =
                batches.length > 1
                  ? `${effectiveMessage} (batch ${batchIndex + 1}/${batches.length}) by ${BRAND_NAME}`
                  : `${effectiveMessage} by ${BRAND_NAME}`;

              const commitMessage = createGitCommitMessage(
                batchMessage,
                description,
                trailer,
              );

              try {
                // Check if file already exists to get its SHA
                let existingSha: string | undefined;
                try {
                  const headRes = await session.run((token) =>
                    fetchWithBQ({
                      endpoint: `GET /repos/{owner}/{repo}/contents/{path}?_nocache=${Date.now()}`,
                      options: {
                        owner,
                        repo,
                        path: file.path,
                        ref: branch,
                        ...(token && { token }),
                      },
                    }),
                  );
                  existingSha = (headRes?.data as TGhContentsFile | undefined)
                    ?.sha;
                } catch {
                  // File doesn't exist yet, that's okay
                  existingSha = undefined;
                }

                // GitHub rejects the write with a 409 when this no longer
                // matches, so a guarded file can't be overwritten.
                const writeSha = expectedShas?.[file.path] ?? existingSha;
                const throwIfConflict = async (writeError: unknown) => {
                  if (
                    !expectedShas?.[file.path] ||
                    errStatus(writeError) !== 409
                  )
                    return;
                  const conflicts = await findConflicts(
                    expectedShas,
                    [file.path],
                    readRemote(branch),
                  );
                  if (conflicts.length > 0) {
                    throw new CommitConflictError(conflicts);
                  }
                };

                if (file.delete) {
                  // Delete the file using Contents API (requires sha)
                  if (!existingSha) {
                    committedCount++;
                    continue;
                  }

                  const deleteRes = await session.run((token) =>
                    fetchWithBQ({
                      endpoint: "DELETE /repos/{owner}/{repo}/contents/{path}",
                      options: {
                        owner,
                        repo,
                        path: file.path,
                        message: commitMessage,
                        branch,
                        sha: writeSha,
                        author: auth_details,
                        committer: auth_details,
                        ...(token && { token }),
                      },
                    }),
                  );

                  if (!deleteRes.data) {
                    await throwIfConflict(deleteRes?.error);
                    logger.error(
                      "Contents API delete failed for",
                      file.path,
                      deleteRes?.error ?? {},
                    );
                    throw Object.assign(
                      new Error(`Failed to delete ${file.path}`),
                      { status: errStatus(deleteRes?.error) },
                    );
                  }

                  const commitInfo = (deleteRes.data as TGhContentsWrite)
                    ?.commit;
                  if (commitInfo?.sha) {
                    lastCommitSha = commitInfo.sha;
                  }
                  committedCount++;
                  continue;
                }

                // Now create or update the file
                const putRes = await session.run((token) =>
                  fetchWithBQ({
                    endpoint: "PUT /repos/{owner}/{repo}/contents/{path}",
                    options: {
                      owner,
                      repo,
                      path: file.path,
                      message: commitMessage,
                      branch,
                      author: auth_details,
                      committer: auth_details,
                      content: contentBase64,
                      ...(writeSha && { sha: writeSha }),
                      ...(token && { token }),
                    },
                  }),
                );

                if (!putRes.data) {
                  const err = putRes?.error;
                  await throwIfConflict(err);
                  logger.error(
                    "Contents API upload failed for",
                    file.path,
                    err ?? {},
                  );
                  throw Object.assign(
                    new Error(err?.message || `Failed to upload ${file.path}`),
                    { status: errStatus(err) },
                  );
                }

                const commitInfo = (putRes.data as TGhContentsWrite)?.commit;
                if (commitInfo?.sha) {
                  lastCommitSha = commitInfo.sha;
                }
                committedCount++;
              } catch (fileError) {
                if (fileError instanceof CommitConflictError) {
                  return toConflictResult(fileError);
                }
                logger.error(`✗ Failed to process ${file.path}`, fileError);
                const reason =
                  errMessage(fileError) ?? `Failed to process ${file.path}`;
                return {
                  error: {
                    status: errStatus(fileError) ?? 500,
                    message:
                      committedCount > 0
                        ? `${reason}. Only ${committedCount} of ${filteredFiles.length} files were published; the rest were not.`
                        : reason,
                  },
                };
              }
            }
          }

          if (!lastCommitSha) {
            throw new Error(
              "Upload failed. Please check if you have permission to commit to this repository.",
            );
          }

          return {
            data: {
              sha: lastCommitSha,
            } as TGitHubPromise<"POST /repos/{owner}/{repo}/git/commits">,
          };
        }
      },

      // invalidatesTags: (_result, _error, _arg) => [
      //   { type: "GitHubFiles", id: "LIST" },
      // ],

      async onQueryStarted(arg, { queryFulfilled, dispatch, getState }) {
        const { config: storeConfig } = getState() as RootState;

        try {
          await queryFulfilled;
          // Invalidate all related tags
          dispatch(
            githubApi.util.invalidateTags([
              { type: "GitHubCommit", id: "LIST" },
              "GitHubComparison",
              "GitHubBranches",
              { type: "GitHubFiles", id: "LIST" },
              "GitHubCommitStatus",
            ]),
          );

          dispatch(
            upsertFileMetadata(
              publishedMetadata(
                arg.files,
                (getState() as RootState).gitMeta.files,
                `${arg.owner}/${arg.repo}/${arg.tree}`,
              ),
            ),
          );

          arg.files.map((file) => {
            // If this file was deleted, remove its cached content and tree entry
            if (file.delete) {
              try {
                // Remove getContent cache for this path (parser true)
                dispatch(
                  githubContentApi.util.updateQueryData(
                    "getGitHubContent",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: true,
                    },
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    () => undefined as any,
                  ),
                );
              } catch {}

              try {
                // Update getTrees cache to remove this file entry
                dispatch(
                  githubContentApi.util.updateQueryData(
                    "getGitHubTrees",
                    {
                      owner: (getState() as RootState).config.owner,
                      repo: (getState() as RootState).config.repoName,
                      tree_sha: (getState() as RootState).config.branch,
                      recursive: "1",
                      config: (getState() as RootState).config,
                    },
                    (draft: TreeCache) => {
                      if (!draft || !draft.files) return draft;
                      const newFiles = (draft.files || []).filter(
                        (t) => t.path !== file.path,
                      );
                      draft.files = newFiles;
                      draft.trees = pathToDir(
                        newFiles,
                        (getState() as RootState).config,
                      );
                      return draft;
                    },
                  ),
                );
              } catch {}

              try {
                // Also remove the file from its parent folder listing (getContent for folder)
                const parent = path.posix.dirname(file.path || "");
                if (parent) {
                  dispatch(
                    githubContentApi.util.updateQueryData(
                      "getGitHubContent",
                      {
                        owner: arg.owner,
                        repo: arg.repo,
                        ref: arg.tree,
                        path: parent,
                      },
                      ((draft: TGhContentDirectory) => {
                        if (!Array.isArray(draft)) return draft;
                        return draft.filter((f) => f.path !== file.path);
                      }) as never,
                    ),
                  );
                }
              } catch {}

              try {
                // Force refetch the parent folder and the file itself to ensure cache is cleared
                // @ts-ignore
                dispatch(
                  githubContentApi.endpoints.getGitHubContent.initiate(
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: true,
                    },
                    { forceRefetch: true },
                  ),
                );

                // @ts-ignore
                dispatch(
                  githubContentApi.endpoints.getGitHubContent.initiate(
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: false,
                    },
                    { forceRefetch: true },
                  ),
                );

                // Force refetch parent folder listing as well
                const parent = path.posix.dirname(file.path || "");
                if (parent) {
                  // @ts-ignore
                  dispatch(
                    githubContentApi.endpoints.getGitHubContent.initiate(
                      {
                        owner: arg.owner,
                        repo: arg.repo,
                        ref: arg.tree,
                        path: parent,
                      },
                      { forceRefetch: true },
                    ),
                  );
                }

                // Also force refetch getTrees to ensure tree listings are up-to-date
                // @ts-ignore
                dispatch(
                  githubContentApi.endpoints.getGitHubTrees.initiate(
                    {
                      owner: (getState() as RootState).config.owner,
                      repo: (getState() as RootState).config.repoName,
                      tree_sha: (getState() as RootState).config.branch,
                      recursive: "1",
                      config: (getState() as RootState).config,
                    },
                    { forceRefetch: true },
                  ),
                );
              } catch {
                // ignore
              }

              // continue to next file processing
              return;
            }
            // Handle config file only when content is provided
            if (isSiteConfigPath(file.path)) {
              if (file.content) {
                const config = JSON.parse(file.content);
                dispatch(updateConfig(config));
                dispatch(
                  githubContentApi.util.updateQueryData(
                    "getGitHubTrees",
                    {
                      owner: storeConfig.owner,
                      repo: storeConfig.repoName,
                      tree_sha: storeConfig.branch,
                      recursive: "1",
                      config: storeConfig,
                    },
                    (draft: TreeCache) => {
                      draft.trees = pathToDir(draft.files, {
                        ...storeConfig,
                        ...config,
                      });
                      return draft;
                    },
                  ),
                );
              }
            } else if (file.path.startsWith(storeConfig.content) && IS_DEMO) {
              const fm = file.content
                ? fmDetector(file.content, path.parse(file.path).ext)
                : undefined;
              const parsedContent =
                file.content && fm
                  ? parseContentJson(file.content, fm)
                  : undefined;

              // update tree
              dispatch(
                githubContentApi.util.updateQueryData(
                  "getGitHubTrees",
                  {
                    owner: storeConfig.owner,
                    repo: storeConfig.repoName,
                    tree_sha: storeConfig.branch,
                    recursive: "1",
                    config: storeConfig,
                  },
                  (draft: TreeCache) => {
                    const pathTrees = draft.files.filter(
                      (tree) => tree.path !== file.path,
                    );

                    if (file.content) {
                      const extension = path.extname(file.path);
                      pathTrees.push({
                        path: file.path,
                        type: extension ? "tree" : "blob",
                        sha: null,
                        mode: "100644",
                      });
                    }

                    return {
                      files: pathTrees,
                      trees: pathToDir(pathTrees, storeConfig),
                    };
                  },
                ),
              );

              // update as raw content only when provided
              if (file.content !== undefined) {
                dispatch(
                  githubContentApi.util.upsertQueryData(
                    "getGitHubContent",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: false,
                    },
                    {
                      data: file.content,
                      content: file.content,
                    },
                  ),
                );
              }

              // Only parse content for content files, not code files
              if (
                file.content &&
                file.path.startsWith(storeConfig.content) &&
                parsedContent
              ) {
                dispatch(
                  githubContentApi.util.upsertQueryData(
                    "getGitHubContent",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: true,
                    },
                    {
                      data: {
                        ...parsedContent.data,
                      },
                      content: parsedContent.content,
                      fmType: fm,
                    },
                  ),
                );
              }
            } else if (file.path.startsWith(storeConfig.content)) {
              const fm = file.content
                ? fmDetector(file.content, path.parse(file.path).ext)
                : undefined;
              const parsedContent =
                file.content && fm
                  ? parseContentJson(file.content, fm)
                  : undefined;

              let startWith = "---";
              if (file.content?.startsWith("+++")) {
                startWith = "+++";
              } else if (file.content?.startsWith("---toml")) {
                startWith = "---toml";
              }

              if (file.content !== undefined) {
                dispatch(
                  githubContentApi.util.upsertQueryData(
                    "getGitHubContent",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: false,
                    },
                    {
                      data: file.content,
                      content: file.content,
                      sha: gitBlobSha(file.content),
                    },
                  ),
                );
              }

              if (file.content && parsedContent) {
                dispatch(
                  githubContentApi.util.upsertQueryData(
                    "getGitHubContent",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: true,
                    },
                    {
                      data: {
                        ...parsedContent.data,
                      },
                      content: parsedContent.content,
                      fmType: fm,
                      startWith,
                      // The editor reads its conflict-guard base from here.
                      sha: gitBlobSha(file.content),
                    },
                  ),
                );
              }
            } else if (file.path.startsWith(storeConfig.public)) {
              // upload local image if is in demo mode
              if (IS_DEMO) {
                dispatch(
                  githubContentApi.util.upsertQueryData(
                    "getGitHubImage",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                    },
                    {
                      size: 0,
                      download_url: "",
                      // @ts-ignore
                      content: file.content,
                    },
                  ),
                );
              }

              dispatch(
                githubContentApi.util.updateQueryData(
                  "getGitHubTrees",
                  {
                    owner: storeConfig.owner,
                    repo: storeConfig.repoName,
                    tree_sha: storeConfig.branch,
                    recursive: "1",
                    config: storeConfig,
                  },
                  (draft: TreeCache) => {
                    const pathTrees = draft.files.filter(
                      (tree) => tree.path !== file.path,
                    );

                    if (file.content) {
                      const extension = path.extname(file.path);

                      pathTrees.push({
                        path: file.path,
                        type: !extension ? "tree" : "blob",
                        sha: null,
                        mode: "100644",
                      });
                    }

                    return {
                      files: pathTrees,
                      trees: pathToDir(pathTrees, storeConfig),
                    };
                  },
                ),
              );
            } else if (file.path.startsWith(schemaFolder()) && IS_DEMO) {
              if (file.content) {
                const fm = fmDetector(file.content, path.parse(file.path).ext);
                const parsedContent = parseContentJson(file.content, fm);
                dispatch(
                  githubContentApi.util.upsertQueryData(
                    "getGitHubContent",
                    {
                      owner: arg.owner,
                      repo: arg.repo,
                      ref: arg.tree,
                      path: file.path,
                      parser: true,
                    },
                    {
                      data: {
                        ...parsedContent.data,
                      },
                      content: null,
                      fmType: "json",
                      startWith: "---",
                    },
                  ),
                );
              }
            }
          });
        } catch (thrown) {
          const { error } = (thrown ?? {}) as { error?: { message?: string } };
          if (isCommitConflict(error)) return;
          toast.error(error?.message);
        }
      },
    }),

    // Reuses each blob sha, so binary content is never re-encoded.
    moveGitHubPath: build.mutation<
      TMoveResult,
      TMovePathArgs & { owner: string; repo: string; branch: string }
    >({
      async queryFn(
        { owner, repo, branch, from, to, message, copy },
        { getState, dispatch },
        _extraOptions,
        fetchWithBQ,
      ) {
        if (IS_DEMO) return { data: null };

        const { config: storeConfig } = getState() as RootState;
        const session = createCommitTokenSession(
          storeConfig.currentLoginUserToken,
          storeConfig.token,
        );
        const request = async <T>(
          endpoint: string,
          options: Record<string, unknown> = {},
        ): Promise<T> => {
          const result = await session.run((token) =>
            fetchWithBQ({
              endpoint,
              options: { owner, repo, ...options, ...(token && { token }) },
            }),
          );
          if (result.error) throw result.error;
          return result.data as T;
        };

        try {
          const trailer = await resolveAttributionTrailer({
            dispatch,
            session,
            fetchUser: (token) =>
              fetchWithBQ({ endpoint: "GET /user", options: { token } }),
            mapUser: githubAccount,
          });
          const identity = getGitAuthDetails("Github");

          for (let attempt = 0; ; attempt++) {
            const head = await request<TGhBranch>(
              `GET /repos/{owner}/{repo}/branches/{branch}?_nocache=${Date.now()}`,
              { branch },
            );
            const headSha = head.commit?.sha;
            if (!headSha) throw new Error("Failed to read the branch.");

            const tree = await request<{ tree: TTree[]; truncated?: boolean }>(
              "GET /repos/{owner}/{repo}/git/trees/{tree_sha}",
              { tree_sha: headSha, recursive: "1" },
            );
            if (tree.truncated) {
              throw new Error(
                "This repository is too large to move files safely from here.",
              );
            }

            const moves = planMove(tree.tree, { from, to });
            const newTree = await request<{ sha: string }>(
              "POST /repos/{owner}/{repo}/git/trees",
              {
                base_tree: head.commit?.commit?.tree?.sha ?? headSha,
                tree: moves.flatMap(({ entry, ...move }) => {
                  const { mode = "100644", type = "blob" } = entry;
                  const added = { path: move.to, mode, type, sha: entry.sha };
                  return copy
                    ? [added]
                    : [{ path: move.from, mode, type, sha: null }, added];
                }),
              },
            );
            const commit = await request<{ sha: string }>(
              "POST /repos/{owner}/{repo}/git/commits",
              {
                message: createGitCommitMessage(
                  `${message} by ${BRAND_NAME}`,
                  undefined,
                  trailer,
                ),
                author: identity,
                committer: identity,
                tree: newTree.sha,
                parents: [headSha],
              },
            );

            try {
              await request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
                ref: `heads/${branch}`,
                sha: commit.sha,
              });
              return { data: { sha: commit.sha, count: moves.length } };
            } catch (error) {
              // 422: the branch moved, so retry on the new head.
              if (errStatus(error) !== 422 || attempt >= MAX_REF_UPDATE_RETRIES)
                throw error;
            }
          }
        } catch (error) {
          return {
            error: {
              status: errStatus(error) ?? 500,
              message: errMessage(error) ?? "Failed to move files.",
            },
          };
        }
      },
      invalidatesTags: (_result, error) =>
        error
          ? []
          : [
              { type: "GitHubCommit", id: "LIST" },
              "GitHubComparison",
              "GitHubBranches",
              { type: "GitHubFiles", id: "LIST" },
              "GitHubCommitStatus",
            ],
    }),

    /**
     * Reset a GitHub branch to a specific commit
     * This moves the branch pointer to the target commit, effectively undoing all commits after it
     */
    revertToGitHubCommit: build.mutation<
      { sha: string; message: string },
      {
        owner: string;
        repo: string;
        sha: string;
        branch: string;
        token: string;
      }
    >({
      async queryFn(
        { owner, repo, sha, branch, token },
        _api,
        _extraOptions,
        fetchWithBQ,
      ) {
        try {
          logger.debug(
            `[GitHub Revert RTK] Starting reset operation for ${branch}`,
          );

          // Verify the commit exists
          const commitCheck = await fetchWithBQ({
            endpoint: "GET /repos/{owner}/{repo}/commits/{ref}",
            options: { owner, repo, ref: sha, token },
          });

          if (commitCheck.error) {
            return { error: commitCheck.error };
          }

          const targetRef = commitCheck.data as TGhCommitRef;
          const targetCommit = targetRef.sha;
          const commitMessage = targetRef.commit?.message ?? "";

          if (!targetCommit) {
            return {
              error: { status: 502, message: "Commit response had no sha" },
            };
          }

          // Get current branch ref
          const branchCheck = await fetchWithBQ({
            endpoint: "GET /repos/{owner}/{repo}/git/refs/{ref}",
            options: { owner, repo, ref: `heads/${branch}`, token },
          });

          if (branchCheck.error) {
            return { error: branchCheck.error };
          }

          const currentSha = (branchCheck.data as TGhGitRef).object?.sha;

          if (currentSha === targetCommit) {
            return {
              data: { sha: targetCommit, message: commitMessage },
            };
          }

          // Update the branch reference
          const updateResponse = await fetchWithBQ({
            endpoint: "PATCH /repos/{owner}/{repo}/git/refs/{ref}",
            options: {
              owner,
              repo,
              ref: `heads/${branch}`,
              sha: targetCommit,
              force: true,
              token,
            },
          });

          if (updateResponse.error) {
            return { error: updateResponse.error };
          }

          return {
            data: { sha: targetCommit, message: commitMessage },
          };
        } catch (error) {
          return {
            error: {
              status: errStatus(error) ?? 500,
              message: errMessage(error) ?? "Failed to revert commit",
            },
          };
        }
      },

      invalidatesTags: [{ type: "GitHubCommit", id: "LIST" }, "GitHubBranches"],
      async onQueryStarted(arg, { dispatch, queryFulfilled }) {
        try {
          await queryFulfilled;
          // Force refetch commit queries after successful revert
          dispatch(
            githubCommitApi.util.invalidateTags([
              { type: "GitHubCommit", id: "LIST" },
              "GitHubBranches",
            ]),
          );
        } catch {
          // Error handled by component
        }
      },
    }),

    /**
     * Revert a single GitHub commit (creates a new commit that undoes the changes)
     * This preserves history unlike reset - it creates a new commit with opposite changes
     */
    revertGitHubCommit: build.mutation<
      { sha: string; message: string },
      {
        owner: string;
        repo: string;
        sha: string;
        branch: string;
        token: string;
      }
    >({
      async queryFn(
        { owner, repo, sha, branch, token },
        { dispatch, getState },
        _extraOptions,
        fetchWithBQ,
      ) {
        try {
          logger.debug(
            `[GitHub Revert Single RTK] Starting revert operation for commit ${sha}`,
          );

          // Verify the commit exists
          const commitCheck = await fetchWithBQ({
            endpoint: "GET /repos/{owner}/{repo}/commits/{ref}",
            options: { owner, repo, ref: sha, token },
          });

          if (commitCheck.error) {
            return { error: commitCheck.error };
          }

          const commit = commitCheck.data as TGhCommitRef;
          const commitMessage = commit.commit?.message;

          // Get current branch to find the parent and base tree
          const branchCheck = await fetchWithBQ({
            endpoint: "GET /repos/{owner}/{repo}/branches/{branch}",
            options: { owner, repo, branch, token },
          });

          if (branchCheck.error) {
            return { error: branchCheck.error };
          }

          const currentBranch = branchCheck.data as TGhBranch;
          const currentSha = currentBranch.commit?.sha;

          // Get the commit's parent
          const parentSha = commit.parents?.[0]?.sha;
          if (!parentSha) {
            return {
              error: {
                status: 400,
                message: "Cannot revert first commit",
              },
            };
          }

          // Get parent tree to reset to
          const parentCommit = await fetchWithBQ({
            endpoint: "GET /repos/{owner}/{repo}/git/commits/{commit_sha}",
            options: { owner, repo, commit_sha: parentSha, token },
          });

          if (parentCommit.error) {
            return { error: parentCommit.error };
          }

          const parentTree = (parentCommit.data as TGhGitCommit).tree?.sha;

          // Create revert commit
          const { config: storeConfig } = getState() as RootState;
          const trailer = await resolveAttributionTrailer({
            dispatch,
            session: createCommitTokenSession(
              storeConfig.currentLoginUserToken,
              storeConfig.token,
            ),
            fetchUser: (userToken) =>
              fetchWithBQ({
                endpoint: "GET /user",
                options: { token: userToken },
              }),
            mapUser: githubAccount,
          });
          const revertCommitMessage = `Revert "${commitMessage?.split("\n")[0] || "commit"}"`;
          const auth_details = getGitAuthDetails("Github");

          const revertCommitResponse = await fetchWithBQ({
            endpoint: "POST /repos/{owner}/{repo}/git/commits",
            options: {
              owner,
              repo,
              message: createGitCommitMessage(
                revertCommitMessage,
                undefined,
                trailer,
              ),
              author: auth_details,
              committer: auth_details,
              tree: parentTree,
              parents: [currentSha],
              token,
            },
          });

          if (revertCommitResponse.error) {
            return { error: revertCommitResponse.error };
          }

          const revertCommit = revertCommitResponse.data as TGhGitCommit;

          if (!revertCommit.sha) {
            return {
              error: { status: 502, message: "Revert commit had no sha" },
            };
          }

          // Update branch to point to new revert commit
          const updateResponse = await fetchWithBQ({
            endpoint: "PATCH /repos/{owner}/{repo}/git/refs/{ref}",
            options: {
              owner,
              repo,
              ref: `heads/${branch}`,
              sha: revertCommit.sha,
              token,
            },
          });

          if (updateResponse.error) {
            return { error: updateResponse.error };
          }

          return {
            data: {
              sha: revertCommit.sha,
              message: revertCommitMessage,
            },
          };
        } catch (error) {
          return {
            error: {
              status: errStatus(error) ?? 500,
              message: errMessage(error) ?? "Failed to revert commit",
            },
          };
        }
      },

      invalidatesTags: [{ type: "GitHubCommit", id: "LIST" }, "GitHubBranches"],
      async onQueryStarted(arg, { dispatch, queryFulfilled }) {
        try {
          await queryFulfilled;
          dispatch(
            githubCommitApi.util.invalidateTags([
              { type: "GitHubCommit", id: "LIST" },
              "GitHubBranches",
            ]),
          );
        } catch {
          // Error handled by component
        }
      },
    }),
  }),
});

export const {
  useGetGitHubCommitsQuery,
  useGetGitHubCommitStatusQuery,
  useUpdateGitHubFilesMutation,
  useMoveGitHubPathMutation,
  useRevertToGitHubCommitMutation,
  useRevertGitHubCommitMutation,
} = githubCommitApi;
