// ---------------------------------------------------------------------------
// FPMM limits and fees handlers: TradingLimitConfigured + LiquidityStrategyUpdated
// + LPFeeUpdated + ProtocolFeeUpdated + RebalanceIncentiveUpdated
// + RebalanceThresholdUpdated
// ---------------------------------------------------------------------------

import type { EvmOnEventContext, OracleSnapshot, Pool } from "envio";
import { indexer } from "../../indexer.js";
import { asAddress, asBigInt, eventId, makePoolId } from "../../helpers.js";
import {
  buildTradingLimitEntity,
  foldFpmmLimitFields,
  resetTradingLimitState,
  tradingLimitId,
  tradingLimitStateFromEntity,
} from "../../tradingLimits.js";
import {
  medianTimestampEffectForChain,
  rebalancingStateEffect,
} from "../../rpc/effects.js";
import {
  computeHealthStatus,
  effectiveThreshold,
  isNeverRebalance,
  persistableThreshold,
  maybePreloadPool,
  selfHealInvertRateFeed,
  selfHealTokenDecimals,
  upsertPool,
  upsertSnapshot,
} from "../../pool.js";
import {
  classifyExactZeroReserves,
  computePriceDifference,
  hasDegenerateReserves,
  pickActiveThreshold,
} from "../../priceDifference.js";
import { recordHealthSample } from "../../healthScore.js";
import { bootstrapAndResolveBreakerSnapshotFields } from "../../breakers.js";
import { getBreakerConfigsByFeed } from "../../rpc.js";
import { shouldPersistRawOracleSnapshot } from "../../oracleSnapshotRetention.js";
import { syncPoolLiquidityStrategy } from "../../liquidityStrategies.js";
import { resolveReferenceRateFeedForOracleRead } from "./oracle-recovery.js";

function degenerateReservesForThresholdUpdate(pool: Pool): boolean {
  const exactZeroDegenerateState = classifyExactZeroReserves(pool);
  return (
    exactZeroDegenerateState ??
    (pool.tokenDecimalsKnown
      ? hasDegenerateReserves(pool)
      : pool.degenerateReserves)
  );
}

type ThresholdRecomputeResult = {
  active: number | null;
  medianFresh: boolean;
  medianTimestampFromRpc: bigint | null;
  oracleFreshnessProven: boolean;
  priceDifferenceFromMedian: bigint | null;
};

async function resolveThresholdRecompute(args: {
  above: number;
  below: number;
  blockNumber: bigint;
  blockTimestamp: bigint;
  chainId: number;
  context: EvmOnEventContext;
  existing: Pool;
  poolAddress: string;
}): Promise<ThresholdRecomputeResult> {
  const { existing } = args;
  const medianFresh =
    existing.lastMedianPrice > 0n &&
    existing.medianLive &&
    existing.invertRateFeedKnown &&
    existing.tokenDecimalsKnown &&
    existing.oracleOk &&
    existing.oracleExpiry > 0n &&
    existing.lastOracleReportAt > 0n &&
    existing.lastOracleReportAt + existing.oracleExpiry >=
      args.blockTimestamp &&
    existing.reserves0 > 0n &&
    existing.reserves1 > 0n;

  if (medianFresh) {
    const medianView = {
      reserves0: existing.reserves0,
      reserves1: existing.reserves1,
      oraclePrice: existing.lastMedianPrice,
      invertRateFeed: existing.invertRateFeed,
      token0Decimals: existing.token0Decimals,
      token1Decimals: existing.token1Decimals,
    };
    return {
      active: pickActiveThreshold(medianView, {
        above: args.above,
        below: args.below,
      }),
      medianFresh: true,
      medianTimestampFromRpc: null,
      oracleFreshnessProven: false,
      priceDifferenceFromMedian: computePriceDifference(medianView),
    };
  }

  const rateFeedID = await resolveReferenceRateFeedForOracleRead({
    chainId: args.chainId,
    context: args.context,
    existingFeedId: existing.referenceRateFeedID,
    poolAddress: args.poolAddress,
  });
  const [rpc, medianTimestamp] = await Promise.all([
    args.context.effect(rebalancingStateEffect, {
      chainId: args.chainId,
      poolAddress: args.poolAddress,
      blockNumber: args.blockNumber,
    }),
    rateFeedID
      ? args.context.effect(medianTimestampEffectForChain(args.chainId), {
          chainId: args.chainId,
          rateFeedID,
          blockNumber: args.blockNumber,
        })
      : Promise.resolve(null),
  ]);
  const exactMedianTimestamp =
    rpc && medianTimestamp !== null && medianTimestamp > 0n
      ? medianTimestamp
      : null;
  return {
    active: rpc?.rebalanceThreshold ?? null,
    medianFresh: false,
    medianTimestampFromRpc: exactMedianTimestamp,
    oracleFreshnessProven: exactMedianTimestamp !== null,
    priceDifferenceFromMedian: rpc?.priceDifference ?? null,
  };
}

