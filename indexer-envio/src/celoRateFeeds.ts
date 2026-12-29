import celoRateFeeds from "../config/celo-rate-feeds.json" with { type: "json" };

/** Celo's SortedOracles history holds years of reports for feeds no pool reads
 * (CELO/BRL, CELO/EUR, …). Envio counts every fetched event against the plan
 * limit, so the indexer subscribes only to the listed feeds: the filter becomes
 * part of the log query and skipped events are never fetched.
 *
 * A pool on an unlisted feed gets no oracle updates. README.md § "Adding a Celo
 * pool" has the steps, and scripts/checkPoolRateFeeds.mjs finds a missed one.
 * Other chains carry no such load and stay unfiltered. */
const CELO_CHAIN_ID = 42220;

const POOL_FEEDS = Object.keys(celoRateFeeds.poolFeeds) as `0x${string}`[];
const BREAKER_DEPENDENCY_FEEDS = Object.keys(
  celoRateFeeds.breakerDependencyFeeds,
) as `0x${string}`[];

type WhereArgs = { chain: { id: number } };

/** For OracleReported and OracleReportRemoved, whose handlers write nothing for a
 * feed without a pool. Both need the same filter: a removal of a reporter whose
 * report was skipped would stop the indexer. */
export const oracleReportedWhere = ({ chain }: WhereArgs) =>
  chain.id === CELO_CHAIN_ID ? { params: { token: POOL_FEEDS } } : true;

/** False for a feed whose reports `oracleReportedWhere` skips. */
export const oracleReportsFetched = (chainId: number, feed: string) =>
  chainId !== CELO_CHAIN_ID || feed in celoRateFeeds.poolFeeds;

/** MedianUpdated also mirrors the median into the feed's BreakerConfig rows,
 * including those of a feed that only another feed's breaker depends on. */
export const medianUpdatedWhere = ({ chain }: WhereArgs) =>
  chain.id === CELO_CHAIN_ID
    ? { params: { token: [...POOL_FEEDS, ...BREAKER_DEPENDENCY_FEEDS] } }
    : true;
