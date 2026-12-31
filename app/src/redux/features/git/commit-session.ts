import { authClient } from "@/lib/auth/auth-client";
import { logger } from "@/lib/logger";
import {
  dedupeFiles,
  filterUploadableFiles,
  normalizeDeleteCommitMessage,
  USER_TRAILER_KEY,
} from "@/lib/utils/git-utils";
import { userPreferenceApi } from "../user-preference/user-preference-api";

/**
 * Provider-neutral scaffolding shared by the GitHub and GitLab commit
 * mutations. The two transports differ (GitHub drives the low-level Git API,
 * GitLab posts a single commit with actions), but everything around them —
 * file filtering, token escalation, author resolution — is the same.
 */

export type TCommitFile = { path: string; content?: string; delete?: boolean };

export type TPreparedCommit = {
  files: TCommitFile[];
  message: string;
};

/**
 * Drops files the provider will reject and collapses duplicate paths, then
 * normalises the message. Returns null when nothing is left to commit.
 */
export const prepareCommit = (
  files: TCommitFile[],
  message: string,
): TPreparedCommit | null => {
  const prepared = filterUploadableFiles(dedupeFiles(files));
  if (prepared.length === 0) return null;
  return {
    files: prepared,
    message: normalizeDeleteCommitMessage(message, prepared),
  };
};

export const isPermissionError = (error: unknown): boolean => {
  const err = error as
    { status?: unknown; response?: { status?: unknown } } | undefined;
  const status = Number(err?.status ?? err?.response?.status);
  return status === 401 || status === 403;
};

export type TFetchResult<T = unknown> = { data?: T; error?: unknown };

/** `fetchWithBQ` is typed as possibly-synchronous, so callbacks mirror that. */
export type TMaybeFetchResult<T> =
  TFetchResult<T> | PromiseLike<TFetchResult<T>>;

export type TCommitTokenSession = {
  /** False once a call has fallen back to the app identity. */
  usingUserToken: () => boolean;
  /** Token for the current identity. */
  token: () => string | undefined;
  /**
   * Runs `call` with the current token. On a 401/403 while still on the user
   * token, drops to the app identity and retries once — and stays there for
   * the rest of the commit, so a single commit never mixes authors.
   */
  // Generic over the whole result so the provider's own error type survives.
  run: <R extends TFetchResult<unknown>>(
    call: (token: string | undefined) => R | PromiseLike<R>,
  ) => Promise<R>;
};

export const createCommitTokenSession = (
  userToken?: string,
  appToken?: string,
): TCommitTokenSession => {
  let useUserToken = Boolean(userToken);

  return {
    usingUserToken: () => useUserToken,
    token: () => (useUserToken ? userToken : appToken),
    async run<R extends TFetchResult<unknown>>(
      call: (token: string | undefined) => R | PromiseLike<R>,
    ) {
      const asUser = useUserToken;
      const result = await call(asUser ? userToken : appToken);
      if (!result.error || !asUser || !isPermissionError(result.error)) {
        return result;
      }
      useUserToken = false;
      // The retry deliberately sends no token, letting the base query apply
      // the app installation credentials.
      return call(undefined);
    },
  };
};

type TDispatcher = {
  (action: unknown): { data?: { impersonate?: boolean } };
};

/**
 * Whether the signed-in user chose to act as the bot, which drops attribution.
 * Failures here must not fail the commit.
 */
export const resolveImpersonatePreference = async (
  dispatch: TDispatcher,
  userId: string | undefined,
): Promise<boolean> => {
  if (!userId) return false;
  try {
    const preference = await dispatch(
      userPreferenceApi.endpoints.getUserPreference.initiate(userId),
    );
    return preference.data?.impersonate ?? false;
  } catch (error) {
    logger.warn("Failed to fetch user preferences", error);
    return false;
  }
};

export type TCommitIdentity = { name?: string; email?: string };

/** `name` is the CMS user's; `account` is the provider account behind the user token, when there is one. */
export type TCommitAuthor = { name?: string; account?: TCommitIdentity };

export const resolveCommitAuthor = async <T>({
  name,
  session,
  fetchUser,
  mapUser,
}: {
  name: string | undefined;
  session: TCommitTokenSession;
  /** Provider call for the authenticated user; skipped without a user token. */
  fetchUser: (token: string | undefined) => TMaybeFetchResult<T>;
  mapUser: (data: T) => TCommitIdentity;
}): Promise<TCommitAuthor> => {
  if (!session.usingUserToken()) return { name };

  try {
    const result = await session.run(fetchUser);
    if (result.data) return { name, account: mapUser(result.data) };
    if (session.usingUserToken()) {
      logger.warn("Failed to fetch commit author", result.error);
    }
  } catch (error) {
    logger.warn("Failed to fetch commit author", error);
  }
  return { name };
};

const trailerValue = (value: string) =>
  value
    .replace(/[\r\n<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The CMS email is never published; only a linked provider account gets a Co-authored-by. */
export const attributionTrailer = (
  author: TCommitAuthor,
): string | undefined => {
  const coName = author.account?.name && trailerValue(author.account.name);
  const coEmail = author.account?.email && trailerValue(author.account.email);
  if (coName && coEmail) return `Co-authored-by: ${coName} <${coEmail}>`;

  const name = trailerValue(author.name || author.account?.name || "");
  return name ? `${USER_TRAILER_KEY}: ${name}` : undefined;
};

/** Never rejects: a commit must not fail over its credit line. */
export const resolveAttributionTrailer = async <T>({
  dispatch,
  session,
  fetchUser,
  mapUser,
}: {
  dispatch: TDispatcher;
  session: TCommitTokenSession;
  fetchUser: (token: string | undefined) => TMaybeFetchResult<T>;
  mapUser: (data: T) => TCommitIdentity;
}): Promise<string | undefined> => {
  const user = await authClient
    .getSession()
    .then((result) => result?.data?.user)
    .catch((error) => {
      logger.warn("Failed to read the session for attribution", error);
      return undefined;
    });
  const [impersonate, author] = await Promise.all([
    resolveImpersonatePreference(dispatch, user?.user_id),
    resolveCommitAuthor({ name: user?.full_name, session, fetchUser, mapUser }),
  ]);
  return impersonate ? undefined : attributionTrailer(author);
};
