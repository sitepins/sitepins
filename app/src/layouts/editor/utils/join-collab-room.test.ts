import { CollabBase, createCollabBase } from "@/contexts/collab-base-context";
import { UNKNOWN_BASE_SHA } from "@/lib/utils/collab-room-base";
import { MarkdownPlugin } from "@platejs/markdown";
import { registerProviderType } from "@platejs/yjs";
import { YjsPlugin } from "@platejs/yjs/react";
import { createRequire } from "node:module";
import path from "node:path";
import { Value } from "platejs";
import { createPlateEditor, PlateEditor } from "platejs/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { joinCollabRoom } from "./join-collab-room";
import { applyMarkdownToEditor } from "./raw-collab";

// yjs is only a transitive dependency; load the exact build Plate uses so the
// docs below and Plate's own Y.Doc share one module instance.
const require = createRequire(import.meta.url);
const yjsDir = path.dirname(
  require.resolve("yjs/package.json", {
    paths: [path.dirname(require.resolve("@platejs/yjs/package.json"))],
  }),
);

type YUpdateHandler = (update: Uint8Array, origin: unknown) => void;
type YDoc = {
  on(event: "update", handler: YUpdateHandler): void;
  off(event: "update", handler: YUpdateHandler): void;
  getMap(name: string): {
    get(key: string): unknown;
    set(key: string, value: string): void;
  };
  get(
    name: string,
    type: unknown,
  ): { insert(index: number, text: string): void };
};
type YModule = {
  Doc: new () => YDoc;
  XmlText: unknown;
  applyUpdate(doc: YDoc, update: Uint8Array, origin?: unknown): void;
  encodeStateAsUpdate(doc: YDoc): Uint8Array;
};
let Y: YModule;

beforeAll(async () => {
  Y = await import(/* @vite-ignore */ path.join(yjsDir, "dist/yjs.mjs"));
});

type Room = { doc: YDoc; clients: number };
const rooms = new Map<string, Room>();
let connectDelay = 5;

/** Hocuspocus stand-in: syncs on connect, relays updates, unloads empty rooms. */
class MemoryProvider {
  type = "memory";
  isConnected = false;
  isSynced = false;
  awareness: unknown;
  document: YDoc;
  private props: {
    doc: YDoc;
    awareness: unknown;
    options: { name: string };
    onConnect?: () => void;
    onDisconnect?: () => void;
    onSyncChange?: (isSynced: boolean) => void;
  };
  private detach?: () => void;
  private pending?: ReturnType<typeof setTimeout>;
  /** The socket underneath, which connects on its own. */
  provider = {
    destroy: () => {
      clearTimeout(this.pending);
      this.disconnect();
    },
  };

  constructor(props: MemoryProvider["props"]) {
    this.props = props;
    this.document = props.doc;
    this.awareness = props.awareness;
  }

  connect() {
    const { name } = this.props.options;
    this.pending = setTimeout(() => {
      const room = rooms.get(name) ?? { doc: new Y.Doc(), clients: 0 };
      rooms.set(name, room);
      room.clients++;
      const doc = this.document;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc), this);
      Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(doc), this);
      const toServer = (update: Uint8Array, origin: unknown) => {
        if (origin !== this) Y.applyUpdate(room.doc, update, this);
      };
      const toClient = (update: Uint8Array, origin: unknown) => {
        if (origin !== this) Y.applyUpdate(doc, update, this);
      };
      doc.on("update", toServer);
      room.doc.on("update", toClient);
      this.detach = () => {
        doc.off("update", toServer);
        room.doc.off("update", toClient);
        if (--room.clients === 0) rooms.delete(name);
      };
      this.isConnected = true;
      this.props.onConnect?.();
      this.isSynced = true;
      this.props.onSyncChange?.(true);
    }, connectDelay);
  }

  /** Like Plate's provider, this does nothing while still connecting. */
  disconnect() {
    if (!this.isConnected) return;
    this.detach?.();
    this.detach = undefined;
    this.isConnected = false;
    this.isSynced = false;
    this.props.onDisconnect?.();
  }

  destroy() {
    this.disconnect();
  }
}

