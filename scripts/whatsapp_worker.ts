/**
 * Sole consumer of the `whatsapp-incoming`, `document-ingestion` and
 * `memory-summarization` queues.
 *
 * Next.js is a producer only (see instrumentation.ts). Run this as its own
 * process/container: `npm run worker:whatsapp`.
 *
 * The three queues share this process but not their settings: chat jobs are
 * short and highly concurrent, ingestion jobs are long, memory-heavy, and rate
 * limited against the embedding quota, and summarisation jobs are cheap
 * background work nobody waits on. Keeping them in separate BullMQ queues is
 * what stops one uploaded PDF from occupying the concurrency slots that
 * conversations need.
 */

import type { Worker } from "bullmq";

import { closePool } from "@/lib/core/db";
import { parsePositiveInt } from "@/lib/core/env";
import { closeRedisClient } from "@/lib/core/redis";
import {
  closeDocumentIngestionQueue,
  createDocumentIngestionWorker,
  enqueueDocumentInboxJob,
} from "@/lib/domain/ingestion/worker";
import { purgeWhatsAppInbox, reclaimStaleInbox } from "@/lib/domain/whatsapp/inbox";
import {
  claimStuckNotices,
  logStuckNoticesPending,
  purgeWhatsAppOutbox,
  reclaimStaleOutbox,
} from "@/lib/domain/whatsapp/outbox";
import {
  closeWhatsAppIncomingQueue,
  createWhatsAppIncomingWorker,
  enqueueWhatsAppInboxJob,
  getWhatsAppIncomingQueue,
} from "@/lib/domain/whatsapp/worker";
import {
  closeMemorySummarizationQueue,
  createMemorySummarizationWorker,
} from "@/lib/domain/chat/session/memoryWorker";
import { logError, logInfo, logWarn } from "@/lib/core/logger";

// Prefer the worker ACL user. Must run before create*Worker() below: Queue
// constructors are lazy, Worker constructors are not. REDIS_USERNAME /
// REDIS_PASSWORD would otherwise override userinfo in REDIS_WORKER_URL (compose
// sets those for the container; local .env.local uses REDIS_WORKER_URL).
if (process.env.REDIS_WORKER_URL?.trim()) {
  process.env.REDIS_URL = process.env.REDIS_WORKER_URL.trim();
  delete process.env.REDIS_USERNAME;
  delete process.env.REDIS_PASSWORD;
}

if (!process.env.WHATSAPP_ACCESS_TOKEN?.trim() || !process.env.WHATSAPP_PHONE_NUMBER_ID?.trim()) {
  logError(
    "whatsapp_worker_missing_credentials",
    new Error("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be set")
  );
  process.exit(1);
}

/**
 * How long in-flight jobs get to finish after a signal arrives.
 *
 * Must stay below the orchestrator's kill grace period, or the platform sends
 * SIGKILL mid-drain and the work is lost anyway. Docker Compose and Kubernetes
 * both default to 30s, so this defaults to 25s to leave room for the Redis and
 * Postgres teardown that follows.
 */
const SHUTDOWN_TIMEOUT_MS = parsePositiveInt(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 25_000);
const INBOX_SWEEP_INTERVAL_MS = parsePositiveInt(process.env.INBOX_SWEEP_INTERVAL_MS, 5_000);
const INBOX_PURGE_INTERVAL_MS = parsePositiveInt(process.env.INBOX_PURGE_INTERVAL_MS, 60 * 60 * 1000);

/** Absolute ceiling. If the graceful path itself wedges, exit anyway. */
const FORCE_EXIT_TIMEOUT_MS = SHUTDOWN_TIMEOUT_MS + 5_000;

const chatWorker: Worker = createWhatsAppIncomingWorker();
const documentWorker: Worker = createDocumentIngestionWorker();
// Rolling conversation memory. Cheap and low concurrency: one fast-model call
// per job, with nobody waiting on the result.
const memoryWorker: Worker = createMemorySummarizationWorker();

let sweepInFlight = false;
let purgeInFlight = false;

