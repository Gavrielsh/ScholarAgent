/**
 * Shared process for the chat role and the document role.
 *
 * Chat consumes whatsapp-incoming and memory-summarization, and it sweeps the
 * WhatsApp inbox and outbox. Document consumes document-ingestion and sweeps
 * HTTP upload jobs.
 * Each role holds sa:worker:lease:<role>. A second process exits 1.
 */

import type { Worker } from "bullmq";
import Redis from "ioredis";

import { closePool } from "@/lib/core/db";
import { parsePositiveInt } from "@/lib/core/env";
import { logError, logInfo, logWarn } from "@/lib/core/logger";
import { requestWorkerDrain } from "@/lib/core/queue";
import { closeRedisClient, resolveRedisConnection } from "@/lib/core/redis";
import { killActiveParseChildren } from "@/lib/domain/ingestion/parseIsolate";
import {
  WorkerLease,
  workerLeaseKey,
  type LeaseRedis,
  type WorkerRole,
} from "@/lib/core/workerLease";

const SHUTDOWN_TIMEOUT_MS = parsePositiveInt(process.env.WORKER_SHUTDOWN_TIMEOUT_MS, 25_000);
const INBOX_SWEEP_INTERVAL_MS = parsePositiveInt(process.env.INBOX_SWEEP_INTERVAL_MS, 5_000);
const INBOX_PURGE_INTERVAL_MS = parsePositiveInt(process.env.INBOX_PURGE_INTERVAL_MS, 60 * 60 * 1000);
const FORCE_EXIT_TIMEOUT_MS = SHUTDOWN_TIMEOUT_MS + 5_000;
const FORCE_RELEASE_MS = 1_500;

const ROLE_USER: Record<WorkerRole, string> = {
  chat: "sa_chat_worker",
  doc: "sa_doc_worker",
};

const ROLE_URL: Record<WorkerRole, string> = {
  chat: "REDIS_CHAT_WORKER_URL",
  doc: "REDIS_DOC_WORKER_URL",
};

function applyRedisIdentity(role: WorkerRole): void {
  const username = ROLE_USER[role];
  const configuredUser = process.env.REDIS_USERNAME?.trim();
  if (configuredUser) {
    if (configuredUser !== username) {
      logError(
        "worker_redis_user_mismatch",
        new Error(`REDIS_USERNAME is ${configuredUser}; this process requires ${username}`)
      );
      process.exit(1);
    }
    if (!process.env.REDIS_PASSWORD?.trim()) {
      logError("worker_redis_password_missing", new Error("REDIS_PASSWORD is unset"));
      process.exit(1);
    }
    return;
  }

  const dedicated = process.env[ROLE_URL[role]]?.trim();
  if (!dedicated) {
    logError(
      "worker_redis_url_missing",
      new Error(`${ROLE_URL[role]} is unset and REDIS_USERNAME is unset`)
    );
    process.exit(1);
  }
  process.env.REDIS_URL = dedicated;
  delete process.env.REDIS_USERNAME;
  delete process.env.REDIS_PASSWORD;
}

function assertWhatsAppCredentials(): void {
  if (!process.env.WHATSAPP_ACCESS_TOKEN?.trim() || !process.env.WHATSAPP_PHONE_NUMBER_ID?.trim()) {
    logError(
      "whatsapp_worker_missing_credentials",
      new Error("WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID must be set")
    );
    process.exit(1);
  }
}

async function openLeaseClient(): Promise<Redis> {
  const { url, username, password } = resolveRedisConnection();
  // Offline queue off so a dropped connection throws on the next refresh
  // instead of waiting out the job deadline. Connect first: a command issued
  // while the socket is still opening throws the same error.
  const client = new Redis(url, {
    username,
    password,
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 5_000,
    retryStrategy: (times) => (times > 4 ? null : Math.min(times * 100, 500)),
  });
  try {
    await client.connect();
  } catch (err) {
    client.disconnect();
    throw err;
  }
  return client;
}

function asLeaseRedis(client: Redis): LeaseRedis {
  return {
    set: (key, value, expiryMode, ttlMs, nx) => client.set(key, value, expiryMode, ttlMs, nx),
    eval: (script, numKeys, ...args) => client.eval(script, numKeys, ...args),
  };
}

interface RunningWorker {
  label: string;
  worker: Worker;
}

let shuttingDown = false;

