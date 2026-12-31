import { describe, expect, it } from "vitest";
import { formatFileSize } from "./format-file-size";

describe("formatFileSize", () => {
  it.each([
    [0, "0 B"],
    [512, "512 B"],
    [1024, "1.0 KB"],
    [250_000, "244.1 KB"],
    [5 * 1024 * 1024, "5.0 MB"],
  ])("formats %i bytes as %s", (bytes, label) => {
    expect(formatFileSize(bytes)).toBe(label);
  });
});