// ---------------------------------------------------------------------------
// FPMM.TradingLimitConfigured
// ---------------------------------------------------------------------------

indexer.onEvent(
  { contract: "FPMM", event: "TradingLimitConfigured" },
  async ({ event, context }) => {
    const poolId = makePoolId(event.chainId, event.srcAddress);
    // Avoid doing the reset write twice under Envio v3's preload pass.
    if (await maybePreloadPool(context, poolId)) return;
    const token = asAddress(event.params.token);
    const blockNumber = asBigInt(event.block.number);
    const blockTimestamp = asBigInt(event.block.timestamp);

    const id = tradingLimitId(poolId, token);
    const existing = await context.TradingLimit.get(id);
    const config = {
      limit0: event.params.config.limit0,
      limit1: event.params.config.limit1,
    };
    const state = resetTradingLimitState(
      existing ? tradingLimitStateFromEntity(existing) : undefined,
      config,
    );
    const tl = buildTradingLimitEntity({
      id,
      chainId: event.chainId,
      poolId,
      token,
      config,
      state,
      blockNumber,
      blockTimestamp,
    });
    context.TradingLimit.set(tl);

    const pool = await context.Pool.get(poolId);
    if (!pool?.token0 || !pool.token1) return;
    // The event names one token; the pool fields cover both.
    const rowFor = async (poolToken: string) =>
      poolToken === token
        ? tl
        : context.TradingLimit.get(tradingLimitId(poolId, poolToken));
    context.Pool.set({
      ...pool,
      ...foldFpmmLimitFields(
        await rowFor(pool.token0),
        await rowFor(pool.token1),
      ),
    });
  },
);

// ---------------------------------------------------------------------------
// FPMM.LiquidityStrategyUpdated
// ---------------------------------------------------------------------------

indexer.onEvent(
  { contract: "FPMM", event: "LiquidityStrategyUpdated" },
  async ({ event, context }) => {
    const poolId = makePoolId(event.chainId, event.srcAddress);
    const strategy = asAddress(event.params.strategy);
    await syncPoolLiquidityStrategy({
      context,
      chainId: event.chainId,
      poolId,
      strategyAddress: strategy,
      active: event.params.status,
      blockNumber: asBigInt(event.block.number),
      blockTimestamp: asBigInt(event.block.timestamp),
    });
  },
);

// ---------------------------------------------------------------------------
// Fee / incentive updates — three handlers share the same read-modify-write
// shape against a single Pool field, so the body lives in this helper and
// each handler is a one-liner that picks the target field + param name.
// ---------------------------------------------------------------------------

type FeeFieldKey = "lpFee" | "protocolFee" | "rebalanceReward";

async function updatePoolFeeField(
  context: {
    isPreload: boolean;
    Pool: {
      get: (id: string) => Promise<Pool | undefined>;
      set: (entity: Pool) => void;
    };
    DeviationThresholdBreach: {
      get: (id: string) => Promise<unknown>;
    };
  },
  event: {
    chainId: number;
    srcAddress: string;
    block: { number: number; timestamp: number };
  },
  field: FeeFieldKey,
  newValue: bigint,
): Promise<void> {
  const poolId = makePoolId(event.chainId, event.srcAddress);
  if (await maybePreloadPool(context, poolId)) return;

  const pool = await context.Pool.get(poolId);
  if (!pool) return;
  context.Pool.set({
    ...pool,
    [field]: Number(newValue),
    updatedAtBlock: asBigInt(event.block.number),
    updatedAtTimestamp: asBigInt(event.block.timestamp),
  });
}

indexer.onEvent(
  { contract: "FPMM", event: "LPFeeUpdated" },
  async ({ event, context }) =>
    updatePoolFeeField(context, event, "lpFee", event.params.newFee),
);

