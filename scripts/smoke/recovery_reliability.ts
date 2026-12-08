/**
 * Live graceful-shutdown and crash-recovery checks.
 *
 *   npm run test:recovery
 *
 * Spawns the real chat and document workers against Postgres and Redis.
 * Stop `npm run worker:chat` and `npm run worker:doc` first: they hold the
 * role leases and would take these jobs. Embeddings and the chat model are
 * forced to mock. Graph calls go to a local server. The hang parser is used
 * only when NODE_ENV is not production and the path stays inside
 * scripts/ops/recovery/. Fixture phones are 13 digits. Nothing here is logged.
 *
 * Docker delivers SIGTERM, and that is what this suite sends on Linux. Windows
 * `child.kill("SIGTERM")` terminates the process without running the handler,
 * so the same drain is requested there with an IPC `shutdown` message.
 */

import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

import { Queue } from "bullmq";
import chalk from "chalk";
import dotenv from "dotenv";
import Redis from "ioredis";

import { closePool, query, withServiceClient } from "@/lib/core/db";
import { closeRedisClient } from "@/lib/core/redis";
import { workerLeaseKey } from "@/lib/core/workerLease";
import { closeDocumentIngestionQueue, enqueueHttpUploadJob, uploadJobBullId } from "@/lib/domain/ingestion/worker";
import { insertUploadJob } from "@/lib/domain/ingestion/uploadJob";
import { insertAdminManagedUser, normalizePhoneNumber } from "@/lib/security/auth";
import { insertInboxMessage } from "@/lib/domain/whatsapp/inbox";
import {
  closeWhatsAppIncomingQueue,
  enqueueWhatsAppInboxJob,
  whatsappIncomingJobId,
} from "@/lib/domain/whatsapp/worker";
import { MEMORY_SUMMARIZATION_QUEUE_NAME } from "@/lib/domain/chat/session/memoryWorker";
import { DOCUMENT_INGESTION_QUEUE_NAME, WHATSAPP_INCOMING_QUEUE_NAME } from "@/lib/domain/whatsapp/types";

dotenv.config({ path: ".env.local" });
process.env.LLM_PROVIDER = "mock";
process.env.EMBEDDING_PROVIDER = "mock";

const PID_FILE = path.join(os.tmpdir(), "scholaragent-recovery-hang.pid");
const HANG_SCRIPT = path.join(process.cwd(), "scripts", "ops", "recovery", "hang-parse.mjs");
const TEXT_DELAY_MS = 3_000;
const SHORT_LOCK = {
  WHATSAPP_JOB_TIMEOUT_MS: "8000",
  DOCUMENT_JOB_TIMEOUT_MS: "8000",
  BULLMQ_LOCK_GRACE_MS: "1000",
  BULLMQ_STALLED_INTERVAL_MS: "1000",
};

function numericToken(length: number): string {
  let digits = "";
  while (digits.length < length) digits += randomUUID().replace(/\D/g, "");
  return digits.slice(0, length);
}

function fixturePhone(suffix: "1" | "2"): string {
  const phone = `1555${numericToken(8)}${suffix}`;
  if (normalizePhoneNumber(phone) !== phone) {
    throw new Error("fixture phone is not stable under normalization");
  }
  return phone;
}

const CHAT_PHONE = fixturePhone("1");
const UPLOAD_PHONE = fixturePhone("2");
const RUN = numericToken(8);

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const messageIds: string[] = [];
const uploadIds: string[] = [];
const spawned: Running[] = [];

function record(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
  const mark = ok ? chalk.green("✓") : chalk.red("✗");
  const extra = detail && !ok ? chalk.dim(` — ${detail}`) : "";
  console.log(`  ${mark} ${name}${extra}`);
}

