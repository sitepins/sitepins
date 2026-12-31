"use client";

import { TFileMetaCacheEntry } from "@/redux/features/config/meta-slice";
import { selectMediaInfo, setMedia } from "@/redux/features/media/slice";
import { useAppDispatch } from "@/redux/store";
import { TFiles } from "@/types";
import { forwardRef, useEffect } from "react";
import { useSelector } from "react-redux";
import GridView from "./media-grid-view";
import ListView from "./media-list-view";

const MediaManager = forwardRef<
  HTMLDivElement,
  {
    gitMeta?: Record<string, TFileMetaCacheEntry>;
    trees: TFiles[];
  }
>(({ trees }, _ref) => {
  const dispatch = useAppDispatch();
  const { media, view } = useSelector(selectMediaInfo);

  useEffect(() => {
    const isDifferent =
      trees.length !== media.length ||
      trees.some((file, i) => file.path !== media[i]?.path);

    if (isDifferent) {
      dispatch(setMedia(trees));
    }
  }, [trees, dispatch, media]);

  if (view === "list" && trees.length > 0) {
    return <ListView items={trees} />;
  }

  return <GridView items={trees} />;
});

MediaManager.displayName = "MediaManager";

export default MediaManager;
