import type { EvmOnEventContext, OracleFeedState, Pool } from "envio";
import { indexer } from "../indexer.js";
import { oracleReportedWhere } from "../celoRateFeeds.js";
import { asAddress, asBigInt } from "../helpers.js";
import { updateHealthAccumulators } from "../healthScore.js";
import {
  applyOracleFeedExpiry,
  applyOracleReport,
  applyOracleReportRemoval,
  bootstrapOracleFeedState,
  isEventAlreadyApplied,
  isEventAtOrBehindWatermark,
  isEventBehindWatermark,
  oracleFeedStateId,
} from "../oracleFeedState.js";
import { computeHealthStatus, maybePreloadPool } from "../pool.js";
import { getPoolsByFeed } from "../rpc.js";
import { oracleReportTimestampsEffectForChain } from "../rpc/effects.js";
import {
  logReplayedEventIgnored,
  preloadOracleExpiryState,
  resolveOracleExpiryState,
} from "./oracleExpiryState.js";

type FeedMutation =
  | { kind: "report"; reporterAddress: string; reportTimestamp: bigint }
  | { kind: "remove"; reporterAddress: string };

type FeedEvent = {
  chainId: number;
  rateFeedID: string;
  blockNumber: bigint;
  blockTimestamp: bigint;
  logIndex: number;
};

export async function preloadOracleFeedState(
  context: Pick<EvmOnEventContext, "OracleFeedState">,
  chainId: number,
  rateFeedID: string,
): Promise<void> {
  await context.OracleFeedState.get(oracleFeedStateId(chainId, rateFeedID));
}

export async function oracleFeedBootstrapInputs(
  context: Pick<EvmOnEventContext, "Pool">,
  poolIds: readonly string[],
  eventBlockNumber: bigint,
): Promise<{
  bootstrapThroughBlock: bigint;
}> {
  const pools = await Promise.all(
    poolIds.map((poolId) => context.Pool.get(poolId)),
  );
  const hasTrackedPoolStateFromEarlierBlock = pools.some(
    (pool) => pool !== undefined && pool.updatedAtBlock < eventBlockNumber,
  );
  const bootstrapAtBlockClose = !hasTrackedPoolStateFromEarlierBlock;
  return {
    // JSON-RPC cannot snapshot an intra-block log boundary. If no currently
    // referencing pool row was persisted before this block, the feed may have
    // become tracked after an earlier oracle log (deployment or self-heal).
    // Bootstrap block-close state and absorb this block's transitions; later
    // blocks resume log ordering.
    bootstrapThroughBlock: bootstrapAtBlockClose
      ? eventBlockNumber
      : eventBlockNumber - 1n,
  };
}

function unavailableMessage(
  event: FeedEvent,
  detail: "timestamps" | "expiry" | "state",
): string {
  return (
    `sortedOracles.oracleFeedStateUnavailable detail=${detail} ` +
    `chainId=${event.chainId} feed=${event.rateFeedID} ` +
    `block=${event.blockNumber} logIndex=${event.logIndex}`
  );
}

async function bootstrapFeedState(
  context: EvmOnEventContext,
  event: FeedEvent,
  bootstrapThroughBlock: bigint,
): Promise<OracleFeedState> {
  if (
    event.blockNumber <= 0n ||
    bootstrapThroughBlock < 0n ||
    bootstrapThroughBlock > event.blockNumber
  ) {
    const message = unavailableMessage(event, "state");
    context.log.error(message);
    throw new Error(message);
  }
  // preload-effect-exempt: one exact boundary timestamp-list bootstrap per tracked feed; the persisted row makes every later report RPC-free.
  const reportsPromise = context.effect(
    oracleReportTimestampsEffectForChain(event.chainId),
    {
      chainId: event.chainId,
      rateFeedID: event.rateFeedID,
      blockNumber: bootstrapThroughBlock,
    },
  );
  const expiryStatePromise = resolveOracleExpiryState({
    context,
    event,
    bootstrapThroughBlock,
  });
  const [reports, expiryState] = await Promise.all([
    reportsPromise,
    expiryStatePromise,
  ]);
  if (reports == null) {
    const message = unavailableMessage(event, "timestamps");
    context.log.error(message);
    throw new Error(message);
  }
  if (expiryState.reportExpiry <= 0n) {
    const message = unavailableMessage(event, "expiry");
    context.log.error(message);
    throw new Error(message);
  }

  try {
    return bootstrapOracleFeedState({
      chainId: event.chainId,
      rateFeedID: event.rateFeedID,
      reporters: reports.reporters,
      timestamps: reports.timestamps,
      reportExpiry: expiryState.reportExpiry,
      bootstrapThroughBlock,
    });
  } catch (error) {
    const message = `${unavailableMessage(event, "state")} reason=${String(error)}`;
    context.log.error(message);
    throw new Error(message, { cause: error });
  }
}

