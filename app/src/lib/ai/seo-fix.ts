export const SEO_FIX_CONTENT_LIMIT = 8000;

const BODY_FIELDS = ["content", "body", "markdown"];

/** A body fix replaces the whole post, so it is only safe if AI saw all of it. */
export function canApplySeoFix(field: string, content = ""): boolean {
  return (
    !BODY_FIELDS.includes(field) || content.length <= SEO_FIX_CONTENT_LIMIT
  );
}
