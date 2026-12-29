import { isVirtualPool, type Pool } from "./types";
import type { Network } from "./networks";
import { truncateAddress, parseWei } from "./format";

// Network-aware helpers

/** All entries here must also appear in USD_PEGGED_SYMBOLS below. */
export const USDM_SYMBOLS = new Set(["USDm"]);

/** Tokens treated as $1.00 for USD conversion. Keep in sync with
 *  `usd_pegged_symbols_regex_part` in `alerts/rules/main.tf`. */
const USD_PEGGED_SYMBOLS = new Set([
  "cUSD",
  "USDC",
  "axlUSDC",
  "USDT",
  "USDT0",
  "USD\u20AE",
  "USDm",
  "AUSD",
]);

/** Public view of `USD_PEGGED_SYMBOLS` for consumers that need the same
 *  USD-anchor list (e.g. `stables.ts:effectiveOracleRate` defaults
 *  USD-pegged stables to 1.0 when the oracle rate map doesn't include
 *  them \u2014 `useOracleRates` derives non-USDm symbols from USDm pairs but
 *  never emits a rate for USDm itself). Keep this re-export so the set
 *  has one source of truth. */
export const USD_PEGGED_SYMBOLS_PUBLIC: ReadonlySet<string> =
  USD_PEGGED_SYMBOLS;

/**
 * Maps token symbol → USD-per-1-token rate, derived from pool oracle prices.
 * Per-chain callers can read `${chainId}:${symbol}` via oracleRateKey().
 */
export type OracleRateMap = Map<string, number>;

export function oracleRateKey(chainId: number, symbol: string): string {
  return `${chainId}:${symbol}`;
}

/** Minimum `Pool` shape `buildOracleRateMap` needs. Exported so callers that
 *  fetch a slim per-chain query (e.g. ORACLE_RATES) can type their result
 *  without redeclaring the Pick locally. */
export type OracleRatePool = Pick<
  Pool,
  "token0" | "token1" | "oraclePrice" | "oracleOk"
>;

/** Legacy symbol aliases (v2 → v3 rebrand). Historical indexed fee transfers
 * may still carry old symbols like "cEUR" instead of "EURm". */
const LEGACY_ALIASES: ReadonlyArray<[string, string]> = [["cEUR", "EURm"]];

/** Public re-export of LEGACY_ALIASES for `stables.ts` and any other module
 *  that needs the v2→v3 symbol remap table. Kept as a re-export so this
 *  file remains the single source of truth — new aliases land here. */
export const LEGACY_ALIASES_PUBLIC: ReadonlyArray<readonly [string, string]> =
  LEGACY_ALIASES;

function setOracleRate(
  rates: OracleRateMap,
  chainId: number,
  symbol: string,
  rate: number,
): void {
  rates.set(symbol, rate);
  rates.set(oracleRateKey(chainId, symbol), rate);
}

function usdRateFromOraclePrice(
  oraclePrice: string | undefined,
): number | null {
  if (!oraclePrice || oraclePrice === "0") return null;
  const feedVal = Number(oraclePrice) / 1e24;
  return Number.isFinite(feedVal) && feedVal > 0 ? feedVal : null;
}

function validOracleRate(pool: OracleRatePool): number | null {
  if (pool.oracleOk === false) return null;
  return usdRateFromOraclePrice(pool.oraclePrice);
}

function pricedUsdPairSymbol(
  network: Network,
  pool: OracleRatePool,
): string | null {
  const sym0 = tokenSymbol(network, pool.token0 ?? null);
  const sym1 = tokenSymbol(network, pool.token1 ?? null);
  if (!hasOneUsdmLeg(sym0, sym1)) return null;
  return USDM_SYMBOLS.has(sym0) ? sym1 : sym0;
}

/** True when exactly one token is USDm. Only then does the pool's oracle price
 *  convert the other token to USD; for a pair like axlEUROC/EURm it converts
 *  between two euro tokens. */
export function hasOneUsdmLeg(sym0: string, sym1: string): boolean {
  return USDM_SYMBOLS.has(sym0) !== USDM_SYMBOLS.has(sym1);
}

function addLegacyOracleAliases(rates: OracleRateMap, chainId: number): void {
  for (const [legacy, current] of LEGACY_ALIASES) {
    const rate = rates.get(current);
    if (rate !== undefined && !rates.has(legacy)) {
      rates.set(legacy, rate);
    }
    const chainRate = rates.get(oracleRateKey(chainId, current));
    const legacyChainKey = oracleRateKey(chainId, legacy);
    if (chainRate !== undefined && !rates.has(legacyChainKey)) {
      rates.set(legacyChainKey, chainRate);
    }
  }
}

/**
 * Builds a symbol→USD rate map from pools that have a USDm leg.
 * For each pool with one USDm token and a valid oraclePrice,
 * extracts the USD rate for the non-USDm token.
 */