registerProviderType("memory", MemoryProvider as never);

const ROOM = "/org-1/proj-1/content/post.md";
// Plate types only its built-in provider names.
const memoryProvider = { type: "memory", options: { name: ROOM } } as never;
const S1 = "1".repeat(40);
const S2 = "2".repeat(40);
const S3 = "3".repeat(40);
const SAVED = { data: { title: "Hello" }, body: "Body" };

const paragraphs = (...lines: string[]): Value =>
  lines.map((text) => ({ type: "p", children: [{ text }] }));

const bodyOf = (editor: PlateEditor) =>
  editor.children.map((node) => editor.api.string(node as never)).join("\n");

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

type Frontmatter = Record<string, unknown>;

type Tab = {
  editor: PlateEditor;
  collab: CollabBase;
  onOutdated: ReturnType<typeof vi.fn>;
  onDiscard: ReturnType<typeof vi.fn>;
  onAlone: ReturnType<typeof vi.fn>;
  leave: () => void;
  /** Mirrors EditorWrapper's frontmatter `state.data` and `baseline.data`. */
  frontmatter: { data: Frontmatter; baseline: Frontmatter };
  /** A local frontmatter edit, as FrontmatterRenderer + useFrontmatterSync do. */
  edit: (data: Frontmatter) => void;
  /** Applied remote edits whose React effect has not run yet. */
  effects: (() => void)[];
  runEffects: () => void;
};
const openTabs: Tab[] = [];

/** One browser tab opening the file: Git gave it `sha` and `lines`. */
const openTab = async (
  sha: string | undefined,
  lines: string[],
  frontmatter: Frontmatter = { title: "Hello" },
  discardsDraft = false,
) => {
  const editor = createPlateEditor({
    plugins: [
      MarkdownPlugin,
      YjsPlugin.configure({
        options: { providers: [memoryProvider] },
      }),
    ],
  });
  const onOutdated = vi.fn();
  const onDiscard = vi.fn();
  const onAlone = vi.fn();
  const collab = createCollabBase(sha, { onOutdated, onAlone, discardsDraft });
  const tab: Tab = {
    editor,
    collab,
    onOutdated,
    onDiscard,
    onAlone,
    leave: () => {},
    frontmatter: { data: frontmatter, baseline: frontmatter },
    edit: (data) => {
      tab.frontmatter.data = data;
      collab.pushFrontmatter(data);
    },
    effects: [],
    runEffects: () => tab.effects.splice(0).forEach((effect) => effect()),
  };
  collab.pushFrontmatter(frontmatter);
  collab.setFrontmatterBridge({
    read: () => tab.frontmatter.data,
    readSaved: () => ({
      data: tab.frontmatter.baseline,
      body: lines.join("\n\n"),
    }),
    apply: (data, savedData) => {
      tab.frontmatter.data = data;
      if (savedData) tab.frontmatter.baseline = structuredClone(savedData);
      tab.effects.push(() => collab.pushFrontmatter(data));
    },
    discard: (savedData) => {
      tab.frontmatter.baseline = structuredClone(savedData);
      onDiscard();
    },
  });
  const { ready, leave } = joinCollabRoom(editor, {
    id: ROOM,
    value: paragraphs(...lines),
    markdown: lines.join("\n\n"),
    collab,
  });
  tab.leave = leave;
  openTabs.push(tab);
  await ready;
  return tab;
};

/** The editor remounts while its wrapper, and so `collab`, stays. */
const remount = async (tab: Tab, lines: string[]) => {
  tab.leave();
  tab.editor = createPlateEditor({
    plugins: [
      MarkdownPlugin,
      YjsPlugin.configure({ options: { providers: [memoryProvider] } }),
    ],
  });
  const { ready, leave } = joinCollabRoom(tab.editor, {
    id: ROOM,
    value: paragraphs(...lines),
    markdown: lines.join("\n\n"),
    collab: tab.collab,
  });
  tab.leave = leave;
  await ready;
  await tick();
};