indexer.onEvent(
  { contract: "FPMM", event: "ProtocolFeeUpdated" },
  async ({ event, context }) =>
    updatePoolFeeField(context, event, "protocolFee", event.params.newFee),
);

indexer.onEvent(
  { contract: "FPMM", event: "RebalanceIncentiveUpdated" },
  async ({ event, context }) =>
    updatePoolFeeField(
      context,
      event,
      "rebalanceReward",
      event.params.newIncentive,
    ),
);

// Resolve per-snapshot breaker baseline+threshold for a feed at a specific
// block, conditionally bootstrapping when the BreakerBox events predate
// start_block. Mirrors the OracleReported / MedianUpdated pattern — without
// the bootstrap the first RebalanceThresholdUpdated for a feed on a fresh
// sync would persist null band fields forever.
async function resolveBreakerFieldsForFeedAtBlock(
  context: Parameters<
    typeof bootstrapAndResolveBreakerSnapshotFields
  >[0]["context"],
  chainId: number,
  rateFeedID: string,
  blockNumber: bigint,
  blockTimestamp: bigint,
): ReturnType<typeof bootstrapAndResolveBreakerSnapshotFields> {
  const knownConfigs = await getBreakerConfigsByFeed(
    context,
    chainId,
    rateFeedID,
  );
  return bootstrapAndResolveBreakerSnapshotFields({
    context,
    chainId,
    rateFeedID,
    blockNumber,
    blockTimestamp,
    knownConfigsLength: knownConfigs.length,
    poolsLength: 1,
  });
}

// Build the `threshold_updated`-source `OracleSnapshot` row. Extracted so
// the parent handler stays under the project's max-lines-per-function
// budget without losing the per-field comments. Returns the constructed
// row (caller persists via `context.OracleSnapshot.set`).
function buildThresholdUpdatedSnapshot({
  event,
  blockNumber,
  blockTimestamp,
  poolId,
  pool,
  snapshotFields,
  breakerSnapshotFields,
}: {
  event: {
    chainId: number;
    block: { number: number };
    logIndex: number;
    transaction: { hash: string };
  };
  blockNumber: bigint;
  blockTimestamp: bigint;
  poolId: string;
  pool: Pool;
  snapshotFields: ReturnType<typeof recordHealthSample>["snapshotFields"];
  breakerSnapshotFields: Awaited<
    ReturnType<typeof bootstrapAndResolveBreakerSnapshotFields>
  >;
}): OracleSnapshot {
  return {
    id: eventId(event.chainId, event.block.number, event.logIndex),
    chainId: event.chainId,
    poolId,
    timestamp: blockTimestamp,
    // Use `lastMedianPrice` so the snapshot's displayed oracle price is
    // consistent with the priceDifference / threshold fields, which were
    // both computed from the median above.
    oraclePrice: pool.lastMedianPrice,
    oracleOk: pool.oracleOk,
    numReporters: pool.oracleNumReporters,
    priceDifference: pool.priceDifference,
    degenerateReserves: pool.degenerateReserves,
    // See sortedOracles.OracleReported — `persistableThreshold` gates the
    // 1e12 never-rebalance sentinel out of this `Int!`-typed write.
    rebalanceThreshold: persistableThreshold(pool),
    source: "threshold_updated",
    blockNumber,
    txHash: event.transaction.hash,
    breakerBaselineAtSnapshot: breakerSnapshotFields?.breakerBaselineAtSnapshot,
    breakerThresholdAtSnapshot:
      breakerSnapshotFields?.breakerThresholdAtSnapshot,
    ...snapshotFields,
  };
}

// ---------------------------------------------------------------------------
// FPMM.RebalanceThresholdUpdated
// ---------------------------------------------------------------------------

