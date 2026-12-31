import { MdxSnippet } from "@/editor/utils/plate-types";
import { snippetFolder } from "@/lib/config-dir";
import { GITHUB_API_VERSION, IS_DEMO } from "@/lib/constant";
import { logger } from "@/lib/logger";
import { checkMedia } from "@/lib/utils/check-media-file";
import { parseContentJson } from "@/lib/utils/content-serializer";
import { Framework } from "@/lib/utils/framework-detector";
import { fmDetector } from "@/lib/utils/frontmatter-detector";
import { parseSnippetFile } from "@/lib/utils/git-utils";
import { pathToDir, treeConfigKey } from "@/lib/utils/path-to-dir";
import { RootState, store } from "@/redux/store";
import { TConfig, TFiles, TTree } from "@/types";
import path from "path";
import { upsertFileMetadata } from "../config/meta-slice";
import { updateConfig } from "../config/slice";
import { loadFileDates, TDatedFile, TFileDates } from "../git/file-dates";
import { githubApi } from "./github-api";
import {
  TGitHubContentEntry,
  TGitHubOption,
  TGitHubPromise,
} from "./github-type";

const FILES_PER_DATE_REQUEST = 25;

type TFileDatesResponse = {
  data?: {
    repository?: {
      object?: Record<string, { nodes: { authoredDate: string }[] }> | null;
    } | null;
  };
};

const fileDatesQuery = (paths: string[]) => `
  query ($owner: String!, $repo: String!, $ref: String!) {
    repository(owner: $owner, name: $repo) {
      object(expression: $ref) {
        ... on Commit {
          ${paths
            .map(
              (file, index) =>
                `f${index}: history(first: 100, path: ${JSON.stringify(file)}) { nodes { authoredDate } }`,
            )
            .join("\n")}
        }
      }
    }
  }`;

const datesOf = (
  newestFirst: (string | undefined)[],
): TFileDates | undefined =>
  newestFirst.length > 0
    ? { commitDate: newestFirst[0], createdDate: newestFirst.at(-1) }
    : undefined;

const readFileDates = (
  response: TFileDatesResponse | undefined,
  paths: string[],
) => {
  const histories = response?.data?.repository?.object ?? {};
  const dates: Record<string, TFileDates> = {};
  paths.forEach((file, index) => {
    const commits = histories[`f${index}`]?.nodes ?? [];
    const found = datesOf(commits.map((commit) => commit.authoredDate));
    if (found) dates[file] = found;
  });
  return dates;
};

/** Demo mode serves pre-parsed content that carries `fmType`. */
const demoFmType = (value: unknown): string | undefined =>
  (value as { fmType?: string })?.fmType;

