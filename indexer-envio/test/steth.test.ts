import assert from "node:assert/strict";
import {
  indexerTestHelpers,
  type EntityCollection,
  type EntityReader,
  type MockDbWith,
  type WritableEntity,
} from "./helpers/indexerTestHarness.js";
import { createMockEventData } from "./helpers/eventFixtures.js";
import {
  ETHEREUM_CHAIN_ID,
  FIRST_TRACKED_STETH_BLOCK,
  FIRST_TRACKED_STETH_TX,
  STETH_ADDRESS,
  STETH_DAILY_SNAPSHOT_BLOCK_INTERVAL,
  TRACKED_STETH_WALLETS,
  V3_REVENUE_LAUNCH_BLOCK,
  V3_REVENUE_LAUNCH_TIMESTAMP,
} from "../src/handlers/steth/shared.ts";
import {
  handleStethLaunchBaseline,
  handleStethYieldDailySnapshotHeartbeat,
  recordStethWalletLaunchBaselines,
  recordStethYieldDailySnapshots,
  recordStethYieldEventDailySnapshots,
  recordStethYieldHeartbeatSnapshots,
} from "../src/handlers/steth/dailySnapshots.ts";
import { handleStethTransfer } from "../src/handlers/steth.ts";
import {
  _clearMockStethBalanceOf,
  _setMockStethBalanceOf,
} from "../src/rpc/steth.ts";
import { stethBalanceOfEffect } from "../src/rpc/effects.ts";
import { blockTimestampEffect } from "../src/rpc/effects.ts";
import { ZERO_ADDRESS } from "../src/constants.ts";

type MockDb = MockDbWith<{
  StethCostBasisLot: EntityCollection;
  StethWalletLaunchBaseline: WritableEntity & EntityCollection;
  StethPosition: WritableEntity & EntityReader;
  StethYieldDailySnapshot: WritableEntity & EntityCollection;
  StethYieldMovement: EntityCollection;
  StethYieldSummary: WritableEntity & EntityReader;
}>;

const TestHelpers = indexerTestHelpers<MockDb>();
const { MockDb, Steth } = TestHelpers;

const WAD = 10n ** 18n;
const RESERVE_SAFE = TRACKED_STETH_WALLETS[0];
const OPS_SAFE = TRACKED_STETH_WALLETS[1];
const EXTERNAL = "0x0000000000000000000000000000000000000abc";
const describeReserveYield =
  process.env.RESERVE_YIELD_EVENT_TESTS === "1" ? describe : describe.skip;

function steth(value: number): bigint {
  return BigInt(value) * WAD;
}

function dayAfterLaunch(day: number): bigint {
  return V3_REVENUE_LAUNCH_TIMESTAMP + BigInt(day) * 86_400n;
}

function txHash(index: number): string {
  return `0x${index.toString(16).padStart(64, "0")}`;
}

function mockData(
  blockNumber: number,
  logIndex: number,
  blockTimestamp = 1_700_000_000 + blockNumber,
  hash = txHash(logIndex + blockNumber),
) {
  return createMockEventData({
    chainId: ETHEREUM_CHAIN_ID,
    srcAddress: STETH_ADDRESS,
    blockNumber,
    blockTimestamp,
    logIndex,
    transaction: { hash },
  });
}

async function transfer(
  mockDb: MockDb,
  blockNumber: number,
  logIndex: number,
  from: string,
  to: string,
  value: bigint,
  blockTimestamp?: number,
  hash?: string,
): Promise<MockDb> {
  const event = Steth.Transfer.createMockEvent({
    from,
    to,
    value,
    mockEventData: mockData(blockNumber, logIndex, blockTimestamp, hash),
  });
  return Steth.Transfer.processEvent({ event, mockDb });
}

function summary(mockDb: MockDb) {
  const row = mockDb.entities.StethYieldSummary.get("1-steth") as
    | Record<string, bigint | number | string | string[]>
    | undefined;
  assert.ok(row, "expected StethYieldSummary row");
  return row;
}

