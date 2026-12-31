import { toast } from "@/components/ui/toast";
import { useAddLog } from "@/hooks/use-add-log";
import { useGitProvider } from "@/hooks/use-git-provider";
import { errorMessageOr } from "@/lib/utils/error";
import { EAction, EProjectLogType } from "@/redux/features/project-log/type";
import { TConfig } from "@/types";
import { useTranslations } from "next-intl";

type TUseFolderOpsProps = {
  config: Pick<TConfig, "owner" | "repoName" | "branch">;
  repoFiles: { path?: string; type?: string }[];
  projectId: string;
};

type TFolderOpOptions = {
  onSuccess?: () => void;
  logType?: EProjectLogType;
  logPathPrefix?: string;
};

export function useFolderOps({
  config,
  repoFiles,
  projectId,
}: TUseFolderOpsProps) {
  const { updateFiles, movePath, isPending } = useGitProvider();
  const [addLog] = useAddLog();
  const tFeedback = useTranslations("common.feedback");

  const deleteFolder = async (
    folderPath: string,
    options: TFolderOpOptions = {},
  ) => {
    if (!config.owner || !config.repoName || !config.branch) {
      toast.error(tFeedback("missing_context"));
      return;
    }
    if (!folderPath) {
      toast.error(tFeedback("invalid_path"));
      return;
    }

    // GitLab rejects deleting a folder path.
    const prefix = `${folderPath.replace(/\/$/, "")}/`;
    const paths = repoFiles.flatMap((item) =>
      item.type !== "tree" && item.path?.startsWith(prefix) ? [item.path] : [],
    );
    if (!paths.length) {
      toast.error(tFeedback("unable_to_locate"));
      return;
    }

    const result = await updateFiles({
      files: paths.map((path) => ({ path, delete: true })),
      message: `Delete folder: ${folderPath}`,
    });
    if (result.error) {
      toast.error(
        errorMessageOr(result.error, tFeedback("folder_delete_failed")),
      );
      return;
    }

    addLog({
      project_id: projectId,
      action: EAction.DELETE,
      file: `${options.logPathPrefix ?? ""}${folderPath}`,
      file_type: options.logType || EProjectLogType.MEDIA,
    });
    toast.success(tFeedback("folder_delete_success"));
    options.onSuccess?.();
  };

  const moveFolder = async (
    currentPath: string,
    newName: string,
    options: TFolderOpOptions = {},
    copy = false,
  ) => {
    if (!config.owner || !config.repoName || !config.branch) {
      toast.error(tFeedback("missing_context"));
      return;
    }
    if (!currentPath) {
      toast.error(tFeedback("invalid_path"));
      return;
    }

    const from = currentPath.replace(/\/$/, "");
    const parentPath = from.split("/").slice(0, -1).join("/");
    const to = parentPath ? `${parentPath}/${newName}` : newName;

    const result = await movePath({
      from,
      to,
      message: `${copy ? "Duplicate" : "Rename"} folder ${currentPath} to ${newName}`,
      isFolder: true,
      copy,
    });
    if (result.error) {
      toast.error(
        errorMessageOr(
          result.error,
          tFeedback(copy ? "folder_duplicate_failed" : "folder_rename_failed"),
        ),
      );
      return;
    }

    addLog({
      project_id: projectId,
      action: copy ? EAction.CREATE : EAction.RENAME,
      file: `${options.logPathPrefix ?? ""}${to}`,
      file_type: options.logType || EProjectLogType.MEDIA,
    });
    toast.success(
      tFeedback(copy ? "folder_duplicate_success" : "folder_rename_success"),
    );
    options.onSuccess?.();
  };

  const renameFolder = (
    currentPath: string,
    newName: string,
    options?: TFolderOpOptions,
  ) => moveFolder(currentPath, newName, options);

  const duplicateFolder = (
    currentPath: string,
    newName: string,
    options?: TFolderOpOptions,
  ) => moveFolder(currentPath, newName, options, true);

  return {
    deleteFolder,
    renameFolder,
    duplicateFolder,
    isLoading: isPending,
  };
}