/** The resolved feed row, plus whether the event was a replay the persisted
 * row already reflects. A replay means the batch that first applied the event
 * committed, and Envio commits a batch's entity writes in one transaction, so
 * every downstream write for that event is already persisted. The caller must
 * stop rather than redo them against later state. See ADR 0105. */
export type FeedStateResolution = {
  state: OracleFeedState;
  replayed: boolean;
};

/** Resolve the persisted feed state and apply one report/removal transition.
 * Bootstrap is deliberately processing-only: preload may not see the row an
 * earlier event creates in ordered processing. */
export async function resolveOracleFeedState(args: {
  context: EvmOnEventContext;
  event: FeedEvent;
  mutation: FeedMutation;
  bootstrapThroughBlock: bigint;
}): Promise<FeedStateResolution> {
  const id = oracleFeedStateId(args.event.chainId, args.event.rateFeedID);
  const existing = await args.context.OracleFeedState.get(id);
  const base =
    existing ??
    (await bootstrapFeedState(
      args.context,
      args.event,
      args.bootstrapThroughBlock,
    ));
  // A feed with no referencing Pool row persisted before this block is
  // bootstrapped at exact block-close state. That snapshot already contains
  // every report and removal in the block, including logs before feed
  // assignment and after this handler, so replaying a same-block transition
  // would double-apply it.
  if (args.event.blockNumber === base.bootstrapThroughBlock) {
    if (existing) return { state: existing, replayed: false };
    const absorbed = {
      ...base,
      updatedAtTimestamp: args.event.blockTimestamp,
    };
    args.context.OracleFeedState.set(absorbed);
    return { state: absorbed, replayed: false };
  }
  const eventPosition = {
    blockNumber: args.event.blockNumber,
    blockTimestamp: args.event.blockTimestamp,
    logIndex: args.event.logIndex,
  };
  if (isEventAlreadyApplied(base, eventPosition)) {
    logReplayedEventIgnored(
      args.context,
      args.event,
      base,
      "resolveOracleFeedState",
    );
    return { state: base, replayed: true };
  }
  const updated =
    args.mutation.kind === "report"
      ? applyOracleReport(
          base,
          args.mutation.reporterAddress,
          args.mutation.reportTimestamp,
          eventPosition,
        )
      : applyOracleReportRemoval(
          base,
          args.mutation.reporterAddress,
          eventPosition,
        );
  // The re-delivered tail of an interrupted batch lands exactly on the
  // watermark, which the predicate above cannot see: both transitions return
  // their input unchanged at `position === 0` and throw on a conflicting
  // payload, and every applying path rebuilds the row. Reference equality is
  // therefore the whole test. See ADR 0105.
  const replayed = updated === base;
  if (replayed) {
    logReplayedEventIgnored(
      args.context,
      args.event,
      base,
      "resolveOracleFeedState",
    );
  }
  if (updated !== existing) args.context.OracleFeedState.set(updated);
  return { state: updated, replayed };
}

export async function requireOracleFeedState(
  context: EvmOnEventContext,
  event: FeedEvent,
): Promise<OracleFeedState> {
  const state = await context.OracleFeedState.get(
    oracleFeedStateId(event.chainId, event.rateFeedID),
  );
  if (state) return state;
  const message = unavailableMessage(event, "state");
  context.log.error(message);
  throw new Error(message);
}

export async function updateOracleFeedStateExpiryIfPresent(args: {
  context: EvmOnEventContext;
  event: FeedEvent;
  reportExpiry: bigint | null | undefined;
}): Promise<void> {
  if (args.reportExpiry == null || args.reportExpiry <= 0n) return;
  const state = await args.context.OracleFeedState.get(
    oracleFeedStateId(args.event.chainId, args.event.rateFeedID),
  );
  if (!state) return;
  const eventPosition = {
    blockNumber: args.event.blockNumber,
    blockTimestamp: args.event.blockTimestamp,
    logIndex: args.event.logIndex,
  };
  // Only the ordering `applyOracleFeedExpiry` rejects is a replay here. The
  // wider bootstrap-boundary clause would suppress a live propagation: the feed
  // row's block-close bootstrap takes its expiry from the expiry row as it
  // stood at that moment, so a later log in the same block still has to land.
  if (isEventBehindWatermark(state, eventPosition)) {
    logReplayedEventIgnored(
      args.context,
      args.event,
      state,
      "updateOracleFeedStateExpiryIfPresent",
    );
    return;
  }
  // Same exact-watermark case as `resolveOracleFeedState`: the transition
  // returns its input unchanged only for an identical expiry at `position ===
  // 0` (a conflicting one throws, and the caller above has already excluded a
  // non-positive `reportExpiry`), so reference equality is the whole test.
  const updated = applyOracleFeedExpiry(
    state,
    args.reportExpiry,
    eventPosition,
  );
  if (updated === state) {
    logReplayedEventIgnored(
      args.context,
      args.event,
      state,
      "updateOracleFeedStateExpiryIfPresent",
    );
    return;
  }
  args.context.OracleFeedState.set(updated);
}

