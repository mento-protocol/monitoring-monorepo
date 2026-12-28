import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const OLD_PERF = process.env.INDEXER_PERF;
const OLD_INTERVAL = process.env.INDEXER_PERF_LOG_INTERVAL_EVENTS;

// Like Envio's contractRegister context, which throws on every unknown property.
function strictObject(known: Record<string, unknown>): object {
  return new Proxy(known, {
    get(target, prop) {
      if (prop in target) return Reflect.get(target, prop);
      throw new Error(`Invalid context access by '${String(prop)}' property`);
    },
  });
}

describe("withInstrumentedHandler", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.INDEXER_PERF = "true";
    process.env.INDEXER_PERF_LOG_INTERVAL_EVENTS = "1";
  });

  afterEach(() => {
    vi.doUnmock("envio");
    vi.resetModules();
    if (OLD_PERF === undefined) {
      delete process.env.INDEXER_PERF;
    } else {
      process.env.INDEXER_PERF = OLD_PERF;
    }
    if (OLD_INTERVAL === undefined) {
      delete process.env.INDEXER_PERF_LOG_INTERVAL_EVENTS;
    } else {
      process.env.INDEXER_PERF_LOG_INTERVAL_EVENTS = OLD_INTERVAL;
    }
  });

  it("counts contract registrations without probing Envio's strict context", async () => {
    const register =
      vi.fn<
        (
          config: unknown,
          handler: (args: { context: unknown }) => unknown,
        ) => void
      >();
    vi.doMock("envio", () => ({ indexer: { contractRegister: register } }));
    const { indexer } = await import("../src/indexer.ts");
    const add = vi.fn<(address: string) => void>();
    indexer.contractRegister(
      { contract: "FPMMFactory", event: "FPMMDeployed" },
      async ({ context }) => context.chain.FPMM.add("0xpool"),
    );
    const wrapped = register.mock.calls[0]?.[1];
    assert.ok(wrapped);
    const info = vi.fn<(message: string) => void>();
    await wrapped({
      context: strictObject({
        chain: strictObject({ FPMM: { add } }),
        log: { info },
      }),
    });

    assert.deepEqual(add.mock.calls, [["0xpool"]]);
    assert.equal(info.mock.calls.length, 1);
    assert.match(
      info.mock.calls[0]?.[0] ?? "",
      /contractRegister:FPMMFactory\.FPMMDeployed n=1/,
    );
  });

  it("registers and handles a pool deployment through Envio with the profiler on", async () => {
    const { createTestIndexer } = await import("envio");
    const { registerSimulateAddresses } =
      await import("./helpers/indexerTestHarness.js");
    const { waitForHttpTestRpc } =
      await import("../src/rpc/http-test-mocks.js");
    const { _setMockTokenDecimalsScaling, _setMockVpExchangeId } =
      await import("../src/EventHandlers.ts");
    const { VP_PROBE_RPC_ERROR } = await import("../src/rpc/biPoolManager.js");
    const chainId = 42220;
    const factory = "0x00000000000000000000000000000000000000cc";
    const pool = "0x00000000000000000000000000000000000000dd";
    _setMockTokenDecimalsScaling(chainId, pool, "decimals0", 10n ** 18n);
    _setMockTokenDecimalsScaling(chainId, pool, "decimals1", 10n ** 18n);
    _setMockVpExchangeId(chainId, pool, VP_PROBE_RPC_ERROR);
    await waitForHttpTestRpc();
    registerSimulateAddresses([
      { chainId, contractName: "VirtualPoolFactory", srcAddress: factory },
    ]);

    const result = await createTestIndexer().process({
      chains: {
        [chainId]: {
          startBlock: 1,
          endBlock: 1,
          simulate: [
            {
              contract: "VirtualPoolFactory",
              event: "VirtualPoolDeployed",
              srcAddress: factory,
              logIndex: 0,
              block: { number: 1, timestamp: 1_700_000_000 },
              params: {
                pool,
                token0: "0x0000000000000000000000000000000000000011",
                token1: "0x0000000000000000000000000000000000000022",
              },
            },
          ],
        },
      },
    });

    const registered = result.changes.flatMap(
      (change) => change.addresses?.sets ?? [],
    );
    assert.ok(
      registered.some(
        ({ address, contract }) =>
          contract === "VirtualPool" && address.toLowerCase() === pool,
      ),
    );
  });

  it("counts calls to an effect that Envio defines as non-configurable", async () => {
    const { withInstrumentedHandler } = await import("../src/performance.ts");
    const info = vi.fn<(message: string) => void>();
    const context = Object.defineProperty({ log: { info } }, "effect", {
      value: async (_effect: unknown, input: unknown) => input,
    });

    const result = await withInstrumentedHandler(
      "event",
      { context },
      async (args) =>
        (
          args.context as { effect: (e: unknown, i: unknown) => unknown }
        ).effect({ name: "readFees" }, "input"),
    );

    assert.equal(result, "input");
    assert.match(info.mock.calls[0]?.[0] ?? "", /readFees req=1/);
  });

  it("does not throw after a successful handler when context.log is absent", async () => {
    const { withInstrumentedHandler } = await import("../src/performance.ts");

    const result = await withInstrumentedHandler(
      "test",
      { context: { isPreload: false } },
      async () => "ok",
    );

    assert.equal(result, "ok");
  });

  it("swallows logger failures so instrumentation cannot mask handler results", async () => {
    const { withInstrumentedHandler } = await import("../src/performance.ts");

    const result = await withInstrumentedHandler(
      "test",
      {
        context: {
          isPreload: false,
          log: {
            info: () => {
              throw new Error("logger failed");
            },
          },
        },
      },
      async () => "ok",
    );

    assert.equal(result, "ok");
  });
});