let activeCheck = "startup";

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  activeCheck = name;
  fs.writeSync(1, `  → ${name}\n`);
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
    // A timed-out worker keeps the role lease until its job deadline.
    await stopSpawned().catch(() => undefined);
    spawned.length = 0;
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is unset`);
  return value;
}

function safeLogs(text: string): string {
  return text.replace(/redis:\/\/\S+/gi, "redis://<redacted>").slice(-800);
}

interface Running {
  child: ChildProcess;
  logs: () => string;
  exited: Promise<number | null>;
}

function spawnWorker(
  role: "chat" | "doc",
  extra: Record<string, string | undefined>
): Running {
  const script = role === "chat" ? "scripts/workers/chat_worker.ts" : "scripts/workers/doc_worker.ts";
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.REDIS_USERNAME;
  delete env.REDIS_PASSWORD;
  delete env.PARSE_CHILD_SCRIPT;
  env.LLM_PROVIDER = "mock";
  env.EMBEDDING_PROVIDER = "mock";
  env.NODE_ENV = "test";
  env.WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN?.trim() || "recovery-token";
  env.WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() || "000000000000000";
  env.WHATSAPP_API_BASE_URL = graphBase;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    cwd: process.cwd(),
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  let logs = "";
  const append = (chunk: Buffer) => {
    logs += chunk.toString("utf8");
    if (logs.length > 80_000) logs = logs.slice(-40_000);
  };
  child.on("error", () => undefined);
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  const running = { child, logs: () => logs, exited };
  spawned.push(running);
  return running;
}

async function waitForReady(running: Running): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    if (running.logs().includes("Queue consumer is running")) return;
    if (running.child.exitCode !== null || running.child.signalCode !== null) {
      throw new Error(`worker exited before it was ready\n${safeLogs(running.logs())}`);
    }
    await delay(50);
  }
  throw new Error(`worker did not become ready\n${safeLogs(running.logs())}`);
}

function requestDrain(running: Running): void {
  if (process.platform === "win32" && running.child.send?.("shutdown")) return;
  running.child.kill("SIGTERM");
}

function waitExit(running: Running, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`worker still running\n${safeLogs(running.logs())}`));
    }, timeoutMs);
    void running.exited.then((code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function userId(phone: string): Promise<string> {
  const result = await query<{ id: string }>(`SELECT id FROM users WHERE phone_number = $1`, [phone]);
  const id = result.rows[0]?.id;
  assert(id, "fixture user id missing");
  return id;
}

function minimalPdf(marker: string): Buffer {
  const stream = `BT /F1 24 Tf 20 100 Td (${marker}) Tj ET\n`;
  const objects = [
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
    "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n",
    `4 0 obj<</Length ${stream.length}>>stream\n${stream}endstream\nendobj\n`,
    "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(body.length);
    body += object;
  }
  const xrefAt = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n`;
  xref += "0000000000 65535 f \n";
  for (let index = 1; index < offsets.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body + xref);
}

type GraphMode = "ready" | "delay" | "hang";

let graphMode: GraphMode = "ready";
let graphBase = "";
let textStarted = 0;
let textOk = 0;
const graphTrace: string[] = [];
const textWaiters: Array<() => void> = [];
const hungResponses = new Set<ServerResponse>();

function resetGraph(): void {
  for (const response of hungResponses) {
    if (!response.writableEnded) response.destroy();
  }
  hungResponses.clear();
  textStarted = 0;
  textOk = 0;
  graphTrace.length = 0;
}

function noteTextStarted(): void {
  textStarted += 1;
  const waiting = textWaiters.splice(0);
  for (const wake of waiting) wake();
}

