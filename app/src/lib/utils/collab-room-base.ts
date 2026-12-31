/**
 * A collaborative room outlives any one tab, so it can be older than the Git
 * version a newcomer just loaded. Besides the rich-text body, the room holds
 * the frontmatter, the blob sha its content is based on and what was last saved.
 */

const META_MAP = "sitepins";
const BASE_KEY = "baseSha";
const SAVED_KEY = "saved";
const FRONTMATTER_MAP = "frontmatter";
// Cannot collide with a YAML/TOML/JSON key.
const ORDER_KEY = "\u0000order";

/** Base for a room of unknown origin; never matches, so publishing always asks. */
export const UNKNOWN_BASE_SHA = "unknown";

/** Origin of this module's own writes, so observers can skip their echo. */
const LOCAL_ORIGIN = Symbol("sitepins-room");

type SharedRoot = { length?: number; _start?: unknown };

type RoomMapEvent = {
  transaction: { origin: unknown };
  keysChanged: Set<string>;
};

type RoomMap = {
  get(key: string): unknown;
  set(key: string, value: string): unknown;
  delete(key: string): void;
  forEach(fn: (value: unknown, key: string) => void): void;
  observe(fn: (event: RoomMapEvent) => void): void;
  unobserve(fn: (event: RoomMapEvent) => void): void;
};

/** The slice of `Y.Doc` this module touches. */
export type RoomDoc = {
  share: Map<string, unknown>;
  getMap(name: string): RoomMap;
  transact(fn: () => void, origin?: unknown): void;
};

export type RoomFrontmatter = Record<string, unknown>;

/** JSON per field; undefined removes the field. */
export type TRoomEdits = Map<string, string | undefined>;

/** Content as last loaded, published or saved as a draft. */
export type TRoomSaved = {
  data: RoomFrontmatter;
  body: string;
  /** The saved draft was thrown away for this version. */
  discarded?: boolean;
};

export type RoomSnapshot = {
  /** Mirrors Plate's check for whether it will seed the room. */
  wasEmpty: boolean;
  baseSha?: string;
};

const readBase = (doc: RoomDoc) => {
  const baseSha = doc.getMap(META_MAP).get(BASE_KEY);
  return typeof baseSha === "string" ? baseSha : undefined;
};

export const readRoomSnapshot = (doc: RoomDoc): RoomSnapshot => {
  const root = doc.share.get("content") as SharedRoot | undefined;
  return {
    wasEmpty: !root || (!(root.length ?? 0) && root._start == null),
    baseSha: readBase(doc),
  };
};

export const writeRoomBase = (doc: RoomDoc, sha: string): void => {
  doc.transact(() => doc.getMap(META_MAP).set(BASE_KEY, sha), LOCAL_ORIGIN);
};

export const writeRoomSaved = (
  doc: RoomDoc,
  sha: string,
  saved: TRoomSaved,
): void => {
  const json = JSON.stringify({ ...saved, sha });
  doc.transact(() => doc.getMap(META_MAP).set(SAVED_KEY, json), LOCAL_ORIGIN);
};

/** Null when the room moved to another version without recording it. */
export const readRoomSaved = (doc: RoomDoc): TRoomSaved | null => {
  const json = doc.getMap(META_MAP).get(SAVED_KEY);
  if (typeof json !== "string") return null;
  const { sha, ...saved } = JSON.parse(json);
  return sha === readBase(doc) ? saved : null;
};

/** Null until a client has written frontmatter to the room. */
export const readRoomFrontmatter = (doc: RoomDoc): RoomFrontmatter | null => {
  const map = doc.getMap(FRONTMATTER_MAP);
  const order = map.get(ORDER_KEY);
  if (typeof order !== "string") return null;

  const keys: string[] = JSON.parse(order);
  // Keys added concurrently can be missing from the last-written order.
  const extra: string[] = [];
  map.forEach((_, key) => {
    if (key !== ORDER_KEY && !keys.includes(key)) extra.push(key);
  });

  const data: RoomFrontmatter = {};
  for (const key of [...keys, ...extra.sort()]) {
    const json = map.get(key);
    if (typeof json === "string") data[key] = JSON.parse(json);
  }
  return data;
};

export const frontmatterEntries = (
  data: RoomFrontmatter,
): Map<string, string> => {
  const keys = Object.keys(data).filter((key) => data[key] !== undefined);
  return new Map([
    ...keys.map((key) => [key, JSON.stringify(data[key])] as const),
    [ORDER_KEY, JSON.stringify(keys)],
  ]);
};

export const writeRoomEdits = (doc: RoomDoc, edits: TRoomEdits): void => {
  const map = doc.getMap(FRONTMATTER_MAP);
  doc.transact(() => {
    edits.forEach((json, key) => {
      if (json === undefined) map.delete(key);
      else if (map.get(key) !== json) map.set(key, json);
    });
  }, LOCAL_ORIGIN);
};

export const writeRoomFrontmatter = (
  doc: RoomDoc,
  data: RoomFrontmatter,
): void => {
  const edits: TRoomEdits = frontmatterEntries(data);
  doc.getMap(FRONTMATTER_MAP).forEach((_, key) => {
    if (!edits.has(key)) edits.set(key, undefined);
  });
  writeRoomEdits(doc, edits);
};

/** Calls back on frontmatter changes made by other clients. */
export const observeRoomFrontmatter = (
  doc: RoomDoc,
  onChange: (data: RoomFrontmatter) => void,
): (() => void) => {
  const map = doc.getMap(FRONTMATTER_MAP);
  const handler = (event: RoomMapEvent) => {
    if (event.transaction.origin === LOCAL_ORIGIN) return;
    const data = readRoomFrontmatter(doc);
    if (data) onChange(data);
  };
  map.observe(handler);
  return () => map.unobserve(handler);
};

/** Calls back when another client records a new base sha. */
export const observeRoomBase = (
  doc: RoomDoc,
  onChange: (sha: string) => void,
): (() => void) => {
  const map = doc.getMap(META_MAP);
  const handler = (event: RoomMapEvent) => {
    if (event.transaction.origin === LOCAL_ORIGIN) return;
    const sha = readBase(doc);
    if (sha) onChange(sha);
  };
  map.observe(handler);
  return () => map.unobserve(handler);
};

/** Calls back when another client discards the saved draft. */
export const observeRoomDiscard = (
  doc: RoomDoc,
  onDiscard: (saved: TRoomSaved) => void,
): (() => void) => {
  const map = doc.getMap(META_MAP);
  const handler = (event: RoomMapEvent) => {
    if (event.transaction.origin === LOCAL_ORIGIN) return;
    if (!event.keysChanged.has(SAVED_KEY)) return;
    const saved = readRoomSaved(doc);
    if (saved?.discarded) onDiscard(saved);
  };
  map.observe(handler);
  return () => map.unobserve(handler);
};

/**
 * `room` is the state seen at first sync, before Plate seeds it; null when the
 * sync timed out and the editor seeded from its own content.
 */
export const resolveRoomBase = (
  room: RoomSnapshot | null,
  ownBaseSha: string | undefined,
): { baseSha: string | undefined; record: boolean } => {
  if (!room) return { baseSha: ownBaseSha, record: false };
  if (room.wasEmpty) return { baseSha: ownBaseSha, record: !!ownBaseSha };
  return { baseSha: room.baseSha ?? UNKNOWN_BASE_SHA, record: false };
};
