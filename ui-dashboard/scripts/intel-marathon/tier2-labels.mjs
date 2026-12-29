import {
  guardedLabelWrite,
  isArkhamSourced,
  labelWasWritten,
} from "./tier1-writes.mjs";

/**
 * The label row for a Tier 2 result, or null when `existing` is a manual label,
 * which this pass must not touch. `before` is the row as the run first read it,
 * given only when it changed since. An edit in the dashboard keeps the Arkham
 * source, so that merge only adds: the name stays, someone's own tags stay
 * first, and a tag missing from `existing` but not from `before` stays removed.
 */
export function mergeTier2Label(derived, existing, before) {
  if (existing && !isArkhamSourced(existing)) return null;
  const current = existing?.tags ?? [];
  const arkhamTags = derived.arkhamTags ?? [];
  // Cap precedence: this pass's forensic ctp:/type: tags, then the entry's
  // existing tags (which may carry prior curated or forensic content), then
  // the raw Arkham id dump last — so the 20-tag cap always drops raw ids
  // before anything curated (mirrors the tier1 buildWriteEntry ordering).
  const tags = before
    ? [
        ...current.filter((tag) => !arkhamTags.includes(tag)),
        ...derived.tags,
        ...arkhamTags,
      ].filter((tag) => current.includes(tag) || !before.tags?.includes(tag))
    : [...derived.tags, ...current, ...arkhamTags];
  const timestamp = new Date().toISOString();
  return {
    // Tags-only entries keep an empty name (rendered as "—"); never stuff a
    // junk "(unknown)" placeholder over the visible address.
    name: existing?.name || (!before && derived.name) || "",
    tags: Array.from(new Set(tags))
      .slice(0, 20)
      .map((t) => String(t).slice(0, 50)),
    notes: existing?.notes ?? null,
    isPublic: existing?.isPublic ?? false,
    source: "arkham",
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };
}

/**
 * Merge this pass's tags into the label, then store the deep record. `existing`
 * dates from the start of the run: a label someone added or edited since then
 * is never replaced. If the row changed but is still Arkham's, add the tags to
 * the new version instead. The deep record marks the address
 * as done, so it comes last, and not at all when every attempt met a new
 * version. Returns `done` and the written label, or null when it was kept.
 */
export async function writeTier2Result({
  pipeline,
  address,
  derived,
  existing,
  deepJson,
}) {
  let label = null;
  let entry = mergeTier2Label(derived, existing);
  let current = existing;
  for (let attempt = 0; entry; attempt++) {
    if (attempt === 3) return { done: false, label };
    const [reply] = await pipeline([
      guardedLabelWrite(address, entry, current),
    ]);
    if (labelWasWritten(reply)) {
      label = entry;
      break;
    }
    const [row] = await pipeline([["HGET", "labels", address]]);
    current = row?.result ? JSON.parse(row.result) : null;
    // A row deleted during the run stays deleted, like any other edit.
    entry = current && mergeTier2Label(derived, current, existing ?? {});
  }
  await pipeline([["HSET", "intel_deep", address, deepJson]]);
  return { done: true, label };
}
