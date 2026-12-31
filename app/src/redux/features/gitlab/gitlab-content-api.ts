import { MdxSnippet } from "@/editor/utils/plate-types";
import { snippetFolder } from "@/lib/config-dir";
import { GITLAB_API_VERSION } from "@/lib/constant";
import { logger } from "@/lib/logger";
import { checkMedia } from "@/lib/utils/check-media-file";
import { parseContentJson } from "@/lib/utils/content-serializer";
import { fmDetector } from "@/lib/utils/frontmatter-detector";
import { pathToDir, treeConfigKey } from "@/lib/utils/path-to-dir";
import { RootState, store } from "@/redux/store";
import { TConfig, TFiles, TTree } from "@/types";
import path from "path";
import { upsertFileMetadata } from "../config/meta-slice";
import { updateConfig } from "../config/slice";
import { loadFileDates, TDatedFile } from "../git/file-dates";
import {
  encodeProjectPath,
  GITLAB_GRAPHQL,
  gitlabApi,
  type TGitLabQueryArgs,
  type TGitLabQueryError,
} from "./gitlab-api";
import { listGitLabTree } from "./gitlab-tree";
import {
  TGitLabBranch,
  TGitLabCommit,
  TGitLabFile,
  TGitLabProject,
  TGitLabProjectParams,
  TGitLabTreeItem,
  TGitLabTreeParams,
  TGitLabUser,
} from "./gitlab-type";

/**
 * GitLab Content API
 *
 * Provides endpoints for reading GitLab repository content:
 * - Repository tree
 * - File contents
 * - Branches
 * - User info
 * - Snippets
 */

// ============================================================================
// Helper Functions
// ============================================================================

import { Framework } from "@/lib/utils/framework-detector";
import { parseSnippetFile } from "@/lib/utils/git-utils";

const MAX_TREE_PAGES = 50;
// GitLab refuses a query that asks about more than about 15 files.
const FILES_PER_DATE_REQUEST = 10;

type TFileDatesResponse = {
  data?: {
    project?: {
      repository?: Record<
        string,
        { lastCommit?: { committedDate?: string } | null } | null
      > | null;
    } | null;
  };
};

const fileDatesQuery = (paths: string[]) => `
  query ($project: ID!, $ref: String!) {
    project(fullPath: $project) {
      repository {
        ${paths
          .map(
            (file, index) =>
              `f${index}: tree(ref: $ref, path: ${JSON.stringify(file)}) { lastCommit { committedDate } }`,
          )
          .join("\n")}
      }
    }
  }`;

/**
 * Convert GitLab tree items to the TTree format used by the app
 */
function convertGitLabTreeToTTree(items: TGitLabTreeItem[]): TTree[] {
  return items.map((item) => ({
    path: item.path,
    sha: item.id,
    type: item.type === "tree" ? ("tree" as const) : ("blob" as const),
    mode: (item.mode === "040000" ? "040000" : "100644") as
      "100644" | "100755" | "040000" | "160000" | "120000",
    size: item.size,
  }));
}

// ============================================================================
// API Endpoints
// ============================================================================