export function buildOracleRateMap(
  pools: ReadonlyArray<OracleRatePool>,
  network: Network,
): OracleRateMap {
  const rates: OracleRateMap = new Map();
  for (const pool of pools) {
    const rate = validOracleRate(pool);
    if (rate == null) continue;
    const pricedSymbol = pricedUsdPairSymbol(network, pool);
    if (pricedSymbol == null) continue;
    setOracleRate(rates, network.chainId, pricedSymbol, rate);
  }
  addLegacyOracleAliases(rates, network.chainId);

  return rates;
}

/** Convert a token amount to USD using live oracle rates. Returns null for unknown tokens. */
export function tokenToUSD(
  symbol: string,
  amount: number,
  rates: OracleRateMap,
): number | null {
  if (USD_PEGGED_SYMBOLS.has(symbol)) return amount;
  const rate = rates.get(symbol);
  if (rate !== undefined) return amount * rate;
  return null;
}

/** True for tokens treated as $1.00 (cUSD, USDC, USDT, USDm, …). The set is
 *  module-private to keep the canonical list in one place; consumers compose
 *  this helper instead of re-importing it. */
export function isUsdPegged(symbol: string): boolean {
  return USD_PEGGED_SYMBOLS.has(symbol);
}

export function tokenSymbol(network: Network, address: string | null): string {
  if (!address) return "?";
  const lower = address.toLowerCase();
  const primary = network.tokenSymbols[lower];
  if (primary) return primary;
  // addressLabels fallback deliberately sanitizes StableToken* — those are
  // implementation-contract names (e.g. StableTokenSpoke, StableTokenV3v301)
  // kept raw in addressLabels for the Address Book's precision needs, but
  // they must never surface as a pool-token symbol.
  const label = network.addressLabels[lower];
  if (label && !label.startsWith("StableToken")) return label;
  return truncateAddress(address);
}

export type PoolTokenDisplayOrder = {
  symbol0: string;
  symbol1: string;
  firstIndex: 0 | 1;
  secondIndex: 0 | 1;
  firstSymbol: string;
  secondSymbol: string;
};

/** Pool token display order with USDm last, matching poolName(). */
export function poolTokenDisplayOrder(
  network: Network,
  token0: string | null,
  token1: string | null,
): PoolTokenDisplayOrder {
  const symbol0 = tokenSymbol(network, token0);
  const symbol1 = tokenSymbol(network, token1);
  const usdmIsToken0 = USDM_SYMBOLS.has(symbol0) && !USDM_SYMBOLS.has(symbol1);

  if (usdmIsToken0) {
    return {
      symbol0,
      symbol1,
      firstIndex: 1,
      secondIndex: 0,
      firstSymbol: symbol1,
      secondSymbol: symbol0,
    };
  }

  return {
    symbol0,
    symbol1,
    firstIndex: 0,
    secondIndex: 1,
    firstSymbol: symbol0,
    secondSymbol: symbol1,
  };
}

export function explorerAddressUrl(network: Network, address: string): string {
  return `${network.explorerBaseUrl}/address/${address}`;
}

export function explorerTxUrl(network: Network, txHash: string): string {
  return `${network.explorerBaseUrl}/tx/${txHash}`;
}

/** Pool display name like "KESm/USDm" with USDm always last. */
export function poolName(
  network: Network,
  token0: string | null,
  token1: string | null,
): string {
  const { firstSymbol, secondSymbol } = poolTokenDisplayOrder(
    network,
    token0,
    token1,
  );
  return `${firstSymbol}/${secondSymbol}`;
}

/** Returns true if the pool is an FPMM (as opposed to a VirtualPool).
 *
 * Healed VirtualPools intentionally retain their `fpmm_*` source for
 * pickPreferredSource priority alignment (see `isVirtualPool` doc), so
 * a source-only check would incorrectly classify them as FPMM and
 * render FPMM-only Health/TVL/Volume/Reserves panels alongside the
 * VP header. Disjoint with `isVirtualPool` by construction. */
export function isFpmm(
  pool: Pick<Pool, "source"> & {
    wrappedExchangeId?: string | null | undefined;
  },
): boolean {
  return pool.source.toLowerCase().includes("fpmm") && !isVirtualPool(pool);
}

/**
 * True when at least one leg is a non-USD-pegged token, i.e. the pair has
 * FX exposure (EUR, GBP, BRL, …). Covers USDm/FX pairs, FX/FX pairs
 * (e.g. `axlEUROC/EURm`), and stable/FX pairs (e.g. `USDC/GBPm`) — all of
 * which pause oracle updates over TradFi weekends.
 */
export function isFxPool(
  network: Network,
  token0: string | null,
  token1: string | null,
): boolean {
  const sym0 = tokenSymbol(network, token0);
  const sym1 = tokenSymbol(network, token1);
  return !USD_PEGGED_SYMBOLS.has(sym0) || !USD_PEGGED_SYMBOLS.has(sym1);
}

