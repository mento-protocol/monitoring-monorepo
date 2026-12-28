import type { EventContext } from "./build-event-context";
import config from "./config";
import { writeDeadLetter } from "./dead-letter";
import { logger } from "./logger";
import {
  ChainDetectionError,
  renderAlert,
  renderAlertWithoutNetwork,
} from "./render-alert";
import type { LogEntry, RenderedAlert } from "./render-alert";
import { sendToSlack } from "./slack";
import type {
  ProcessedEvent,
  QuickNodeDecodedLog,
  QuickNodeWebhookPayload,
} from "./types";
import { isSecurityEvent } from "./utils";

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
  // Logs that never got as far as a Slack message.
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
        if (!(error instanceof SlackDeliveryFailedError)) {
          unsentLogs.push(logEntry);
        }
        if (abortController.signal.aborted) {
          skipped += 1;
        }
      }
    }
  } finally {
    clearTimeout(abortTimer);
  }

  const logBudgetSkip = (): void => {
    logger.warn("Skipping remaining logs due to processing budget", {
      reason: "skipped_due_to_timeout",
      skipped,
      processed: processedEvents.length,
      fallbackPending: fallbackLog !== undefined,
      elapsedMs: now() - startedAt,
      budgetMs,
    });
  };
  // Logged before the work below, so the skip still alerts if that stalls.
  // The caller logs the final totals, which include the fallback's outcome.
  const loggedBudgetSkip = skipped > 0;
  if (loggedBudgetSkip) {
    logBudgetSkip();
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
    fallbackLog = undefined;
    if (!loggedBudgetSkip) {
      logBudgetSkip();
    }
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
 * Dead-letters logs that have no Slack message yet, because the budget cut them
 * off or their chain lookup failed. All writes share one timeout, and each one
 * that misses it is logged.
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
        if (signal.aborted) {
          logger.error("Dead-letter write failed", {
            reason: "dead_letter_write_timeout",
            transactionHash: logEntry.transactionHash,
          });
          continue;
        }
        const alert = await renderAlertWithoutNetwork(logEntry, txHashMap);
        if (alert) {
          await writeDeadLetter(
            {
              ...alert,
              failureReason: "Processing stopped before delivery",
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
