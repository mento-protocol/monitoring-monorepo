import { keccak256, stringToHex } from "viem";
import type {
  EventProcessor,
  MockDb,
  MockEventData,
} from "./indexerTestHarness.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEFAULT_FACTORY = "0x00000000000000000000000000000000000000cc";
const DEFAULT_IMPLEMENTATION = "0x00000000000000000000000000000000000000bc";
const DEFAULT_TOKEN0 = "0x0000000000000000000000000000000000000003";
const DEFAULT_TOKEN1 = "0x0000000000000000000000000000000000000004";

/**
 * envio 3.19+ decodes simulated transaction hashes as 32-byte hex, so short
 * readable labels such as "open" become a deterministic keccak hash. The same
 * label always maps to the same hash, which keeps same-transaction pairing.
 */
export function fixtureTxHash(label: string): `0x${string}` {
  return keccak256(stringToHex(label));
}

export function createMockEventData(args: {
  chainId?: number;
  logIndex?: number;
  srcAddress?: string;
  blockNumber?: number;
  blockTimestamp?: number;
  transaction?: Record<string, unknown>;
}): MockEventData {
  const data: MockEventData = {
    chainId: args.chainId ?? 42220,
    logIndex: args.logIndex ?? 0,
    srcAddress: args.srcAddress ?? ZERO_ADDRESS,
    block: {
      number: args.blockNumber ?? 1,
      timestamp: args.blockTimestamp ?? 1,
    },
  };
  if (args.transaction) data.transaction = args.transaction;
  return data;
}

export async function seedFpmmPoolFixture<Db extends MockDb>(
  mockDb: Db,
  FPMMDeployed: EventProcessor<unknown, Db>,
  args: {
    chainId?: number;
    token0?: string;
    token1?: string;
    poolAddress: string;
    implementation?: string;
    factoryAddress?: string;
    logIndex?: number;
    blockNumber?: number;
    blockTimestamp?: number;
  },
): Promise<Db> {
  const event = FPMMDeployed.createMockEvent({
    token0: args.token0 ?? DEFAULT_TOKEN0,
    token1: args.token1 ?? DEFAULT_TOKEN1,
    fpmmProxy: args.poolAddress,
    fpmmImplementation: args.implementation ?? DEFAULT_IMPLEMENTATION,
    mockEventData: createMockEventData({
      chainId: args.chainId,
      logIndex: args.logIndex,
      srcAddress: args.factoryAddress ?? DEFAULT_FACTORY,
      blockNumber: args.blockNumber,
      blockTimestamp: args.blockTimestamp,
    }),
  });
  return FPMMDeployed.processEvent({ event, mockDb });
}