function stethSnapshotContext(
  mockDb: MockDb,
  balances: Record<string, bigint | null>,
  blockTimestamp: bigint | null = null,
): Parameters<typeof recordStethYieldDailySnapshots>[0] {
  return {
    StethPosition: {
      get: async (id: string) => mockDb.entities.StethPosition.get(id),
      set: (entity: { id: string }) => {
        mockDb.entities.StethPosition.set(entity);
      },
    },
    StethCostBasisLot: {
      set: (entity: { id: string }) => {
        mockDb.entities.StethCostBasisLot.set(entity);
      },
    },
    StethWalletLaunchBaseline: {
      get: async (id: string) =>
        mockDb.entities.StethWalletLaunchBaseline.get(id),
      set: (entity: { id: string }) => {
        mockDb.entities.StethWalletLaunchBaseline.set(entity);
      },
    },
    StethYieldDailySnapshot: {
      get: async (id: string) =>
        mockDb.entities.StethYieldDailySnapshot.get(id),
      set: (entity: { id: string }) => {
        mockDb.entities.StethYieldDailySnapshot.set(entity);
      },
    },
    StethYieldMovement: {
      get: async (id: string) => mockDb.entities.StethYieldMovement.get(id),
      set: (entity: { id: string }) => {
        mockDb.entities.StethYieldMovement.set(entity);
      },
    },
    StethYieldSummary: {
      get: async (id: string) => mockDb.entities.StethYieldSummary.get(id),
      set: (entity: { id: string }) => {
        mockDb.entities.StethYieldSummary.set(entity);
      },
    },
    effect: async (effect, input) => {
      if (effect === stethBalanceOfEffect) {
        const account = input.account.toLowerCase();
        return balances[account] ?? null;
      }
      if (effect === blockTimestampEffect) return blockTimestamp;
      throw new Error("unexpected effect");
    },
    isPreload: false,
  } as unknown as Parameters<typeof recordStethYieldDailySnapshots>[0];
}

function dailySnapshots(mockDb: MockDb) {
  return mockDb.entities.StethYieldDailySnapshot.getAll() as Array<{
    wallet: string;
    timestamp: bigint;
    balanceAmount: bigint;
    principalAmount: bigint;
    realizedYieldAmount: bigint;
    unrealizedYieldAmount: bigint;
    totalEarnedYieldAmount: bigint;
    dailyEarnedYieldAmount: bigint;
  }>;
}

function walletSnapshot(mockDb: MockDb, wallet: string, timestamp: bigint) {
  const row = dailySnapshots(mockDb).find(
    (snapshot) =>
      snapshot.wallet === wallet && snapshot.timestamp === timestamp,
  );
  assert.ok(row, `expected stETH snapshot for ${wallet} at ${timestamp}`);
  return row;
}

function setStethBalance(
  blockNumber: number | bigint,
  account: string,
  value: bigint | null,
): void {
  _setMockStethBalanceOf({
    chainId: ETHEREUM_CHAIN_ID,
    tokenAddress: STETH_ADDRESS,
    account,
    blockNumber: BigInt(blockNumber),
    value,
  });
}