async function loadGitLabSnippets(
  response: TGitLabTreeItem[] | { message?: string },
  id: string | number,
  ref: string | undefined,
  fetchWithBQ?: (
    args: TGitLabQueryArgs,
  ) =>
    | PromiseLike<{ data?: unknown; error?: unknown }>
    | { data?: unknown; error?: unknown },
): Promise<MdxSnippet[]> {
  if (!Array.isArray(response)) {
    store.dispatch(updateConfig({ snippets: [] }));
    return [];
  }

  const dispatch = store.dispatch;
  const snippetFiles = response.filter((item) => item.type === "blob");

  const snippetResults = await Promise.all<MdxSnippet | null>(
    snippetFiles.map(async (file) => {
      try {
        let decoded = "";
        if (fetchWithBQ) {
          const res = await fetchWithBQ({
            endpoint: `/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file.path)}/raw`,
            params: ref ? { ref } : undefined,
          });
          if (res.error) return null;
          decoded =
            typeof res.data === "string" ? res.data : JSON.stringify(res.data);
        } else {
          const { config } = store.getState();
          const rawUrl = `https://gitlab.com/api/${GITLAB_API_VERSION}/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file.path)}/raw`;
          const fetchUrl = ref
            ? `${rawUrl}?ref=${encodeURIComponent(ref)}`
            : rawUrl;
          const token = config.currentLoginUserToken || config.token;
          const headers: Record<string, string> = {};
          if (token) {
            headers.Authorization = `Bearer ${token}`;
          }
          const fetchResponse = await fetch(fetchUrl, { headers });
          if (!fetchResponse.ok) return null;
          decoded = await fetchResponse.text();
        }

        return parseSnippetFile(decoded, file.path);
      } catch (error) {
        logger.warn("Failed to load snippet", error, {
          filePath: file.path,
        });
        return null;
      }
    }),
  );

  const snippets = snippetResults.filter(
    (snippet): snippet is MdxSnippet => snippet !== null,
  );

  dispatch(updateConfig({ snippets }));

  return snippets;
}

