import type { EventContext } from "./build-event-context";
import config from "./config";
import { KNOWN_CHAINS } from "./constants";
import { writeDeadLetter } from "./dead-letter";
import { logger } from "./logger";
import { formatSlackMessage, sendToSlack } from "./slack";
import type { SlackMessage } from "./slack";
import type {
  ProcessedEvent,
  QuickNodeDecodedLog,
  QuickNodeWebhookPayload,
} from "./types";
import {
  findChainForAddress,
  findChainFromBlockHash,
  getMultisigKey,
  getNotificationChannelId,
  isSecurityEvent,
} from "./utils";

const DEFAULT_PROCESSING_BUDGET_MS = 270_000;
const FALLBACK_HEADROOM_MS = 10_000;
// Bounds the dead-letter GCS write independently of the overall request
// budget so a stalled write can't push the response past the Cloud
// Function's timeout (which would make QuickNode retry the whole batch and
// duplicate already-delivered alerts). Small and fixed rather than "whatever
// budget remains" — the write should either complete quickly or fail fast.
const DEAD_LETTER_WRITE_TIMEOUT_MS = 5_000;
const DEAD_LETTER_WRITE_CONCURRENCY = 10;

interface ProcessEventsOptions {
  /**
   * Maximum wall-clock time to spend starting event work. Defaults to 270s,
   * leaving 30s of headroom under the Cloud Function's 300s timeout for the
   * HTTP response and platform overhead.
   */
  budgetMs?: number;
  now?: () => number;
  startedAtMs?: number;
}

interface ProcessEventsResult {
  processedEvents: ProcessedEvent[];
  skipped: number;
}

/**
 * Error thrown when chain cannot be determined from webhook payload.
 * Local to this module — the outer handler in index.ts doesn't catch it
 * (the per-event try/catch below logs+drops it instead of re-throwing).
 */