function armText(): Promise<void> {
  if (textStarted > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for the text send")), 30_000);
    textWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function startGraph(): Promise<void> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const raw = Buffer.concat(chunks);
        let type = "";
        try {
          const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          type = typeof parsed.type === "string" ? parsed.type : "";
          graphTrace.push(`${type || "none"}:${raw.length}`);
        } catch {
          type = "";
          graphTrace.push(`bad:${raw.length}`);
        }
        if (type === "text") {
          noteTextStarted();
          if (graphMode === "hang") {
            hungResponses.add(res);
            return;
          }
          if (graphMode === "delay") await delay(TEXT_DELAY_MS);
          if (!res.writableEnded) textOk += 1;
        }
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ messages: [{ id: "wamid.recovery" }] }));
      })();
    });
  });
  graphServer = server;
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("graph test server has no port");
      graphBase = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

let graphServer: http.Server | null = null;

async function enqueueChat(messageId: string): Promise<void> {
  messageIds.push(messageId);
  const inserted = await insertInboxMessage({
    messageId,
    senderId: CHAT_PHONE,
    kind: "chat",
    payload: { messageBody: "recovery-fixture" },
  });
  assert(inserted === "inserted", "inbox fixture was not inserted");
  await enqueueWhatsAppInboxJob({ messageId, senderId: CHAT_PHONE, kind: "chat" });
}

async function assistantRows(messageId: string): Promise<number> {
  return withServiceClient(async (client) => {
    const result = await client.query(
      `SELECT 1 FROM chat_history WHERE message_id = $1 AND role = 'assistant'`,
      [`${messageId}:assistant`]
    );
    return result.rowCount ?? 0;
  });
}

async function inboxStatus(messageId: string): Promise<string | null> {
  return withServiceClient(async (client) => {
    const result = await client.query<{ status: string }>(
      `SELECT status FROM whatsapp_inbox WHERE message_id = $1`,
      [messageId]
    );
    return result.rows[0]?.status ?? null;
  });
}

async function backdateInbox(messageId: string): Promise<void> {
  await withServiceClient(async (client) => {
    await client.query(
      `UPDATE whatsapp_inbox SET claimed_at = now() - interval '3 minutes' WHERE message_id = $1`,
      [messageId]
    );
    await client.query(
      `UPDATE whatsapp_outbox
          SET claimed_at = now() - interval '3 minutes'
        WHERE sender_id = $1 AND status = 'sending'`,
      [CHAT_PHONE]
    );
  });
}

async function plantUpload(): Promise<string> {
  const id = randomUUID();
  uploadIds.push(id);
  const owner = await userId(UPLOAD_PHONE);
  const bytes = minimalPdf("recovery-fixture");
  await insertUploadJob({
    id,
    userId: owner,
    permissionLevel: 1,
    bytes,
    mimeType: "application/pdf",
    filename: "fixture.pdf",
    classificationLevel: 2,
  });
  await enqueueHttpUploadJob(id);
  return id;
}

async function uploadRow(id: string): Promise<{ status: string; bytes: Buffer | null } | null> {
  return withServiceClient(async (client) => {
    const result = await client.query<{ status: string; file_bytes: Buffer | null }>(
      `SELECT status, file_bytes FROM upload_jobs WHERE id = $1`,
      [id]
    );
    const row = result.rows[0];
    if (!row) return null;
    return { status: row.status, bytes: row.file_bytes };
  });
}

async function documentCount(id: string): Promise<number> {
  return withServiceClient(async (client) => {
    const result = await client.query(
      `SELECT 1 FROM ingested_documents WHERE id = $1::uuid OR external_message_id = $2`,
      [id, id]
    );
    return result.rowCount ?? 0;
  });
}

function clearPidFile(): void {
  try {
    fs.unlinkSync(PID_FILE);
  } catch {
    // No child has written it yet.
  }
}

async function waitForPid(): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    if (fs.existsSync(PID_FILE)) {
      const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await delay(50);
  }
  throw new Error("hang parser did not write its pid");
}

function childAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function leaseGone(redis: Redis, role: "chat" | "doc", timeoutMs: number): Promise<void> {
  const key = workerLeaseKey(role);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await redis.exists(key)) === 0) return;
    await delay(100);
  }
  throw new Error(`${role} lease key was still held`);
}

