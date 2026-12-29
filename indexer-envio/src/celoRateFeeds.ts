import celoRateFeeds from "../config/celo-rate-feeds.json" with { type: "json" };

/** Celo's SortedOracles still carries years of reports for feeds no pool reads
 * (CELO/BRL, CELO/EUR, …). Envio counts every fetched event against the plan
 * limit, so the two high-volume events subscribe only to the listed feeds: the
 * filter becomes part of the log query and skipped events are never fetched.
 *
 * A pool on an unlisted feed gets no oracle updates. The `check:pool-rate-feeds`
 * package script compares the list with the live pools; README.md § "Adding a Celo pool" has
 * the steps. Other chains have no unused feeds and stay unfiltered. */
const CELO_CHAIN_ID = 42220;

const POOL_FEEDS = Object.keys(celoRateFeeds.poolFeeds) as `0x${string}`[];
const BREAKER_DEPENDENCY_FEEDS = Object.keys(
  celoRateFeeds.breakerDependencyFeeds,
) as `0x${string}`[];

type WhereArgs = { chain: { id: number } };

/** The OracleReported handler returns before any write when a feed has no pool. */
export const oracleReportedWhere = ({ chain }: WhereArgs) =>
  chain.id === CELO_CHAIN_ID ? { params: { token: POOL_FEEDS } } : true;

/** MedianUpdated also mirrors the median into the feed's BreakerConfig rows,
 * including those of a feed that only another feed's breaker depends on. */
export const medianUpdatedWhere = ({ chain }: WhereArgs) =>
  chain.id === CELO_CHAIN_ID
    ? { params: { token: [...POOL_FEEDS, ...BREAKER_DEPENDENCY_FEEDS] } }
    : true;