const closeTab = (tab: Tab) => {
  tab.leave();
  openTabs.splice(openTabs.indexOf(tab), 1);
};

afterEach(() => {
  [...openTabs].forEach(closeTab);
  rooms.clear();
});

describe("joinCollabRoom", () => {
  it("seeds an empty room from Git and records that version", async () => {
    const a = await openTab(S1, ["Body"]);

    expect(bodyOf(a.editor)).toBe("Body");
    expect(a.collab.getBaseSha()).toBe(S1);
    expect(a.onOutdated).not.toHaveBeenCalled();
    expect(rooms.get(ROOM)!.doc.getMap("sitepins").get("baseSha")).toBe(S1);
  });

  it("joins a room on the same version and keeps its base", async () => {
    const a = await openTab(S1, ["Body"]);
    a.editor.tf.insertText(" edited", { at: { path: [0, 0], offset: 4 } });
    await tick();

    const b = await openTab(S1, ["Body"]);

    expect(bodyOf(b.editor)).toBe("Body edited");
    expect(b.collab.getBaseSha()).toBe(S1);
    expect(b.onOutdated).not.toHaveBeenCalled();
  });

  it("adopts the room's older version when Git moved on outside Sitepins", async () => {
    await openTab(S1, ["Body"]);

    // Someone pushed S2 to Git; this tab loaded it, but the room is still on S1.
    const b = await openTab(S2, ["Body", "Appended in GitHub"]);

    expect(bodyOf(b.editor)).toBe("Body");
    expect(b.collab.getBaseSha()).toBe(S1);
    expect(b.onOutdated).toHaveBeenCalledTimes(1);
  });

  it("lets later joiners match after a publish from the room", async () => {
    const a = await openTab(S1, ["Body"]);
    a.editor.tf.insertText(" edited", { at: { path: [0, 0], offset: 4 } });
    await tick();

    a.collab.recordPublished(S3, SAVED);
    await tick();
    const c = await openTab(S3, ["Body edited"]);

    expect(a.collab.getBaseSha()).toBe(S3);
    expect(c.collab.getBaseSha()).toBe(S3);
    expect(c.onOutdated).not.toHaveBeenCalled();
  });

  it("follows a collaborator's publish, since the content is shared", async () => {
    const a = await openTab(S1, ["Body"]);
    const b = await openTab(S1, ["Body"]);

    a.collab.recordPublished(S3, SAVED);
    await tick();

    expect(b.collab.getBaseSha()).toBe(S3);
  });

  it("keeps the shared block when raw typing only changes its text", async () => {
    const a = await openTab(S1, ["First paragraph.", "Second paragraph."]);
    const b = await openTab(S1, ["First paragraph.", "Second paragraph."]);
    const sharedBlocks = () =>
      (
        rooms.get(ROOM)!.doc.get("content", Y.XmlText) as unknown as {
          toDelta(): { insert: unknown }[];
        }
      )
        .toDelta()
        .map((op) => op.insert);
    const before = sharedBlocks();

    applyMarkdownToEditor(
      a.editor,
      "First paragraph.\n\nSecond paragraph, typed in raw.",
    );
    await tick();

    expect(bodyOf(b.editor)).toBe(
      "First paragraph.\nSecond paragraph, typed in raw.",
    );
    // Same Y types: collaborators' carets anchored in them stay valid.
    expect(sharedBlocks()[1]).toBe(before[1]);
  });

  it("treats a room with no recorded version as unknown", async () => {
    const legacy = new Y.Doc();
    legacy.get("content", Y.XmlText).insert(0, "old body");
    rooms.set(ROOM, { doc: legacy, clients: 1 });

    const b = await openTab(S2, ["Body"]);

    expect(b.collab.getBaseSha()).toBe(UNKNOWN_BASE_SHA);
    expect(b.onOutdated).toHaveBeenCalledTimes(1);
  });

  it("starts fresh from Git once everyone has left the room", async () => {
    const a = await openTab(S1, ["Body"]);
    closeTab(a);

    const b = await openTab(S2, ["Body", "Appended in GitHub"]);

    expect(bodyOf(b.editor)).toBe("Body\nAppended in GitHub");
    expect(b.collab.getBaseSha()).toBe(S2);
    expect(b.onOutdated).not.toHaveBeenCalled();
  });

  it("survives StrictMode's mount, unmount, remount without a second init", async () => {
    await openTab(S1, ["Body"]);
    const editor = createPlateEditor({
      plugins: [
        YjsPlugin.configure({
          options: { providers: [memoryProvider] },
        }),
      ],
    });
    const onOutdated = vi.fn();
    const collab = createCollabBase(S1, { onOutdated, onAlone: vi.fn() });
    const join = () =>
      joinCollabRoom(editor, {
        id: ROOM,
        value: paragraphs("Body"),
        markdown: "Body",
        collab,
      });

    join().leave();
    const second = join();
    await second.ready;

    expect(bodyOf(editor)).toBe("Body");
    expect(rooms.get(ROOM)!.clients).toBe(2);
    expect(collab.getBaseSha()).toBe(S1);
    expect(onOutdated).not.toHaveBeenCalled();
    second.leave();
  });

  it("only lets the first join change the base", async () => {
    const collab = createCollabBase(S1, {
      onOutdated: vi.fn(),
      onAlone: vi.fn(),
    });
    const joined = { baseSha: S1, frontmatter: null, saved: null };
    collab.onRoomJoined(joined);
    collab.recordPublished(S3, SAVED);
    collab.onRoomJoined(joined);

    expect(collab.getBaseSha()).toBe(S3);
  });
});