function inspectionClient(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
  });
}

function inspectionQueue(url: string, queueName: string): Queue {
  // Finite retries. maxRetriesPerRequest: null is for live workers; here it
  // makes getJobCounts and close() wait forever.
  const queue = new Queue(queueName, {
    connection: {
      url,
      maxRetriesPerRequest: 1,
      connectTimeout: 5_000,
      commandTimeout: 5_000,
    },
  });
  queue.on("error", () => undefined);
  return queue;
}

async function closeInspectionQueue(queue: Queue): Promise<void> {
  await Promise.race([queue.close().catch(() => undefined), delay(5_000)]);
  void queue.disconnect().catch(() => undefined);
}

async function assertQueueQuiet(url: string, queueName: string): Promise<void> {
  const queue = inspectionQueue(url, queueName);
  try {
    const counts = await Promise.race([
      queue.getJobCounts("wait", "active", "delayed", "paused"),
      delay(10_000).then(() => Promise.reject(new Error(`${queueName} job counts timed out`))),
    ]);
    const total = counts.wait + counts.active + counts.delayed + counts.paused;
    assert(total === 0, `${queueName} still has ${total} jobs. Stop the workers and let that queue drain first.`);
  } finally {
    await closeInspectionQueue(queue);
  }
}

async function removeQueueJob(url: string, queueName: string, jobId: string): Promise<void> {
  const redis = inspectionClient(url);
  const queue = inspectionQueue(url, queueName);
  try {
    await redis.del(`bull:${queueName}:${jobId}:lock`);
    const job = await Promise.race([
      queue.getJob(jobId),
      delay(10_000).then(() => Promise.reject(new Error(`getJob ${jobId} timed out`))),
    ]);
    if (job) await job.remove().catch(() => undefined);
  } finally {
    redis.disconnect();
    await closeInspectionQueue(queue);
  }
}

async function stopSpawned(): Promise<void> {
  for (const running of spawned) {
    if (running.child.exitCode === null && running.child.signalCode === null) {
      running.child.kill("SIGKILL");
    }
  }
  await Promise.all(
    spawned.map((running) => Promise.race([running.exited, delay(2_000)]))
  );
  if (childAlive(readPid())) {
    try {
      process.kill(readPid(), "SIGKILL");
    } catch {
      // already gone
    }
  }
  clearPidFile();
}

function readPid(): number {
  try {
    return Number(fs.readFileSync(PID_FILE, "utf8").trim());
  } catch {
    return 0;
  }
}

async function cleanup(): Promise<void> {
  resetGraph();
  await stopSpawned();
  if (graphServer) {
    const server = graphServer;
    graphServer = null;
    server.closeAllConnections?.();
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      delay(2_000),
    ]);
  }
  await withServiceClient(async (client) => {
    if (uploadIds.length > 0) {
      await client.query(
        `DELETE FROM knowledge_base WHERE metadata->>'document_id' = ANY($1::text[])`,
        [uploadIds]
      );
      await client.query(
        `DELETE FROM ingested_documents
          WHERE id = ANY($1::uuid[]) OR external_message_id = ANY($1::text[])`,
        [uploadIds]
      );
    }
    if (uploadIds.length > 0) {
      await client.query(`DELETE FROM upload_jobs WHERE id = ANY($1::uuid[])`, [uploadIds]);
    }
    await client.query(
      `DELETE FROM upload_jobs
        WHERE uploaded_by IN (SELECT id FROM users WHERE phone_number = ANY($1::text[]))`,
      [[CHAT_PHONE, UPLOAD_PHONE]]
    );
    await client.query(`DELETE FROM whatsapp_outbox WHERE sender_id = ANY($1::text[])`, [
      [CHAT_PHONE, UPLOAD_PHONE],
    ]);
    await client.query(`DELETE FROM whatsapp_inbox WHERE sender_id = ANY($1::text[])`, [
      [CHAT_PHONE, UPLOAD_PHONE],
    ]);
    await client.query(`DELETE FROM chat_history WHERE sender_id = ANY($1::text[])`, [
      [CHAT_PHONE, UPLOAD_PHONE],
    ]);
    await client.query(`DELETE FROM user_memories WHERE sender_id = ANY($1::text[])`, [
      [CHAT_PHONE, UPLOAD_PHONE],
    ]);
    await client.query(`DELETE FROM users WHERE phone_number = ANY($1::text[])`, [
      [CHAT_PHONE, UPLOAD_PHONE],
    ]);
  });
  const chatUrl = required("REDIS_CHAT_WORKER_URL");
  const docUrl = required("REDIS_DOC_WORKER_URL");
  for (const messageId of messageIds) {
    await removeQueueJob(chatUrl, WHATSAPP_INCOMING_QUEUE_NAME, whatsappIncomingJobId(messageId));
  }
  for (const id of uploadIds) {
    await removeQueueJob(docUrl, DOCUMENT_INGESTION_QUEUE_NAME, uploadJobBullId(id));
  }
}