async function withTimeout<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    // Referenced on purpose. An unref'd timer does not wake a libuv poll, so a
    // close blocked on Redis or Postgres would never hit this deadline.
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms.`)), ms);
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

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

export async function startWorker(role: WorkerRole): Promise<void> {
  assertWhatsAppCredentials();
  applyRedisIdentity(role);

  const redis = await openLeaseClient();
  let lostLease = false;
  const lease = new WorkerLease(asLeaseRedis(redis), workerLeaseKey(role), (decision) => {
    lostLease = true;
    logError("worker_lease_lost", new Error(`worker_lease_${decision.reason}`), { role });
    if (shuttingDown) return;
    process.exit(1);
  });

  const held = await lease.acquire();
  if (!held) {
    logError("worker_lease_held", new Error("worker_lease_held"), { role });
    redis.disconnect();
    process.exit(1);
  }
  lease.startRefreshing();

  const running: RunningWorker[] = [];
  const closeQueues: { label: string; close: () => Promise<void> }[] = [];
  let sweepTimer: NodeJS.Timeout | null = null;
  let purgeTimer: NodeJS.Timeout | null = null;
  let sweepInFlight: Promise<void> | null = null;
  let purgeInFlight: Promise<void> | null = null;

  const track = (slot: "sweep" | "purge", task: Promise<void>): Promise<void> => {
    const tracked = task.finally(() => {
      if (slot === "sweep") {
        if (sweepInFlight === tracked) sweepInFlight = null;
      } else if (purgeInFlight === tracked) {
        purgeInFlight = null;
      }
    });
    if (slot === "sweep") sweepInFlight = tracked;
    else purgeInFlight = tracked;
    return tracked;
  };

  try {
    if (role === "chat") {
      const whatsapp = await import("@/lib/domain/whatsapp/worker");
      const memory = await import("@/lib/domain/chat/session/memoryWorker");
      const documents = await import("@/lib/domain/ingestion/worker");
      const inbox = await import("@/lib/domain/whatsapp/inbox");
      const outbox = await import("@/lib/domain/whatsapp/outbox");
      const sweep = await import("@/lib/domain/whatsapp/sweep");

      running.push(
        { label: "bullmq_worker_chat", worker: whatsapp.createWhatsAppIncomingWorker() },
        { label: "bullmq_worker_memory", worker: memory.createMemorySummarizationWorker() }
      );
      closeQueues.push(
        { label: "bullmq_queue_chat", close: whatsapp.closeWhatsAppIncomingQueue },
        { label: "bullmq_queue_documents", close: documents.closeDocumentIngestionQueue },
        { label: "bullmq_queue_memory", close: memory.closeMemorySummarizationQueue }
      );

      const sweepInbox = (): Promise<void> => {
        if (sweepInFlight) return sweepInFlight;
        if (shuttingDown) return Promise.resolve();
        return track("sweep", (async () => {
          try {
            await sweep.sweepOutbound();
          } catch (err) {
            logError("outbox_sweep_failed", err);
          }
          try {
            const operations = await import("@/lib/domain/agent/liveOperations");
            await operations.sweepCrisisFallbacks();
          } catch (err) {
            logError("crisis_sweep_failed", err);
          }
          try {
            const rows = await inbox.reclaimStaleInbox();
            let enqueued = 0;
            for (const row of rows) {
              try {
                if (row.kind === "document") await documents.enqueueDocumentInboxJob(row);
                else await whatsapp.enqueueWhatsAppInboxJob(row);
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
        })());
      };

      const purgeInbox = (): Promise<void> => {
        if (purgeInFlight) return purgeInFlight;
        if (shuttingDown) return Promise.resolve();
        return track("purge", (async () => {
          try {
            const removed = await inbox.purgeWhatsAppInbox();
            if (removed > 0) {
              logInfo("inbox_purge_completed", "Purged expired inbox metadata.", { removed });
            }
          } catch (err) {
            logError("inbox_purge_failed", err);
          }
          try {
            const removed = await outbox.purgeWhatsAppOutbox();
            if (removed > 0) {
              logInfo("outbox_purge_completed", "Purged expired outbox rows.", { removed });
            }
          } catch (err) {
            logError("outbox_purge_failed", err);
          }
        })());
      };

      sweepTimer = setInterval(() => {
        void sweepInbox();
      }, INBOX_SWEEP_INTERVAL_MS);
      sweepTimer.unref?.();
      purgeTimer = setInterval(() => {
        void purgeInbox();
      }, INBOX_PURGE_INTERVAL_MS);
      purgeTimer.unref?.();
      void sweepInbox();
    } else {
      const documents = await import("@/lib/domain/ingestion/worker");
      running.push({
        label: "bullmq_worker_documents",
        worker: documents.createDocumentIngestionWorker(),
      });
      closeQueues.push({
        label: "bullmq_queue_documents",
        close: documents.closeDocumentIngestionQueue,
      });

      const sweepUploads = (): Promise<void> => {
        if (sweepInFlight) return sweepInFlight;
        if (shuttingDown) return Promise.resolve();
        return track("sweep", (async () => {
          try {
            await documents.sweepUploadJobs();
          } catch (err) {
            logError("upload_sweep_failed", err);
          }
        })());
      };

      const purgeUploads = (): Promise<void> => {
        if (purgeInFlight) return purgeInFlight;
        if (shuttingDown) return Promise.resolve();
        return track("purge", (async () => {
          try {
            const removed = await documents.purgeExpiredUploadJobs();
            if (removed > 0) {
              logInfo("upload_purge_completed", "Purged expired upload job metadata.", { removed });
            }
          } catch (err) {
            logError("upload_purge_failed", err);
          }
        })());
      };

      sweepTimer = setInterval(() => {
        void sweepUploads();
      }, INBOX_SWEEP_INTERVAL_MS);
      sweepTimer.unref?.();
      purgeTimer = setInterval(() => {
        void purgeUploads();
      }, INBOX_PURGE_INTERVAL_MS);
      purgeTimer.unref?.();
      void sweepUploads();
    }
  } catch (err) {
    lease.stopRefreshing();
    await lease.release();
    redis.disconnect();
    logError("worker_start_failed", err, { role });
    process.exit(1);
  }

  logInfo("whatsapp_worker_started", "Queue consumer is running.", {
    role,
    queues: running.map((item) => item.worker.name),
    pid: process.pid,
    shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
    inboxSweepIntervalMs: INBOX_SWEEP_INTERVAL_MS,
    inboxPurgeIntervalMs: INBOX_PURGE_INTERVAL_MS,
  });

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      logWarn("whatsapp_worker_shutdown_repeat", `Ignoring ${signal}; shutdown already running.`);
      return;
    }
    shuttingDown = true;
    if (sweepTimer) clearInterval(sweepTimer);
    if (purgeTimer) clearInterval(purgeTimer);

    logInfo("whatsapp_worker_shutdown", `Received ${signal}, draining.`, {
      role,
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
    });

    let timedOut = false;
    let forced = false;

    const forceExit = setTimeout(() => {
      if (forced) return;
      forced = true;
      timedOut = true;
      logError(
        "whatsapp_worker_shutdown_forced",
        new Error(`Graceful shutdown exceeded ${FORCE_EXIT_TIMEOUT_MS}ms; forcing exit.`)
      );
      killActiveParseChildren();
      void Promise.race([
        lease.release().catch(() => undefined),
        new Promise<void>((resolve) => {
          setTimeout(resolve, FORCE_RELEASE_MS);
        }),
      ]).finally(() => {
        process.exit(1);
      });
    }, FORCE_EXIT_TIMEOUT_MS);

    // Abort in-flight work only after the drain budget. A job that finishes
    // before this timer keeps running to completion. Both timers stay
    // referenced: an unref'd timer does not wake a poll blocked on Redis,
    // Postgres, or a child, so shutdown would never force-exit and the
    // Actions runner would wait on this process after SIGTERM.
    const drainTimer = setTimeout(() => {
      timedOut = true;
      requestWorkerDrain();
      logWarn(
        "whatsapp_worker_drain_incomplete",
        "Active jobs did not finish in time; aborting them.",
        { role }
      );
    }, SHUTDOWN_TIMEOUT_MS);

    const pendingSweep = sweepInFlight ?? Promise.resolve();
    const pendingPurge = purgeInFlight ?? Promise.resolve();
    let workersClosed = true;
    try {
      await Promise.all([
        pendingSweep,
        pendingPurge,
        ...running.map(async (item) => {
          await item.worker.close();
          logInfo("whatsapp_worker_shutdown_step", `${item.label} closed.`);
        }),
      ]);
    } catch (err) {
      workersClosed = false;
      logError("whatsapp_worker_shutdown_step_failed", err, { step: "drain" });
    }
    clearTimeout(drainTimer);
    if (!workersClosed) timedOut = true;
    if (forced) return;

    await lease.drainRefresh();
    if (forced) return;
    const released = await closeQuietly("worker_lease", () => lease.release());
    const results = [released];
    for (const queue of closeQueues) {
      if (forced) return;
      results.push(await closeQuietly(queue.label, queue.close));
    }
    if (forced) return;
    results.push(await closeQuietly("lease_redis", async () => {
      redis.disconnect();
    }));
    results.push(await closeQuietly("redis", closeRedisClient));
    results.push(await closeQuietly("postgres", closePool));

    clearTimeout(forceExit);
    if (forced) return;
    const clean = !timedOut && results.every(Boolean) && !lostLease;
    logInfo("whatsapp_worker_shutdown_complete", "Shutdown finished.", { role, clean });
    const code = clean ? 0 : 1;
    // process.exit in this same turn aborts on Windows while libuv is still
    // closing the Redis and Postgres handles (UV_HANDLE_CLOSING).
    setTimeout(() => process.exit(code), 100);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  // Windows cannot deliver SIGTERM to a handler. The recovery harness opens an
  // IPC channel and sends this message so the same drain runs there. Docker
  // does not open that channel, so a production stop is still SIGTERM.
  process.on("message", (message) => {
    if (message === "shutdown") void shutdown("SIGTERM");
  });
  process.on("uncaughtException", (err) => {
    logError("whatsapp_worker_uncaught_exception", err, { role });
    process.exitCode = 1;
    void shutdown("uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    logError("whatsapp_worker_unhandled_rejection", reason, { role });
    process.exitCode = 1;
    void shutdown("unhandledRejection");
  });
}