const roomFrontmatter = () => {
  const map = rooms.get(ROOM)!.doc.getMap("frontmatter");
  const order = JSON.parse(map.get("\u0000order") as string) as string[];
  return Object.fromEntries(
    order.map((key) => [key, JSON.parse(map.get(key) as string)]),
  );
};

describe("frontmatter in the collaborative room", () => {
  it("seeds the room with the first tab's frontmatter", async () => {
    await openTab(S1, ["Body"], { title: "Hello", draft: false });

    expect(roomFrontmatter()).toEqual({ title: "Hello", draft: false });
  });

  it("shows a joiner the room's unpublished edits as unsaved", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    a.edit({ title: "Unpublished title" });
    await tick();

    const b = await openTab(S1, ["Body"], { title: "Hello" });

    expect(b.frontmatter.data).toEqual({ title: "Unpublished title" });
    expect(b.frontmatter.baseline).toEqual({ title: "Hello" });
    expect(b.collab.takeSavedBody()).toBe("Body");
    expect(b.collab.takeSavedBody()).toBeUndefined();
  });

  it("compares a joiner with what the room last published", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    a.edit({ title: "Published" });
    a.collab.recordPublished(S3, { data: { title: "Published" }, body: "New" });
    a.edit({ title: "Typed after publishing" });
    await tick();

    // Git may hold fields the publish stamped, so its copy is not the baseline.
    const b = await openTab(S3, ["New"], { title: "Published", draft: false });

    expect(b.frontmatter.data).toEqual({ title: "Typed after publishing" });
    expect(b.frontmatter.baseline).toEqual({ title: "Published" });
    expect(b.collab.takeSavedBody()).toBe("New");
  });

  it("compares a joiner with the draft saved from the room", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    a.edit({ title: "Draft" });
    a.collab.recordDraftSaved({ data: { title: "Draft" }, body: "Body" });
    await tick();

    const b = await openTab(S1, ["Body"], { title: "Draft" });

    expect(b.frontmatter.baseline).toEqual({ title: "Draft" });
    expect(b.frontmatter.data).toEqual({ title: "Draft" });
  });

  it("starts clean when the room's version was published by an older app", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    a.edit({ title: "Published elsewhere" });
    rooms.get(ROOM)!.doc.getMap("sitepins").set("baseSha", S3);
    await tick();

    const b = await openTab(S3, ["Body"], { title: "Published elsewhere" });

    expect(b.frontmatter.baseline).toEqual({ title: "Published elsewhere" });
    expect(b.collab.takeSavedBody()).toBeUndefined();
  });

  it("syncs live edits both ways without touching the baseline", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello", tags: ["a"] });
    const b = await openTab(S1, ["Body"], { title: "Hello", tags: ["a"] });

    a.edit({ ...a.frontmatter.data, title: "From A" });
    await tick();
    b.edit({ ...b.frontmatter.data, tags: ["a", "b"] });
    await tick();

    expect(a.frontmatter.data).toEqual({ title: "From A", tags: ["a", "b"] });
    expect(b.frontmatter.data).toEqual({ title: "From A", tags: ["a", "b"] });
    expect(b.frontmatter.baseline).toEqual({ title: "Hello", tags: ["a"] });
  });

  it("merges concurrent edits to different fields", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello", draft: true });
    const b = await openTab(S1, ["Body"], { title: "Hello", draft: true });

    a.edit({ title: "From A", draft: true });
    b.edit({ title: "Hello", draft: false });
    await tick();

    expect(roomFrontmatter()).toEqual({ title: "From A", draft: false });
  });

  it("never writes back text it only received, even when it renders late", async () => {
    const a = await openTab(S1, ["Body"], { title: "", draft: true });
    const b = await openTab(S1, ["Body"], { title: "", draft: true });

    for (const title of ["H", "He", "Hel"]) a.edit({ title, draft: true });
    const updates = vi.fn();
    rooms.get(ROOM)!.doc.on("update", updates);
    b.runEffects();
    await tick();

    expect(updates).not.toHaveBeenCalled();
    expect(a.frontmatter.data).toEqual({ title: "Hel", draft: true });
    expect(b.frontmatter.data).toEqual({ title: "Hel", draft: true });
  });

  it("still sends an edit that goes back to an earlier value", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    const b = await openTab(S1, ["Body"], { title: "Hello" });

    a.edit({ title: "Hello!" });
    a.edit({ title: "Hello!!" });
    b.runEffects();
    b.edit({ title: "Hello!" });
    a.runEffects();
    b.edit({ title: "Hello" });
    await tick();

    expect(a.frontmatter.data).toEqual({ title: "Hello" });
    expect(roomFrontmatter()).toEqual({ title: "Hello" });
  });

  it("does not undo a joiner's room copy with its older Git copy", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    a.edit({ title: "Unpublished title" });

    const b = await openTab(S1, ["Body"], { title: "Hello" });
    b.collab.pushFrontmatter({ title: "Hello" });
    b.runEffects();
    await tick();

    expect(roomFrontmatter()).toEqual({ title: "Unpublished title" });
  });

  it("keeps the field order and propagates a removed field", async () => {
    const a = await openTab(S1, ["Body"], {
      title: "Hello",
      date: "2026",
      draft: true,
    });
    const b = await openTab(S1, ["Body"], {
      title: "Hello",
      date: "2026",
      draft: true,
    });

    a.edit({ title: "Hello", draft: true });
    await tick();

    expect(Object.keys(b.frontmatter.data)).toEqual(["title", "draft"]);
    expect(roomFrontmatter()).toEqual({ title: "Hello", draft: true });
  });

  it("does not echo a remote edit back into the room", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    const b = await openTab(S1, ["Body"], { title: "Hello" });
    const updates = vi.fn();
    rooms.get(ROOM)!.doc.on("update", updates);

    a.edit({ title: "From A" });
    await tick();
    // useFrontmatterSync pushes every state change, including applied ones.
    b.collab.pushFrontmatter(b.frontmatter.data);
    await tick();

    expect(updates).toHaveBeenCalledTimes(1);
  });

  it("pushes edits made while disconnected when the editor rejoins", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    const b = await openTab(S1, ["Body"], { title: "Hello" });
    b.leave();
    b.frontmatter.data = { title: "Edited offline" };

    const editor = createPlateEditor({
      plugins: [
        YjsPlugin.configure({ options: { providers: [memoryProvider] } }),
      ],
    });
    const rejoin = joinCollabRoom(editor, {
      id: ROOM,
      value: paragraphs("Body"),
      markdown: "Body",
      collab: b.collab,
    });
    await rejoin.ready;
    await tick();

    expect(a.frontmatter.data).toEqual({ title: "Edited offline" });
    rejoin.leave();
  });
});

