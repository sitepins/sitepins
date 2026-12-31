import { TCollabBaseContext } from "@/contexts/collab-base-context";
import {
  observeRoomBase,
  observeRoomDiscard,
  observeRoomFrontmatter,
  readRoomFrontmatter,
  readRoomSaved,
  readRoomSnapshot,
  resolveRoomBase,
  RoomDoc,
  RoomSnapshot,
  writeRoomBase,
  writeRoomEdits,
  writeRoomFrontmatter,
  writeRoomSaved,
} from "@/lib/utils/collab-room-base";
import { YjsPlugin } from "@platejs/yjs/react";
import { Value } from "platejs";
import { PlateEditor } from "platejs/react";
import { applyMarkdownToEditor } from "./raw-collab";

type JoinOptions = {
  id: string;
  /** Seeds the room when the server has no state for it. */
  value: Value;
  /** The same body as `value`, for replacing what the room holds. */
  markdown: string;
  collab: TCollabBaseContext | null;
};

type TProvider = { provider?: { destroy: () => void } };

/** Plate only stops providers that finished connecting. */
const dropConnection = (editor: PlateEditor) => {
  const { _providers } = editor.getOptions(YjsPlugin);
  for (const item of _providers) (item as TProvider).provider?.destroy();
};

export function joinCollabRoom(
  editor: PlateEditor,
  { id, value, markdown, collab }: JoinOptions,
): { ready: Promise<void>; leave: () => void } {
  const roomDoc = editor.getOptions(YjsPlugin).ydoc as unknown as RoomDoc;
  let room: RoomSnapshot | null = null;
  let active = true;
  let started = false;
  let stopObserving: () => void = () => {};
  let settle: () => void = () => {};
  let fail: (error: unknown) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  // Plate asks for this when the room is empty, but also after 5 seconds
  // without an answer. A later answer would add the room's body to this one.
  const seed = () => {
    if (!room) {
      dropConnection(editor);
      if (active) collab?.onRoomUnavailable();
    }
    return value;
  };

  const onReady = () => {
    if (!active || !collab || collab.isAlone()) return;
    const { baseSha, record } = resolveRoomBase(room, collab.getBaseSha());
    if (record && baseSha) writeRoomBase(roomDoc, baseSha);

    collab.setRoomWriters({
      base: (sha) => writeRoomBase(roomDoc, sha),
      frontmatter: (data) => writeRoomFrontmatter(roomDoc, data),
      edits: (edits) => writeRoomEdits(roomDoc, edits),
      saved: (sha, saved) => writeRoomSaved(roomDoc, sha, saved),
    });
    const replace = collab.onRoomJoined({
      baseSha,
      frontmatter: readRoomFrontmatter(roomDoc),
      saved: readRoomSaved(roomDoc),
    });
    if (replace) {
      applyMarkdownToEditor(editor, markdown);
      // The body may not change, but what it is compared with does.
      editor.api.onChange();
    }

    const stopFrontmatter = observeRoomFrontmatter(
      roomDoc,
      collab.onRoomFrontmatter,
    );
    const stopBase = observeRoomBase(roomDoc, collab.onRoomBase);
    const stopDiscard = observeRoomDiscard(roomDoc, (saved) => {
      collab.onRoomDiscard(saved);
      editor.api.onChange();
    });
    stopObserving = () => {
      stopFrontmatter();
      stopBase();
      stopDiscard();
    };
  };

  // StrictMode mounts, unmounts and remounts in one go. An abandoned init
  // still connects the editor and makes the surviving one throw "already
  // connected", so only start once this mount has outlived that cycle.
  const timer = setTimeout(() => {
    started = true;
    // Plate reports the first sync before it seeds an empty room, so this
    // captures the server's state.
    editor.setOption(YjsPlugin, "onSyncChange", ({ isSynced }) => {
      if (isSynced && !room) room = readRoomSnapshot(roomDoc);
    });
    editor
      .getApi(YjsPlugin)
      .yjs.init({
        id,
        value: seed,
        autoConnect: !collab?.isAlone(),
        onReady,
      })
      .then(settle, fail);
  }, 0);

  return {
    ready,
    leave: () => {
      active = false;
      clearTimeout(timer);
      stopObserving();
      collab?.setRoomWriters(null);
      if (!started) return settle();
      if (!room) dropConnection(editor);
      editor.getApi(YjsPlugin).yjs.destroy();
    },
  };
}