export const gitlabContentApi = gitlabApi.injectEndpoints({
  endpoints: (builder) => ({
    /**
     * Get current authenticated GitLab user
     */
    getGitLabUser: builder.query<TGitLabUser, { token?: string }>({
      query: ({ token }) => ({
        endpoint: "/user",
        token,
      }),
      providesTags: ["GitLabUser"],
    }),

    /**
     * Get a single GitLab project (repository)
     */
    getGitLabProject: builder.query<TGitLabProject, TGitLabProjectParams>({
      query: ({ id }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}`,
      }),
      providesTags: ["GitLabRepos"],
    }),

    /**
     * List user's GitLab projects
     */
    getGitLabUserProjects: builder.query<
      TGitLabProject[],
      { membership?: boolean; per_page?: number; page?: number }
    >({
      query: ({ membership = true, per_page = 100, page = 1 }) => ({
        endpoint: "/projects",
        params: {
          membership,
          per_page,
          page,
          order_by: "last_activity_at",
          sort: "desc",
        },
      }),
      providesTags: ["GitLabRepos"],
    }),

    /**
     * Get GitLab repository tree (file listing)
     */
    getGitLabTrees: builder.query<
      {
        trees: TFiles[];
        files: TTree[];
      },
      TGitLabTreeParams & { config: TConfig }
    >({
      queryFn: async (arg, _api, _extraOptions, baseQuery) => {
        let items: TGitLabTreeItem[];
        try {
          const listing = await listGitLabTree(baseQuery, {
            id: arg.id,
            path: arg.path,
            ref: arg.ref,
            recursive: arg.recursive,
            maxPages: MAX_TREE_PAGES,
          });
          items = listing.items;
          if (listing.truncated) {
            logger.warn("Repository tree is too large to list completely.");
          }
        } catch (error) {
          return { error: error as TGitLabQueryError };
        }

        const trees = convertGitLabTreeToTTree(items);
        return {
          data: {
            trees: pathToDir(trees, arg.config),
            files: trees,
          },
        };
      },
      serializeQueryArgs: ({ queryArgs }) => {
        const { id, path, ref, recursive, config } = queryArgs;
        return { id, path, ref, recursive, ...treeConfigKey(config) };
      },
      providesTags: [{ type: "GitLabFiles", id: "LIST" }],
    }),

    getGitLabFileDates: builder.query<
      null,
      {
        id: string | number;
        project: string;
        ref: string;
        files: TDatedFile[];
        withCreated: boolean;
      }
    >({
      async queryFn(
        { id, project, ref, files, withCreated },
        api,
        _extraOptions,
        fetchWithBQ,
      ) {
        const updates = await loadFileDates(files, {
          metadata: (api.getState() as RootState).gitMeta.files,
          prefix: `${project}/${ref}`,
          filesPerBatch: FILES_PER_DATE_REQUEST,
          // The batch only knows the last commit, not the first.
          loadBatch: withCreated
            ? undefined
            : async (paths) => {
                const { data } = await fetchWithBQ({
                  endpoint: GITLAB_GRAPHQL,
                  method: "POST",
                  body: {
                    query: fileDatesQuery(paths),
                    variables: { project, ref },
                  },
                });
                const found =
                  (data as TFileDatesResponse)?.data?.project?.repository ?? {};
                return Object.fromEntries(
                  paths.flatMap((file, index) => {
                    const commitDate =
                      found[`f${index}`]?.lastCommit?.committedDate;
                    return commitDate ? [[file, { commitDate }]] : [];
                  }),
                );
              },
          loadOne: async (filePath) => {
            const { data } = await fetchWithBQ({
              endpoint: `/projects/${encodeProjectPath(String(id))}/repository/commits`,
              params: { ref_name: ref, path: filePath, per_page: 100 },
            });
            const commits = (data as TGitLabCommit[] | undefined) ?? [];
            if (commits.length === 0) return undefined;
            return {
              commitDate: commits[0].committed_date,
              createdDate: commits[commits.length - 1].committed_date,
            };
          },
        });
        api.dispatch(upsertFileMetadata(updates));
        return { data: null };
      },
    }),

    /**
     * Get GitLab file content
     */
    getGitLabContent: builder.query<
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      any,
      {
        id: string | number;
        file_path: string;
        ref?: string;
        parser?: boolean;
      }
    >({
      query: ({ id, file_path, ref }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file_path)}`,
        params: { ref },
      }),
      providesTags: (_result, _error, arg) => [
        {
          type: "GitLabContent",
          id: `${arg.id}/${arg.ref}/${arg.file_path}/${String(arg.parser)}`,
        },
      ],
      transformResponse(
        response: TGitLabFile | TGitLabTreeItem[],
        _meta,
        arg: {
          id: string | number;
          file_path: string;
          ref?: string;
          parser?: boolean;
        },
      ): Record<string, unknown> {
        // If it's a directory listing, convert to Record
        if (Array.isArray(response)) {
          return { items: response } as Record<string, unknown>;
        }

        const fileData = response as TGitLabFile;

        // Handle media files - return raw base64
        const isMedia = checkMedia(arg.file_path || "");
        if (isMedia) {
          return { data: fileData.content, sha: fileData.blob_id };
        }

        // Decode base64 content
        const decodedContent = Buffer.from(fileData.content, "base64").toString(
          "utf-8",
        );

        if (arg.parser) {
          const fm = fmDetector(decodedContent, path.parse(arg.file_path).ext);
          const parsedContent = parseContentJson(decodedContent, fm);

          let startWith = "---";
          if (decodedContent.startsWith("+++")) {
            startWith = "+++";
          } else if (decodedContent.startsWith("---toml")) {
            startWith = "---toml";
          }

          return {
            ...parsedContent,
            fmType: fm,
            startWith,
            sha: fileData.blob_id,
          };
        }

        return { data: decodedContent, sha: fileData.blob_id };
      },
    }),

    /**
     * Get GitLab raw file content
     */
    getGitLabRawContent: builder.query<
      string,
      {
        id: string | number;
        file_path: string;
        ref?: string;
      }
    >({
      query: ({ id, file_path, ref }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file_path)}/raw`,
        params: { ref },
      }),
    }),

    /**
     * Get GitLab image/file for display
     */
    getGitLabImage: builder.query<
      { download_url: string; size: number; content?: string; sha?: string },
      {
        id: string | number;
        file_path: string;
        ref?: string;
      }
    >({
      query: ({ id, file_path, ref }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file_path)}`,
        params: { ref },
      }),
      transformResponse(response: TGitLabFile) {
        return {
          download_url: "",
          size: response.size,
          content: response.content,
          sha: response.blob_id,
        };
      },
    }),

    /**
     * Get GitLab file metadata (HEAD request)
     */
    getGitLabFileMetadata: builder.query<
      number | null,
      {
        id: string | number;
        file_path: string;
        ref?: string;
      }
    >({
      query: ({ id, file_path, ref }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file_path)}`,
        method: "HEAD",
        params: { ref },
      }),
      transformResponse: (_, meta) => {
        const headers = meta?.headers;
        const sizeHeader = headers?.["x-gitlab-size"];
        if (sizeHeader) {
          return parseInt(sizeHeader, 10);
        }
        return null;
      },
    }),

    /**
     * Get GitLab snippets (from the config folder's snippet/)
     */
    getGitLabSnippets: builder.query<
      MdxSnippet[],
      {
        id: string | number;
        ref?: string;
      }
    >({
      async queryFn({ id, ref }, _api, _extraOptions, fetchWithBQ) {
        const result = await fetchWithBQ({
          endpoint: `/projects/${encodeProjectPath(String(id))}/repository/tree`,
          params: {
            path: snippetFolder(),
            ref,
            per_page: 100,
          },
        });

        if (result.error) {
          // A repo without a snippet folder simply has no snippets.
          if (result.error.status !== 404) return { error: result.error };
          store.dispatch(updateConfig({ snippets: [] }));
          return { data: [] };
        }

        return {
          data: await loadGitLabSnippets(
            result.data as TGitLabTreeItem[] | { message?: string },
            id,
            ref,
            fetchWithBQ,
          ),
        };
      },
      providesTags: (_result, _error, arg) => [
        {
          type: "GitLabContent",
          id: `${arg.id}/${arg.ref}/${snippetFolder()}`,
        },
      ],
    }),

    /**
     * Get GitLab site config (from <config dir>/config.json)
     */
    getGitLabSiteConfig: builder.query<
      Record<string, unknown>,
      {
        id: string | number;
        file_path: string;
        ref?: string;
        framework?: Framework;
      }
    >({
      query: ({ id, file_path, ref }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}/repository/files/${encodeURIComponent(file_path)}`,
        params: { ref },
      }),
      async onQueryStarted(_arg, { dispatch, queryFulfilled }) {
        try {
          const { data } = await queryFulfilled;

          if (!Array.isArray(data)) {
            dispatch(updateConfig(data as Partial<TConfig>));
          }
        } catch {
          dispatch(
            updateConfig({
              arrangement: [],
              content: "",
              media: "",
              public: "",
              configs: [],
            }),
          );
        }
      },
      transformResponse(response: TGitLabFile) {
        if (response && response.content) {
          const decodedContent = Buffer.from(
            response.content,
            "base64",
          ).toString("utf-8");
          return JSON.parse(decodedContent);
        }
        return response;
      },
    }),

    /**
     * Create a new branch in GitLab
     */
    createGitLabBranch: builder.mutation<
      TGitLabBranch,
      {
        id: string | number;
        branch: string;
        ref: string;
      }
    >({
      query: ({ id, branch, ref }) => ({
        endpoint: `/projects/${encodeProjectPath(String(id))}/repository/branches`,
        method: "POST",
        body: {
          branch,
          ref,
        },
      }),
      invalidatesTags: ["GitLabBranches"],
    }),
  }),
});

export const {
  useGetGitLabUserQuery,
  useGetGitLabProjectQuery,
  useGetGitLabUserProjectsQuery,
  useGetGitLabTreesQuery,
  useGetGitLabContentQuery,
  useGetGitLabFileDatesQuery,
  useLazyGetGitLabContentQuery,
  useGetGitLabRawContentQuery,
  useGetGitLabImageQuery,
  useGetGitLabSnippetsQuery,
  useGetGitLabSiteConfigQuery,
  useCreateGitLabBranchMutation,
} = gitlabContentApi;