describe("discarding a saved draft", () => {
  const openDraft = async () => {
    const a = await openTab(S1, ["Draft body", "Draft only"], {
      title: "Draft",
      extra: "Draft field",
    });
    const b = await openTab(S1, ["Draft body", "Draft only"], {
      title: "Draft",
      extra: "Draft field",
    });
    return { a, b };
  };

  /** FileEditor remounts the editor with the Git version. */
  const discard = (tab: Tab, sha: string) => {
    closeTab(tab);
    return openTab(sha, ["Git body"], { title: "Git" }, true);
  };

  it("returns every open tab to the Git version", async () => {
    const { a, b } = await openDraft();
    b.edit({ title: "Typed in the other tab", extra: "Draft field" });
    await tick();

    const reopened = await discard(a, S1);
    await tick();

    for (const tab of [reopened, b]) {
      expect(bodyOf(tab.editor)).toBe("Git body");
      expect(tab.frontmatter.data).toEqual({ title: "Git" });
      expect(tab.frontmatter.baseline).toEqual({ title: "Git" });
      expect(tab.onOutdated).not.toHaveBeenCalled();
    }
    expect(roomFrontmatter()).toEqual({ title: "Git" });
    expect(b.onDiscard).toHaveBeenCalledTimes(1);
    expect(b.collab.takeSavedBody()).toBe("Git body");
    expect(reopened.collab.takeSavedBody()).toBe("Git body");
    expect(reopened.onDiscard).not.toHaveBeenCalled();
  });

  it("moves the room to the Git version it was replaced with", async () => {
    const { a, b } = await openDraft();

    const reopened = await discard(a, S2);
    await tick();

    expect(reopened.collab.getBaseSha()).toBe(S2);
    expect(b.collab.getBaseSha()).toBe(S2);
    expect(reopened.onOutdated).not.toHaveBeenCalled();
  });

  it("keeps later edits when the editor rejoins", async () => {
    const { a, b } = await openDraft();
    const reopened = await discard(a, S1);
    await tick();
    b.edit({ title: "Typed after the discard" });
    b.editor.tf.insertText(" edited", { at: { path: [0, 0], offset: 8 } });
    await tick();

    const rejoined = reopened.collab.onRoomJoined({
      baseSha: S1,
      frontmatter: null,
      saved: null,
    });

    expect(rejoined).toBe(false);
    expect(bodyOf(reopened.editor)).toBe("Git body edited");
    expect(b.frontmatter.baseline).toEqual({ title: "Git" });
    expect(b.onDiscard).toHaveBeenCalledTimes(1);
  });

  it("shows a later joiner the Git version as saved", async () => {
    const { a } = await openDraft();
    await discard(a, S1);
    await tick();

    const c = await openTab(S1, ["Git body"], { title: "Git" });

    expect(bodyOf(c.editor)).toBe("Git body");
    expect(c.frontmatter.data).toEqual({ title: "Git" });
    expect(c.frontmatter.baseline).toEqual({ title: "Git" });
  });

  it("is not reported for a publish or a saved draft", async () => {
    const { a, b } = await openDraft();

    a.collab.recordDraftSaved(SAVED);
    a.collab.recordPublished(S3, SAVED);
    await tick();

    expect(b.onDiscard).not.toHaveBeenCalled();
    expect(b.collab.takeSavedBody()).toBeDefined();
  });
});

