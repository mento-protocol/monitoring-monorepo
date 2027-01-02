import assert from "node:assert/strict";
import type { DeviationThresholdBreach, Pool } from "envio";
import {
  indexerTestHelpers,
  type EntityReader,
  type MockDbWith,
  type WritableEntity,
} from "./helpers/indexerTestHarness.js";
import {
  _clearMockMedianTimestamps,
  _clearMockRebalancingStates,
  _clearMockVpExchangeIds,
  _setMockMedianTimestamp,
  _setMockRebalancingState,
  _setMockVpExchangeId,
} from "../src/EventHandlers.ts";
import { makePoolId } from "../src/helpers.ts";
import { setHttpRpcMock } from "../src/rpc/http-test-mocks.js";
import { makePool } from "./helpers/makePool.js";

// Polygon EURm/EUROP has a hardcoded 1:1 feed and never gets a median, so only
// UpdateReserves and Rebalanced learn its deviation from the contract. The
// events below are the real ones of that pool.

type MockDb = MockDbWith<{
  Pool: WritableEntity;
  DeviationThresholdBreach: EntityReader;
}>;
const { MockDb, FPMM } = indexerTestHelpers<MockDb>();

const CHAIN = 137;
const ADDRESS = "0xcd8c6811d975981f57e7fb32e59f0bee66af3201";
const POOL_ID = makePoolId(CHAIN, ADDRESS);
const FEED = "0x00000000000000000000000000000000000000fe";
const TOKENS = [
  "0x4d502d735b4c574b487ed641ae87ceae884731c7",
  "0x888883b5f5d21fb10dfeb70e8f9722b9fb0e5e51",
] as const;
const SENDER = "0x1eb1d6692057949d6129ee7742c53be019b22408";

type Step = {
  at: number;
  block: number;
  log: number;
  reserves: [bigint, bigint];
  /** [priceDifference, threshold] of the contract, null when the read fails. */
  state: [bigint, number] | null;
  then: "Swap" | "Mint" | "Burn" | "none";
};

const OPENS: Step = {
  at: 1_798_562_470,
  block: 99_904_623,
  log: 723,
  reserves: [10_809_119_730_949_371_158_223n, 6_529_582_695n],
  state: [3_959n, 3_333],
  then: "Swap",
};
const BACK_IN_RANGE: Step = {
  at: 1_798_626_604,
  block: 99_947_379,
  log: 505,
  reserves: [9_671_282_926_949_371_158_233n, 7_667_761_022n],
  state: [2_071n, 3_333],
  then: "Swap",
};

function seed(): MockDb {
  return MockDb.createMockDb().entities.Pool.set(
    makePool({
      id: POOL_ID,
      chainId: CHAIN,
      token0: TOKENS[0],
      token1: TOKENS[1],
      token0Decimals: 18,
      token1Decimals: 6,
      tokenDecimalsKnown: true,
      source: "fpmm_factory",
      invertRateFeed: true,
      invertRateFeedKnown: true,
      rebalanceThreshold: 5_000,
      rebalanceThresholdAbove: 5_000,
      rebalanceThresholdBelow: 3_333,
      rebalanceThresholdsKnown: true,
      priceDifference: 500n,
      referenceRateFeedID: FEED,
      lastMedianPrice: 0n,
      medianLive: true,
      oracleOk: true,
      deviationBreachStartedAt: 0n,
      breachCount: 0,
      lpFee: 5,
      protocolFee: 5,
      rebalanceReward: 0,
    }),
  ) as MockDb;
}

async function play(db: MockDb, step: Step): Promise<MockDb> {
  _setMockRebalancingState(
    CHAIN,
    ADDRESS,
    step.state && {
      oraclePriceNumerator: 10n ** 18n,
      oraclePriceDenominator: 10n ** 18n,
      priceDifference: step.state[0],
      rebalanceThreshold: step.state[1],
    },
  );
  const meta = (logIndex: number) => ({
    chainId: CHAIN,
    logIndex,
    srcAddress: ADDRESS,
    block: { number: step.block, timestamp: step.at },
  });
  const next = await FPMM.UpdateReserves.processEvent({
    mockDb: db,
    event: FPMM.UpdateReserves.createMockEvent({
      reserve0: step.reserves[0],
      reserve1: step.reserves[1],
      blockTimestamp: BigInt(step.at),
      mockEventData: meta(step.log),
    }),
  });
  if (step.then === "none") return next;
  const amounts = { sender: SENDER, to: SENDER };
  if (step.then === "Swap")
    return FPMM.Swap.processEvent({
      mockDb: next,
      event: FPMM.Swap.createMockEvent({
        ...amounts,
        amount0In: 1n,
        amount1In: 0n,
        amount0Out: 0n,
        amount1Out: 1n,
        mockEventData: meta(step.log + 1),
      }),
    });
  return FPMM[step.then].processEvent({
    mockDb: next,
    event: FPMM[step.then].createMockEvent({
      ...amounts,
      amount0: 1n,
      amount1: 1n,
      liquidity: 1n,
      mockEventData: meta(step.log + 1),
    }),
  });
}

