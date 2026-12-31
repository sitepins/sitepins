/** The chat transport throws the raw response body, which for our routes is `{ error }`. */
export function readAiError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : "";
  if (!message) return fallback;
  try {
    const body = JSON.parse(message);
    return typeof body?.error === "string" && body.error
      ? body.error
      : fallback;
  } catch {
    return message.startsWith("<") ? fallback : message;
  }
}