describe("resetting with the page open in another tab", () => {
  it("restores the body and fields everywhere", async () => {
    const a = await openTab(S1, ["Body"], { title: "Hello" });
    const b = await openTab(S1, ["Body"], { title: "Hello" });
    b.edit({ title: "Typed" });
    b.editor.tf.insertText(" typed", { at: { path: [0, 0], offset: 4 } });
    await tick();
    expect(bodyOf(a.editor)).toBe("Body typed");

    a.frontmatter.data = a.frontmatter.baseline;
    a.collab.replaceRoom();
    await remount(a, ["Body"]);

    for (const tab of [a, b]) {
      expect(bodyOf(tab.editor)).toBe("Body");
      expect(tab.frontmatter.data).toEqual({ title: "Hello" });
    }
    expect(b.onDiscard).not.toHaveBeenCalled();
  });

  it("leaves the shared body alone when the editor only remounts", async () => {
    const a = await openTab(S1, ["Body"]);
    const b = await openTab(S1, ["Body"]);
    b.editor.tf.insertText(" typed", { at: { path: [0, 0], offset: 4 } });
    await tick();

    await remount(a, ["Body"]);

    expect(bodyOf(a.editor)).toBe("Body typed");
    expect(bodyOf(b.editor)).toBe("Body typed");
  });
});

