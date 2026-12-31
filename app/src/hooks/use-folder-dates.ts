import { useGitProvider } from "@/hooks/use-git-provider";
import { selectFileMetadata } from "@/redux/features/config/meta-slice";
import { selectConfig } from "@/redux/features/config/slice";
import { useAppSelector } from "@/redux/store";
import { TFiles } from "@/types";

const MAX_DATED_FILES = 500;

const dateField = (sort: string) => {
  if (sort.includes("created")) return "createdDate";
  return sort.includes("updated") ? "commitDate" : undefined;
};

/**
 * Loads the dates a list is sorted by. True while some are still unknown, when
 * the list would show in the wrong order.
 */
export function useFolderDates(files: TFiles[], sort: string): boolean {
  const { owner, repoName, branch } = useAppSelector(selectConfig);
  const metadata = useAppSelector(selectFileMetadata);
  const { useGitFileDates } = useGitProvider();

  const field = dateField(sort);
  const known = (path: string) =>
    metadata[`${owner}/${repoName}/${branch}/${path}`];

  const canSort = files.length > 1 && files.length <= MAX_DATED_FILES;
  const outdated =
    field && canSort
      ? files
          .filter((file) => file.isFile)
          .map(({ path, sha }) => ({
            path: path.replace(/^(content|media)\//, ""),
            sha,
          }))
          .filter(
            ({ path, sha }) =>
              known(path)?.sha !== sha || !known(path)?.[field],
          )
      : [];

  const { isFetching } = useGitFileDates(outdated, {
    withCreated: field === "createdDate",
    skip: outdated.length === 0,
  });

  return (
    isFetching && outdated.some(({ path }) => !field || !known(path)?.[field])
  );
}