/**
 * True when the pool's legs are USD-convertible: one leg is USDm or the rate
 * map can price one of the non-USDm legs. Intentionally does NOT require
 * `oraclePrice` — volume conversion uses per-snapshot `swapVolumeX` values
 * and does not depend on the live oracle. TVL callers that *do* need the
 * oracle should gate on `pool.oraclePrice` themselves.
 */
export function canPricePool(
  pool: Pick<Pool, "token0" | "token1">,
  network: Network,
  rates: OracleRateMap,
): boolean {
  const sym0 = tokenSymbol(network, pool.token0 ?? null);
  const sym1 = tokenSymbol(network, pool.token1 ?? null);
  if (USDM_SYMBOLS.has(sym0) || USDM_SYMBOLS.has(sym1)) return true;
  return (
    tokenToUSD(sym0, 1, rates) !== null || tokenToUSD(sym1, 1, rates) !== null
  );
}

/**
 * True when the pool's current TVL can be computed in USD: USD-convertible
 * legs *plus* a usable `oraclePrice` (required for the `reserves × price`
 * math). Without the oracle gate, `poolTvlUSD()` silently returns 0 during
 * oracle outages and the card renders a believable $0.00.
 */
export function canValueTvl(
  pool: Pick<Pool, "token0" | "token1" | "oraclePrice">,
  network: Network,
  rates: OracleRateMap,
): boolean {
  if (!pool.oraclePrice || pool.oraclePrice === "0") return false;
  return canPricePool(pool, network, rates);
}

type PoolTvlInput = {
  reserves0?: string | undefined;
  reserves1?: string | undefined;
  token0Decimals?: number | undefined;
  token1Decimals?: number | undefined;
  tokenDecimalsKnown?: boolean | undefined;
  oraclePrice?: string | undefined;
  token0?: string | null | undefined;
  token1?: string | null | undefined;
};

type PoolTvlPricing = {
  sym0: string;
  sym1: string;
  r0: number;
  r1: number;
  feedVal: number;
};

function poolTvlFromUsdLeg({
  sym0,
  sym1,
  r0,
  r1,
  feedVal,
}: PoolTvlPricing): number | null {
  if (USDM_SYMBOLS.has(sym0)) return r0 + r1 * feedVal;
  if (USDM_SYMBOLS.has(sym1)) return r0 * feedVal + r1;
  return null;
}

function poolTvlViaOracleRates(
  { sym0, sym1, r0, r1, feedVal }: PoolTvlPricing,
  rates?: OracleRateMap,
): number | null {
  if (!rates) return null;
  const usd0 = tokenToUSD(sym0, 1, rates);
  if (usd0 !== null) return (r0 + r1 * feedVal) * usd0;
  const usd1 = tokenToUSD(sym1, 1, rates);
  if (usd1 !== null) return (r0 * feedVal + r1) * usd1;
  return null;
}

/**
 * Computes the TVL of a pool in USD using the oracle price and token reserves.
 *
 * Returns:
 *  - `null` when the indexer hasn't confirmed on-chain decimals
 *    (`tokenDecimalsKnown !== true`). USD math against the schema-default
 *    18 would overstate by ~1e12 for a 6-dp leg. Callers MUST skip null
 *    from sums and render `—` instead — sorting/aggregating null as 0
 *    treats the pool as if it has no value, which is misleading for what
 *    is actually "value unknown." Strict `!== true` (not `=== false`)
 *    so EXT-query failures and pre-PR-1.7 indexer schemas degrade safely.
 *  - `0` for legitimate "no value yet" — missing oracle price OR both
 *    reserves zero OR neither leg priceable via oracle/FX. These are
 *    pools that are computable but evaluate to nothing.
 *  - The computed USD value otherwise.
 *
 * Caller pattern for sums:
 *     let sum = 0;
 *     for (const p of pools) {
 *       const v = poolTvlUSD(p, n, r);
 *       if (v !== null) sum += v;
 *     }
 *
 * Caller pattern for sorts (untrusted to bottom of descending order):
 *     sortedCopy(pools, (a, b) =>
 *       (poolTvlUSD(b) ?? Number.NEGATIVE_INFINITY) -
 *       (poolTvlUSD(a) ?? Number.NEGATIVE_INFINITY))
 */
export function poolTvlUSD(
  pool: PoolTvlInput,
  network: Network,
  rates?: OracleRateMap,
): number | null {
  if (pool.tokenDecimalsKnown !== true) return null;
  const feedVal = usdRateFromOraclePrice(pool.oraclePrice);
  if (feedVal == null) return 0;
  const r0 = parseWei(pool.reserves0 ?? "0", pool.token0Decimals ?? 18);
  const r1 = parseWei(pool.reserves1 ?? "0", pool.token1Decimals ?? 18);
  const sym0 = tokenSymbol(network, pool.token0 ?? null);
  const sym1 = tokenSymbol(network, pool.token1 ?? null);
  const pricing = { sym0, sym1, r0, r1, feedVal };
  return (
    poolTvlFromUsdLeg(pricing) ?? poolTvlViaOracleRates(pricing, rates) ?? 0
  );
}