/** Re-enqueues inbox rows the webhook accepted but no live worker is finishing. */
async function sweepInbox(): Promise<void> {
  if (sweepInFlight) return;
  sweepInFlight = true;
  try {
    const rows = await reclaimStaleInbox();
    let enqueued = 0;
    for (const row of rows) {
      try {
        if (row.kind === "document") await enqueueDocumentInboxJob(row);
        else await enqueueWhatsAppInboxJob(row);
        enqueued += 1;
      } catch (err) {
        logError("inbox_sweep_enqueue_failed", err, { messageId: row.messageId, kind: row.kind });
      }
    }
    if (enqueued > 0) {
      logInfo("inbox_sweep_reenqueued", "Re-enqueued inbox rows that were not on a live worker.", {
        count: enqueued,
      });
    }
  } catch (err) {
    logError("inbox_sweep_failed", err);
  }

  // Reclaim lists stale sending rows and old pending rows. It does not send.
  // 2b resumes each group with deliverOutbound inside withSenderTransaction
  // (scholaragent_app under RLS). stageStuckNotice is the same identity for
  // the :stuck row. This process does not call either yet.
  try {
    const pending = await reclaimStaleOutbox();
    if (pending.length > 0) {
      logInfo("outbox_sweep_pending", "Outbound chunks are waiting for a resume.", {
        count: pending.length,
      });
    }
    const notices = await claimStuckNotices(50);
    logStuckNoticesPending(notices.map((notice) => notice.messageId));
  } catch (err) {
    logError("outbox_sweep_failed", err);
  } finally {
    sweepInFlight = false;
  }
}

/** Idempotent. A second run in the same hour deletes nothing new. */
async function purgeInbox(): Promise<void> {
  if (purgeInFlight) return;
  purgeInFlight = true;
  try {
    const removed = await purgeWhatsAppInbox();
    if (removed > 0) {
      logInfo("inbox_purge_completed", "Purged expired inbox metadata.", { removed });
    }
  } catch (err) {
    logError("inbox_purge_failed", err);
  }

  try {
    const removed = await purgeWhatsAppOutbox();
    if (removed > 0) {
      logInfo("outbox_purge_completed", "Purged expired outbox rows.", { removed });
    }
  } catch (err) {
    logError("outbox_purge_failed", err);
  } finally {
    purgeInFlight = false;
  }
}

const inboxSweepTimer = setInterval(() => {
  void sweepInbox();
}, INBOX_SWEEP_INTERVAL_MS);
inboxSweepTimer.unref?.();

const inboxPurgeTimer = setInterval(() => {
  void purgeInbox();
}, INBOX_PURGE_INTERVAL_MS);
inboxPurgeTimer.unref?.();

void sweepInbox();

logInfo("whatsapp_worker_started", "WhatsApp queue consumers are running.", {
  queues: [chatWorker.name, documentWorker.name, memoryWorker.name],
  pid: process.pid,
  shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
  inboxSweepIntervalMs: INBOX_SWEEP_INTERVAL_MS,
  inboxPurgeIntervalMs: INBOX_PURGE_INTERVAL_MS,
});

void (async () => {
  // ACL: sa_worker is not granted CLIENT LIST (@admin). Under the locked-down
  // Redis this call returns NOPERM and we only log. Duplicate-consumer
  // detection is therefore best-effort and silent when ACL is on — see the
  // draft PR for an ACL-safe SET NX alternative (not implemented here).
  try {
    const peers = await getWhatsAppIncomingQueue().getWorkers();
    if (peers.length > 1) {
      logWarn(
        "whatsapp_worker_duplicate_consumer",
        "More than one process is consuming whatsapp-incoming; jobs will be split between them.",
        { consumerCount: peers.length, addresses: peers.map((peer) => peer.addr ?? "") }
      );
    }
  } catch (err) {
    logWarn(
      "whatsapp_worker_consumer_check_failed",
      err instanceof Error ? err.message : String(err)
    );
  }
})();

/**
 * Guards against re-entry. Orchestrators routinely send SIGTERM and then SIGINT
 * a moment later; running the sequence twice would call `close()` on an already
 * closing worker and throw during teardown, masking the original exit code.
 */
let shuttingDown = false;