async function main(): Promise<void> {
  // Referenced on purpose. unref() leaves the timer out of the libuv poll
  // timeout, so a process blocked on Postgres, Redis, or a child never runs
  // the callback. The outer scripts/ops/recovery/run-with-watchdog.mjs is what
  // SIGKILLs the process group when this loop cannot wake at all.
  const watchdog = setTimeout(() => {
    fs.writeSync(1, `\n  recovery exceeded 6 minutes during: ${activeCheck}\n`);
    for (const running of spawned) {
      if (running.child.exitCode === null && running.child.signalCode === null) {
        try {
          running.child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    const parserPid = readPid();
    if (parserPid > 0) {
      try {
        process.kill(parserPid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    process.exit(1);
  }, 6 * 60 * 1000);
  console.log(chalk.bold("\n  Graceful shutdown and recovery\n"));
  const chatUrl = required("REDIS_CHAT_WORKER_URL");
  const docUrl = required("REDIS_DOC_WORKER_URL");
  required("DATABASE_URL");
  required("DATABASE_SERVICE_URL");
  const chatInserted = await insertAdminManagedUser(CHAT_PHONE, "Recovery IT", 1);
  const uploadInserted = await insertAdminManagedUser(UPLOAD_PHONE, "Recovery IT upload", 1);
  assert(chatInserted && uploadInserted, "could not insert fixture users");
  await startGraph();
  const chatRedis = new Redis(chatUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
    lazyConnect: true,
  });
  const docRedis = new Redis(docUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
    lazyConnect: true,
  });
  await chatRedis.connect();
  await docRedis.connect();
  await assertQueueQuiet(chatUrl, WHATSAPP_INCOMING_QUEUE_NAME);
  await assertQueueQuiet(chatUrl, MEMORY_SUMMARIZATION_QUEUE_NAME);
  await assertQueueQuiet(docUrl, DOCUMENT_INGESTION_QUEUE_NAME);

  try {
    await check("a clean SIGTERM lets the active chat job finish and drops the lease", async () => {
      resetGraph();
      graphMode = "delay";
      const messageId = `wamid.recovery.${RUN}.clean`;
      const worker = spawnWorker("chat", {});
      await waitForReady(worker);
      const pending = armText();
      await enqueueChat(messageId);
      await pending;
      requestDrain(worker);
      const code = await waitExit(worker, 20_000);
      assert(code === 0, `exit ${String(code)}\n${safeLogs(worker.logs())}`);
      await leaseGone(chatRedis, "chat", 2_000);
      assert(textOk === 1, `text sends ${textOk} graph ${graphTrace.join(" ")}`);
      assert((await assistantRows(messageId)) === 1, "assistant turn was not written once");
      assert((await inboxStatus(messageId)) === "done", "inbox row was not done");
      await removeQueueJob(chatUrl, WHATSAPP_INCOMING_QUEUE_NAME, whatsappIncomingJobId(messageId));
    });

    await check("shutdown waits for the in-flight inbox sweep", async () => {
      resetGraph();
      graphMode = "ready";
      const messageId = `wamid.recovery.${RUN}.sweep`;
      messageIds.push(messageId);
      const inserted = await insertInboxMessage({
        messageId,
        senderId: CHAT_PHONE,
        kind: "chat",
        payload: { messageBody: "recovery-fixture" },
      });
      assert(inserted === "inserted", "sweep fixture was not inserted");
      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_inbox SET created_at = now() - interval '30 seconds' WHERE message_id = $1`,
          [messageId]
        )
      );

      let markLocked: () => void = () => undefined;
      let markFailed: (err: unknown) => void = () => undefined;
      const untilLocked = new Promise<void>((resolve, reject) => {
        markLocked = resolve;
        markFailed = reject;
      });
      let releaseLock: () => void = () => undefined;
      const untilRelease = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const holding = withServiceClient(async (client) => {
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL statement_timeout = '20s'");
          await client.query("LOCK TABLE whatsapp_inbox IN ACCESS EXCLUSIVE MODE");
          markLocked();
          await untilRelease;
        } finally {
          await client.query("ROLLBACK");
        }
      }).catch((err: unknown) => {
        markFailed(err);
        throw err;
      });

      try {
        await Promise.race([
          untilLocked,
          delay(20_000).then(() => Promise.reject(new Error("timed out waiting for the inbox lock"))),
        ]);
        const worker = spawnWorker("chat", {});
        await waitForReady(worker);
        await delay(400);
        requestDrain(worker);
        await delay(1_500);
        assert(worker.child.exitCode === null && worker.child.signalCode === null, "worker exited while the sweep was blocked");
        releaseLock();
        const code = await waitExit(worker, 15_000);
        assert(code === 0, `exit ${String(code)}\n${safeLogs(worker.logs())}`);
        assert(!worker.logs().includes("inbox_sweep_enqueue_failed"), "sweep enqueue ran after Redis was closed");
        // The row stays receivable, so the next chat worker's sweep would
        // enqueue it again and answer it beside the crash fixture.
        await withServiceClient((client) =>
          client.query(`DELETE FROM whatsapp_inbox WHERE message_id = $1`, [messageId])
        );
        await removeQueueJob(chatUrl, WHATSAPP_INCOMING_QUEUE_NAME, whatsappIncomingJobId(messageId));
      } finally {
        releaseLock();
        await holding.catch(() => undefined);
      }
    });

    await check("a drain timeout aborts the parser, exits 1, and leaves the upload reclaimable", async () => {
      clearPidFile();
      const worker = spawnWorker("doc", {
        WORKER_SHUTDOWN_TIMEOUT_MS: "2000",
        PARSE_CHILD_SCRIPT: HANG_SCRIPT,
      });
      await waitForReady(worker);
      const jobId = await plantUpload();
      const pid = await waitForPid();
      assert(childAlive(pid), "hang parser was not alive");
      requestDrain(worker);
      const code = await waitExit(worker, 15_000);
      assert(code === 1, `exit ${String(code)}\n${safeLogs(worker.logs())}`);
      assert(!childAlive(pid), "parser child survived the drain abort");
      const row = await uploadRow(jobId);
      assert(row?.status === "queued" || row?.status === "processing", `status ${row?.status ?? "missing"}`);
      assert(row?.bytes !== null, "reclaimable job lost its bytes");
      await removeQueueJob(docUrl, DOCUMENT_INGESTION_QUEUE_NAME, uploadJobBullId(jobId));
    });

    await check("a killed chat worker is recovered once", async () => {
      resetGraph();
      graphMode = "hang";
      const messageId = `wamid.recovery.${RUN}.killchat`;
      const victim = spawnWorker("chat", SHORT_LOCK);
      await waitForReady(victim);
      const pending = armText();
      await enqueueChat(messageId);
      await pending;
      victim.child.kill("SIGKILL");
      await waitExit(victim, 10_000);
      await leaseGone(chatRedis, "chat", 20_000);
      await backdateInbox(messageId);
      resetGraph();
      graphMode = "ready";
      const replacement = spawnWorker("chat", SHORT_LOCK);
      await waitForReady(replacement);
      const started = Date.now();
      let done = false;
      while (Date.now() - started < 30_000) {
        if ((await inboxStatus(messageId)) === "done" && textOk === 1) {
          done = true;
          break;
        }
        await delay(200);
      }
      assert(done, `status ${String(await inboxStatus(messageId))} text sends ${textOk} graph ${graphTrace.join(" ")}`);
      const assistants = await assistantRows(messageId);
      assert(assistants === 1, `assistant rows ${assistants}`);
      requestDrain(replacement);
      await waitExit(replacement, 20_000);
    });

    await check("a killed document worker ingests the upload once", async () => {
      clearPidFile();
      const victim = spawnWorker("doc", { ...SHORT_LOCK, PARSE_CHILD_SCRIPT: HANG_SCRIPT });
      await waitForReady(victim);
      const jobId = await plantUpload();
      const pid = await waitForPid();
      victim.child.kill("SIGKILL");
      await waitExit(victim, 10_000);
      if (childAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The container or the parent already reaped it.
        }
      }
      await leaseGone(docRedis, "doc", 20_000);
      await withServiceClient((client) =>
        client.query(
          `UPDATE upload_jobs SET claimed_at = now() - interval '3 minutes' WHERE id = $1`,
          [jobId]
        )
      );
      const replacement = spawnWorker("doc", SHORT_LOCK);
      await waitForReady(replacement);
      const started = Date.now();
      let status = "";
      while (Date.now() - started < 40_000) {
        status = (await uploadRow(jobId))?.status ?? "";
        if (status === "completed" || status === "failed") break;
        await delay(250);
      }
      assert(status === "completed", `status ${status}\n${safeLogs(replacement.logs())}`);
      const row = await uploadRow(jobId);
      assert(row?.bytes === null, "completed upload kept its bytes");
      assert((await documentCount(jobId)) === 1, "corpus row was not written once");
      await delay(1_000);
      assert((await documentCount(jobId)) === 1, "recovery inserted a second document");
      requestDrain(replacement);
      await waitExit(replacement, 20_000);
    });
  } finally {
    try {
      await cleanup();
    } catch (err) {
      console.error(chalk.red("  fixture cleanup failed:"), err instanceof Error ? err.message : err);
      process.exitCode = 1;
    }
    await chatRedis.quit().catch(() => chatRedis.disconnect());
    await docRedis.quit().catch(() => docRedis.disconnect());
    await closeWhatsAppIncomingQueue().catch(() => undefined);
    await closeDocumentIngestionQueue().catch(() => undefined);
    await closeRedisClient().catch(() => undefined);
    await closePool().catch(() => undefined);
  }

  clearTimeout(watchdog);
  const failed = checks.filter((item) => !item.ok);
  console.log();
  if (failed.length === 0) {
    console.log(chalk.bold.green(`  ✓ ${checks.length} checks passed.`));
    return;
  }
  console.log(chalk.red.bold(`  ✗ ${failed.length}/${checks.length} checks failed.`));
  for (const item of failed) {
    console.log(chalk.red(`    - ${item.name}: ${item.detail ?? "failed"}`));
  }
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(chalk.red("\n  Recovery checks failed:"), err instanceof Error ? err.message : err);
  void cleanup()
    .catch(() => undefined)
    .finally(() => {
      void closePool().finally(() => process.exit(1));
    });
});
