import { getRedis } from "./redis";
import { encodeLabelFields, LABELS_KEY } from "./address-label-fields";

// Re-export all isomorphic types and utilities from the shared module.
// This keeps backward-compat for existing imports from "@/lib/address-labels"
// while allowing client components to import directly from
// "@/lib/address-labels-shared" without pulling in Redis.
export {
  type AddressEntry,
  type AddressEntryRecord,
  type AddressLabelsSnapshot,
  type ImportedCounts,
  ARKHAM_TAG,
  MINIPAY_SOURCE,
  derivePreservedSource,
  mergeEntries,
  upgradeEntry,
  upgradeEntries,
  sanitizeEntry,
} from "./address-labels-shared";

import {
  isArkhamSourced,
  upgradeEntry,
  upgradeEntries,
  type AddressEntry,
} from "./address-labels-shared";

// Data access helpers (all server-side)
// Keep individual HMGET payloads bounded for Upstash request-size/backpressure limits.
const HMGET_CHUNK_SIZE = 1000;

function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Read every label as a flat address → entry map.
 */
export async function getLabels(): Promise<Record<string, AddressEntry>> {
  const redis = getRedis();
  const raw =
    await redis.hgetall<Record<string, Record<string, unknown>>>(LABELS_KEY);
  return raw ? upgradeEntries(raw as Record<string, unknown>) : {};
}

/**
 * Read a single address entry. Cheaper than `getLabels()` for the common
 * "look up prior entry to preserve provenance/createdAt" pattern in the
 * PUT handler — one HGET vs HGETALL of the entire hash.
 */
export async function getLabel(address: string): Promise<AddressEntry | null> {
  const redis = getRedis();
  const lower = address.toLowerCase();
  const flat = await redis.hget<Record<string, unknown>>(LABELS_KEY, lower);
  if (flat) return upgradeEntry(flat);
  return null;
}

/**
 * Read labels for a bounded address set. This avoids full-hash HGETALL for
 * cron jobs that only need presence checks for discovered candidates.
 */
export async function getLabelsForAddresses(
  addresses: readonly string[],
): Promise<Record<string, AddressEntry>> {
  if (addresses.length === 0) return {};

  const redis = getRedis();
  const result: Record<string, AddressEntry> = {};
  const unique = Array.from(
    new Set(addresses.map((address) => address.toLowerCase())),
  );

  for (const batch of chunk(unique, HMGET_CHUNK_SIZE)) {
    // Chunks are independent, but serializing avoids dispatching multiple
    // large HMGETs to Upstash at once when discovery returns a big universe.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const raw = await redis.hmget<Record<string, Record<string, unknown>>>(
      LABELS_KEY,
      ...batch,
    );
    for (const [address, entry] of Object.entries(raw ?? {})) {
      if (typeof entry === "object" && entry !== null) {
        result[address.toLowerCase()] = upgradeEntry(
          entry as Record<string, unknown>,
        );
      }
    }
  }

  return result;
}

export async function upsertEntry(
  address: string,
  entry: Omit<AddressEntry, "updatedAt">,
): Promise<void> {
  const redis = getRedis();
  const now = new Date().toISOString();
  const value: AddressEntry = {
    ...entry,
    // Preserve caller-supplied createdAt (read from prior entry); fall back
    // to `now` for first-time writes.
    createdAt: entry.createdAt ?? now,
    updatedAt: now,
  };
  const lower = address.toLowerCase();
  await redis.hset(LABELS_KEY, { [lower]: JSON.stringify(value) });
}

/** Like `upsertEntry`, but writes nothing and returns false when the address
 * already has an entry. The check and the write are one Redis script. */
export async function createEntry(
  address: string,
  entry: Omit<AddressEntry, "updatedAt" | "createdAt">,
): Promise<boolean> {
  const now = new Date().toISOString();
  const written = await importLabelsIfAbsent({
    [address]: { ...entry, createdAt: now, updatedAt: now },
  });
  return written === 1;
}

