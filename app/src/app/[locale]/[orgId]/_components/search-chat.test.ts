import { describe, expect, it } from "vitest";
import { answeredMessages, TChatMessage, toChatTurns } from "./search-chat";

const user = (id: string): TChatMessage => ({
  id,
  role: "user",
  content: `question ${id}`,
});
const assistant = (
  id: string,
  extra: Partial<TChatMessage> = {},
): TChatMessage => ({
  id,
  role: "assistant",
  content: `answer ${id}`,
  ...extra,
});

describe("toChatTurns", () => {
  it("keeps each answer with its own question", () => {
    const turns = toChatTurns([
      user("1"),
      assistant("1a"),
      user("2"),
      assistant("2a"),
    ]);
    expect(turns.map((t) => [t.question.id, t.answer?.id])).toEqual([
      ["1", "1a"],
      ["2", "2a"],
    ]);
  });

  it("keeps a stopped question without borrowing the next answer", () => {
    const turns = toChatTurns([user("1"), user("2"), assistant("2a")]);
    expect(turns.map((t) => [t.question.id, t.answer?.id])).toEqual([
      ["1", undefined],
      ["2", "2a"],
    ]);
  });
});

describe("answeredMessages", () => {
  it("leaves out failed, empty and stopped questions", () => {
    const history = answeredMessages([
      user("1"),
      assistant("1a"),
      user("2"),
      assistant("2a", { failed: true }),
      user("3"),
      assistant("3a", { content: " " }),
      user("4"),
    ]);
    expect(history.map((m) => m.id)).toEqual(["1", "1a"]);
  });
});
