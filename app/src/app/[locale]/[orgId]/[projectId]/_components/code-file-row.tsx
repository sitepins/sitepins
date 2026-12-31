"use client";

import { useLastCommitDate } from "@/hooks/use-last-commit-date";
import dateFormat from "@/lib/utils/date-format";
import { formatFileSize } from "@/lib/utils/format-file-size";
import { normalizePath } from "@/lib/utils/normalize-path";
import { TFiles } from "@/types";
import { PenLine } from "lucide-react";
import { useInView } from "motion/react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useParams } from "next/navigation";
import path from "path";
import { useRef } from "react";
import { getFileIcon } from "../code/[...file]/_components/file-icons";
import FileAction from "./file-actions";

export default function CodeFileRow({ file }: { file: TFiles }) {
  const tDirectoryView = useTranslations("directory-view");
  const params = useParams() as { orgId: string; projectId: string };
  const fileName = file.path.replace("content/", "");
  const container = useRef<HTMLDivElement>(null);
  const isInView = useInView(container, { once: true });

  const lastCommitDate = useLastCommitDate(fileName, {
    sha: file.sha,
    skip: !isInView || !file.isFile,
  });

  const baseName = path.basename(fileName);
  const commitDate = lastCommitDate || file.commitDate;
  const fileIcon = getFileIcon(fileName);

  return (
    <div
      ref={container}
      className="border-border grid-cols-12 items-center overflow-hidden rounded border p-4 px-6 *:py-2 md:grid md:rounded-none md:border-0 md:border-transparent md:p-0"
      key={file.name}
    >
      <div className="text-secondary-foreground col-span-5 flex h-full items-center justify-between overflow-hidden py-0! text-ellipsis">
        <div className="grid grid-cols-[auto_1fr] items-center gap-3 pe-2 md:px-4 md:no-underline">
          {fileIcon}
          <Link
            className="text-foreground group/link inline-flex items-center gap-2 text-sm font-semibold underline-offset-4 hover:underline"
            href={`/${params.orgId}/${params.projectId}/code/${normalizePath(fileName)}`}
          >
            <span className="line-clamp-1">{baseName}</span>
            <PenLine className="text-muted-foreground hidden size-3 shrink-0 group-hover/link:inline-block" />
          </Link>
        </div>
      </div>
      <div className="col-span-3 flex items-center justify-between md:text-center">
        <p className="text-foreground text-start text-sm font-medium">
          <span className="md:hidden">{tDirectoryView("size")}: </span>
          <span className="line-clamp-1 inline md:block">
            {file.size ? formatFileSize(file.size) : "-"}
          </span>
        </p>

        <div className="flex items-center gap-2 md:hidden">
          <p className="text-foreground text-sm font-medium">
            {commitDate ? dateFormat(commitDate) : tDirectoryView("na")}
          </p>
          <FileAction file={file} className="size-6 [&>svg]:size-4" />
        </div>
      </div>
      <div className="col-span-3 hidden text-start md:block">
        <p className="text-foreground text-sm font-medium">
          {commitDate ? dateFormat(commitDate) : tDirectoryView("na")}
        </p>
      </div>
      <div className="col-span-1 hidden justify-end md:flex md:pe-4">
        <FileAction file={file} />
      </div>
    </div>
  );
}