// Run through `pnpm indexer:reserve-yield:test`, which codegens the dedicated
// chain-1 reserve-yield config before executing these event-level tests.
describeReserveYield("stETH reserve-yield ledger", () => {
  afterEach(() => {
    _clearMockStethBalanceOf();
  });

  it("samples stETH sub-daily so missed slots cannot skip UTC buckets", () => {
    assert.equal(STETH_DAILY_SNAPSHOT_BLOCK_INTERVAL, 600);
  });

  it("preloads the same stETH heartbeat effects that ordered processing uses", async () => {
    const mockDb = MockDb.createMockDb();
    const calls: Array<{ name: string; input: unknown }> = [];
    const context = {
      ...stethSnapshotContext(
        mockDb,
        { [RESERVE_SAFE]: steth(1), [OPS_SAFE]: steth(2) },
        V3_REVENUE_LAUNCH_TIMESTAMP + 1n,
      ),
      effect: async (effect: unknown, input: unknown) => {
        calls.push({
          name: effect === blockTimestampEffect ? "timestamp" : "stethBalance",
          input,
        });
        if (effect === blockTimestampEffect) {
          return V3_REVENUE_LAUNCH_TIMESTAMP + 1n;
        }
        if (effect === stethBalanceOfEffect) {
          const account = (input as { account: string }).account;
          return account === RESERVE_SAFE ? steth(1) : steth(2);
        }
        throw new Error("unexpected effect");
      },
      isPreload: true,
    } as Parameters<
      typeof handleStethYieldDailySnapshotHeartbeat
    >[0]["context"];

    assert.equal(
      await handleStethYieldDailySnapshotHeartbeat({
        block: { number: V3_REVENUE_LAUNCH_BLOCK + 600 },
        context,
      }),
      false,
    );
    const preloadCalls = [...calls];
    assert.equal(mockDb.entities.StethYieldDailySnapshot.getAll().length, 0);

    calls.length = 0;
    assert.equal(
      await handleStethYieldDailySnapshotHeartbeat({
        block: { number: V3_REVENUE_LAUNCH_BLOCK + 600 },
        context: { ...context, isPreload: false },
      }),
      false,
    );
    assert.deepEqual(calls, preloadCalls);
  });

  it("writes stETH heartbeat snapshots from preloaded balances after launch baselines", async () => {
    const mockDb = MockDb.createMockDb();
    const day1 = dayAfterLaunch(1);
    const heartbeatBlock = V3_REVENUE_LAUNCH_BLOCK + 7_200;

    await recordStethWalletLaunchBaselines(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: 0n,
        [OPS_SAFE]: 0n,
      }),
      V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    );

    const didWrite = await handleStethYieldDailySnapshotHeartbeat({
      block: { number: heartbeatBlock },
      context: stethSnapshotContext(
        mockDb,
        {
          [RESERVE_SAFE]: steth(10),
          [OPS_SAFE]: steth(2),
        },
        day1 + 3_600n,
      ),
    });

    assert.equal(didWrite, true);
    assert.equal(
      walletSnapshot(mockDb, RESERVE_SAFE, day1).balanceAmount,
      steth(10),
    );
    assert.equal(
      walletSnapshot(mockDb, OPS_SAFE, day1).balanceAmount,
      steth(2),
    );
  });

  it("skips pre-launch balance effects but preserves tracked movement state", async () => {
    const mockDb = MockDb.createMockDb();
    const context = {
      ...stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(10),
        [OPS_SAFE]: 0n,
      }),
      effect: async () => {
        throw new Error("pre-launch transfer must not read balance effects");
      },
      isPreload: true,
    } as Parameters<typeof handleStethTransfer>[0]["context"];
    const event = {
      chainId: ETHEREUM_CHAIN_ID,
      params: { from: EXTERNAL, to: RESERVE_SAFE, value: steth(10) },
      block: {
        number: V3_REVENUE_LAUNCH_BLOCK - 1,
        timestamp: Number(V3_REVENUE_LAUNCH_TIMESTAMP - 1n),
      },
      logIndex: 1,
      transaction: { hash: txHash(1) },
    };

    await handleStethTransfer({ event, context });
    assert.equal(mockDb.entities.StethYieldMovement.getAll().length, 0);

    await handleStethTransfer({
      event,
      context: { ...context, isPreload: false },
    });
    assert.equal(mockDb.entities.StethYieldMovement.getAll().length, 1);
    assert.equal(summary(mockDb).currentBalance, steth(10));
    assert.equal(mockDb.entities.StethYieldDailySnapshot.getAll().length, 0);
  });

  it("preloads exact-launch and post-launch transfer balances before ordered state", async () => {
    const mockDb = MockDb.createMockDb();
    await recordStethWalletLaunchBaselines(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: 0n,
        [OPS_SAFE]: 0n,
      }),
      V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    );

    const cases = [
      {
        blockNumber: V3_REVENUE_LAUNCH_BLOCK,
        blockTimestamp: V3_REVENUE_LAUNCH_TIMESTAMP,
        balance: steth(10),
        value: steth(10),
      },
      {
        blockNumber: V3_REVENUE_LAUNCH_BLOCK + 7_200,
        blockTimestamp: dayAfterLaunch(1) + 3_600n,
        balance: steth(15),
        value: steth(5),
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const calls: Array<{ effect: unknown; input: unknown }> = [];
      const context = {
        ...stethSnapshotContext(mockDb, {
          [RESERVE_SAFE]: testCase.balance,
          [OPS_SAFE]: 0n,
        }),
        effect: async (effect: unknown, input: unknown) => {
          assert.equal(effect, stethBalanceOfEffect);
          calls.push({ effect, input });
          const account = (input as { account: string }).account;
          return account === RESERVE_SAFE ? testCase.balance : 0n;
        },
        isPreload: true,
      } as Parameters<typeof handleStethTransfer>[0]["context"];
      const event = {
        chainId: ETHEREUM_CHAIN_ID,
        params: {
          from: EXTERNAL,
          to: RESERVE_SAFE,
          value: testCase.value,
        },
        block: {
          number: testCase.blockNumber,
          timestamp: Number(testCase.blockTimestamp),
        },
        logIndex: index + 1,
        transaction: { hash: txHash(index + 1) },
      };

      await handleStethTransfer({ event, context });
      const preloadCalls = [...calls];
      assert.equal(preloadCalls.length, TRACKED_STETH_WALLETS.length);
      assert.equal(mockDb.entities.StethYieldMovement.getAll().length, index);

      calls.length = 0;
      await handleStethTransfer({
        event,
        context: { ...context, isPreload: false },
      });
      assert.deepEqual(calls, preloadCalls);
      assert.equal(
        mockDb.entities.StethYieldMovement.getAll().length,
        index + 1,
      );
      assert.equal(
        walletSnapshot(
          mockDb,
          RESERVE_SAFE,
          index === 0 ? V3_REVENUE_LAUNCH_TIMESTAMP : dayAfterLaunch(1),
        ).balanceAmount,
        testCase.balance,
      );
    }

    assert.equal(summary(mockDb).currentBalance, steth(15));
  });

  it("writes ordered tracked-transfer snapshots and keeps movement writes when a later balance is null", async () => {
    const mockDb = MockDb.createMockDb();
    const day1 = dayAfterLaunch(1);
    const day2 = dayAfterLaunch(2);

    await recordStethWalletLaunchBaselines(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: 0n,
        [OPS_SAFE]: 0n,
      }),
      V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    );

    const firstContext = stethSnapshotContext(mockDb, {
      [RESERVE_SAFE]: steth(10),
      [OPS_SAFE]: 0n,
    }) as Parameters<typeof handleStethTransfer>[0]["context"];
    await handleStethTransfer({
      event: {
        chainId: ETHEREUM_CHAIN_ID,
        params: { from: EXTERNAL, to: RESERVE_SAFE, value: steth(10) },
        block: {
          number: V3_REVENUE_LAUNCH_BLOCK + 7_200,
          timestamp: Number(day1 + 3_600n),
        },
        logIndex: 1,
        transaction: { hash: txHash(1) },
      },
      context: firstContext,
    });

    assert.equal(
      walletSnapshot(mockDb, RESERVE_SAFE, day1).balanceAmount,
      steth(10),
    );
    assert.equal(walletSnapshot(mockDb, OPS_SAFE, day1).balanceAmount, 0n);
    const snapshotsBeforeNullBalance = dailySnapshots(mockDb).length;

    const nullBalanceContext = stethSnapshotContext(mockDb, {
      [RESERVE_SAFE]: steth(10),
      [OPS_SAFE]: null,
    }) as Parameters<typeof handleStethTransfer>[0]["context"];
    await handleStethTransfer({
      event: {
        chainId: ETHEREUM_CHAIN_ID,
        params: { from: EXTERNAL, to: OPS_SAFE, value: steth(5) },
        block: {
          number: V3_REVENUE_LAUNCH_BLOCK + 14_400,
          timestamp: Number(day2 + 3_600n),
        },
        logIndex: 2,
        transaction: { hash: txHash(2) },
      },
      context: nullBalanceContext,
    });

    assert.equal(mockDb.entities.StethYieldMovement.getAll().length, 2);
    assert.equal(summary(mockDb).currentBalance, steth(15));
    assert.equal(dailySnapshots(mockDb).length, snapshotsBeforeNullBalance);
    assert.equal(
      mockDb.entities.StethYieldDailySnapshot.get(
        `1-steth-${OPS_SAFE}-${day2}`,
      ),
      undefined,
    );
  });

  it("does not start stETH balance effects for a filtered transfer", async () => {
    const context = {
      isPreload: true,
      effect: async () => {
        throw new Error("filtered transfer must not read effects");
      },
    } as Parameters<typeof handleStethTransfer>[0]["context"];

    await handleStethTransfer({
      event: {
        chainId: ETHEREUM_CHAIN_ID,
        params: {
          from: EXTERNAL,
          to: "0x0000000000000000000000000000000000000def",
          value: steth(1),
        },
        block: { number: V3_REVENUE_LAUNCH_BLOCK + 600, timestamp: 1 },
        logIndex: 1,
        transaction: { hash: txHash(1) },
      },
      context,
    });
  });

  it("records the first tracked stETH mint as FIFO principal", async () => {
    let mockDb = MockDb.createMockDb();

    mockDb = await transfer(
      mockDb,
      FIRST_TRACKED_STETH_BLOCK,
      355,
      ZERO_ADDRESS,
      RESERVE_SAFE,
      1809999999999999999998n,
      1_706_525_367,
      FIRST_TRACKED_STETH_TX,
    );

    const reservePosition = mockDb.entities.StethPosition.get(
      `1-${RESERVE_SAFE}`,
    ) as { balance: bigint; principalAmount: bigint };
    assert.equal(reservePosition.balance, 1809999999999999999998n);
    assert.equal(reservePosition.principalAmount, 1809999999999999999998n);
    assert.equal(mockDb.entities.StethCostBasisLot.getAll().length, 1);
    assert.deepEqual(summary(mockDb), {
      id: "1-steth",
      chainId: 1,
      token: STETH_ADDRESS,
      trackedWallets: [...TRACKED_STETH_WALLETS],
      currentBalance: 1809999999999999999998n,
      remainingPrincipalAmount: 1809999999999999999998n,
      realizedYieldAmount: 0n,
      transferredOutYieldAmount: 0n,
      unrealizedYieldAmount: 0n,
      totalEarnedYieldAmount: 0n,
      lastMovementTxHash: FIRST_TRACKED_STETH_TX,
      lastUpdatedBlock: BigInt(FIRST_TRACKED_STETH_BLOCK),
      lastUpdatedTimestamp: 1_706_525_367n,
    });
  });

  it("counts transfer-out excess over remaining FIFO principal as earned stETH", async () => {
    let mockDb = MockDb.createMockDb();

    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));
    mockDb = await transfer(mockDb, 101, 2, RESERVE_SAFE, EXTERNAL, steth(110));

    const movements = mockDb.entities.StethYieldMovement.getAll() as Array<{
      kind: string;
      amount: bigint;
      principalAmount: bigint;
      yieldAmount: bigint;
    }>;
    assert.equal(movements.length, 2);
    assert.deepEqual(movements[1], {
      id: "1_101_2",
      chainId: 1,
      kind: "transfer_out",
      from: RESERVE_SAFE,
      to: EXTERNAL,
      amount: steth(110),
      principalAmount: steth(100),
      yieldAmount: steth(10),
      txHash: txHash(103),
      blockNumber: 101n,
      blockTimestamp: 1_700_000_101n,
    });
    assert.equal(summary(mockDb).realizedYieldAmount, steth(10));
    assert.equal(summary(mockDb).transferredOutYieldAmount, steth(10));
    assert.equal(summary(mockDb).remainingPrincipalAmount, 0n);
  });

  it("moves principal between tracked wallets without realizing yield", async () => {
    let mockDb = MockDb.createMockDb();

    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));
    mockDb = await transfer(mockDb, 101, 2, RESERVE_SAFE, OPS_SAFE, steth(40));

    const reservePosition = mockDb.entities.StethPosition.get(
      `1-${RESERVE_SAFE}`,
    ) as { balance: bigint; principalAmount: bigint };
    const opsPosition = mockDb.entities.StethPosition.get(`1-${OPS_SAFE}`) as {
      balance: bigint;
      principalAmount: bigint;
    };
    assert.equal(reservePosition.balance, steth(60));
    assert.equal(reservePosition.principalAmount, steth(60));
    assert.equal(opsPosition.balance, steth(40));
    assert.equal(opsPosition.principalAmount, steth(40));
    assert.equal(summary(mockDb).realizedYieldAmount, 0n);
    assert.equal(summary(mockDb).remainingPrincipalAmount, steth(100));
  });

  it("rejects tracked outflows when position principal is not backed by FIFO lots", async () => {
    const mockDb = MockDb.createMockDb();
    mockDb.entities.StethPosition.set({
      id: `1-${RESERVE_SAFE}`,
      chainId: 1,
      wallet: RESERVE_SAFE,
      balance: steth(100),
      principalAmount: steth(100),
      realizedYieldAmount: 0n,
      transferredOutYieldAmount: 0n,
      lastUpdatedBlock: 99n,
      lastUpdatedTimestamp: 1_700_000_099n,
    });

    await assert.rejects(
      transfer(mockDb, 100, 1, RESERVE_SAFE, EXTERNAL, steth(40)),
    );
    assert.equal(mockDb.entities.StethYieldMovement.getAll().length, 0);
    assert.equal(mockDb.entities.StethYieldSummary.get("1-steth"), undefined);
  });

  it("rejects internal transfers when position principal is not backed by FIFO lots", async () => {
    const mockDb = MockDb.createMockDb();
    mockDb.entities.StethPosition.set({
      id: `1-${RESERVE_SAFE}`,
      chainId: 1,
      wallet: RESERVE_SAFE,
      balance: steth(100),
      principalAmount: steth(100),
      realizedYieldAmount: 0n,
      transferredOutYieldAmount: 0n,
      lastUpdatedBlock: 99n,
      lastUpdatedTimestamp: 1_700_000_099n,
    });

    await assert.rejects(
      transfer(mockDb, 100, 1, RESERVE_SAFE, OPS_SAFE, steth(40)),
    );
    assert.equal(mockDb.entities.StethYieldMovement.getAll().length, 0);
    assert.equal(mockDb.entities.StethCostBasisLot.getAll().length, 0);
    assert.equal(mockDb.entities.StethYieldSummary.get("1-steth"), undefined);
  });

  it("ignores transfers that do not touch tracked wallets", async () => {
    const untracked = "0x0000000000000000000000000000000000000def";
    const mockDb = MockDb.createMockDb();

    // The registration's `where` filter drops the transfer before the handler
    // runs. Envio's simulate rejects any input that reaches no handler, which
    // proves the filter excluded it.
    await assert.rejects(
      transfer(mockDb, 100, 1, EXTERNAL, untracked, steth(1)),
      /never reached a handler/,
    );
    assert.equal(mockDb.entities.StethYieldMovement.getAll().length, 0);
    assert.equal(mockDb.entities.StethYieldSummary.get("1-steth"), undefined);

    // The handler's own guard returns before it touches the context, so an
    // untracked transfer that bypassed the filter still writes nothing.
    const untouchedContext = new Proxy(
      {},
      {
        get(_target, property) {
          throw new Error(
            `untracked transfer read context.${String(property)}`,
          );
        },
      },
    ) as Parameters<typeof handleStethTransfer>[0]["context"];
    await handleStethTransfer({
      event: {
        chainId: ETHEREUM_CHAIN_ID,
        params: { from: EXTERNAL, to: untracked, value: steth(1) },
        block: { number: 100, timestamp: 1 },
        logIndex: 1,
        transaction: { hash: txHash(1) },
      },
      context: untouchedContext,
    });
  });

  it("baselines pre-launch rebases as principal before daily actuals accrue", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));

    const context = stethSnapshotContext(mockDb, {
      [RESERVE_SAFE]: steth(110),
      [OPS_SAFE]: 0n,
    });
    assert.equal(
      await recordStethWalletLaunchBaselines(
        context,
        V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
      ),
      true,
    );

    const baseline = mockDb.entities.StethWalletLaunchBaseline.get(
      `1-steth-${RESERVE_SAFE}-launch`,
    ) as {
      balanceAmount: bigint;
      principalTopUpAmount: bigint;
      realizedYieldAmountAtLaunch: bigint;
    };
    assert.equal(baseline.balanceAmount, steth(110));
    assert.equal(baseline.principalTopUpAmount, steth(10));
    assert.equal(baseline.realizedYieldAmountAtLaunch, 0n);

    const reservePosition = mockDb.entities.StethPosition.get(
      `1-${RESERVE_SAFE}`,
    ) as { balance: bigint; principalAmount: bigint };
    assert.equal(reservePosition.balance, steth(110));
    assert.equal(reservePosition.principalAmount, steth(110));
    assert.equal(
      walletSnapshot(mockDb, RESERVE_SAFE, V3_REVENUE_LAUNCH_TIMESTAMP)
        .totalEarnedYieldAmount,
      0n,
    );

    const day1 = dayAfterLaunch(1);
    assert.equal(
      await recordStethYieldDailySnapshots(
        stethSnapshotContext(mockDb, {
          [RESERVE_SAFE]: steth(112),
          [OPS_SAFE]: 0n,
        }),
        {
          chainId: ETHEREUM_CHAIN_ID,
          blockNumber: BigInt(V3_REVENUE_LAUNCH_BLOCK + 7_200),
          blockTimestamp: day1,
        },
      ),
      true,
    );
    const snapshot = walletSnapshot(mockDb, RESERVE_SAFE, day1);
    assert.equal(snapshot.principalAmount, steth(110));
    assert.equal(snapshot.totalEarnedYieldAmount, steth(2));
    assert.equal(snapshot.dailyEarnedYieldAmount, steth(2));
  });

  it("fails the launch baseline block when a launch balance read is unavailable", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));

    await assert.rejects(
      recordStethWalletLaunchBaselines(
        stethSnapshotContext(mockDb, {
          [RESERVE_SAFE]: null,
          [OPS_SAFE]: 0n,
        }),
        V3_REVENUE_LAUNCH_TIMESTAMP,
      ),
      /launch baseline balanceOf unavailable/,
    );
    assert.equal(mockDb.entities.StethWalletLaunchBaseline.getAll().length, 0);
    assert.equal(dailySnapshots(mockDb).length, 0);
  });

  it("fails the launch block when its timestamp read is unavailable", async () => {
    const mockDb = MockDb.createMockDb();
    await assert.rejects(
      handleStethLaunchBaseline({
        block: { number: V3_REVENUE_LAUNCH_BLOCK },
        context: stethSnapshotContext(mockDb, {}, null),
      }),
      /launch block timestamp unavailable/,
    );
  });

  it("does not backfill missing launch baselines from post-launch positions", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));

    const transferBlock =
      V3_REVENUE_LAUNCH_BLOCK + STETH_DAILY_SNAPSHOT_BLOCK_INTERVAL;
    setStethBalance(transferBlock, RESERVE_SAFE, steth(60));
    setStethBalance(transferBlock, OPS_SAFE, steth(40));
    mockDb = await transfer(
      mockDb,
      transferBlock,
      2,
      RESERVE_SAFE,
      OPS_SAFE,
      steth(40),
      Number(V3_REVENUE_LAUNCH_TIMESTAMP + 3_600n),
    );

    const day1 = dayAfterLaunch(1);
    assert.equal(
      await recordStethYieldHeartbeatSnapshots(
        stethSnapshotContext(
          mockDb,
          {
            [RESERVE_SAFE]: steth(101),
            [OPS_SAFE]: 0n,
          },
          day1,
        ),
        BigInt(V3_REVENUE_LAUNCH_BLOCK + STETH_DAILY_SNAPSHOT_BLOCK_INTERVAL),
      ),
      false,
    );
    assert.equal(mockDb.entities.StethWalletLaunchBaseline.getAll().length, 0);
    assert.equal(dailySnapshots(mockDb).length, 0);

    const reservePosition = mockDb.entities.StethPosition.get(
      `1-${RESERVE_SAFE}`,
    ) as { balance: bigint; principalAmount: bigint };
    const opsPosition = mockDb.entities.StethPosition.get(`1-${OPS_SAFE}`) as {
      balance: bigint;
      principalAmount: bigint;
    };
    assert.equal(reservePosition.balance, steth(60));
    assert.equal(reservePosition.principalAmount, steth(60));
    assert.equal(opsPosition.balance, steth(40));
    assert.equal(opsPosition.principalAmount, steth(40));
  });

  it("keeps post-launch stETH yield with the source wallet after an internal transfer", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));

    await recordStethWalletLaunchBaselines(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(100),
        [OPS_SAFE]: 0n,
      }),
      V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    );

    const day1 = dayAfterLaunch(1);
    await recordStethYieldDailySnapshots(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(110),
        [OPS_SAFE]: 0n,
      }),
      {
        chainId: ETHEREUM_CHAIN_ID,
        blockNumber: BigInt(V3_REVENUE_LAUNCH_BLOCK + 7_200),
        blockTimestamp: day1,
      },
    );

    const transferBlock = V3_REVENUE_LAUNCH_BLOCK + 14_400;
    setStethBalance(transferBlock, RESERVE_SAFE, steth(60));
    setStethBalance(transferBlock, OPS_SAFE, steth(50));
    mockDb = await transfer(
      mockDb,
      transferBlock,
      2,
      RESERVE_SAFE,
      OPS_SAFE,
      steth(50),
      Number(dayAfterLaunch(2)),
    );

    const day2 = dayAfterLaunch(2);
    await recordStethYieldDailySnapshots(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(60),
        [OPS_SAFE]: steth(50),
      }),
      {
        chainId: ETHEREUM_CHAIN_ID,
        blockNumber: BigInt(transferBlock),
        blockTimestamp: day2,
      },
    );
    const reserveSnapshot = walletSnapshot(mockDb, RESERVE_SAFE, day2);
    const opsSnapshot = walletSnapshot(mockDb, OPS_SAFE, day2);

    assert.equal(reserveSnapshot.balanceAmount, steth(60));
    assert.equal(reserveSnapshot.principalAmount, steth(50));
    assert.equal(reserveSnapshot.totalEarnedYieldAmount, steth(10));
    assert.equal(reserveSnapshot.dailyEarnedYieldAmount, 0n);
    assert.equal(opsSnapshot.balanceAmount, steth(50));
    assert.equal(opsSnapshot.principalAmount, steth(50));
    assert.equal(opsSnapshot.totalEarnedYieldAmount, 0n);
  });

  it("skips the event stETH snapshot batch when any tracked wallet lacks prior-day history", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));

    await recordStethWalletLaunchBaselines(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(100),
        [OPS_SAFE]: 0n,
      }),
      V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    );

    const day1 = dayAfterLaunch(1);
    await recordStethYieldDailySnapshots(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(101),
        [OPS_SAFE]: 0n,
      }),
      {
        chainId: ETHEREUM_CHAIN_ID,
        blockNumber: BigInt(V3_REVENUE_LAUNCH_BLOCK + 7_200),
        blockTimestamp: day1,
      },
    );
    mockDb._stores
      .get("StethYieldDailySnapshot")
      ?.delete(`1-steth-${OPS_SAFE}-${day1}`);
    const before = dailySnapshots(mockDb).length;

    const day2 = dayAfterLaunch(2);
    assert.equal(
      await recordStethYieldEventDailySnapshots(
        stethSnapshotContext(mockDb, {
          [RESERVE_SAFE]: steth(102),
          [OPS_SAFE]: 0n,
        }),
        {
          chainId: ETHEREUM_CHAIN_ID,
          blockNumber: BigInt(V3_REVENUE_LAUNCH_BLOCK + 14_400),
          blockTimestamp: day2,
          logIndex: 2,
          txHash: txHash(2),
        },
      ),
      false,
    );
    assert.equal(dailySnapshots(mockDb).length, before);
    assert.equal(
      mockDb.entities.StethYieldDailySnapshot.get(
        `1-steth-${RESERVE_SAFE}-${day2}`,
      ),
      undefined,
    );
  });

  it("skips stETH daily snapshots when a historical balance read is unavailable", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));

    await recordStethWalletLaunchBaselines(
      stethSnapshotContext(mockDb, {
        [RESERVE_SAFE]: steth(100),
        [OPS_SAFE]: 0n,
      }),
      V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    );
    const before = dailySnapshots(mockDb).length;

    assert.equal(
      await recordStethYieldDailySnapshots(
        stethSnapshotContext(mockDb, {
          [RESERVE_SAFE]: steth(101),
          [OPS_SAFE]: null,
        }),
        {
          chainId: ETHEREUM_CHAIN_ID,
          blockNumber: BigInt(V3_REVENUE_LAUNCH_BLOCK + 7_200),
          blockTimestamp: dayAfterLaunch(1),
        },
      ),
      false,
    );
    assert.equal(dailySnapshots(mockDb).length, before);
  });

  it("skips the stETH snapshot batch when a tracked wallet baseline is missing", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await transfer(mockDb, 100, 1, EXTERNAL, RESERVE_SAFE, steth(100));
    mockDb.entities.StethWalletLaunchBaseline.set({
      id: `1-steth-${RESERVE_SAFE}-launch`,
      chainId: ETHEREUM_CHAIN_ID,
      token: STETH_ADDRESS,
      wallet: RESERVE_SAFE,
      launchBlock: BigInt(V3_REVENUE_LAUNCH_BLOCK),
      launchTimestamp: V3_REVENUE_LAUNCH_TIMESTAMP,
      balanceAmount: steth(100),
      principalTopUpAmount: 0n,
      realizedYieldAmountAtLaunch: 0n,
      transferredOutYieldAmountAtLaunch: 0n,
      sampledAtBlock: BigInt(V3_REVENUE_LAUNCH_BLOCK),
      sampledAtTimestamp: V3_REVENUE_LAUNCH_TIMESTAMP - 1n,
    });

    assert.equal(
      await recordStethYieldDailySnapshots(
        stethSnapshotContext(mockDb, {
          [RESERVE_SAFE]: steth(101),
          [OPS_SAFE]: 0n,
        }),
        {
          chainId: ETHEREUM_CHAIN_ID,
          blockNumber: BigInt(V3_REVENUE_LAUNCH_BLOCK + 7_200),
          blockTimestamp: dayAfterLaunch(1),
        },
      ),
      false,
    );
    assert.equal(dailySnapshots(mockDb).length, 0);
  });
});
