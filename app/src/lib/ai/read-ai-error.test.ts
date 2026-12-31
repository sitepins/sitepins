import { describe, expect, it } from "vitest";
import { readAiError } from "./read-ai-error";

describe("readAiError", () => {
  it("reads the message our routes send", () => {
    expect(
      readAiError(
        new Error('{"error":"Invalid API key","code":"x"}'),
        "Failed",
      ),
    ).toBe("Invalid API key");
  });

  it("keeps a plain message from the stream", () => {
    expect(readAiError(new Error("Rate limit exceeded"), "Failed")).toBe(
      "Rate limit exceeded",
    );
  });

  it.each([
    ["an empty body", new Error("")],
    ["an HTML error page", new Error("<!DOCTYPE html><html></html>")],
    ["JSON without a message", new Error("{}")],
    ["something that is not an error", "boom"],
  ])("falls back for %s", (_name, error) => {
    expect(readAiError(error, "Failed")).toBe("Failed");
  });
});