export async function deleteLabel(address: string): Promise<void> {
  const redis = getRedis();
  const lower = address.toLowerCase();
  await redis.hdel(LABELS_KEY, lower);
}

/**
 * Bulk import a batch of labels. Same shape as `upsertEntry` but as a single
 * HSET call so an N-entry import is one round trip.
 */
export async function importLabels(
  labels: Record<string, AddressEntry>,
): Promise<void> {
  const entries = Object.entries(labels);
  if (entries.length === 0) return;

  const redis = getRedis();
  const fields = encodeLabelFields(entries);
  await redis.hset(LABELS_KEY, fields);
}

const HSET_IF_ABSENT_SCRIPT = `
local written = 0
for i = 1, #ARGV, 2 do
  local field = ARGV[i]
  local value = ARGV[i + 1]
  if redis.call("HGET", KEYS[1], field) == false then
    redis.call("HSET", KEYS[1], field, value)
    written = written + 1
  end
end
return written
`;

/**
 * Insert labels only for addresses that are still unlabeled at write time.
 * Used by background provenance jobs where the pre-filter read can race with
 * a user/manual label write.
 */
export async function importLabelsIfAbsent(
  labels: Record<string, AddressEntry>,
): Promise<number> {
  const entries = Object.entries(labels);
  if (entries.length === 0) return 0;

  const redis = getRedis();
  const fields = encodeLabelFields(entries);
  const argv = Object.entries(fields).flatMap(([field, value]) => [
    field,
    value,
  ]);
  const written = await redis.eval(HSET_IF_ABSENT_SCRIPT, [LABELS_KEY], argv);
  return Number(written);
}

const HSET_ARKHAM_REFRESH_IF_UNCHANGED_SCRIPT = `
local written = 0
for i = 1, #ARGV, 3 do
  local field = ARGV[i]
  local expected_updated_at = ARGV[i + 1]
  local value = ARGV[i + 2]
  local current = redis.call("HGET", KEYS[1], field)
  if current ~= false then
    local ok, parsed = pcall(cjson.decode, current)
    if ok and type(parsed) == "table" then
      local is_arkham = parsed["source"] == "arkham"
      local tags = parsed["tags"]
      if not is_arkham and type(tags) == "table" then
        for _, tag in ipairs(tags) do
          if tag == "arkham" then
            is_arkham = true
            break
          end
        end
      end
      local raw_updated_at = parsed["updatedAt"]
      local current_updated_at = type(raw_updated_at) == "string" and raw_updated_at or ""
      if is_arkham and current_updated_at == expected_updated_at then
        redis.call("HSET", KEYS[1], field, value)
        written = written + 1
      end
    end
  end
end
return written
`;

/**
 * Refresh Arkham-sourced labels only when the current stored row still matches
 * the row read by the refresh worker. If a user edits a label after the worker
 * read but before this write, the compare-and-set skips it instead of
 * overwriting the user's newer fields. Deleted rows are skipped for the same
 * reason: deletion wins over a stale refresh.
 */
export async function importArkhamRefreshLabelsIfUnchanged(
  labels: Record<string, AddressEntry>,
  expectedUpdatedAt: Record<string, string>,
): Promise<number> {
  const entries = Object.entries(labels).filter(([address, entry]) => {
    const expected = expectedUpdatedAt[address.toLowerCase()];
    return expected !== undefined && isArkhamSourced(entry);
  });
  if (entries.length === 0) return 0;

  const redis = getRedis();
  const fields = encodeLabelFields(entries);
  const argv = entries.flatMap(([address]) => {
    const lower = address.toLowerCase();
    return [lower, expectedUpdatedAt[lower]!, fields[lower]!];
  });
  const written = await redis.eval(
    HSET_ARKHAM_REFRESH_IF_UNCHANGED_SCRIPT,
    [LABELS_KEY],
    argv,
  );
  return Number(written);
}
