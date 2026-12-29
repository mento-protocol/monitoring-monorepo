import { isArkhamSourced } from "./tier1-writes.mjs";

/** The label row for a Tier 2 result, or null when `existing` is a manual
 * label, which this pass must not touch. */
export function mergeTier2Label(derived, existing, now = () => new Date()) {
  if (existing && !isArkhamSourced(existing)) return null;
  // Cap precedence: this pass's forensic ctp:/type: tags, then the entry's
  // existing tags (which may carry prior curated or forensic content), then
  // the raw Arkham id dump last — so the 20-tag cap always drops raw ids
  // before anything curated (mirrors the tier1 buildWriteEntry ordering).
  const mergedTags = new Set([
    ...derived.tags,
    ...(existing?.tags ?? []),
    ...(derived.arkhamTags ?? []),
  ]);
  const timestamp = now().toISOString();
  return {
    // Tags-only entries keep an empty name (rendered as "—"); never stuff a
    // junk "(unknown)" placeholder over the visible address.
    name: existing?.name || derived.name || "",
    tags: Array.from(mergedTags)
      .slice(0, 20)
      .map((t) => String(t).slice(0, 50)),
    notes: existing?.notes ?? null,
    isPublic: existing?.isPublic ?? false,
    source: "arkham",
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
}