/** Rejects if `task` outruns `ms`, so one hung step cannot block the rest. */
async function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms.`)), ms);
    timer.unref?.();
  });

  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a teardown step without letting its failure abort the ones after it.
 *
 * Ordering matters more than success here: if closing the queue throws, we still
 * need to close Redis and Postgres or the process leaks sockets and hangs on a
 * non-empty event loop instead of exiting.
 */
async function closeQuietly(label: string, close: () => Promise<void>): Promise<boolean> {
  try {
    await withTimeout(close(), SHUTDOWN_TIMEOUT_MS, label);
    logInfo("whatsapp_worker_shutdown_step", `${label} closed.`);
    return true;
  } catch (err) {
    logError("whatsapp_worker_shutdown_step_failed", err, { step: label });
    return false;
  }
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    logWarn("whatsapp_worker_shutdown_repeat", `Ignoring ${signal}; shutdown already running.`);
    return;
  }
  shuttingDown = true;
  clearInterval(inboxSweepTimer);
  clearInterval(inboxPurgeTimer);

  logInfo("whatsapp_worker_shutdown", `Received ${signal}, draining.`, {
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
  });

  // Last-resort watchdog, armed before any awaiting begins. unref'd so it never
  // by itself keeps the process alive once a clean exit is reachable.
  const forceExit = setTimeout(() => {
    logError(
      "whatsapp_worker_shutdown_forced",
      new Error(`Graceful shutdown exceeded ${FORCE_EXIT_TIMEOUT_MS}ms; forcing exit.`)
    );
    process.exit(1);
  }, FORCE_EXIT_TIMEOUT_MS);
  forceExit.unref?.();

  // ── 1. Stop accepting new jobs and wait for active ones ───────────────────
  // `worker.close()` (force = false) stops the fetch loop immediately and then
  // waits for handlers already running. Anything still in flight when the
  // timeout fires stays in the queue with an expired lock and is retried by
  // another instance. The inbox row stays until the sweeper reclaims a stale
  // lease, and the BullMQ job id stays the same, so the retry does not create
  // a second job.
  //
  // Drained in parallel: run sequentially, a long ingestion job could consume
  // the entire grace period and leave the chat worker to be SIGKILLed mid-turn.
  const [chatDrained, documentsDrained, memoryDrained] = await Promise.all([
    closeQuietly("bullmq_worker_chat", () => chatWorker.close()),
    closeQuietly("bullmq_worker_documents", () => documentWorker.close()),
    closeQuietly("bullmq_worker_memory", () => memoryWorker.close()),
  ]);
  const drained = chatDrained && documentsDrained && memoryDrained;
  if (!drained) {
    logWarn(
      "whatsapp_worker_drain_incomplete",
      "Active jobs did not finish in time; they will be retried after their lock expires.",
      { chatDrained, documentsDrained, memoryDrained }
    );
  }

  // ── 2. Release infrastructure, queues first ───────────────────────────────
  // Each queue holds its own Redis connection, separate from the idempotency
  // client, so all of them must be closed and the shared client must go last.
  const results = [
    await closeQuietly("bullmq_queue_chat", closeWhatsAppIncomingQueue),
    await closeQuietly("bullmq_queue_documents", closeDocumentIngestionQueue),
    await closeQuietly("bullmq_queue_memory", closeMemorySummarizationQueue),
    await closeQuietly("redis", closeRedisClient),
    await closeQuietly("postgres", closePool),
  ];

  clearTimeout(forceExit);

  const clean = drained && results.every(Boolean);
  logInfo("whatsapp_worker_shutdown_complete", "Shutdown finished.", { clean });

  // Explicit exit: a lingering undici socket or ioredis reconnect timer can keep
  // the loop alive indefinitely, and the platform would then SIGKILL us and
  // report a failed shutdown despite a clean drain.
  process.exit(clean ? 0 : 1);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

/**
 * A crash mid-job would otherwise abandon the BullMQ lock and leave connections
 * open. Drain through the same path so the job is released promptly, then exit
 * non-zero and let the supervisor restart a clean process.
 */
process.on("uncaughtException", (err) => {
  logError("whatsapp_worker_uncaught_exception", err);
  process.exitCode = 1;
  void shutdown("uncaughtException");
});

process.on("unhandledRejection", (reason) => {
  logError("whatsapp_worker_unhandled_rejection", reason);
  process.exitCode = 1;
  void shutdown("unhandledRejection");
});
