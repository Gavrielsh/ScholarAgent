/**
 * Live proof that a saturated document consumer does not stall chat, and
 * that a second consumer of the same role cannot take the lease.
 *
 *   npm run test:workers
 *
 * Needs compose Redis with the split ACL. Does not use Postgres and does
 * not run docker. Stop `npm run worker:chat` and `npm run worker:doc`
 * first — they would steal the probe jobs and hold the leases.
 *
 * This does not spawn scripts/workers/chat_worker.ts. That process exits without
 * WhatsApp credentials and would consume real queue traffic. The exit-1
 * condition is WorkerLease.acquire() returning false.
 */

import { randomUUID } from "node:crypto";

import { Queue, Worker } from "bullmq";
import chalk from "chalk";
import dotenv from "dotenv";
import Redis, { type RedisOptions } from "ioredis";

import { assertRedisUrlPasswordEncoding } from "@/lib/core/redis";
import { WorkerLease, workerLeaseKey, type LeaseRedis } from "@/lib/core/workerLease";
import { MEMORY_SUMMARIZATION_QUEUE_NAME } from "@/lib/domain/chat/session/memoryWorker";
import {
  DOCUMENT_INGESTION_QUEUE_NAME,
  WHATSAPP_INCOMING_QUEUE_NAME,
} from "@/lib/domain/whatsapp/types";

dotenv.config({ path: ".env.local" });

const JOB_TIMEOUT_MS = 8_000;

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];