/** Claim one `MedianUpdated` log against the feed watermark, so its downstream
 * writes run exactly once. Unlike the report transitions, `MedianUpdated`
 * changes no feed-state field of its own — it advances the watermark alone, so
 * that a re-delivery lands on it and is recognised. Returns true when the row
 * already reflects this log, in which case the caller writes nothing: the
 * batch that first applied it committed its `OracleSnapshot` (keyed by this
 * event, so no later event repairs it), its `Pool` rows and its breaker EMA
 * blend. See ADR 0105. */
export function claimMedianUpdate(args: {
  context: EvmOnEventContext;
  event: FeedEvent;
  state: OracleFeedState;
}): boolean {
  const eventPosition = {
    blockNumber: args.event.blockNumber,
    blockTimestamp: args.event.blockTimestamp,
    logIndex: args.event.logIndex,
  };
  if (isEventAtOrBehindWatermark(args.state, eventPosition)) {
    logReplayedEventIgnored(
      args.context,
      args.event,
      args.state,
      "claimMedianUpdate",
    );
    return true;
  }
  args.context.OracleFeedState.set({
    ...args.state,
    updatedAtBlock: args.event.blockNumber,
    updatedAtLogIndex: args.event.logIndex,
    updatedAtTimestamp: args.event.blockTimestamp,
  });
  return false;
}

async function updatePoolsAfterReportRemoval(args: {
  context: EvmOnEventContext;
  poolIds: readonly string[];
  state: OracleFeedState;
  blockNumber: bigint;
  blockTimestamp: bigint;
}): Promise<void> {
  await Promise.all(
    args.poolIds.map(async (poolId) => {
      const existing = await args.context.Pool.get(poolId);
      if (!existing) return;
      const healthBoundary =
        existing.lastOracleSnapshotTimestamp > 0n
          ? updateHealthAccumulators(
              existing,
              args.blockTimestamp,
              existing.lastDeviationRatio,
              {
                reportTimestamp: existing.lastOracleReportAt,
                expiry: existing.oracleExpiry,
              },
            )
          : {};
      const oracleOk =
        existing.medianLive &&
        args.state.medianReportTimestamp > 0n &&
        args.state.medianReportTimestamp + args.state.reportExpiry >=
          args.blockTimestamp;
      const updated: Pool = {
        ...existing,
        ...healthBoundary,
        lastOracleReportAt: args.state.medianReportTimestamp,
        oracleExpiry: args.state.reportExpiry,
        oracleOk,
        updatedAtBlock: args.blockNumber,
        updatedAtTimestamp: args.blockTimestamp,
      };
      args.context.Pool.set({
        ...updated,
        healthStatus: computeHealthStatus(updated, args.blockTimestamp),
      });
    }),
  );
}

indexer.onEvent(
  {
    contract: "SortedOracles",
    event: "OracleReportRemoved",
    where: oracleReportedWhere,
  },
  async ({ event, context }) => {
    const rateFeedID = asAddress(event.params.token);
    const blockNumber = asBigInt(event.block.number);
    const blockTimestamp = asBigInt(event.block.timestamp);
    const poolIds = await getPoolsByFeed(context, event.chainId, rateFeedID);
    // preload-handler-note: ordered processing must observe a feed bootstrap written by an earlier report; only the first tracked event performs the bounded exact bootstrap.
    // preload-effect-helpers: resolveOracleFeedState
    if (context.isPreload) {
      await Promise.all([
        preloadOracleFeedState(context, event.chainId, rateFeedID),
        preloadOracleExpiryState(context, event.chainId, rateFeedID),
        maybePreloadPool(context, poolIds),
      ]);
      return;
    }
    if (poolIds.length === 0) return;

    const bootstrapInputs = await oracleFeedBootstrapInputs(
      context,
      poolIds,
      blockNumber,
    );
    const { state, replayed } = await resolveOracleFeedState({
      context,
      event: {
        chainId: event.chainId,
        rateFeedID,
        blockNumber,
        blockTimestamp,
        logIndex: event.logIndex,
      },
      mutation: {
        kind: "remove",
        reporterAddress: asAddress(event.params.oracle),
      },
      ...bootstrapInputs,
    });
    // The pool writes below already committed with the feed row in the batch
    // that first applied this event. Redoing them would restamp the pools with
    // this lower block against post-window state. See ADR 0105.
    if (replayed) return;
    await updatePoolsAfterReportRemoval({
      context,
      poolIds,
      state,
      blockNumber,
      blockTimestamp,
    });
  },
);
