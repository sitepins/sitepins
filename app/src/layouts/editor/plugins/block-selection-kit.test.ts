import { BlockSelectionPlugin } from "@platejs/selection/react";
import { TElement } from "platejs";
import { createPlateEditor } from "platejs/react";
import { describe, expect, it } from "vitest";
import { BlockSelectionKit } from "./block-selection-kit";
import { BaseEditorKit } from "./editor-base-kit";

const paragraph = (text: string): TElement => ({
  type: "p",
  children: [{ text }],
});

const image: TElement = {
  type: "img",
  url: "/a.png",
  children: [{ text: "" }],
};

const openEditor = (body: TElement[], path: number[]) => {
  const editor = createPlateEditor({
    plugins: [...BaseEditorKit, ...BlockSelectionKit],
    value: body,
  });
  editor.tf.select({ path, offset: 1 });
  return editor;
};

const selectedText = (editor: ReturnType<typeof openEditor>) =>
  editor.api.string(editor.selection!);

describe("select all", () => {
  it("selects the whole body, so typing replaces it", () => {
    const editor = openEditor([paragraph("One"), paragraph("Two")], [1, 0]);
    editor.tf.selectAll();
    expect(selectedText(editor)).toBe("OneTwo");

    editor.tf.insertText("New");
    expect(editor.api.string([])).toBe("New");
  });

  it("keeps the selection when pressed again", () => {
    const editor = openEditor([paragraph("One"), paragraph("Two")], [1, 0]);
    editor.tf.selectAll();
    editor.tf.selectAll();

    expect(selectedText(editor)).toBe("OneTwo");
    expect(editor.getOption(BlockSelectionPlugin, "selectedIds")?.size).toBe(0);
  });

  it("selects a code block before the whole body", () => {
    const code: TElement = {
      type: "code_block",
      children: [{ type: "code_line", children: [{ text: "code" }] }],
    };
    const editor = openEditor([paragraph("One"), code], [1, 0, 0]);
    editor.tf.selectAll();
    expect(selectedText(editor)).toBe("code");

    editor.tf.selectAll();
    expect(selectedText(editor)).toBe("Onecode");
  });

  it("types over a body that starts and ends with an image", () => {
    const editor = openEditor([image, paragraph("One"), image], [1, 0]);
    editor.tf.selectAll();
    editor.tf.insertText("New");

    expect(editor.children).toHaveLength(1);
    expect(editor.api.string([])).toBe("New");
  });
});