class ChainDetectionError extends Error {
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

type LogEntry = QuickNodeWebhookPayload["result"][0];

/** A Slack message that is ready to send, plus the routing it was built for. */
interface RenderedAlert {
  logEntry: QuickNodeDecodedLog;
  slackMessage: SlackMessage;
  multisigKey: string;
  channelId: string;
  chain: string;
}

/**
 * Error thrown when sendToSlack exhausts retries (or is aborted) after the
 * Slack message has already been rendered. Carries the rendered payload so
 * the per-event catch below can dead-letter it instead of losing the alert.
 */
class SlackDeliveryFailedError extends Error {
  constructor(
    message: string,
    public readonly alert: RenderedAlert,
  ) {
    super(message);
    this.name = "SlackDeliveryFailedError";
  }
}

/**
 * Process all events from webhook payload
 * Skips ExecutionSuccess notifications if there's a SafeMultiSigTransaction for the same tx.
 * Logs the processing budget leaves no time for are dead-lettered, not dropped:
 * QuickNode does not send this batch again.
 *
 * @param logs - Array of decoded log entries from QuickNode webhook
 * @param context - Event context built from first pass
 * @returns Successfully processed events plus the count skipped by budget
 */
export async function processEvents(
  logs: QuickNodeWebhookPayload["result"],
  context: EventContext,
  options: ProcessEventsOptions = {},
): Promise<ProcessEventsResult> {
  const { txHashMap, hasSafeMultiSigTx } = context;
  const now = options.now ?? Date.now;
  const budgetMs = options.budgetMs ?? DEFAULT_PROCESSING_BUDGET_MS;
  const startedAt = options.startedAtMs ?? now();
  const remainingMs = budgetMs - (now() - startedAt);
  const abortController = new AbortController();
  const abortTimer =
    remainingMs > 0
      ? setTimeout(() => abortController.abort(), remainingMs)
      : undefined;

  // Filter malformed entries before processing, then prioritize Safe tx logs.
  // ExecutionSuccess is a fallback notification for the same tx, but only
  // suppress it after the richer SafeMultiSigTransaction alert succeeds.
  // Otherwise a budget cutoff or per-event failure could leave no alert.
  const candidateLogs = logs
    .filter((logEntry) => {
      // Drop null / non-object entries at filter time. Payload validation only
      // checks that `result` is an array, so a malformed batch entry would
      // otherwise reach processEvent → validateLog → the per-event catch (all
      // of which read fields like `transactionHash`) and throw a TypeError that
      // rejects Promise.all → HTTP 500 → QuickNode retries the whole batch →
      // duplicate notification deliveries for events that already succeeded.
      return logEntry !== null && typeof logEntry === "object";
    })
    .sort(
      (left, right) =>
        eventPriority(left, hasSafeMultiSigTx) -
        eventPriority(right, hasSafeMultiSigTx),
    );

  const logsToProcess = candidateLogs;

  const processedEvents: ProcessedEvent[] = [];
  const processedSafeMultiSigTxs = new Set<string>();
  const isAlreadyNotified = (logEntry: LogEntry): boolean =>
    logEntry.name === "ExecutionSuccess" &&
    typeof logEntry.transactionHash === "string" &&
    processedSafeMultiSigTxs.has(logEntry.transactionHash.toLowerCase());
  // Logs the budget cut off before a Slack message existed for them.
  const unsentLogs: LogEntry[] = [];
  let skipped = 0;
  let fallbackLog: LogEntry | undefined;

  try {
    for (const [index, logEntry] of logsToProcess.entries()) {
      if (isAlreadyNotified(logEntry)) {
        logger.info("Skipping ExecutionSuccess notification", {
          reason: "SafeMultiSigTransaction already sent",
          transactionHash: logEntry.transactionHash,
        });
        continue;
      }

      if (abortController.signal.aborted || now() - startedAt >= budgetMs) {
        const remainingLogs = logsToProcess
          .slice(index)
          .filter((remaining) => !isAlreadyNotified(remaining));
        if (
          isPendingExecutionFallback(
            logEntry,
            hasSafeMultiSigTx,
            processedSafeMultiSigTxs,
          )
        ) {
          fallbackLog = remainingLogs.shift();
        }
        unsentLogs.push(...remainingLogs);
        skipped += remainingLogs.length;
        break;
      }

      try {
        const result = await processEvent(
          logEntry,
          txHashMap,
          abortController.signal,
        );
        if (result) {
          processedEvents.push(result);
          if (result.eventName === "SafeMultiSigTransaction") {
            processedSafeMultiSigTxs.add(
              logEntry.transactionHash.toLowerCase(),
            );
          }
        }
      } catch (error) {
        logProcessingError(error, logEntry, abortController.signal.aborted);
        await deadLetterIfSlackDeliveryFailed(error);
        if (abortController.signal.aborted) {
          skipped += 1;
          if (!(error instanceof SlackDeliveryFailedError)) {
            unsentLogs.push(logEntry);
          }
        }
      }
    }
  } finally {
    clearTimeout(abortTimer);
  }

  if (skipped > 0) {
    // Logged before the writes below, so the skip still alerts if they stall.
    logger.warn("Skipping remaining logs due to processing budget", {
      reason: "skipped_due_to_timeout",
      skipped,
      processed: processedEvents.length,
      elapsedMs: now() - startedAt,
      budgetMs,
    });
  }

  // Side by side, so that saving many logs does not add to the time the
  // fallback already takes out of the response headroom.
  const [fallback] = await Promise.all([
    fallbackLog ? sendFallbackInHeadroom(fallbackLog, txHashMap) : null,
    deadLetterUnsentLogs(unsentLogs, txHashMap),
  ]);
  if (fallback?.result) {
    processedEvents.push(fallback.result);
  }
  if (fallback?.failed) {
    skipped += 1;
  }

  return { processedEvents, skipped };
}

/**
 * The Safe transaction alert did not go out within the budget, so try its
 * ExecutionSuccess fallback once in the response headroom.
 */
async function sendFallbackInHeadroom(
  logEntry: LogEntry,
  txHashMap: Map<string, string>,
): Promise<{ result: ProcessedEvent | null; failed: boolean }> {
  logger.warn("Processing ExecutionSuccess fallback in headroom", {
    reason: "fallback_after_safe_timeout",
    transactionHash: logEntry.transactionHash,
    headroomMs: FALLBACK_HEADROOM_MS,
  });
  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(),
    FALLBACK_HEADROOM_MS,
  );
  try {
    const result = await processEvent(
      logEntry,
      txHashMap,
      abortController.signal,
    );
    return { result, failed: false };
  } catch (error) {
    logProcessingError(error, logEntry, abortController.signal.aborted);
    if (error instanceof SlackDeliveryFailedError) {
      await deadLetterIfSlackDeliveryFailed(error);
    } else {
      await deadLetterUnsentLogs([logEntry], txHashMap);
    }
    return { result: null, failed: true };
  } finally {
    clearTimeout(abortTimer);
  }
}

function logProcessingError(
  error: unknown,
  logEntry: QuickNodeWebhookPayload["result"][0],
  aborted: boolean,
): void {
  // Defense-in-depth: logEntry could in principle still be malformed
  // (e.g. a primitive that slipped past the filter's object check).
  // Guard property reads so a logger call can't throw on top of the
  // original error. Returning 200 to QuickNode avoids replaying the whole
  // batch and duplicating notification deliveries that already succeeded.
  const safe: Partial<QuickNodeDecodedLog> =
    logEntry !== null && typeof logEntry === "object" ? logEntry : {};
  logger.error("Error processing log", {
    error:
      error instanceof Error
        ? {
            name: error.name,
            message: error.message,
            stack: error.stack,
          }
        : String(error),
    transactionHash: safe.transactionHash,
    eventName: safe.name,
    chainDetectionFailure: error instanceof ChainDetectionError,
    slackDeliveryFailure: error instanceof SlackDeliveryFailedError,
    aborted,
  });
}

