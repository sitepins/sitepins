"use client";

import { toast } from "@/components/ui/toast";
import { aiChatPlugin } from "@/editor/plugins/ai-kit";
import { getAICredential } from "@/lib/ai/ai-credential";
import { readAiError } from "@/lib/ai/read-ai-error";
import { type UseChatHelpers, useChat as useBaseChat } from "@ai-sdk/react";
import { AIChatPlugin } from "@platejs/ai/react";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { useTranslations } from "next-intl";
import { useEditorRef, usePluginOption } from "platejs/react";
import * as React from "react";

export type TToolName = "comment" | "edit" | "generate";

export type TComment = {
  comment: {
    blockId: string;
    comment: string;
    content: string;
  } | null;
  status: "finished" | "streaming";
};

export type TMessageDataPart = {
  toolName: TToolName;
  comment?: TComment;
};

export type TChat = UseChatHelpers<TChatMessage>;

export type TChatMessage = UIMessage<Record<string, never>, TMessageDataPart>;

export const useAiCommand = () => {
  const tEditorSeo = useTranslations("editor.seo");
  const editor = useEditorRef();
  const options = usePluginOption(aiChatPlugin, "chatOptions");

  const baseChat = useBaseChat<TChatMessage>({
    id: "editor",
    transport: new DefaultChatTransport({
      api: options.api || "/api/ai/command",
      body: {
        ...(getAICredential() || {}),
      },
    }),
    onData(data) {
      if (data.type === "data-toolName") {
        editor.setOption(AIChatPlugin, "toolName", data.data);
      }
      if (
        data.type === "data-comment" &&
        data.data &&
        data.data.status === "finished"
      ) {
        editor.getApi(BlockSelectionPlugin).blockSelection.deselect();
        return;
      }
    },
    onError(error) {
      toast.error(readAiError(error, tEditorSeo("ai.error")));
      // Without this the menu offers to accept a result that never came.
      editor.getOption(AIChatPlugin, "chat").setMessages?.([]);
    },
    ...options,
  });

  React.useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    editor.setOption(AIChatPlugin, "chat", baseChat as any);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseChat.status, baseChat.messages, baseChat.error]);

  return baseChat;
};
