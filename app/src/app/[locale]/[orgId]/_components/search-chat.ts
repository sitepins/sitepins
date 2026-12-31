export type TChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Files whose contents were given to the model for this answer. */
  sources?: Array<{ path: string; href: string }>;
  /** Pre-answer phase shown while the placeholder is still empty. */
  status?: "reading";
  /** `content` is an error message, not an answer. */
  failed?: boolean;
};

export type TChatTurn = { question: TChatMessage; answer?: TChatMessage };

/** Pairs each question with its answer, oldest first. */
export function toChatTurns(messages: TChatMessage[]): TChatTurn[] {
  const turns: TChatTurn[] = [];
  for (const message of messages) {
    const last = turns.at(-1);
    if (message.role === "user") turns.push({ question: message });
    else if (last && !last.answer) last.answer = message;
  }
  return turns;
}

/** Drops questions that never got an answer, so errors aren't sent back to the model. */
export function answeredMessages(messages: TChatMessage[]): TChatMessage[] {
  return toChatTurns(messages).flatMap(({ question, answer }) =>
    answer?.content.trim() && !answer.failed ? [question, answer] : [],
  );
}