async function loadGitHubSnippets(
  entries: TGitHubContentEntry | TGitHubContentEntry[],
  ref: string | undefined,
): Promise<MdxSnippet[]> {
  if (!Array.isArray(entries)) {
    store.dispatch(updateConfig({ snippets: [] }));
    return [];
  }

  const { config } = store.getState();
  const authHeaders: Record<string, string> = {
    accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
  if (config.currentLoginUserToken) {
    authHeaders.Authorization = `Bearer ${config.currentLoginUserToken}`;
  }

  const snippetFiles = entries.filter((file) => file.type === "file");

  const snippetResults = await Promise.all<MdxSnippet | null>(
    snippetFiles.map(async (file) => {
      try {
        const hasToken = Boolean(config.currentLoginUserToken);
        const baseUrl = hasToken ? file.url : file.download_url;

        if (!baseUrl) {
          return null;
        }

        let requestUrl = baseUrl;

        if (hasToken) {
          try {
            const url = new URL(baseUrl);
            const refValue = ref ?? config.branch;
            if (refValue && !url.searchParams.has("ref")) {
              url.searchParams.set("ref", refValue);
            }
            requestUrl = url.toString();
          } catch {
            const refValue = ref ?? config.branch;
            if (refValue) {
              const separator = baseUrl.includes("?") ? "&" : "?";
              requestUrl = `${baseUrl}${separator}ref=${encodeURIComponent(refValue)}`;
            }
          }
        }

        const response = await fetch(requestUrl, {
          headers: hasToken ? authHeaders : { accept: authHeaders.accept },
        });

        if (!response.ok) {
          logger.warn("Failed to fetch snippet", undefined, {
            filePath: file.path,
            status: response.status,
          });
          return null;
        }

        const decoded = await response.text();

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

  store.dispatch(updateConfig({ snippets }));

  return snippets;
}

const readBlob = async (
  { owner, repo }: { owner: string; repo: string },
  file_sha: string,
): Promise<string> => {
  const blob = await store
    .dispatch(
      githubContentApi.endpoints.getGitHubBlob.initiate(
        { owner, repo, file_sha },
        { subscribe: false },
      ),
    )
    .unwrap();
  return blob.content;
};

export const githubContentApi = githubApi.injectEndpoints({
  overrideExisting: true,
  endpoints: (builder) => ({
    getGitHubInstallations: builder.query<
      TGitHubPromise<"GET /user/installations">,
      TGitHubOption<"GET /user/installations">
    >({
      query: (options) => {
        const { config } = store.getState();
        return {
          endpoint: "GET /user/installations",
          options: {
            token: config.currentLoginUserToken,
            ...options,
          },
        };
      },
      providesTags: ["GitHubInstallations"],
    }),

    getGitHubInstallation: builder.query<
      TGitHubPromise<"GET /app/installations/{installation_id}">,
      TGitHubOption<"GET /app/installations/{installation_id}">
    >({
      query: (options) => ({
        endpoint: "GET /app/installations/{installation_id}",
        options: { ...options },
      }),
      providesTags: ["GitHubInstallations"],
    }),

    getGitHubReposByInstallationId: builder.query<
      TGitHubPromise<"GET /user/installations/{installation_id}/repositories">,
      TGitHubOption<"GET /user/installations/{installation_id}/repositories">
    >({
      query: (options) => ({
        endpoint: "GET /user/installations/{installation_id}/repositories",
        options: { ...options },
      }),
      keepUnusedDataFor: 300,
      providesTags: ["GitHubInstallations"],
    }),

    createNewGitHubBranchRef: builder.mutation<
      TGitHubPromise<"POST /repos/{owner}/{repo}/git/refs">,
      TGitHubOption<"POST /repos/{owner}/{repo}/git/refs">
    >({
      query: (options) => ({
        endpoint: "POST /repos/{owner}/{repo}/git/refs",
        options: { ...options },
      }),
      invalidatesTags: ["GitHubBranches"],
    }),

    getGitHubUserName: builder.query<
      TGitHubPromise<"GET /user">,
      TGitHubOption<"GET /user">
    >({
      query: (options) => ({
        endpoint: "GET /user",
        options: { ...options },
      }),
      providesTags: ["GitHubUser"],
    }),

    addGitHubRepo: builder.mutation<
      TGitHubPromise<"POST /user/repos">,
      TGitHubOption<"POST /user/repos">
    >({
      query: (options) => ({
        endpoint: "POST /user/repos",
        options: { ...options },
      }),
    }),

    getGitHubTrees: builder.query<
      {
        trees: TFiles[];
        files: TTree[];
      },
      TGitHubOption<"GET /repos/{owner}/{repo}/git/trees/{tree_sha}"> & {
        raw?: boolean;
        config: TConfig;
      }
    >({
      query: ({ owner, repo, tree_sha, recursive }) => ({
        endpoint: "GET /repos/{owner}/{repo}/git/trees/{tree_sha}",
        options: { owner, repo, tree_sha, recursive },
      }),
      serializeQueryArgs: ({ queryArgs }) => {
        const { owner, repo, tree_sha, recursive, config } = queryArgs;
        return { owner, repo, tree_sha, recursive, ...treeConfigKey(config) };
      },
      providesTags: [{ type: "GitHubFiles", id: "LIST" }],
      // @ts-ignore
      async transformResponse(
        baseQueryReturnValue:
          | TFiles[]
          | TGitHubPromise<"GET /repos/{owner}/{repo}/git/trees/{tree_sha}">,
        _meta,
        arg,
      ) {
        const response =
          baseQueryReturnValue as TGitHubPromise<"GET /repos/{owner}/{repo}/git/trees/{tree_sha}">;

        if (response.truncated) {
          logger.warn("GitHub shortened the file tree; some files are missing");
        }

        return {
          trees: pathToDir(response.tree as unknown as TTree[], arg.config),
          files: response.tree,
        };
      },
    }),

    getGitHubBlob: builder.query<
      TGitHubPromise<"GET /repos/{owner}/{repo}/git/blobs/{file_sha}">,
      TGitHubOption<"GET /repos/{owner}/{repo}/git/blobs/{file_sha}">
    >({
      query: (options) => ({
        endpoint: "GET /repos/{owner}/{repo}/git/blobs/{file_sha}",
        options: { ...options },
      }),
    }),

    getGitHubFileDates: builder.query<
      null,
      { owner: string; repo: string; ref: string; files: TDatedFile[] }
    >({
      async queryFn({ files, ...repository }, api, _extraOptions, fetchWithBQ) {
        const { owner, repo, ref } = repository;
        const updates = await loadFileDates(files, {
          metadata: (api.getState() as RootState).gitMeta.files,
          prefix: `${owner}/${repo}/${ref}`,
          filesPerBatch: FILES_PER_DATE_REQUEST,
          loadBatch: async (paths) => {
            const { data } = await fetchWithBQ({
              endpoint: "POST /graphql",
              options: { query: fileDatesQuery(paths), variables: repository },
            });
            return readFileDates(data as TFileDatesResponse, paths);
          },
          loadOne: async (path) => {
            const { data } = await fetchWithBQ({
              endpoint: "GET /repos/{owner}/{repo}/commits",
              options: { owner, repo, sha: ref, path, per_page: 100 },
            });
            const commits =
              (data as TGitHubPromise<"GET /repos/{owner}/{repo}/commits">) ??
              [];
            return datesOf(commits.map((item) => item.commit.author?.date));
          },
        });
        api.dispatch(upsertFileMetadata(updates));
        return { data: null };
      },
    }),

    getGitHubContent: builder.query<
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      any,
      TGitHubOption<"GET /repos/{owner}/{repo}/contents/{path}"> & {
        config?: TConfig;
      }
    >({
      query: ({ owner, repo, path, ref }) => ({
        endpoint: "GET /repos/{owner}/{repo}/contents/{path}",
        options: { owner, repo, path, ref },
      }),
      providesTags: (_result, _error, arg) => [
        {
          type: "GitHubContent",
          id: `${arg.owner}/${arg.repo}/${arg.ref}/${arg.path}/${String(arg.parser)}`,
        },
        { type: "GitHubContent" }, // Add general tag for easier invalidation
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async transformResponse(baseQueryReturnValue: any, _meta: any, arg: any) {
        if (Array.isArray(baseQueryReturnValue)) {
          return {
            trees: pathToDir(
              baseQueryReturnValue as TTree[],
              arg.config || store.getState().config,
            ),
            files: baseQueryReturnValue,
          };
        } else if (
          typeof baseQueryReturnValue === "object" &&
          baseQueryReturnValue.type === "file" &&
          "content" in baseQueryReturnValue
        ) {
          const { parser } = arg;

          // If this is a media file (image/video/audio) we should not attempt
          // to decode it as UTF-8 or parse frontmatter. Return raw base64 so
          // consumers that expect media can handle it safely.
          const isMedia = checkMedia(arg.path || "");
          if (isMedia) {
            return {
              data: baseQueryReturnValue.content,
              sha: baseQueryReturnValue.sha,
            };
          }

          // GitHub leaves the content out of this response above 1 MB.
          const encoded =
            baseQueryReturnValue.encoding === "none"
              ? await readBlob(arg, baseQueryReturnValue.sha)
              : baseQueryReturnValue.content || "";
          const decodedContent = Buffer.from(encoded, "base64").toString(
            "utf-8",
          );

          if (parser) {
            const fm = fmDetector(decodedContent, path.parse(arg.path).ext);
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
              sha: baseQueryReturnValue.sha,
            };
          }

          return {
            data: decodedContent,
            sha: baseQueryReturnValue.sha,
          };
        } else if (IS_DEMO && demoFmType(baseQueryReturnValue)) {
          return baseQueryReturnValue;
        } else if (
          IS_DEMO &&
          baseQueryReturnValue.type !== "file" &&
          baseQueryReturnValue.content
        ) {
          return {
            data: baseQueryReturnValue.content,
          };
        }

        const decodedContent = Buffer.from(
          baseQueryReturnValue.content ?? "",
          "base64",
        ).toString("utf-8");

        return {
          data: decodedContent,
          sha: baseQueryReturnValue.sha,
        };
      },
    }),

    getGitHubSnippets: builder.query<
      MdxSnippet[],
      Omit<TGitHubOption<"GET /repos/{owner}/{repo}/contents/{path}">, "path">
    >({
      async queryFn(arg, _api, _extraOptions, fetchWithBQ) {
        const { owner, repo, ref, ...rest } = arg;
        const result = await fetchWithBQ({
          endpoint: "GET /repos/{owner}/{repo}/contents/{path}",
          options: { owner, repo, path: snippetFolder(), ref, ...rest },
        });

        if (result.error) {
          // A repo without a snippet folder simply has no snippets.
          if (result.error.status !== 404) return { error: result.error };
          store.dispatch(updateConfig({ snippets: [] }));
          return { data: [] };
        }

        return {
          data: await loadGitHubSnippets(
            result.data as TGitHubContentEntry | TGitHubContentEntry[],
            arg.ref,
          ),
        };
      },
      providesTags: (_result, _error, arg) => [
        {
          type: "GitHubContent",
          id: `${arg.owner}/${arg.repo}/${arg.ref}/${snippetFolder()}`,
        },
        { type: "GitHubContent" }, // Add general tag for easier invalidation
      ],
    }),

    getGitHubSiteConfig: builder.query<
      TGitHubPromise<"GET /repos/{owner}/{repo}/contents/{path}">,
      TGitHubOption<"GET /repos/{owner}/{repo}/contents/{path}"> & {
        framework?: Framework;
      }
    >({
      query: ({ owner, repo, path, ref }) => ({
        endpoint: "GET /repos/{owner}/{repo}/contents/{path}",
        options: { owner, repo, path, ref },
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

      transformResponse(
        baseQueryReturnValue: TGitHubContentEntry | TGitHubContentEntry[],
        _meta,
        _arg: TGitHubOption<"GET /repos/{owner}/{repo}/contents/{path}">,
      ) {
        if (Array.isArray(baseQueryReturnValue)) {
          return baseQueryReturnValue;
        }
        const decodedContent = Buffer.from(
          baseQueryReturnValue.content ?? "",
          "base64",
        ).toString("utf-8");
        return JSON.parse(decodedContent);
      },
    }),

    getGitHubImage: builder.query<
      { download_url: string; size: number; content?: string; sha?: string },
      TGitHubOption<"GET /repos/{owner}/{repo}/contents/{path}">
    >({
      query: (arg) => {
        return {
          endpoint: "GET /repos/{owner}/{repo}/contents/{path}",
          options: arg,
        };
      },
      providesTags: (_result, _error, arg) => [
        {
          type: "GitHubContent",
          id: `IMAGE/${arg.owner}/${arg.repo}/${arg.ref}/${arg.path}`,
        },
      ],
    }),

    getGitHubDeployStatusByDepId: builder.query<
      TGitHubPromise<"GET /repos/{owner}/{repo}/deployments/{deployment_id}/statuses">,
      TGitHubOption<"GET /repos/{owner}/{repo}/deployments/{deployment_id}/statuses">
    >({
      query: (arg) => ({
        endpoint:
          "GET /repos/{owner}/{repo}/deployments/{deployment_id}/statuses",
        options: arg,
      }),
    }),
  }),
});

export const {
  useGetGitHubInstallationsQuery,
  useGetGitHubInstallationQuery,
  useLazyGetGitHubReposByInstallationIdQuery,
  useGetGitHubReposByInstallationIdQuery,
  useAddGitHubRepoMutation,
  useGetGitHubUserNameQuery,
  useGetGitHubTreesQuery,
  useGetGitHubSiteConfigQuery,
  useGetGitHubContentQuery,
  useGetGitHubFileDatesQuery,
  useLazyGetGitHubContentQuery,
  useGetGitHubSnippetsQuery,
  useGetGitHubImageQuery,
  useCreateNewGitHubBranchRefMutation,
} = githubContentApi;