/**
 * Dead-letters the rendered Slack payload whenever `sendToSlack` threw —
 * including when our own processing-budget abort cut a send short mid-flight,
 * not just when Slack's own retries were exhausted. The QuickNode nonce is
 * already reserved by the time this runs (see index.ts), so there is no
 * "next attempt" from QuickNode to fall back on: skipping the write on the
 * abort path would silently drop an already-rendered alert with no trace,
 * which is exactly the failure mode this dead-letter path exists to avoid.
 * The write below is bounded by its own independent timeout, so it can't be
 * blocked by whatever caused the outer abort.
 */
async function deadLetterIfSlackDeliveryFailed(error: unknown): Promise<void> {
  if (!(error instanceof SlackDeliveryFailedError)) {
    return;
  }
  await withDeadLetterTimeout((signal) =>
    writeDeadLetter(
      { ...error.alert, failureReason: error.message },
      { signal },
    ),
  );
}

/**
 * Dead-letters logs the budget cut off before their Slack message was built.
 * All writes share one timeout; writeDeadLetter logs each one that misses it.
 */
async function deadLetterUnsentLogs(
  logs: LogEntry[],
  txHashMap: Map<string, string>,
): Promise<void> {
  if (logs.length === 0) {
    return;
  }
  const queue = logs.values();
  await withDeadLetterTimeout(async (signal) => {
    const writeNext = async (): Promise<void> => {
      for (const logEntry of queue) {
        const alert = await renderWithoutNetwork(logEntry, txHashMap);
        if (alert) {
          await writeDeadLetter(
            {
              ...alert,
              failureReason: "Processing budget exhausted before delivery",
            },
            { signal },
          );
        }
      }
    };
    await Promise.all(
      Array.from({ length: DEAD_LETTER_WRITE_CONCURRENCY }, writeNext),
    );
  });
}

async function withDeadLetterTimeout(
  write: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const abortController = new AbortController();
  const abortTimer = setTimeout(
    () => abortController.abort(),
    DEAD_LETTER_WRITE_TIMEOUT_MS,
  );
  try {
    await write(abortController.signal);
  } finally {
    clearTimeout(abortTimer);
  }
}

/**
 * Renders an alert without RPC calls: the already-aborted signal makes every
 * lookup return at once. If the message cannot be built that way, for example
 * because one Safe address exists on several chains, falls back to a message
 * with the raw facts, so the event still reaches the channel on redrive.
 */
async function renderWithoutNetwork(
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

function isPendingExecutionFallback(
  logEntry: QuickNodeWebhookPayload["result"][0],
  hasSafeMultiSigTx: Set<string>,
  processedSafeMultiSigTxs: Set<string>,
): boolean {
  if (
    logEntry.name !== "ExecutionSuccess" ||
    typeof logEntry.transactionHash !== "string"
  ) {
    return false;
  }
  const txHashLower = logEntry.transactionHash.toLowerCase();
  return (
    hasSafeMultiSigTx.has(txHashLower) &&
    !processedSafeMultiSigTxs.has(txHashLower)
  );
}

function eventPriority(
  logEntry: QuickNodeWebhookPayload["result"][0],
  hasSafeMultiSigTx: Set<string>,
): number {
  if (logEntry.name === "SafeMultiSigTransaction") return 0;
  if (
    logEntry.name === "ExecutionSuccess" &&
    typeof logEntry.transactionHash === "string" &&
    hasSafeMultiSigTx.has(logEntry.transactionHash.toLowerCase())
  ) {
    return 1;
  }
  return 2;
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

/**
 * Process a single event log and send to Slack
 *
 * @param logEntry - The decoded log entry from QuickNode webhook
 * @param txHashMap - Map of transactionHash -> Safe txHash for linking transactions
 * @returns ProcessedEvent if successful, null if event should be skipped
 */
async function processEvent(
  logEntry: LogEntry,
  txHashMap: Map<string, string>,
  signal: AbortSignal,
): Promise<ProcessedEvent | null> {
  const alert = await renderAlert(logEntry, txHashMap, signal);
  if (!alert) {
    return null;
  }

  try {
    await sendToSlack(
      config.SLACK_BOT_TOKEN,
      alert.channelId,
      alert.slackMessage,
      signal,
    );
  } catch (error) {
    throw new SlackDeliveryFailedError(
      error instanceof Error ? error.message : String(error),
      alert,
    );
  }

  const { multisigKey } = alert;
  const eventName = logEntry.name;
  const channelType = isSecurityEvent(eventName) ? "alerts" : "events";
  logger.info("Event processed successfully", {
    multisigKey,
    eventName,
    channelType,
    transactionHash: logEntry.transactionHash,
  });

  return { multisigKey, eventName, channelType };
}

/**
 * Validate a log, find its chain and channel, and build its Slack message
 *
 * @returns The alert, or null if the event should be skipped
 */
async function renderAlert(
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
