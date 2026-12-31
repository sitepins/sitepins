import {
  frontmatterEntries,
  type RoomFrontmatter,
  type TRoomEdits,
  type TRoomSaved,
} from "@/lib/utils/collab-room-base";
import { createContext, useContext } from "react";

export type RoomWriters = {
  base: (sha: string) => void;
  frontmatter: (data: RoomFrontmatter) => void;
  edits: (edits: TRoomEdits) => void;
  saved: (sha: string, saved: TRoomSaved) => void;
};

/** Links the rich editor's collaborative room to the editor state. */
export type TCollabBaseContext = {
  getBaseSha: () => string | undefined;
  /**
   * The editor now mirrors a room based on `baseSha`; `frontmatter` is null when the room has none yet.
   * Returns true when this tab's body must replace the room's.
   */
  onRoomJoined: (room: {
    baseSha: string | undefined;
    frontmatter: RoomFrontmatter | null;
    saved: TRoomSaved | null;
  }) => boolean;
  /** The room never answered, so this tab works alone until it is reloaded. */
  onRoomUnavailable: () => void;
  isAlone: () => boolean;
  /** Another client edited the frontmatter. */
  onRoomFrontmatter: (data: RoomFrontmatter) => void;
  /** Another client published the room's content as `sha`. */
  onRoomBase: (sha: string) => void;
  /** Another client discarded the saved draft for this version. */
  onRoomDiscard: (saved: TRoomSaved) => void;
  /** The room's saved body, once; undefined when this tab's own applies. */
  takeSavedBody: () => string | undefined;
  /** Null while not joined. */
  setRoomWriters: (writers: RoomWriters | null) => void;
};

export type FrontmatterBridge = {
  read: () => RoomFrontmatter | undefined;
  readSaved: () => TRoomSaved | undefined;
  /** `savedData` replaces what this tab compares its edits with. */
  apply: (data: RoomFrontmatter, savedData?: RoomFrontmatter) => void;
  /** The saved draft is gone; `savedData` is what remains. */
  discard: (savedData: RoomFrontmatter) => void;
};

export type CollabBase = TCollabBaseContext & {
  /** A publish succeeded with this blob sha. */
  recordPublished: (sha: string, saved: TRoomSaved) => void;
  recordDraftSaved: (saved: TRoomSaved) => void;
  /** Makes the next join put this tab's content into the room. */
  replaceRoom: () => void;
  /** Other tabs see this tab's edits, and their publishes include them. */
  isShared: () => boolean;
  setFrontmatterBridge: (bridge: FrontmatterBridge | null) => void;
  /** The editor state changed, by a local edit or by one from the room. */
  pushFrontmatter: (data: RoomFrontmatter) => void;
};

/**
 * Owns the blob sha the editor's content is based on and relays frontmatter
 * between the editor state and the room. Only the first join adopts the
 * room's copy; a rejoin pushes this tab's frontmatter, which it kept editing.
 * With `discardsDraft` the first join puts this tab's content into the room.
 */
export const createCollabBase = (
  initialSha: string | undefined,
  {
    onOutdated,
    onAlone,
    discardsDraft = false,
  }: {
    onOutdated: () => void;
    onAlone: () => void;
    discardsDraft?: boolean;
  },
): CollabBase => {
  let baseSha = initialSha;
  let joined = false;
  let alone = false;
  let replacing: "discard" | "reset" | null = discardsDraft ? "discard" : null;
  let writers: RoomWriters | null = null;
  let bridge: FrontmatterBridge | null = null;
  let savedBody: string | undefined;
  let shown: TRoomEdits = new Map();
  // Room values this tab has not rendered yet, oldest first.
  const received = new Map<string, (string | undefined)[]>();

  const receive = (data: RoomFrontmatter) => {
    const entries = frontmatterEntries(data);
    for (const key of new Set([...entries.keys(), ...shown.keys()])) {
      const values = received.get(key) ?? [];
      const json = entries.get(key);
      if (values.length === 0 && json === shown.get(key)) continue;
      received.set(key, [...values, json]);
    }
  };

  // Writing a received value back would undo what its author typed since.
  const takeLocalEdits = (data: RoomFrontmatter): TRoomEdits => {
    const next = frontmatterEntries(data);
    const edits: TRoomEdits = new Map();
    const keys = [...next.keys(), ...shown.keys(), ...received.keys()];
    for (const key of new Set(keys)) {
      const json = next.get(key);
      const values = received.get(key) ?? [];
      const at = values.lastIndexOf(json);
      if (at >= 0) {
        received.set(key, values.slice(at + 1));
      } else if (json !== shown.get(key)) {
        received.delete(key);
        edits.set(key, json);
      }
    }
    shown = next;
    return edits;
  };

  const recordSaved = (saved: TRoomSaved) => {
    if (baseSha) writers?.saved(baseSha, saved);
  };

  return {
    getBaseSha: () => baseSha,
    onRoomJoined: (room) => {
      const first = !joined;
      const replace = replacing;
      replacing = null;
      joined = true;
      if (first && room.frontmatter && !replace) {
        receive(room.frontmatter);
        savedBody = room.saved?.body;
        bridge?.apply(room.frontmatter, room.saved?.data ?? room.frontmatter);
      } else {
        const local = bridge?.read();
        if (local) writers?.frontmatter(local);
      }
      if (replace) {
        if (baseSha) writers?.base(baseSha);
      } else if (first && room.baseSha !== baseSha) {
        baseSha = room.baseSha;
        onOutdated();
      }
      const saved = bridge?.readSaved();
      if (replace) savedBody = saved?.body;
      if (saved && replace === "discard") {
        recordSaved({ ...saved, discarded: true });
      } else if (saved && !room.frontmatter) {
        recordSaved(saved);
      }
      return replace !== null;
    },
    onRoomUnavailable: () => {
      if (!alone) onAlone();
      alone = true;
    },
    isAlone: () => alone,
    onRoomFrontmatter: (data) => {
      receive(data);
      bridge?.apply(data);
    },
    onRoomBase: (sha) => {
      // Body and frontmatter are both shared, so the publisher's version is ours.
      if (joined) baseSha = sha;
    },
    onRoomDiscard: (saved) => {
      savedBody = saved.body;
      bridge?.discard(saved.data);
    },
    takeSavedBody: () => {
      const body = savedBody;
      savedBody = undefined;
      return body;
    },
    setRoomWriters: (next) => {
      writers = next;
    },
    recordPublished: (sha, saved) => {
      baseSha = sha;
      writers?.base(sha);
      recordSaved(saved);
    },
    recordDraftSaved: recordSaved,
    replaceRoom: () => {
      if (writers) replacing = "reset";
    },
    isShared: () => writers !== null,
    setFrontmatterBridge: (next) => {
      bridge = next;
    },
    pushFrontmatter: (data) => {
      const edits = takeLocalEdits(data);
      if (edits.size > 0) writers?.edits(edits);
    },
  };
};

export const CollabBaseContext = createContext<TCollabBaseContext | null>(null);

export const useCollabBase = () => useContext(CollabBaseContext);
