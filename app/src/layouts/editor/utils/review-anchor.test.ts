import { describe, expect, it } from "vitest";
import { getReviewAnchor } from "./review-anchor";

describe("getReviewAnchor", () => {
  it("leaves the change alone when the menu fits below it", () => {
    const change = { top: 100, bottom: 400 };
    expect(getReviewAnchor(change, 800)).toEqual(change);
  });

  it("keeps the whole change as anchor when the menu has to go above", () => {
    const change = { top: 370, bottom: 704 };
    expect(getReviewAnchor(change, 767)).toEqual(change);
  });

  it("keeps the menu on screen when the change fills it", () => {
    expect(getReviewAnchor({ top: -50, bottom: 1200 }, 800)).toEqual({
      top: -50,
      bottom: 600,
    });
  });

  it("keeps the menu on screen when the change is scrolled away", () => {
    expect(getReviewAnchor({ top: -500, bottom: -200 }, 800).bottom).toBe(0);
    expect(getReviewAnchor({ top: 900, bottom: 1100 }, 800).top).toBe(800);
  });
});
