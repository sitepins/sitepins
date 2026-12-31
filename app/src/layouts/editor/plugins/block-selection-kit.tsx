"use client";

import { AIChatPlugin } from "@platejs/ai/react";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { getPluginTypes, isHotkey, KEYS, RangeApi } from "platejs";
import { BlockSelection } from "../plate-ui/block-selection";

export const BlockSelectionKit = [
  BlockSelectionPlugin.configure(({ editor }) => ({
    options: {
      // It focuses a hidden input, which clears the blocks it just selected.
      disableSelectAll: true,
      enableContextMenu: true,
      isSelectable: (element) =>
        !getPluginTypes(editor, [KEYS.column, KEYS.codeLine, KEYS.td]).includes(
          element.type,
        ),
      onKeyDownSelecting: (editor, e) => {
        if (isHotkey("mod+j")(e)) {
          editor.getApi(AIChatPlugin).aiChat.show();
        }
      },
    },
    render: {
      belowRootNodes: (props) => {
        if (!props.attributes.className?.includes("slate-selectable"))
          return null;

        return (
          <BlockSelection
            {...(props as unknown as React.ComponentProps<
              typeof BlockSelection
            >)}
          />
        );
      },
    },
  })).overrideEditor(({ editor, tf: { insertText, selectAll } }) => ({
    transforms: {
      insertText: (text, options) => {
        // Slate drops text typed over a selection that starts or ends in a void.
        if (
          !options?.at &&
          editor.selection &&
          editor.api.isExpanded() &&
          RangeApi.edges(editor.selection).some((at) => editor.api.void({ at }))
        ) {
          editor.tf.deleteFragment();
        }
        insertText(text, options);
      },
      selectAll: () => {
        // Code blocks and tables select their own content first.
        if (!selectAll()) editor.tf.select([]);
        return true;
      },
    },
  })),
];
