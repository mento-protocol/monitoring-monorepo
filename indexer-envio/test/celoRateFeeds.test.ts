import { strict as assert } from "assert";
import { createTestIndexer } from "envio";
import celoRateFeeds from "../config/celo-rate-feeds.json" with { type: "json" };
import oracleReporters from "../config/oracle-reporters.json" with { type: "json" };
import { findUncoveredFeeds } from "../scripts/checkPoolRateFeeds.mjs";
import {
  indexerTestHelpers,
  type MockDbWith,
  type WritableEntity,
} from "./helpers/indexerTestHarness.js";
import { makePool } from "./helpers/makePool.js";
import {
  medianUpdatedWhere,
  oracleReportedWhere,
} from "../src/celoRateFeeds.js";

const POOL_FEED = "0xf4f9bbda9cd6841fcb9b1510f9269e2db42a6e3a"; // EUR/USD
const DEPENDENCY_FEED = "0x40dc8528167557353fdcd98548ab2139a670dd0b"; // EUR/XOF
const UNUSED_FEED = "0x765de816845861e75a25fca122bb6898b8b1282a"; // CELO/USD

const SORTED_ORACLES = "0xefB84935239dAcdecF7c5bA76d8dE40b077B7b33";
const EVENTS = [
  "OracleReported",
  "OracleReportRemoved",
  "MedianUpdated",
] as const;
type SortedOraclesEvent = (typeof EVENTS)[number];

const celo = { chain: { id: 42220 } };

function tokens(where: ReturnType<typeof oracleReportedWhere>): string[] {
  assert.ok(typeof where === "object");
  return where.params.token;
}

describe("Celo rate feed filter", () => {
  it("fetches pool feeds and skips feeds without a pool", () => {
    for (const where of [oracleReportedWhere(celo), medianUpdatedWhere(celo)]) {
      assert.ok(tokens(where).includes(POOL_FEED));
      assert.ok(!tokens(where).includes(UNUSED_FEED));
    }
  });

  it("fetches a breaker dependency's medians but not its reports", () => {
    assert.ok(tokens(medianUpdatedWhere(celo)).includes(DEPENDENCY_FEED));
    assert.ok(!tokens(oracleReportedWhere(celo)).includes(DEPENDENCY_FEED));
  });

  it("leaves every other chain unfiltered", () => {
    for (const id of [137, 143, 11142220, 10143, 80002]) {
      assert.equal(oracleReportedWhere({ chain: { id } }), true);
      assert.equal(medianUpdatedWhere({ chain: { id } }), true);
    }
  });

  it("lists every Celo feed the dashboard and bridge know", () => {
    for (const feed of Object.keys(oracleReporters["42220"].feeds)) {
      assert.ok(feed in celoRateFeeds.poolFeeds, feed);
    }
  });

  it("lists lower-case addresses, as the indexer stores them", () => {
    for (const feed of tokens(medianUpdatedWhere(celo))) {
      assert.match(feed, /^0x[0-9a-f]{40}$/);
    }
  });
});

// Envio's own test indexer applies the subscription filter before the handler
// and rejects a simulated event that the filter drops.
describe("Celo rate feed filter in Envio", () => {
  const process = (event: SortedOraclesEvent, token: string) =>
    createTestIndexer().process({
      chains: {
        42220: {
          startBlock: 60_664_500,
          endBlock: 60_664_500,
          simulate: [
            {
              contract: "SortedOracles",
              event,
              srcAddress: SORTED_ORACLES,
              logIndex: 0,
              block: { number: 60_664_500, timestamp: 1_700_000_000 },
              params: { token: token as `0x${string}`, value: 1n },
            },
          ],
        },
      },
    });

  it.each(EVENTS)(
    "%s: processes a pool feed and drops an unused one",
    async (event) => {
      const { changes } = await process(event, POOL_FEED);
      assert.equal(
        changes.reduce((sum, change) => sum + change.eventsProcessed, 0),
        1,
      );
      await assert.rejects(
        process(event, UNUSED_FEED),
        /never reached a handler/,
      );
    },
  );

  it("leaves a pool on a dependency-only feed without prices instead of stopping", async () => {
    const { MockDb, SortedOracles } =
      indexerTestHelpers<MockDbWith<{ Pool: WritableEntity }>>();
    const pool = makePool({ referenceRateFeedID: DEPENDENCY_FEED });
    const next = await SortedOracles.MedianUpdated.processEvent({
      event: SortedOracles.MedianUpdated.createMockEvent({
        token: DEPENDENCY_FEED,
        value: 1n,
        mockEventData: {
          chainId: 42220,
          logIndex: 0,
          srcAddress: SORTED_ORACLES,
          block: { number: 60_664_500, timestamp: 1_700_000_500 },
        },
      }),
      mockDb: MockDb.createMockDb().entities.Pool.set(pool),
    });
    assert.deepEqual(next.entities.Pool.get(pool.id), pool);
  });
});

describe("findUncoveredFeeds", () => {
  const pool = (referenceRateFeedID: string) => ({
    id: "42220-0xpool",
    referenceRateFeedID,
  });
  const check = (pools: object[], dependencies: object[] = []) =>
    findUncoveredFeeds(
      { Pool: pools, RateFeedDependency: dependencies },
      celoRateFeeds,
    );

  it("accepts listed pools and dependencies", () => {
    assert.deepEqual(
      check(
        [pool(POOL_FEED)],
        [{ id: `42220-${POOL_FEED}-${DEPENDENCY_FEED}` }],
      ),
      [],
    );
  });

  it("reports a pool on an unlisted, dependency-only or unknown feed", () => {
    for (const feed of [UNUSED_FEED, DEPENDENCY_FEED, ""]) {
      assert.equal(check([pool(feed)]).length, 1, feed);
    }
  });

  it("reports an unlisted breaker dependency of a pool feed only", () => {
    const dependency = (feed: string) =>
      check([pool(POOL_FEED)], [{ id: `42220-${feed}-${UNUSED_FEED}` }]);
    assert.equal(dependency(POOL_FEED).length, 1);
    assert.equal(dependency(DEPENDENCY_FEED).length, 0);
  });

  it("fails when the indexer returns nothing or a truncated page", () => {
    assert.equal(check([]).length, 1);
    assert.equal(check(Array(1000).fill(pool(POOL_FEED))).length, 1);
  });
});
