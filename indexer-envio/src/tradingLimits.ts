// ---------------------------------------------------------------------------
// Trading limit types and computation
// ---------------------------------------------------------------------------

import type { Pool, TradingLimit } from "envio";

/** TradingLimitsV2 stores all limit/netflow values in 15-decimal internal precision. */
export const TRADING_LIMITS_INTERNAL_DECIMALS = 15;

const PRESSURE_SCALE = 100_000_000n;

export type TradingLimitConfig = {
  limit0: bigint;
  limit1: bigint;
  /** Token decimals from the FPMM contract config, not the entity display decimals. */
  decimals: number;
};

export type TradingLimitState = {
  lastUpdated0: bigint;
  lastUpdated1: bigint;
  netflow0: bigint;
  netflow1: bigint;
};

export type TradingLimitData = {
  config: TradingLimitConfig;
  state: TradingLimitState;
};

export function tradingLimitId(poolId: string, token: string): string {
  return `${poolId}-${token}`;
}

export function tradingLimitStateFromEntity(
  row: Pick<
    TradingLimit,
    "lastUpdated0" | "lastUpdated1" | "netflow0" | "netflow1"
  >,
): TradingLimitState {
  return {
    lastUpdated0: row.lastUpdated0,
    lastUpdated1: row.lastUpdated1,
    netflow0: row.netflow0,
    netflow1: row.netflow1,
  };
}

export function resetTradingLimitState(
  state: TradingLimitState | undefined,
  config: Pick<TradingLimitConfig, "limit0" | "limit1">,
): TradingLimitState {
  return {
    lastUpdated0: 0n,
    lastUpdated1: 0n,
    netflow0: config.limit0 === 0n ? 0n : (state?.netflow0 ?? 0n),
    netflow1: config.limit1 === 0n ? 0n : (state?.netflow1 ?? 0n),
  };
}

export function buildTradingLimitEntity(args: {
  id: string;
  chainId: number;
  poolId: string;
  token: string;
  config: Pick<TradingLimitConfig, "limit0" | "limit1">;
  state: TradingLimitState;
  blockNumber: bigint;
  blockTimestamp: bigint;
}): TradingLimit {
  const { p0, p1 } = computeLimitPressures(
    args.state.netflow0,
    args.state.netflow1,
    args.config.limit0,
    args.config.limit1,
  );
  return {
    id: args.id,
    chainId: args.chainId,
    poolId: args.poolId,
    token: args.token,
    limit0: args.config.limit0,
    limit1: args.config.limit1,
    // UI formats all TradingLimitsV2 values in the library's internal scale.
    decimals: TRADING_LIMITS_INTERNAL_DECIMALS,
    netflow0: args.state.netflow0,
    netflow1: args.state.netflow1,
    lastUpdated0: args.state.lastUpdated0,
    lastUpdated1: args.state.lastUpdated1,
    limitPressure0: p0.toFixed(4),
    limitPressure1: p1.toFixed(4),
    limitStatus: computeLimitStatusFromFlows(
      args.state.netflow0,
      args.state.netflow1,
      args.config.limit0,
      args.config.limit1,
    ),
    updatedAtBlock: args.blockNumber,
    updatedAtTimestamp: args.blockTimestamp,
  };
}

export function buildTradingLimitEntityFromRpc(args: {
  id: string;
  chainId: number;
  poolId: string;
  token: string;
  data: TradingLimitData;
  blockNumber: bigint;
  blockTimestamp: bigint;
}): TradingLimit {
  return buildTradingLimitEntity({
    id: args.id,
    chainId: args.chainId,
    poolId: args.poolId,
    token: args.token,
    config: args.data.config,
    state: args.data.state,
    blockNumber: args.blockNumber,
    blockTimestamp: args.blockTimestamp,
  });
}

export function computeLimitStatus(p0: number, p1: number): string {
  const worst = Math.max(p0, p1);
  if (worst >= 1.0) return "CRITICAL";
  if (worst >= 0.8) return "WARN";
  return "OK";
}

/** Fold a pool's two per-token rows into the Pool limit fields. The pressure
 * slots are per token (worst window each), not per window. A token without a
 * row counts as unpressured. */
export function foldFpmmLimitFields(
  row0: TradingLimit | null | undefined,
  row1: TradingLimit | null | undefined,
): Pick<Pool, "limitStatus" | "limitPressure0" | "limitPressure1"> {
  const worst0 = worstWindowPressure(row0);
  const worst1 = worstWindowPressure(row1);
  return {
    limitStatus: computeLimitStatus(worst0, worst1),
    limitPressure0: worst0.toFixed(4),
    limitPressure1: worst1.toFixed(4),
  };
}

function worstWindowPressure(row: TradingLimit | null | undefined): number {
  if (!row) return 0;
  const { p0, p1 } = computeLimitPressures(
    row.netflow0,
    row.netflow1,
    row.limit0,
    row.limit1,
  );
  return Math.max(p0, p1);
}

export function computeLimitPressures(
  netflow0: bigint,
  netflow1: bigint,
  limit0: bigint,
  limit1: bigint,
): { p0: number; p1: number } {
  const p0 = computeLimitPressure(netflow0, limit0);
  const p1 = computeLimitPressure(netflow1, limit1);
  return { p0, p1 };
}

function computeLimitPressure(netflow: bigint, limit: bigint): number {
  if (limit === 0n) return 0;
  const abs = netflow < 0n ? -netflow : netflow;
  const scaled = (abs * PRESSURE_SCALE) / limit;
  return Number(scaled) / Number(PRESSURE_SCALE);
}

function computeLimitStatusFromFlows(
  netflow0: bigint,
  netflow1: bigint,
  limit0: bigint,
  limit1: bigint,
): string {
  if (isAtOrOverLimit(netflow0, limit0) || isAtOrOverLimit(netflow1, limit1)) {
    return "CRITICAL";
  }
  if (
    isAboveWarnLimit(netflow0, limit0) ||
    isAboveWarnLimit(netflow1, limit1)
  ) {
    return "WARN";
  }
  return "OK";
}

function isAtOrOverLimit(netflow: bigint, limit: bigint): boolean {
  if (limit === 0n) return false;
  const abs = netflow < 0n ? -netflow : netflow;
  return abs >= limit;
}

function isAboveWarnLimit(netflow: bigint, limit: bigint): boolean {
  if (limit === 0n) return false;
  const abs = netflow < 0n ? -netflow : netflow;
  return abs * 10n >= limit * 8n;
}
