import { useGitProvider } from "@/hooks/use-git-provider";
import { selectFileMetadata } from "@/redux/features/config/meta-slice";
import { selectConfig } from "@/redux/features/config/slice";
import { useAppSelector } from "@/redux/store";

type TOptions = { sha?: string | null; skip?: boolean };

export function useLastCommitDate(
  filePath: string,
  { sha, skip }: TOptions = {},
): string | undefined {
  const { owner, repoName, branch } = useAppSelector(selectConfig);
  const cached = useAppSelector(
    (state) =>
      selectFileMetadata(state)[`${owner}/${repoName}/${branch}/${filePath}`],
  );
  const known = sha && cached?.sha === sha ? cached.commitDate : undefined;

  const { useGitCommits, adapter } = useGitProvider();
  const { data: commits } = useGitCommits({
    path: filePath,
    perPage: 1,
    skip: skip || Boolean(known),
  });

  return known ?? adapter.commitDate(commits?.[0]);
}
