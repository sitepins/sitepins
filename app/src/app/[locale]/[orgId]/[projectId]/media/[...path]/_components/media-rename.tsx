"use client";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { useGitProvider } from "@/hooks/use-git-provider";
import { logger } from "@/lib/logger";
import { selectConfig } from "@/redux/features/config/slice";
import { getGitProviderAdapter } from "@/redux/features/git/provider-adapter";
import { selectMediaInfo, setMedia } from "@/redux/features/media/slice";
import { store, useAppDispatch } from "@/redux/store";
import { useTranslations } from "next-intl";
import path from "path";
import { useState } from "react";
import { useSelector } from "react-redux";

export default function MediaRename({
  filePath,
  children: _children,
  open,
  setOpen,
}: {
  filePath: string;
  children?: React.ReactNode;
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  // const [open, setOpen] = useState(false);
  const ext = path.extname(filePath);
  const baseName = path.basename(filePath, ext);
  const [newNameWithoutExt, setNewNameWithoutExt] = useState(baseName);

  const newName = `${newNameWithoutExt}${ext}`;

  const dispatch = useAppDispatch();
  const config = useSelector(selectConfig);
  const tMedia = useTranslations("media");
  const tCommon = useTranslations("common");
  const { media: medias } = useSelector(selectMediaInfo);
  const { movePath, isPending: isLoading } = useGitProvider();

  const handleRename = async () => {
    if (!newNameWithoutExt || newName === path.basename(filePath)) {
      setOpen(false);
      return;
    }

    const dir = path.dirname(filePath);
    const newPath = path.join(dir, newName);

    try {
      const result = await movePath({
        from: filePath,
        to: newPath,
        message: `Rename ${path.basename(filePath)} to ${newName}`,
        isFolder: false,
      });
      if (result.error) throw result.error;

      // Update local media state to reflect change immediately if needed,
      // though usually a re-fetch or invalidation handles this.
      // But we can remove the old one from state to avoid issues.
      const fullOldPath = filePath.startsWith("media/")
        ? filePath
        : `media/${filePath}`;
      const fullNewPath = newPath.startsWith("media/")
        ? newPath
        : `media/${newPath}`;

      const newMediaList = medias.map((item) => {
        if (item.path === fullOldPath) {
          return { ...item, path: fullNewPath, name: newName };
        }
        return item;
      });
      dispatch(setMedia(newMediaList));

      getGitProviderAdapter(config.provider).updateAllTreeCaches(
        dispatch,
        store.getState(),
        (draft) => {
          const renamedAt = new Date().toISOString();

          const treeIndex = draft.trees.findIndex(
            (file) => file.path === fullOldPath,
          );
          if (treeIndex !== -1) {
            draft.trees[treeIndex].name = newName;
            draft.trees[treeIndex].path = fullNewPath;
            draft.trees[treeIndex].commitDate = renamedAt;
          }

          const fileIndex = draft.files.findIndex(
            (file) => file.path === fullOldPath,
          );
          if (fileIndex !== -1) {
            // `files` holds raw tree entries, which carry no display name.
            draft.files[fileIndex].path = fullNewPath;
            draft.files[fileIndex].commitDate = renamedAt;
          }
        },
      );

      toast.success(tMedia("rename_successful", { name: newName }));
      setOpen(false);
    } catch (error) {
      logger.error("Rename error:", error);
      toast.error(tMedia("error_renaming"));
    }
  };

  return (
    <Dialog modal open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{tMedia("rename_file")}</DialogTitle>
          <DialogDescription>
            {tCommon("confirm.enter_new_name")}
          </DialogDescription>
        </DialogHeader>

        <div className="py-4">
          <Label htmlFor="name" className="mb-2 block">
            {tCommon("labels.name")}
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="name"
              value={newNameWithoutExt}
              onChange={(e) => setNewNameWithoutExt(e.target.value)}
              className="col-span-3"
              placeholder="e.g. avatar"
            />
            {ext && (
              <span className="bg-muted text-muted-foreground shrink-0 rounded-md border px-3 py-2 text-sm">
                {ext}
              </span>
            )}
          </div>
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" type="button">
              {tCommon("actions.cancel")}
            </Button>
          </DialogClose>
          <Button
            onClick={handleRename}
            isLoading={isLoading}
            disabled={!newNameWithoutExt || newName === path.basename(filePath)}
          >
            {tCommon("actions.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
