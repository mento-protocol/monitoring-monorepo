import { encodeAbiParameters, toEventSelector } from "viem";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const getTransactionReceipt = vi.fn();
const processEvent = vi.fn();

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  createPublicClient: () => ({
    getBlock: () => Promise.resolve({ transactions: ["0xgood", "0xbad"] }),
    getTransactionReceipt,
  }),
}));
vi.mock("../config.js", () => ({ default: {} }));
vi.mock("../events/process-event.js", () => ({ processEvent }));

const argv = process.argv;

const CANCELED_LOG = {
  address: "0x47036d78bb3169b4f5560dd77bf93f4412a59852",
  data: encodeAbiParameters([{ type: "uint256" }], [1n]),
  logIndex: 0,
  topics: [toEventSelector("ProposalCanceled(uint256)")],
};

beforeEach(() => {
  vi.resetModules();
  process.argv = [
    "node",
    "reprocess-event.ts",
    "--block",
    `0x${"1".repeat(64)}`,
  ];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

it("stops without sending when a transaction of the block cannot be read", async () => {
  getTransactionReceipt.mockImplementation(({ hash }: { hash: string }) =>
    hash === "0xbad"
      ? Promise.reject(new Error("429 Too Many Requests"))
      : Promise.resolve({
          blockHash: "0xblock",
          blockNumber: 1n,
          logs: [CANCELED_LOG],
        }),
  );
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const exited = new Promise<unknown>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation((code) => {
      resolve(code);
      return undefined as never;
    });
  });

  await import("../../bin/reprocess-event.js");

  expect(await exited).toBe(1);
  expect(processEvent).not.toHaveBeenCalled();
  expect(String(error.mock.calls[0]?.[1])).toMatch(/0xbad: 429/);
  // Replaying only the unread one with --tx would lose the other event.
  expect(String(error.mock.calls[0]?.[1])).toMatch(/not sent:\n0xgood/);
});
