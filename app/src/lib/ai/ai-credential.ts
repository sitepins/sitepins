import { STORAGE_PREFIX } from "@/lib/brand";

export function getAICredential():
  | {
      provider: string;
      model: string;
      apiKey: string;
      autocomplete: boolean;
      editorAi: boolean;
    }
  | undefined {
  if (typeof window !== "object") return undefined;
  try {
    const provider = localStorage.getItem(`${STORAGE_PREFIX}-ai-provider`);
    const model = localStorage.getItem(`${STORAGE_PREFIX}-ai-model`);
    const apiKey = localStorage.getItem(`${STORAGE_PREFIX}-ai-apiKey`);
    const autocomplete =
      localStorage.getItem(`${STORAGE_PREFIX}-ai-autocomplete`) !== "false";
    const editorAi =
      localStorage.getItem(`${STORAGE_PREFIX}-ai-editor`) !== "false";

    if (
      typeof provider !== "string" ||
      typeof model !== "string" ||
      typeof apiKey !== "string"
    ) {
      throw new Error("Invalid AI Credential");
    }
    return {
      provider,
      model,
      apiKey,
      autocomplete,
      editorAi,
    };
  } catch {}
  return undefined;
}