// A governance threshold change can by itself open or close a breach
// (e.g. tightening from 300 to 100 makes a previously-healthy pool
// breached). Route through `upsertPool` so this event runs the same
// breach/health pipeline that state-sync handlers do — including
// `currentOpenBreachPeak` / `currentOpenBreachEntryThreshold` denorm
// maintenance, `selfHealInvertRateFeed` for the direction calc, and
// the `DeviationThresholdBreach` history row write. Then call
// `upsertSnapshot` to refresh the daily rollup, mirroring the oracle
// handlers — without it, threshold-only health transitions on a quiet
// pool can leave `PoolDailySnapshot.cumulativeHealth*` stale until the
// next reserve / oracle event.
indexer.onEvent(
  { contract: "FPMM", event: "RebalanceThresholdUpdated" },
  async ({ event, context }) => {
    const poolId = makePoolId(event.chainId, event.srcAddress);
    // Same preload-bail rationale as state-sync handlers: with v3 preload
    // optimization we'd otherwise run `recordBreachTransition`
    // (inside `upsertPool`) twice per event.
    // preload-handler-note: ordered Pool and breach writes must stay sequential.
    // Preload-safe redesign is tracked in #1394.
    // preload-effect-helpers: selfHealInvertRateFeed, selfHealTokenDecimals
    // preload-effect-helpers: resolveThresholdRecompute, upsertPool
    // preload-effect-helpers: resolveBreakerFieldsForFeedAtBlock
    if (await maybePreloadPool(context, poolId)) return;
    const initial = await context.Pool.get(poolId);
    if (!initial) return;
    const blockNumber = asBigInt(event.block.number);
    const blockTimestamp = asBigInt(event.block.timestamp);
    // Self-heal invertRateFeed + tokenDecimals before pickActiveThreshold +
    // computePriceDifference read them. Without invert healing, an inverted
    // pool whose deploy-time invert read failed and which gets a threshold
    // update before any state-sync event would persist the wrong-side active
    // threshold; without decimals healing, a non-18-decimal pool whose
    // deploy-time decimals read failed would compute `priceDifferenceFromMedian`
    // off the wrong reserve scale, leaving a stale-by-magnitude breach state.
    const existing = await selfHealTokenDecimals(
      context,
      await selfHealInvertRateFeed(context, initial),
    );
    const above = Number(event.params.newThresholdAbove);
    const below = Number(event.params.newThresholdBelow);
    // Gate the breach/health recompute on a fresh live median AND
    // non-degenerate reserves: the direction-pick + priceDifference both
    // depend on `lastMedianPrice` AND `norm1/norm0`, so without a usable
    // median the recompute would pass through a stale/expired median, and
    // without usable reserves `pickActiveThreshold` would fall back to
    // `above` (degenerate-reserve path) and `computePriceDifference` would
    // return `0n`. Same gates the entity-derive path uses, applied here so
    // a governance threshold update doesn't open/close breaches from
    // oracle/reserve data the contract would reject.
    // Resolve the threshold-event's recompute inputs, preferring local
    // median when fresh (cheap, no RPC) and falling back to the contract's
    // `getRebalancingState` otherwise (covers quiet pools where local
    // median anchors stale even though the contract's median is fresh —
    // codex M1). `null` means neither path could produce a usable
    // priceDifference; the handler then writes only the threshold split
    // fields and preserves existing breach/health state.
    const {
      active,
      medianFresh,
      medianTimestampFromRpc,
      oracleFreshnessProven,
      priceDifferenceFromMedian,
    } = await resolveThresholdRecompute({
      above,
      below,
      blockNumber,
      blockTimestamp,
      chainId: event.chainId,
      context,
      existing,
      poolAddress: asAddress(event.srcAddress),
    });
    const degenerateReserves = degenerateReservesForThresholdUpdate(existing);
    // Only the paired state read + exact positive median anchor proves
    // freshness strongly enough to repair `oracleOk`. A state read without
    // that anchor may still update authoritative threshold/deviation fields,
    // but the health pipeline must preserve the prior degraded status.
    let upserted: Pool;
    if (priceDifferenceFromMedian === null || active === null) {
      // Neither local median nor RPC produced usable values.
      //
      // Known-zero (above == 0 && below == 0 == "never rebalance"): route
      // through `upsertPool` so `recordBreachTransition` closes any open
      // `DeviationThresholdBreach` row AND `computeHealthStatus` refreshes
      // `Pool.healthStatus` (avoids a stale CRITICAL gauge on the
      // `metrics-bridge` export). `isNeverRebalance(next)` short-circuits
      // both predicates to false / OK respectively, so the falling-edge
      // logic kicks in naturally. Falls through to the health-sample +
      // upsertSnapshot block below so the disable transition gets recorded
      // at this block's timestamp instead of waiting for the next oracle
      // event (uptime accrual would otherwise lag — codex round-4 P2).
      //
      // Non-known-zero: preserve existing breach/health state — direct
      // write just the threshold split fields + Known flag so derive can
      // succeed once a live median lands.
      const isKnownZero = above === 0 && below === 0;
      if (!isKnownZero) {
        context.Pool.set({
          ...existing,
          rebalanceThresholdAbove: above,
          rebalanceThresholdBelow: below,
          rebalanceThresholdsKnown: true,
          updatedAtBlock: blockNumber,
          updatedAtTimestamp: blockTimestamp,
        });
        return;
      }
      upserted = await upsertPool({
        context,
        chainId: event.chainId,
        poolId,
        source: "fpmm_threshold_updated",
        blockNumber,
        blockTimestamp,
        txHash: event.transaction.hash,
        logIndex: event.logIndex,
        oracleDelta: {
          rebalanceThreshold: 0,
          rebalanceThresholdAbove: 0,
          rebalanceThresholdBelow: 0,
          rebalanceThresholdsKnown: true,
          degenerateReserves,
        },
        existing: { pool: existing },
      });
    } else {
      upserted = await upsertPool({
        context,
        chainId: event.chainId,
        poolId,
        source: "fpmm_threshold_updated",
        blockNumber,
        blockTimestamp,
        txHash: event.transaction.hash,
        logIndex: event.logIndex,
        oracleDelta: {
          rebalanceThresholdAbove: above,
          rebalanceThresholdBelow: below,
          rebalanceThreshold: active,
          rebalanceThresholdsKnown: true,
          priceDifference: priceDifferenceFromMedian,
          degenerateReserves,
          ...(oracleFreshnessProven ? { oracleOk: true } : {}),
          ...(medianTimestampFromRpc !== null
            ? { lastOracleReportAt: medianTimestampFromRpc }
            : {}),
        },
        existing: { pool: existing },
      });
    }
    // Advance the health-time accumulators. Gate on `oracleOk` only:
    // `hasHealthData` would skip pools whose previous threshold was 0 and
    // therefore never accrued health. A governance change to a positive
    // threshold is exactly the moment health tracking should start —
    // dropping the gate lets `recordHealthSample` initialize the cursor.
    //
    // Write an `OracleSnapshot` row for the cursor-advance so the chart
    // history has an explicit entry at this block. Without it, the next
    // OracleReported/MedianUpdated snapshot's covered-interval would
    // appear to start from a phantom cursor advance and the chart-side
    // gap-detection would mis-attribute a discontinuity.
    let pool = upserted;
    if (upserted.oracleOk) {
      const { snapshotFields, poolUpdate } = recordHealthSample(
        upserted,
        upserted.priceDifference,
        Number(effectiveThreshold(upserted)),
        {
          blockTimestamp,
          isNeverRebalance: isNeverRebalance(upserted),
          priorOracleFreshness: {
            reportTimestamp: existing.lastOracleReportAt,
            expiry: existing.oracleExpiry,
          },
        },
      );
      // Recompute `healthStatus` after the merge: `recordHealthSample` may
      // have flipped `hasHealthData: false → true`, and `upsertted`'s earlier
      // healthStatus was computed against the OLD value (codex P2 PR #370
      // #3214748736).
      const merged = { ...upserted, ...poolUpdate };
      pool = {
        ...merged,
        healthStatus: computeHealthStatus(merged, blockTimestamp),
      };
      context.Pool.set(pool);

      // Only write the OracleSnapshot row when we used the local median
      // (`medianFresh` path). On the RPC-fallback path `pool.lastMedianPrice`
      // may be 0 / stale, so the row would mix a fresh deviation with an
      // unrelated displayed oracle price.
      if (medianFresh) {
        // Per-point band capture — see resolveBreakerFieldsForFeedAtBlock.
        const breakerSnapshotFields = await resolveBreakerFieldsForFeedAtBlock(
          context,
          event.chainId,
          existing.referenceRateFeedID,
          blockNumber,
          blockTimestamp,
        );
        const snapshot = buildThresholdUpdatedSnapshot({
          event,
          blockNumber,
          blockTimestamp,
          poolId,
          pool,
          snapshotFields,
          breakerSnapshotFields,
        });
        if (shouldPersistRawOracleSnapshot(blockTimestamp)) {
          context.OracleSnapshot.set(snapshot);
        }
      }
    }
    await upsertSnapshot({
      context,
      pool,
      blockTimestamp,
      blockNumber,
    });
  },
);
