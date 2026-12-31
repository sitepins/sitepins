import { describe, expect, it } from "vitest";
import { canApplySeoFix, SEO_FIX_CONTENT_LIMIT } from "./seo-fix";

describe("canApplySeoFix", () => {
  const tooLong = "a".repeat(SEO_FIX_CONTENT_LIMIT + 1);

  it("allows replacing a post that AI read in full", () => {
    expect(canApplySeoFix("content", "a".repeat(SEO_FIX_CONTENT_LIMIT))).toBe(
      true,
    );
    expect(canApplySeoFix("content")).toBe(true);
  });

  it.each(["content", "body", "markdown"])(
    "refuses to replace a longer post through %s",
    (field) => {
      expect(canApplySeoFix(field, tooLong)).toBe(false);
    },
  );

  it("still allows single fields on a long post", () => {
    expect(canApplySeoFix("title", tooLong)).toBe(true);
  });
});