function record(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
  const mark = ok ? chalk.green("✓") : chalk.red("✗");
  const extra = detail && !ok ? chalk.dim(` — ${detail}`) : "";
  console.log(`  ${mark} ${name}${extra}`);
}

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is unset. Copy REDIS_*_PASSWORD into .env (compose) and .env.local.`);
  }
  return value;
}

function redisEndpoint(): { host: string; port: number } {
  const raw = process.env.REDIS_URL?.trim() || "redis://127.0.0.1:6379";
  assertRedisUrlPasswordEncoding(raw);
  const parsed = new URL(raw);
  return { host: parsed.hostname, port: Number(parsed.port || 6379) };
}

function bullConnection(username: string, password: string): RedisOptions {
  const { host, port } = redisEndpoint();
  return {
    host,
    port,
    username,
    password,
    maxRetriesPerRequest: null,
    connectTimeout: 5_000,
    enableReadyCheck: true,
    retryStrategy: () => null,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isNoperm(err: unknown): boolean {
  return /NOPERM/i.test(messageOf(err));
}

function asLeaseRedis(client: Redis): LeaseRedis {
  return {
    set: (key, value, expiryMode, ttlMs, nx) => client.set(key, value, expiryMode, ttlMs, nx),
    eval: (script, numKeys, ...args) => client.eval(script, numKeys, ...args),
  };
}

function probeId(): string {
  return `workers_${randomUUID()}`;
}

/**
 * The blocked document probe is still locked when the worker is force-closed,
 * so Job.remove() refuses it. Drop that lock, then remove the job. Otherwise
 * it stays active and the recovery gate sees a dirty document-ingestion queue.
 */
async function removeLockedJob(queue: Queue, connection: RedisOptions, jobId: string): Promise<void> {
  const redis = new Redis({
    ...connection,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
  });
  try {
    await redis.connect();
    await redis.del(`bull:${DOCUMENT_INGESTION_QUEUE_NAME}:${jobId}:lock`);
    const leftover = await queue.getJob(jobId);
    if (leftover) await leftover.remove();
  } finally {
    redis.disconnect();
  }
}

async function waitForCompletion(
  worker: Worker,
  queue: Queue,
  jobId: string
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`chat job ${jobId} did not complete within ${JOB_TIMEOUT_MS}ms`)),
      JOB_TIMEOUT_MS
    );
    worker.on("completed", (job) => {
      if (job.id === jobId) {
        clearTimeout(timer);
        resolve();
      }
    });
    worker.on("failed", (job, err) => {
      if (job?.id === jobId) {
        clearTimeout(timer);
        reject(err);
      }
    });
    void queue.add("probe", { probe: true }, { jobId, removeOnComplete: true }).catch((err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function main(): Promise<void> {
  const adminPassword = requiredEnv("REDIS_ADMIN_PASSWORD");
  const chatPassword = requiredEnv("REDIS_CHAT_WORKER_PASSWORD");
  const docPassword = requiredEnv("REDIS_DOC_WORKER_PASSWORD");
  const chatBull = bullConnection("sa_chat_worker", chatPassword);
  const docBull = bullConnection("sa_doc_worker", docPassword);

  const admin = new Redis({
    ...bullConnection("sa_admin", adminPassword),
    maxRetriesPerRequest: 1,
  });
  await admin.ping();
  await admin.del(workerLeaseKey("chat"), workerLeaseKey("doc"));

  console.log(chalk.bold("\nDocument saturation does not stall chat"));
  let releaseDoc: () => void = () => undefined;
  const docBlocked = new Promise<void>((resolve) => {
    releaseDoc = resolve;
  });
  let markDocStarted: () => void = () => undefined;
  const docStarted = new Promise<void>((resolve) => {
    markDocStarted = resolve;
  });

  const docQueue = new Queue(DOCUMENT_INGESTION_QUEUE_NAME, { connection: docBull });
  const chatQueue = new Queue(WHATSAPP_INCOMING_QUEUE_NAME, { connection: chatBull });
  const docWorker = new Worker(
    DOCUMENT_INGESTION_QUEUE_NAME,
    async () => {
      markDocStarted();
      await docBlocked;
    },
    { connection: docBull, concurrency: 1 }
  );
  const chatWorker = new Worker(WHATSAPP_INCOMING_QUEUE_NAME, async () => undefined, {
    connection: chatBull,
    concurrency: 1,
  });

  const docJobId = probeId();
  try {
    await check("a blocked document job does not stop a chat job", async () => {
      await docWorker.waitUntilReady();
      await chatWorker.waitUntilReady();
      const started = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("document handler did not start")),
          JOB_TIMEOUT_MS
        );
        void docStarted.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await docQueue.add("probe", { probe: true }, { jobId: docJobId, removeOnComplete: true });
      await started;
      const chatJobId = probeId();
      await waitForCompletion(chatWorker, chatQueue, chatJobId);
      const docJob = await docQueue.getJob(docJobId);
      assert(docJob, "document probe disappeared while it was supposed to be blocked");
      const state = await docJob.getState();
      assert(state === "active", `document probe is ${state}, expected active`);
    });

    await check("chat still completes after the document consumer is force-closed", async () => {
      await docWorker.close(true);
      const chatJobId = probeId();
      await waitForCompletion(chatWorker, chatQueue, chatJobId);
    });
  } finally {
    releaseDoc();
    await docWorker.close(true).catch(() => undefined);
    await chatWorker.close(true).catch(() => undefined);
    try {
      await removeLockedJob(docQueue, docBull, docJobId);
    } finally {
      await docQueue.close().catch(() => undefined);
      await chatQueue.close().catch(() => undefined);
    }
  }

  console.log(chalk.bold("\nSingleton lease"));
  const leaseRedis = new Redis({
    ...bullConnection("sa_chat_worker", chatPassword),
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  await leaseRedis.connect();
  try {
    await check("a second acquire of the chat lease returns false", async () => {
      const first = new WorkerLease(asLeaseRedis(leaseRedis), workerLeaseKey("chat"), () => undefined);
      const second = new WorkerLease(asLeaseRedis(leaseRedis), workerLeaseKey("chat"), () => undefined);
      assert(await first.acquire(), "first acquire failed");
      assert((await second.acquire()) === false, "second acquire took a held lease");
      const extended = await first.refresh();
      assert(extended.action === "continue", `refresh decided ${JSON.stringify(extended)}`);
      assert((await admin.exists(workerLeaseKey("chat"))) === 1, "lease key missing after refresh");
      await first.release();
      assert((await admin.exists(workerLeaseKey("chat"))) === 0, "lease key survived release");
    });
  } finally {
    await leaseRedis.quit().catch(() => leaseRedis.disconnect());
    await admin.del(workerLeaseKey("chat"), workerLeaseKey("doc"));
  }

  console.log(chalk.bold("\nDocument user cannot consume chat"));
  await check("sa_doc_worker is denied the chat queue", async () => {
    const denied = new Worker(WHATSAPP_INCOMING_QUEUE_NAME, async () => undefined, {
      connection: docBull,
      concurrency: 1,
    });
    const queue = new Queue(WHATSAPP_INCOMING_QUEUE_NAME, { connection: docBull });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for NOPERM on the chat queue")),
          JOB_TIMEOUT_MS
        );
        const finish = (err: unknown) => {
          clearTimeout(timer);
          if (isNoperm(err)) resolve();
          else reject(err instanceof Error ? err : new Error(messageOf(err)));
        };
        denied.on("error", finish);
        void queue
          .add("probe", { probe: true }, { jobId: probeId(), removeOnComplete: true })
          .catch(finish);
      });
    } finally {
      await denied.close(true).catch(() => undefined);
      await queue.close().catch(() => undefined);
    }
  });

  await check("sa_doc_worker cannot see the memory queue", async () => {
    const queue = new Queue(MEMORY_SUMMARIZATION_QUEUE_NAME, { connection: docBull });
    try {
      await queue.add("probe", { probe: true }, { jobId: probeId() });
      throw new Error("memory enqueue succeeded");
    } catch (err) {
      if (!isNoperm(err)) throw err;
    } finally {
      await queue.close().catch(() => undefined);
    }
  });

  await admin.quit().catch(() => admin.disconnect());

  const failed = checks.filter((entry) => !entry.ok);
  console.log(
    failed.length === 0
      ? chalk.green(`\n${checks.length} checks passed.\n`)
      : chalk.red(`\n${failed.length}/${checks.length} checks failed.\n`)
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