async function replay(steps: Step[]): Promise<{
  pool: Pool;
  rows: DeviationThresholdBreach[];
}> {
  let db = seed();
  for (const step of steps) db = await play(db, step);
  const rows =
    db.entities.DeviationThresholdBreach.getAll() as DeviationThresholdBreach[];
  return {
    pool: db.entities.Pool.get(POOL_ID) as Pool,
    rows: rows.toSorted((a, b) => Number(a.startedAt - b.startedAt)),
  };
}

describe("breach lifecycle of a pool without a median", () => {
  // Every read these events make, answered at once. Without the mocks each one
  // would run into the RPC retries.
  beforeEach(() => {
    _setMockVpExchangeId(CHAIN, ADDRESS, null);
    _setMockMedianTimestamp(CHAIN, FEED, 1_785_000_000n);
    for (const token of TOKENS)
      setHttpRpcMock({
        group: "tradingLimits",
        chainId: CHAIN,
        address: ADDRESS,
        functionName: "getTradingLimits",
        callArgs: [token],
        result: [
          { limit0: 0n, limit1: 0n, decimals: 15 },
          { lastUpdated0: 0, lastUpdated1: 0, netflow0: 0n, netflow1: 0n },
        ],
      });
  });
  afterEach(() => {
    _clearMockVpExchangeIds();
    _clearMockMedianTimestamps();
    _clearMockRebalancingStates();
  });

  for (const then of ["Swap", "Mint", "Burn"] as const)
    it(`closes the breach on the ${then} that brings the pool back in range`, async () => {
      const { pool, rows } = await replay([OPENS, { ...BACK_IN_RANGE, then }]);

      assert.equal(pool.deviationBreachStartedAt, 0n);
      assert.equal(pool.currentOpenBreachPeak, 0n);
      assert.equal(pool.healthStatus, "OK");
      assert.equal(pool.breachCount, 1);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.startedAt, BigInt(OPENS.at));
      assert.equal(rows[0]!.endedAt, BigInt(BACK_IN_RANGE.at));
      assert.equal(
        rows[0]!.endedByEvent,
        then === "Swap" ? "swap" : "liquidity",
      );
    });

  it("closes each breach before the next one opens", async () => {
    // 27 to 30 July 2026. The first row used to stay open for ever, because the
    // next breach moved the marker while the row still waited for its close.
    const { pool, rows } = await replay([
      {
        at: 1_785_252_005,
        block: 91_031_324,
        log: 246,
        reserves: [31_055_533_270_166_648_290n, 4_688_549_688n],
        state: [1_499_730n, 5_000],
        then: "Burn",
      },
      {
        at: 1_785_252_367,
        block: 91_031_565,
        log: 965,
        reserves: [2_530_555_533_270_166_648_290n, 2_189_799_688n],
        state: [1_346n, 3_333],
        then: "Swap",
      },
      {
        at: 1_785_453_921,
        block: 91_165_934,
        log: 1_369,
        reserves: [337_700_622_164_275_956_722n, 24_566_780_518n],
        state: [717_472n, 5_000],
        then: "Swap",
      },
    ]);

    assert.deepEqual(
      rows.map((row) => [row.startedAt, row.endedAt]),
      [
        [1_785_252_005n, 1_785_252_367n],
        [1_785_453_921n, undefined],
      ],
    );
    assert.equal(pool.deviationBreachStartedAt, 1_785_453_921n);
  });

  for (const [when, at] of [
    ["later", BACK_IN_RANGE.at],
    ["in the same second", OPENS.at],
  ] as const)
    it(`does not close on an old deviation when the contract read fails ${when}`, async () => {
      // A raised threshold makes the old value look in range. Nothing says that
      // it still holds after this swap, so the breach has to stay open.
      const opened = await play(seed(), OPENS);
      const raised = opened.entities.Pool.set({
        ...(opened.entities.Pool.get(POOL_ID) as Pool),
        rebalanceThreshold: 5_000,
      }) as MockDb;
      const after = await play(raised, { ...BACK_IN_RANGE, at, state: null });

      const pool = after.entities.Pool.get(POOL_ID) as Pool;
      assert.equal(pool.priceDifference, 3_959n);
      assert.equal(pool.deviationBreachStartedAt, BigInt(OPENS.at));
    });

  it("leaves the close to the event after UpdateReserves", async () => {
    const { pool } = await replay([OPENS, { ...BACK_IN_RANGE, then: "none" }]);

    assert.equal(pool.priceDifference, 2_071n);
    assert.equal(pool.deviationBreachStartedAt, BigInt(OPENS.at));
  });
});
