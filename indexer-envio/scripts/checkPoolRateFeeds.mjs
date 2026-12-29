#!/usr/bin/env node
/**
 * checkPoolRateFeeds.mjs: every live Celo pool must have its rate feed in
 * config/celo-rate-feeds.json.
 *
 * The indexer fetches Celo OracleReported/MedianUpdated logs only for the feeds
 * in that file (src/celoRateFeeds.ts). A pool on another feed is still indexed
 * from its factory event but gets no oracle updates. This check reads the
 * production indexer, so the daily "Integration Probes" workflow runs it, not
 * PR CI. Exits 0 when covered, 1 otherwise, including when it cannot tell.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CELO_CHAIN_ID = 42220;
const ROW_LIMIT = 1000;
const QUERY = `{
  Pool(where: { chainId: { _eq: ${CELO_CHAIN_ID} } }, limit: ${ROW_LIMIT}) {
    id
    referenceRateFeedID
  }
  RateFeedDependency(where: { chainId: { _eq: ${CELO_CHAIN_ID} } }, limit: ${ROW_LIMIT}) {
    id
  }
}`;

/** Returns one problem per uncovered pool or breaker dependency of a pool feed.
 * RateFeedDependency ids are `{chainId}-{feed}-{dependsOnFeed}`. */
export function findUncoveredFeeds({ Pool, RateFeedDependency }, lists) {
  if (Pool.length === 0) return ["the indexer returned no Celo pools"];
  if (Pool.length >= ROW_LIMIT || RateFeedDependency.length >= ROW_LIMIT) {
    return [`the indexer returned ${ROW_LIMIT} rows; page the query`];
  }
  const poolFeeds = new Set(Object.keys(lists.poolFeeds));
  const medianFeeds = new Set([
    ...poolFeeds,
    ...Object.keys(lists.breakerDependencyFeeds),
  ]);
  return [
    ...Pool.filter((pool) => !poolFeeds.has(pool.referenceRateFeedID)).map(
      (pool) =>
        `pool ${pool.id} uses unlisted rate feed ${pool.referenceRateFeedID || "(unknown)"}`,
    ),
    ...RateFeedDependency.filter(({ id }) => {
      const [, feed, dependsOn] = id.split("-");
      return poolFeeds.has(feed) && !medianFeeds.has(dependsOn);
    }).map(({ id }) => `breaker dependency ${id} uses an unlisted rate feed`),
  ];
}

async function main() {
  const url =
    process.env.INTEGRATION_PROBES_HASURA_URL?.trim() ||
    process.env.NEXT_PUBLIC_HASURA_URL?.trim();
  if (!url) throw new Error("set NEXT_PUBLIC_HASURA_URL");
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`the indexer answered ${response.status}`);
  const { data, errors } = await response.json();
  if (errors || !data) {
    throw new Error(`the query failed: ${JSON.stringify(errors)}`);
  }
  const lists = JSON.parse(
    readFileSync(
      new URL("../config/celo-rate-feeds.json", import.meta.url),
      "utf8",
    ),
  );
  const problems = findUncoveredFeeds(data, lists);
  if (problems.length > 0) {
    throw new Error(
      `${problems.join("\n")}\nSee indexer-envio/README.md, "Adding a Celo pool".`,
    );
  }
  console.log(`All ${data.Pool.length} Celo pools have a listed rate feed.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`check:pool-rate-feeds: ${error.message}`);
    process.exitCode = 1;
  });
}