describe("a room that answers too late", () => {
  const CONNECT_LATE = 40;

  // Plate gives up after 5 seconds; make that sooner than the late answer.
  beforeEach(() => {
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => realSetTimeout(fn, ms === 5000 ? 15 : ms)) as typeof setTimeout);
  });

  afterEach(() => {
    connectDelay = 5;
    vi.restoreAllMocks();
  });

  /** The room was opened with older text and has moved on since. */
  const openMovedRoom = async () => {
    const a = await openTab(S1, ["Old", "Second"], { title: "Hello" });
    applyMarkdownToEditor(a.editor, "New\n\nSecond");
    a.edit({ title: "Shared" });
    await tick();
    return a;
  };

  const waitForLateAnswer = () =>
    new Promise((resolve) => setTimeout(resolve, CONNECT_LATE * 2));

  it("keeps the slow tab alone instead of doubling the text", async () => {
    const a = await openMovedRoom();
    connectDelay = CONNECT_LATE;
    const b = await openTab(S1, ["New", "Second"], { title: "Hello" });
    await waitForLateAnswer();

    expect(bodyOf(b.editor)).toBe("New\nSecond");
    expect(bodyOf(a.editor)).toBe("New\nSecond");
    expect(b.frontmatter.data).toEqual({ title: "Hello" });
    expect(a.frontmatter.data).toEqual({ title: "Shared" });
    expect(b.onAlone).toHaveBeenCalledTimes(1);
    expect(b.collab.isShared()).toBe(false);
    expect(a.collab.isShared()).toBe(true);
    expect(rooms.get(ROOM)!.clients).toBe(1);
  });

  it("keeps the slow tab's typing out of the room and its own base", async () => {
    const a = await openMovedRoom();
    connectDelay = CONNECT_LATE;
    const b = await openTab(S2, ["New", "Second"], { title: "Hello" });
    b.editor.tf.insertText(" alone", { at: { path: [0, 0], offset: 3 } });
    b.edit({ title: "Alone" });
    await waitForLateAnswer();

    expect(bodyOf(b.editor)).toBe("New alone\nSecond");
    expect(bodyOf(a.editor)).toBe("New\nSecond");
    expect(a.frontmatter.data).toEqual({ title: "Shared" });
    expect(b.collab.getBaseSha()).toBe(S2);
  });

  it("stays alone when the editor remounts on a faster connection", async () => {
    const a = await openMovedRoom();
    connectDelay = CONNECT_LATE;
    const b = await openTab(S1, ["New", "Second"]);
    connectDelay = 5;
    await remount(b, ["Kept by the slow tab"]);

    expect(bodyOf(b.editor)).toBe("Kept by the slow tab");
    expect(bodyOf(a.editor)).toBe("New\nSecond");
    expect(b.onAlone).toHaveBeenCalledTimes(1);
  });

  it("does not connect for a page that was left while connecting", async () => {
    const a = await openMovedRoom();
    connectDelay = CONNECT_LATE;
    const opening = openTab(S1, ["New", "Second"]);
    await tick();
    const left = openTabs.at(-1)!;
    closeTab(left);
    await opening;
    await waitForLateAnswer();

    expect(rooms.get(ROOM)!.clients).toBe(1);
    expect(bodyOf(a.editor)).toBe("New\nSecond");
  });
});
