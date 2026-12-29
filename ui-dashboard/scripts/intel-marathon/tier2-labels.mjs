import {
  guardedLabelWrite,
  isArkhamSourced,
  labelWasWritten,
} from "./tier1-writes.mjs";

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

/**
 * Merge this pass's tags into the label, then store the deep record. `existing`
 * dates from the start of the run: a label someone added or edited since then
 * is never replaced. If the row changed but is still Arkham's (another refresh
 * ran), merge into the new version instead. The deep record marks the address
 * as done, so it comes last: a run that dies earlier starts this address over.
 * Returns the written label, or null when it was kept.
 */
export async function writeTier2Result({
  pipeline,
  address,
  derived,
  existing,
  deepJson,
}) {
  let written = null;
  let current = existing;
  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = mergeTier2Label(derived, current);
    if (!entry) break;
    const [reply] = await pipeline([
      guardedLabelWrite(address, entry, current),
    ]);
    if (labelWasWritten(reply)) {
      written = entry;
      break;
    }
    const [row] = await pipeline([["HGET", "labels", address]]);
    current = row?.result ? JSON.parse(row.result) : null;
    // Deleted during the run: that was a person's decision too.
    if (!current) break;
  }
  await pipeline([["HSET", "intel_deep", address, deepJson]]);
  return written;
}
