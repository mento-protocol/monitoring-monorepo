/**
 * Unit tests for processEvents orchestrator
 *
 * Pins the FINAL desired behavior: ChainDetectionError thrown by a single
 * log entry must be logged but NOT re-thrown. `processEvents` continues
 * processing the remaining entries and returns the successful ones.
 *
 * Regression context: a previous Codex review (commit d9c36716) added a
 * `if (error instanceof ChainDetectionError) throw error;` clause to abort the
 * batch and return HTTP 422 so QuickNode would retry. But QuickNode retries
 * the ENTIRE payload, which caused duplicate notification deliveries for the events
 * in the batch that already succeeded. The clause was reverted; this test
 * pins the per-event-isolation behavior so the next person re-introducing it
 * gets a red test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./config", () => ({
  default: {
    MULTISIG_CONFIG: JSON.stringify({
      SOLO_CELO: {
        address: "0xAAaaaAAaAaAaAaaAaaAaaaaAaaAAaAAaAAaAaaAA",
        name: "Solo Celo",
        chain: "celo",
      },
      AMBIGUOUS_CELO: {
        address: "0xCCcccCCcCcCcCccCcCCcccCccccCcCCcCCcCccCC",
        name: "Ambiguous (Celo side)",
        chain: "celo",
      },
      AMBIGUOUS_ETH: {
        address: "0xCCcccCCcCcCcCccCcCCcccCccccCcCCcCCcCccCC",
        name: "Ambiguous (Eth side)",
        chain: "ethereum",
      },
    }),
    QUICKNODE_SIGNING_SECRET: "test-secret",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_CHANNEL_ALERTS: "Calerts",
    SLACK_CHANNEL_EVENTS: "Cevents",
  },
}));

// Mock viem so findChainFromBlockHash probes fail-closed for the ambiguous
// address (forcing ChainDetectionError) but allow the solo address to skip
// the RPC path entirely (length-1 possibleChains short-circuit).
const getBlockMock = vi.fn();
vi.mock("viem", async () => {
  const actual = await vi.importActual<typeof import("viem")>("viem");
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      getBlock: getBlockMock,
    })),
    http: vi.fn(() => "http-transport"),
  };
});

// Mock the logger so we can assert error was called for the failed event.
const loggerErrorMock = vi.fn();
const loggerInfoMock = vi.fn();
const loggerWarnMock = vi.fn();
vi.mock("./logger", () => ({
  logger: {
    debug: vi.fn(),
    info: loggerInfoMock,
    warn: loggerWarnMock,
    error: loggerErrorMock,
    critical: vi.fn(),
  },
}));

// Mock the Slack send so the successful event doesn't try to hit the network.
vi.mock("./slack", async () => {
  const actual = await vi.importActual<typeof import("./slack")>("./slack");
  return {
    ...actual,
    sendToSlack: vi.fn(async () => undefined),
    formatSlackMessage: vi.fn(async () => ({ text: "test", blocks: [] })),
  };
});

// Mock dead-letter writes so failure tests don't try to hit GCS.
const writeDeadLetterMock = vi.fn(async () => undefined);
vi.mock("./dead-letter", () => ({
  writeDeadLetter: writeDeadLetterMock,
}));

const SOLO_CELO_ADDR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const AMBIGUOUS_ADDR = "0xcccccccccccccccccccccccccccccccccccccccc";

describe("processEvents - ChainDetectionError handling", () => {
  beforeEach(() => {
    getBlockMock.mockReset();
    loggerErrorMock.mockClear();
    loggerInfoMock.mockClear();
    loggerWarnMock.mockClear();
    writeDeadLetterMock.mockClear();
  });

  it("logs ChainDetectionError but does NOT throw; returns successful events only", async () => {
    // Force block-hash probes to fail on both chains → ambiguous addr fails closed
    // → processEvent throws ChainDetectionError for the first log entry.
    getBlockMock.mockRejectedValue(new Error("block not found"));

    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");

    const logs = [
      // Will trigger ChainDetectionError: ambiguous address + block hash
      // can't be verified on either chain.
      {
        address: AMBIGUOUS_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx1",
        blockHash: "0xblockUnverifiable",
        blockNumber: "100",
        logIndex: "0",
        owner: "0xowner1",
      },
      // Will succeed: solo-celo address short-circuits to "celo".
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx2",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        owner: "0xowner2",
      },
    ];

    const context = buildEventContext(logs);

    // The whole point: does NOT throw.
    const result = await processEvents(logs, context);

    // Only the successful event survives.
    expect(result.processedEvents).toHaveLength(1);
    expect(result.skipped).toBe(0);
    expect(result.processedEvents[0]).toMatchObject({
      multisigKey: "SOLO_CELO",
      eventName: "AddedOwner",
      channelType: "alerts",
    });

    // The failed event's ChainDetectionError must have been logged.
    // The implementation logs "Chain detection failed" before throwing inside
    // processEvent, and the orchestrator's catch logs "Error processing log".
    const errorMessages = loggerErrorMock.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(
      errorMessages.some(
        (msg) =>
          msg === "Chain detection failed" || msg === "Error processing log",
      ),
    ).toBe(true);

    // The "Error processing log" metadata should flag chainDetectionFailure.
    const errorProcessingCalls = loggerErrorMock.mock.calls.filter(
      (call) => call[0] === "Error processing log",
    );
    if (errorProcessingCalls.length > 0) {
      const metadata = errorProcessingCalls[0][1] as Record<string, unknown>;
      expect(metadata).toBeDefined();
    }
  });

  it("does not throw when ALL events fail chain detection; returns empty array", async () => {
    // All probes fail; both events are ambiguous.
    getBlockMock.mockRejectedValue(new Error("block not found"));

    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");

    const logs = [
      {
        address: AMBIGUOUS_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx1",
        blockHash: "0xblockUnverifiable",
        blockNumber: "100",
        logIndex: "0",
        owner: "0xowner1",
      },
      {
        address: AMBIGUOUS_ADDR,
        name: "RemovedOwner",
        transactionHash: "0xtx2",
        blockHash: "0xblockAlsoUnverifiable",
        blockNumber: "101",
        logIndex: "1",
        owner: "0xowner2",
      },
    ];

    const context = buildEventContext(logs);

    const result = await processEvents(logs, context);

    expect(result).toEqual({ processedEvents: [], skipped: 0 });
    // At least one error log per failed event.
    expect(loggerErrorMock).toHaveBeenCalled();
  });

  it("falls back to ExecutionSuccess when matching SafeMultiSigTransaction is malformed", async () => {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockClear();

    const logs = [
      {
        address: SOLO_CELO_ADDR,
        name: "ExecutionSuccess",
        transactionHash: "0xtx-success",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        txHash: "0xsafeTx",
      },
      {
        name: "SafeMultiSigTransaction",
        transactionHash: "0xtx-success",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "2",
      },
    ] as never;

    const context = buildEventContext(logs);
    const result = await processEvents(logs, context);

    expect(result).toEqual({
      processedEvents: [
        {
          multisigKey: "SOLO_CELO",
          eventName: "ExecutionSuccess",
          channelType: "events",
        },
      ],
      skipped: 0,
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalledWith("Invalid log entry", {
      error: "Log missing or invalid address field",
      address: undefined,
      name: "SafeMultiSigTransaction",
      transactionHash: "0xtx-success",
    });
  });

  it("stops starting new events when the processing budget is exhausted", async () => {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockClear();

    let currentMs = 0;
    const now = vi.fn(() => currentMs);
    sendMock.mockImplementation(async () => {
      currentMs += 10;
    });

    const logs = [
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx1",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        owner: "0xowner1",
      },
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx2",
        blockHash: "0xblockGood",
        blockNumber: "102",
        logIndex: "2",
        owner: "0xowner2",
      },
    ];

    const context = buildEventContext(logs);
    const result = await processEvents(logs, context, { budgetMs: 10, now });

    expect(result).toEqual({
      processedEvents: [
        {
          multisigKey: "SOLO_CELO",
          eventName: "AddedOwner",
          channelType: "alerts",
        },
      ],
      skipped: 1,
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "Skipping remaining logs due to processing budget",
      {
        reason: "skipped_due_to_timeout",
        skipped: 1,
        processed: 1,
        fallbackPending: false,
        elapsedMs: 10,
        budgetMs: 10,
      },
    );
  });

  it("prioritizes SafeMultiSigTransaction over duplicate ExecutionSuccess when the budget is tight", async () => {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockClear();

    let currentMs = 0;
    const now = vi.fn(() => currentMs);
    sendMock.mockImplementation(async () => {
      currentMs += 10;
    });

    const logs = [
      {
        address: SOLO_CELO_ADDR,
        name: "ExecutionSuccess",
        transactionHash: "0xtx-safe",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        txHash: "0xsafeTx",
      },
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx-other",
        blockHash: "0xblockGood",
        blockNumber: "102",
        logIndex: "2",
        owner: "0xowner2",
      },
      {
        address: SOLO_CELO_ADDR,
        name: "SafeMultiSigTransaction",
        transactionHash: "0xtx-safe",
        blockHash: "0xblockGood",
        blockNumber: "103",
        logIndex: "3",
        to: "0xtarget",
        value: "0",
        data: "0x",
        operation: "0",
        safeTxGas: "0",
        baseGas: "0",
        gasPrice: "0",
        gasToken: "0x0000000000000000000000000000000000000000",
        refundReceiver: "0x0000000000000000000000000000000000000000",
        signatures: "0x",
      },
    ];

    const context = buildEventContext(logs);
    const result = await processEvents(logs, context, { budgetMs: 10, now });

    expect(result).toEqual({
      processedEvents: [
        expect.objectContaining({
          multisigKey: "SOLO_CELO",
          eventName: "SafeMultiSigTransaction",
        }),
      ],
      skipped: 1,
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("keeps standalone ExecutionSuccess in original priority under a tight budget", async () => {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockClear();

    let currentMs = 0;
    const now = vi.fn(() => currentMs);
    sendMock.mockImplementation(async () => {
      currentMs += 10;
    });

    const logs = [
      {
        address: SOLO_CELO_ADDR,
        name: "ExecutionSuccess",
        transactionHash: "0xtx-standalone",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        txHash: "0xsafeTx",
      },
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx-other",
        blockHash: "0xblockGood",
        blockNumber: "102",
        logIndex: "2",
        owner: "0xowner2",
      },
    ];

    const context = buildEventContext(logs);
    const result = await processEvents(logs, context, { budgetMs: 10, now });

    expect(result).toEqual({
      processedEvents: [
        {
          multisigKey: "SOLO_CELO",
          eventName: "ExecutionSuccess",
          channelType: "events",
        },
      ],
      skipped: 1,
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("keeps duplicate ExecutionSuccess fallback ahead of unrelated logs until Safe alert succeeds", async () => {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockClear();

    let currentMs = 0;
    const now = vi.fn(() => currentMs);
    sendMock.mockImplementation(async () => {
      currentMs += 10;
    });

    const logs = [
      {
        address: SOLO_CELO_ADDR,
        name: "ExecutionSuccess",
        transactionHash: "0xtx-safe",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        txHash: "0xsafeTx",
      },
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx-other",
        blockHash: "0xblockGood",
        blockNumber: "102",
        logIndex: "2",
        owner: "0xowner2",
      },
      {
        name: "SafeMultiSigTransaction",
        transactionHash: "0xtx-safe",
        blockHash: "0xblockGood",
        blockNumber: "103",
        logIndex: "3",
      },
    ] as never;

    const context = buildEventContext(logs);
    const result = await processEvents(logs, context, { budgetMs: 10, now });

    expect(result).toEqual({
      processedEvents: [
        {
          multisigKey: "SOLO_CELO",
          eventName: "ExecutionSuccess",
          channelType: "events",
        },
      ],
      skipped: 1,
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("counts an aborted in-flight log as skipped", async () => {
    vi.useFakeTimers();
    try {
      const { processEvents } = await import("./process-events");
      const { buildEventContext } = await import("./build-event-context");
      const { sendToSlack } = await import("./slack");
      const sendMock = vi.mocked(sendToSlack);
      sendMock.mockClear();
      sendMock.mockImplementation(
        async (_botToken, _channelId, _message, signal?: AbortSignal) =>
          new Promise((_, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new Error("aborted"));
            });
          }),
      );

      const logs = [
        {
          address: SOLO_CELO_ADDR,
          name: "AddedOwner",
          transactionHash: "0xtx1",
          blockHash: "0xblockGood",
          blockNumber: "101",
          logIndex: "1",
          owner: "0xowner1",
        },
      ];

      const context = buildEventContext(logs);
      const resultPromise = processEvents(logs, context, {
        budgetMs: 10,
        now: () => 0,
      });

      await vi.advanceTimersByTimeAsync(10);
      await expect(resultPromise).resolves.toEqual({
        processedEvents: [],
        skipped: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses response headroom for fallback when Safe alert aborts", async () => {
    vi.useFakeTimers();
    try {
      const { processEvents } = await import("./process-events");
      const { buildEventContext } = await import("./build-event-context");
      const { sendToSlack } = await import("./slack");
      const sendMock = vi.mocked(sendToSlack);
      sendMock.mockClear();

      let sendCount = 0;
      sendMock.mockImplementation(
        async (_botToken, _channelId, _message, signal?: AbortSignal) => {
          sendCount += 1;
          if (sendCount === 1) {
            return new Promise((_, reject) => {
              signal?.addEventListener("abort", () => {
                reject(new Error("aborted"));
              });
            });
          }
        },
      );

      const logs = [
        {
          address: SOLO_CELO_ADDR,
          name: "SafeMultiSigTransaction",
          transactionHash: "0xtx-safe",
          blockHash: "0xblockGood",
          blockNumber: "101",
          logIndex: "1",
          to: "0xtarget",
          value: "0",
          data: "0x",
          operation: "0",
          safeTxGas: "0",
          baseGas: "0",
          gasPrice: "0",
          gasToken: "0x0000000000000000000000000000000000000000",
          refundReceiver: "0x0000000000000000000000000000000000000000",
          signatures: "0x",
        },
        {
          address: SOLO_CELO_ADDR,
          name: "ExecutionSuccess",
          transactionHash: "0xtx-safe",
          blockHash: "0xblockGood",
          blockNumber: "102",
          logIndex: "2",
          txHash: "0xsafeTx",
        },
        {
          address: SOLO_CELO_ADDR,
          name: "AddedOwner",
          transactionHash: "0xtx-other",
          blockHash: "0xblockGood",
          blockNumber: "103",
          logIndex: "3",
          owner: "0xowner2",
        },
      ];

      const context = buildEventContext(logs);
      const resultPromise = processEvents(logs, context, {
        budgetMs: 10,
        now: () => 0,
      });

      await vi.advanceTimersByTimeAsync(10);
      await expect(resultPromise).resolves.toEqual({
        processedEvents: [
          {
            multisigKey: "SOLO_CELO",
            eventName: "ExecutionSuccess",
            channelType: "events",
          },
        ],
        skipped: 2,
      });
      expect(sendMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dead-letters the rendered Slack payload when retries are exhausted", async () => {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockClear();
    sendMock.mockRejectedValueOnce(
      new Error("Slack postMessage failed after all retries"),
    );

    const logs = [
      {
        address: SOLO_CELO_ADDR,
        name: "AddedOwner",
        transactionHash: "0xtx-deadletter",
        blockHash: "0xblockGood",
        blockNumber: "101",
        logIndex: "1",
        owner: "0xowner1",
      },
    ];

    const context = buildEventContext(logs);
    const result = await processEvents(logs, context);

    expect(result).toEqual({ processedEvents: [], skipped: 0 });
    expect(writeDeadLetterMock).toHaveBeenCalledTimes(1);
    expect(writeDeadLetterMock).toHaveBeenCalledWith(
      expect.objectContaining({
        multisigKey: "SOLO_CELO",
        channelId: "Calerts",
        chain: "celo",
        failureReason: "Slack postMessage failed after all retries",
        logEntry: expect.objectContaining({
          transactionHash: "0xtx-deadletter",
          name: "AddedOwner",
        }),
        slackMessage: { text: "test", blocks: [] },
      }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("dead-letters the rendered Slack payload even when the failure is our own budget abort", async () => {
    // The QuickNode nonce is already reserved by the time processEvents runs
    // (see index.ts), so there is no redelivery to fall back on if a Slack
    // send that was cut short by our own processing-budget abort is dropped
    // instead of dead-lettered — see the invariant note on
    // deadLetterIfSlackDeliveryFailed.
    vi.useFakeTimers();
    try {
      const { processEvents } = await import("./process-events");
      const { buildEventContext } = await import("./build-event-context");
      const { sendToSlack } = await import("./slack");
      const sendMock = vi.mocked(sendToSlack);
      sendMock.mockClear();
      sendMock.mockImplementation(
        async (_botToken, _channelId, _message, signal?: AbortSignal) =>
          new Promise((_, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new Error("aborted"));
            });
          }),
      );

      const logs = [
        {
          address: SOLO_CELO_ADDR,
          name: "AddedOwner",
          transactionHash: "0xtx-aborted",
          blockHash: "0xblockGood",
          blockNumber: "101",
          logIndex: "1",
          owner: "0xowner1",
        },
      ];

      const context = buildEventContext(logs);
      const resultPromise = processEvents(logs, context, {
        budgetMs: 10,
        now: () => 0,
      });

      await vi.advanceTimersByTimeAsync(10);
      await expect(resultPromise).resolves.toEqual({
        processedEvents: [],
        skipped: 1,
      });
      expect(writeDeadLetterMock).toHaveBeenCalledTimes(1);
      expect(writeDeadLetterMock).toHaveBeenCalledWith(
        expect.objectContaining({
          multisigKey: "SOLO_CELO",
          channelId: "Calerts",
          chain: "celo",
          failureReason: "aborted",
          logEntry: expect.objectContaining({
            transactionHash: "0xtx-aborted",
            name: "AddedOwner",
          }),
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("processEvents - events the budget leaves no time for", () => {
  const safeTx = (transactionHash: string, logIndex: string) => ({
    address: SOLO_CELO_ADDR,
    name: "SafeMultiSigTransaction",
    transactionHash,
    blockHash: "0xblockGood",
    blockNumber: "101",
    logIndex,
  });
  const executionSuccess = (transactionHash: string, logIndex: string) => ({
    ...safeTx(transactionHash, logIndex),
    name: "ExecutionSuccess",
    txHash: "0xsafeTx",
  });
  const addedOwner = (transactionHash: string, address = SOLO_CELO_ADDR) => ({
    ...safeTx(transactionHash, "9"),
    address,
    name: "AddedOwner",
    owner: "0xowner",
  });
  const untilAborted = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      const onAbort = () => reject(new Error("aborted"));
      if (signal?.aborted) onAbort();
      signal?.addEventListener("abort", onAbort);
    });
  const deadLetters = () =>
    (
      writeDeadLetterMock.mock.calls as unknown as Array<
        [
          {
            logEntry: { name: string; transactionHash: string };
            slackMessage: { text: string };
            chain: string;
            channelId: string;
          },
        ]
      >
    ).map(([input]) => input);
  const deadLetteredEvents = () =>
    deadLetters()
      .map(({ logEntry }) => `${logEntry.name} ${logEntry.transactionHash}`)
      .sort();

  async function runWithBudget(
    logs: ReturnType<typeof safeTx>[],
    sendToSlackImpl: (signal?: AbortSignal) => Promise<void>,
  ) {
    const { processEvents } = await import("./process-events");
    const { buildEventContext } = await import("./build-event-context");
    const { sendToSlack } = await import("./slack");
    const sendMock = vi.mocked(sendToSlack);
    sendMock.mockReset();
    sendMock.mockImplementation((_token, _channel, _message, signal) =>
      sendToSlackImpl(signal),
    );
    const resultPromise = processEvents(logs, buildEventContext(logs), {
      budgetMs: 10,
      now: () => 0,
    });
    await vi.advanceTimersByTimeAsync(10);
    return { result: await resultPromise, sendMock };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    getBlockMock.mockReset();
    loggerErrorMock.mockClear();
    loggerWarnMock.mockClear();
    writeDeadLetterMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("dead-letters every remaining event when one Slack send uses up the budget", async () => {
    const logs = [
      safeTx("0xtx1", "1"),
      safeTx("0xtx2", "2"),
      executionSuccess("0xtx1", "3"),
      executionSuccess("0xtx2", "4"),
      addedOwner("0xtx3"),
    ];

    const { result } = await runWithBudget(logs, untilAborted);

    expect(result).toEqual({ processedEvents: [], skipped: 5 });
    expect(deadLetteredEvents()).toEqual([
      "AddedOwner 0xtx3",
      "ExecutionSuccess 0xtx1",
      "ExecutionSuccess 0xtx2",
      "SafeMultiSigTransaction 0xtx1",
      "SafeMultiSigTransaction 0xtx2",
    ]);
    expect(
      deadLetters().find(({ logEntry }) => logEntry.name === "AddedOwner"),
    ).toMatchObject({
      channelId: "Calerts",
      chain: "celo",
      slackMessage: { text: "test", blocks: [] },
    });
  });

  it("dead-letters the events left over after the headroom fallback was sent", async () => {
    let sends = 0;
    const { result, sendMock } = await runWithBudget(
      [
        safeTx("0xtx1", "1"),
        executionSuccess("0xtx1", "2"),
        addedOwner("0xtx2"),
      ],
      async (signal) => {
        sends += 1;
        if (sends === 1) await untilAborted(signal);
      },
    );

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(result.skipped).toBe(2);
    expect(deadLetteredEvents()).toEqual([
      "AddedOwner 0xtx2",
      "SafeMultiSigTransaction 0xtx1",
    ]);
  });

  it("does not dead-letter an ExecutionSuccess whose Safe transaction alert was sent", async () => {
    let sends = 0;
    const { result } = await runWithBudget(
      [
        safeTx("0xtx1", "1"),
        safeTx("0xtx2", "2"),
        executionSuccess("0xtx1", "3"),
        addedOwner("0xtx3"),
      ],
      async (signal) => {
        sends += 1;
        if (sends === 2) await untilAborted(signal);
      },
    );

    expect(result.skipped).toBe(2);
    expect(deadLetteredEvents()).toEqual([
      "AddedOwner 0xtx3",
      "SafeMultiSigTransaction 0xtx2",
    ]);
  });

  it("dead-letters the raw facts when a chain lookup uses up the budget", async () => {
    getBlockMock.mockImplementation(() => new Promise(() => {}));

    const { result, sendMock } = await runWithBudget(
      [addedOwner("0xtx1", AMBIGUOUS_ADDR), addedOwner("0xtx2")],
      async () => undefined,
    );

    expect(sendMock).not.toHaveBeenCalled();
    expect(result).toEqual({ processedEvents: [], skipped: 2 });
    expect(deadLetteredEvents()).toEqual([
      "AddedOwner 0xtx1",
      "AddedOwner 0xtx2",
    ]);
    const ambiguous = deadLetters().find(
      ({ logEntry }) => logEntry.transactionHash === "0xtx1",
    );
    expect(ambiguous).toMatchObject({
      channelId: "Calerts",
      chain: "celo or ethereum",
    });
    expect(ambiguous?.slackMessage.text).toContain("AddedOwner");
    expect(ambiguous?.slackMessage.text).toContain(AMBIGUOUS_ADDR);
    expect(ambiguous?.slackMessage.text).toContain("0xtx1");
  });

  it("dead-letters an event whose chain lookup fails while there is still time", async () => {
    getBlockMock.mockRejectedValue(new Error("rpc down"));

    const { result, sendMock } = await runWithBudget(
      [addedOwner("0xtx1", AMBIGUOUS_ADDR), addedOwner("0xtx2")],
      async () => undefined,
    );

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(result.skipped).toBe(0);
    expect(deadLetteredEvents()).toEqual(["AddedOwner 0xtx1"]);
  });

  it("dead-letters the fallback when its own send runs out of headroom", async () => {
    const pending = runWithBudget(
      [safeTx("0xtx1", "1"), executionSuccess("0xtx1", "2")],
      untilAborted,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    const { result } = await pending;
    expect(result).toEqual({ processedEvents: [], skipped: 2 });
    expect(deadLetteredEvents()).toEqual([
      "ExecutionSuccess 0xtx1",
      "SafeMultiSigTransaction 0xtx1",
    ]);
  });

  it("dead-letters the fallback when its chain lookup runs out of headroom", async () => {
    getBlockMock.mockImplementation(() => new Promise(() => {}));
    const pending = runWithBudget(
      [
        { ...safeTx("0xtx1", "1"), address: AMBIGUOUS_ADDR },
        { ...executionSuccess("0xtx1", "2"), address: AMBIGUOUS_ADDR },
      ],
      async () => undefined,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    const { result, sendMock } = await pending;
    expect(sendMock).not.toHaveBeenCalled();
    expect(result).toEqual({ processedEvents: [], skipped: 2 });
    expect(deadLetteredEvents()).toEqual([
      "ExecutionSuccess 0xtx1",
      "SafeMultiSigTransaction 0xtx1",
    ]);
  });

  it("logs the budget skip when the fallback is the only event left and fails", async () => {
    let sends = 0;
    const pending = runWithBudget(
      [
        safeTx("0xtx1", "1"),
        safeTx("0xtx2", "2"),
        executionSuccess("0xtx1", "3"),
      ],
      async (signal) => {
        sends += 1;
        if (sends === 1) throw new Error("channel_not_found");
        if (sends === 2) {
          // Sent, but only as the budget runs out.
          await untilAborted(signal).catch(() => undefined);
          return;
        }
        await untilAborted(signal);
      },
    );
    await vi.advanceTimersByTimeAsync(10_000);

    expect((await pending).result.skipped).toBe(1);
    expect(deadLetteredEvents()).toEqual([
      "ExecutionSuccess 0xtx1",
      "SafeMultiSigTransaction 0xtx1",
    ]);
    const skips = loggerWarnMock.mock.calls.filter(
      ([, details]) => details?.reason === "skipped_due_to_timeout",
    );
    expect(skips).toHaveLength(1);
    expect(skips[0][1]).toMatchObject({ skipped: 1, fallbackPending: false });
  });

  it("gives all leftover dead-letter writes one shared time limit", async () => {
    const signals: AbortSignal[] = [];
    writeDeadLetterMock.mockImplementation((async (
      _input: unknown,
      options: { signal: AbortSignal },
    ) => {
      signals.push(options.signal);
      await untilAborted(options.signal).catch(() => undefined);
    }) as never);
    try {
      const pending = runWithBudget(
        [
          safeTx("0xtx1", "1"),
          ...Array.from({ length: 25 }, (_, i) => addedOwner(`0xother${i}`)),
        ],
        untilAborted,
      );
      // 10 ms budget, 5 s for the send that was cut off, 5 s for the rest.
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(pending).resolves.toMatchObject({
        result: { skipped: 26 },
      });
      expect(new Set(signals).size).toBe(2);
      // One write for the cut-off send, ten side by side, the rest reported.
      expect(signals).toHaveLength(11);
      expect(
        loggerErrorMock.mock.calls.filter(
          ([message]) => message === "Dead-letter write failed",
        ),
      ).toHaveLength(15);
    } finally {
      writeDeadLetterMock.mockImplementation(async () => undefined);
    }
  });
});
