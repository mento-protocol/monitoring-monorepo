/**
 * Turns one decoded Safe log into a Slack message plus its routing.
 */

import { KNOWN_CHAINS } from "./constants";
import { logger } from "./logger";
import { formatSlackMessage } from "./slack";
import type { SlackMessage } from "./slack";
import type { QuickNodeDecodedLog, QuickNodeWebhookPayload } from "./types";
import {
  findChainForAddress,
  findChainFromBlockHash,
  getMultisigKey,
  getNotificationChannelId,
  isSecurityEvent,
} from "./utils";

export type LogEntry = QuickNodeWebhookPayload["result"][0];

/** A Slack message that is ready to send, plus the routing it was built for. */
export interface RenderedAlert {
  logEntry: QuickNodeDecodedLog;
  slackMessage: SlackMessage;
  multisigKey: string;
  channelId: string;
  chain: string;
}

/**
 * Error thrown when chain cannot be determined from webhook payload.
 * processEvents' per-event try/catch logs it instead of re-throwing, so the
 * outer handler in index.ts never sees it.
 */
export class ChainDetectionError extends Error {
  constructor(
    message: string,
    public readonly address: string,
    public readonly blockHash?: string,
    public readonly transactionHash?: string,
  ) {
    super(message);
    this.name = "ChainDetectionError";
  }
}

/**
 * Validate a log, find its chain and channel, and build its Slack message
 *
 * @returns The alert, or null if the event should be skipped
 */
export async function renderAlert(
  logEntry: LogEntry,
  txHashMap: Map<string, string>,
  signal: AbortSignal,
): Promise<RenderedAlert | null> {
  // 1. Validate required fields
  const validation = validateLog(logEntry);
  if (!validation.valid) {
    logger.warn("Invalid log entry", {
      error: validation.error,
      address: logEntry.address,
      name: logEntry.name,
      transactionHash: logEntry.transactionHash,
    });
    return null;
  }

  // 2. Get event name from decoded log
  const eventName = logEntry.name!;

  // 3. Identify multisig with chain-aware lookup
  const multisigAddress = logEntry.address!.toLowerCase();

  // Determine chain from block hash (most reliable when same address exists on multiple chains)
  // Fall back to address lookup if block hash is not available
  let chain: string | null = null;

  if (logEntry.blockHash && typeof logEntry.blockHash === "string") {
    chain = await findChainFromBlockHash(
      logEntry.blockHash,
      multisigAddress,
      signal,
    );
  }

  // Fallback to address lookup if block hash verification didn't work
  if (!chain) {
    chain = findChainForAddress(multisigAddress);
  }

  if (!chain) {
    const errorMessage =
      "Could not determine chain from block hash or address. The multisig address may not be configured, or the block hash could not be verified on any known chain.";
    logger.error("Chain detection failed", {
      address: multisigAddress,
      blockHash: logEntry.blockHash,
      transactionHash: logEntry.transactionHash,
    });
    throw new ChainDetectionError(
      errorMessage,
      multisigAddress,
      logEntry.blockHash as string | undefined,
      logEntry.transactionHash,
    );
  }

  // Get multisig key using chain-aware lookup
  const multisigKey = getMultisigKey(multisigAddress, chain);

  if (!multisigKey) {
    logger.warn("Unknown multisig address for chain", {
      address: multisigAddress,
      chain,
      transactionHash: logEntry.transactionHash,
    });
    return null;
  }

  // 4. Determine channel (alerts vs events)
  const isSecurity = isSecurityEvent(eventName);
  const channelType = isSecurity ? "alerts" : "events";

  // 5. Get destination channel
  const channelId = getNotificationChannelId(multisigKey, channelType);
  if (!channelId) {
    logger.error("No notification channel found", {
      multisigKey,
      channelType,
    });
    return null;
  }

  // 6. Format Slack message
  const slackMessage = await formatSlackMessage(
    eventName,
    logEntry,
    multisigKey,
    txHashMap,
    signal,
  );

  return { logEntry, slackMessage, multisigKey, channelId, chain };
}

/**
 * Renders an alert without RPC calls: the already-aborted signal makes every
 * lookup return at once. If the message cannot be built that way, for example
 * because one Safe address exists on several chains, falls back to a message
 * with the raw facts, so the event still reaches the channel on redrive.
 */
export async function renderAlertWithoutNetwork(
  logEntry: LogEntry,
  txHashMap: Map<string, string>,
): Promise<RenderedAlert | null> {
  try {
    return await renderAlert(logEntry, txHashMap, AbortSignal.abort());
  } catch (error) {
    logger.warn("Dead-lettering Safe event without full details", {
      error: error instanceof Error ? error.message : String(error),
      transactionHash: logEntry.transactionHash,
      eventName: logEntry.name,
    });
    return renderRawFacts(logEntry);
  }
}

function renderRawFacts(logEntry: LogEntry): RenderedAlert | null {
  const address = logEntry.address.toLowerCase();
  const chains = KNOWN_CHAINS.filter((chain) => getMultisigKey(address, chain));
  if (chains.length === 0) {
    // Not one of our Safes; renderAlert already logged the ERROR.
    return null;
  }
  const chain = chains.join(" or ");
  const multisigKey = chains
    .map((candidate) => getMultisigKey(address, candidate))
    .join(" or ");
  const channelId = getNotificationChannelId(
    multisigKey,
    isSecurityEvent(logEntry.name) ? "alerts" : "events",
  );
  if (!channelId) {
    logger.error("No notification channel found", { multisigKey });
    return null;
  }
  const text = [
    `Safe event ${logEntry.name}: details could not be loaded in time, check it by hand`,
    `Safe: ${address} (${multisigKey})`,
    `Chain: ${chain}`,
    `Transaction: ${logEntry.transactionHash}`,
  ].join("\n");
  return {
    logEntry,
    slackMessage: {
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    },
    multisigKey,
    channelId,
    chain,
  };
}

/**
 * Validate required fields in a log entry
 */
function validateLog(log: QuickNodeWebhookPayload["result"][0]): {
  valid: boolean;
  error?: string;
} {
  if (!log.address || typeof log.address !== "string") {
    return { valid: false, error: "Log missing or invalid address field" };
  }

  if (!log.name || typeof log.name !== "string") {
    return { valid: false, error: "Log missing or invalid name field" };
  }

  if (!log.transactionHash || typeof log.transactionHash !== "string") {
    return {
      valid: false,
      error: "Log missing or invalid transactionHash field",
    };
  }

  return { valid: true };
}
