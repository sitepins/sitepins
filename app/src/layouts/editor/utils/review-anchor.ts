type TVerticalSpan = { top: number; bottom: number };

const MENU_SPACE = 200;

/**
 * Where to hang the Accept/Discard menu so it never covers the change: below
 * it, else above it, else over its last lines when the change fills the screen.
 */
export function getReviewAnchor(
  change: TVerticalSpan,
  viewportHeight: number,
): TVerticalSpan {
  const lowest = viewportHeight - MENU_SPACE;
  const top = Math.min(change.top, viewportHeight);
  const bottom = Math.max(change.bottom, 0);
  if (bottom <= lowest || top >= MENU_SPACE) return { top, bottom };
  return { top, bottom: Math.max(top, lowest) };
}
