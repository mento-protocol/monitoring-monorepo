import { existsSync, readFileSync, writeFileSync } from "node:fs";

function normalizeLimit(limit) {
  if (!Number.isFinite(limit)) return 0;
  return Math.max(0, Math.trunc(limit));
}

export async function selectTier2Queue(ranked, limit, hasDeepRecord) {
  const target = normalizeLimit(limit);
  const queue = [];
  let skipResume = 0;

  for (const candidate of ranked) {
    if (queue.length >= target) break;
    if (await hasDeepRecord(candidate.address)) {
      skipResume += 1;
      continue;
    }
    queue.push(candidate);
  }

  return { queue, skipResume };
}

/**
 * Put addresses that failed in an earlier run last, so that they cannot use up
 * every run's limit. One that today's candidate queries no longer return is
 * added back, or it would never be retried.
 */
export function orderByEarlierFailure(ranked, failed) {
  const known = new Set(ranked.map((candidate) => candidate.address));
  return [
    ...ranked.filter((candidate) => !failed.has(candidate.address)),
    ...ranked.filter((candidate) => failed.has(candidate.address)),
    ...[...failed]
      .filter((address) => !known.has(address))
      .map((address) => ({ address, priority: 6, sources: ["retry"] })),
  ];
}

/** The addresses that failed, kept in `file` between runs. */
export function openFailureList(file) {
  const failed = new Set(
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [],
  );
  const save = () => writeFileSync(file, JSON.stringify([...failed]));
  return {
    failed,
    add(address) {
      // Last failed, last retried.
      failed.delete(address);
      failed.add(address);
      save();
    },
    remove(address) {
      if (failed.delete(address)) save();
    },
  };
}
