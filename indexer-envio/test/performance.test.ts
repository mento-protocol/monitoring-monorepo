import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const OLD_PERF = process.env.INDEXER_PERF;
const OLD_INTERVAL = process.env.INDEXER_PERF_LOG_INTERVAL_EVENTS;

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

  it("counts contract registrations without reading isPreload", async () => {
    process.env.INDEXER_PERF = "1";
    const register =
      vi.fn<
        (
          config: unknown,
          handler: (args: { context: unknown }) => unknown,
        ) => void
      >();
    vi.doMock("envio", () => ({ indexer: { contractRegister: register } }));
    const { indexer } = await import("../src/indexer.ts");
    const handler = vi.fn(async () => {});
    indexer.contractRegister(
      { contract: "FPMMFactory", event: "FPMMDeployed" },
      handler,
    );
    const wrapped = register.mock.calls[0]?.[1];
    assert.ok(wrapped);
    const info = vi.fn<(message: string) => void>();
    await wrapped({
      context: {
        get isPreload(): never {
          throw new Error("Invalid context access by 'isPreload' property");
        },
        log: { info },
      },
    });

    assert.equal(handler.mock.calls.length, 1);
    assert.equal(info.mock.calls.length, 1);
    assert.match(
      info.mock.calls[0]?.[0] ?? "",
      /contractRegister:FPMMFactory\.FPMMDeployed n=1/,
    );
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
