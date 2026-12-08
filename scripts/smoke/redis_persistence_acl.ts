/**
 * Live Redis persistence + ACL suite.
 *
 *   npm run test:redis
 *
 * Needs compose Redis with docker/redis.conf + docker/redis-entrypoint.sh
 * (AOF everysec, named volume, ACL). Docker commands are limited to
 * scholaragent-redis. Stop `npm run worker:chat` and `npm run worker:doc`
 * first — consume checks start their own Workers on the real queue names
 * (ACL is prefix-scoped to those names).
 *
 * Command lists below are the empirically confirmed grants (BullMQ 5.78
 * Queue.add / Worker + ioredis 5.11). Keep them in lockstep with the comment
 * in docker/redis-entrypoint.sh.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { Queue, Worker } from "bullmq";
import chalk from "chalk";
import dotenv from "dotenv";
import Redis, { type RedisOptions } from "ioredis";

import { assertRedisUrlPasswordEncoding, RedisUrlError } from "@/lib/core/redis";
import { MEMORY_SUMMARIZATION_QUEUE_NAME } from "@/lib/domain/chat/session/memoryWorker";
import {
  DOCUMENT_INGESTION_QUEUE_NAME,
  WHATSAPP_INCOMING_QUEUE_NAME,
} from "@/lib/domain/whatsapp/types";

dotenv.config({ path: ".env.local" });

const CONTAINER = "scholaragent-redis";
const AOF_FLUSH_MS = 2_500;
const DELAY_MS = 24 * 60 * 60 * 1000;

/** sa_web grants. Empirically sufficient for Queue.add + SET NX/DEL. */
const SA_WEB_COMMANDS = [
  "ping",
  "echo",
  "hello",
  "select",
  "quit",
  "client|setname",
  "client|setinfo",
  "eval",
  "evalsha",
  "script|load",
  "script|exists",
  "get",
  "set",
  "del",
  "expire",
  "pexpire",
  "pttl",
  "exists",
  "incr",
  "type",
  "hset",
  "hget",
  "hmget",
  "hgetall",
  "hincrby",
  "hexists",
  "hdel",
  "hlen",
  "hmset",
  "lpush",
  "rpush",
  "llen",
  "lindex",
  "lrange",
  "smembers",
  "zadd",
  "zcard",
  "zrange",
  "zscore",
  "zrem",
  "zrevrangebyscore",
  "xadd",
  "xtrim",
  "info",
] as const;

/** Extra consume grants shared by sa_chat_worker and sa_doc_worker. */
const SA_WORKER_EXTRA = [
  "rename",
  "lpop",
  "rpop",
  "lrem",
  "lset",
  "ltrim",
  "lpos",
  "rpoplpush",
  "sadd",
  "srem",
  "scard",
  "sismember",
  "smembers",
  "zcount",
  "zrangebyscore",
  "zremrangebyrank",
  "zremrangebyscore",
  "zrevrange",
  "zrevrangebyscore",
  "zpopmin",
  "bzpopmin",
] as const;

const FORBIDDEN_COMMANDS = [
  "flushall",
  "keys",
  "config",
  "debug",
  "script|flush",
  "client|kill",
] as const;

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

function configPair(result: unknown, name: string): string {
  assert(
    Array.isArray(result) && result.length >= 2 && typeof result[1] === "string",
    `${name} CONFIG GET returned ${String(result)}`
  );
  return result[1];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function authOptions(username: string, password: string): RedisOptions {
  const { host, port } = redisEndpoint();
  return {
    host,
    port,
    username,
    password,
    connectTimeout: 5_000,
    enableReadyCheck: true,
    retryStrategy: () => null,
  };
}

function bullConnection(username: string, password: string): RedisOptions {
  return { ...authOptions(username, password), maxRetriesPerRequest: null };
}

function noperm(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isNoperm(err: unknown): boolean {
  return /NOPERM/i.test(noperm(err));
}

async function expectNoperm(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (isNoperm(err)) return;
    throw new Error(`${label}: expected NOPERM, got ${noperm(err)}`);
  }
  throw new Error(`${label}: expected NOPERM, but the command succeeded`);
}

function docker(args: string[]): string {
  const joined = args.join(" ");
  const compose = args[0] === "compose";
  const removesRedisOnly =
    compose &&
    args[1] === "rm" &&
    args.includes("redis") &&
    !args.includes("-v") &&
    !args.includes("--volumes");
  const startsRedisOnly = compose && args[1] === "up" && args[args.length - 1] === "redis";
  const touchesNamedRedis =
    (args[0] === "kill" || args[0] === "start" || args[0] === "inspect") &&
    args.includes(CONTAINER);
  if (
    /\bdown\b/.test(joined) ||
    joined.includes("postgres") ||
    joined.includes("scholaragent-pg") ||
    (compose && !removesRedisOnly && !startsRedisOnly) ||
    (!compose && !touchesNamedRedis)
  ) {
    throw new Error(
      `test:redis refused to run "docker ${joined}". It may only inspect, kill, start, remove, or recreate ${CONTAINER}.`
    );
  }
  const result = spawnSync("docker", args, { encoding: "utf8", cwd: process.cwd() });
  if (result.status !== 0) {
    throw new Error(
      `docker ${args.join(" ")} failed (exit ${result.status}): ${(result.stderr || result.stdout || "").trim()}`
    );
  }
  return result.stdout;
}

function aclCommandBlob(aclList: string[], username: string): string {
  const line = aclList.find((entry) => entry.startsWith(`user ${username} `));
  assert(line, `ACL LIST has no ${username}`);
  return line;
}

function assertCommandsPresent(blob: string, commands: readonly string[], username: string): void {
  const missing = commands.filter((cmd) => !blob.includes(`+${cmd}`));
  assert(missing.length === 0, `${username} missing +commands: ${missing.join(", ")}`);
}

function assertCommandsAbsent(blob: string, commands: readonly string[], username: string): void {
  const present = commands.filter((cmd) => blob.includes(`+${cmd}`));
  assert(present.length === 0, `${username} unexpectedly has +commands: ${present.join(", ")}`);
}

async function waitForRedis(password: string, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  let last = "not attempted";
  while (Date.now() - started < timeoutMs) {
    const client = new Redis({
      ...authOptions("sa_admin", password),
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    try {
      await client.connect();
      const pong = await client.ping();
      await client.quit();
      if (pong === "PONG") return;
      last = `ping=${pong}`;
    } catch (err) {
      last = noperm(err);
      client.disconnect();
    }
    await sleep(400);
  }
  throw new Error(`Redis did not become reachable as sa_admin within ${timeoutMs}ms (${last})`);
}

async function enqueueDelayedProbe(
  connection: RedisOptions,
  queueName: string,
  jobId: string
): Promise<Queue> {
  const queue = new Queue(queueName, { connection });
  await queue.add("acl-probe", { probe: true, jobId }, { jobId, delay: DELAY_MS });
  return queue;
}

async function assertJobSurvived(
  connection: RedisOptions,
  queueName: string,
  jobId: string
): Promise<void> {
  const queue = new Queue(queueName, { connection });
  try {
    const job = await queue.getJob(jobId);
    assert(job, `job ${jobId} missing from ${queueName} after Redis came back`);
    const state = await job.getState();
    assert(
      state === "delayed" || state === "waiting",
      `job ${jobId} survived but in state ${state}`
    );
    await job.remove();
  } finally {
    await queue.close();
  }
}

async function consumeOne(
  connection: RedisOptions,
  queueName: string
): Promise<void> {
  const jobId = `aclprobe_${randomUUID()}`;
  const queue = new Queue(queueName, {
    connection,
    defaultJobOptions: { removeOnComplete: true, removeOnFail: { count: 20 } },
  });
  const worker = new Worker(queueName, async () => undefined, {
    connection,
    concurrency: 1,
  });
  try {
    await worker.waitUntilReady();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`worker timeout on ${queueName}`)), 8_000);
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
      worker.on("error", (err) => {
        if (isNoperm(err)) {
          clearTimeout(timer);
          reject(err);
        }
      });
      void queue.add("acl-probe", { probe: true }, { jobId }).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  } finally {
    await worker.close();
    await queue.close();
  }
}

function sameDirectory(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

/** Refuse to run unless REDIS_URL is the loopback port of this repo's compose Redis. */
function assertComposeRedisTarget(): void {
  let labelsRaw = "";
  let portsRaw = "";
  try {
    labelsRaw = docker(["inspect", CONTAINER, "--format", "{{json .Config.Labels}}"]);
    portsRaw = docker(["inspect", CONTAINER, "--format", "{{json .NetworkSettings.Ports}}"]);
  } catch (err) {
    throw new Error(
      `test:redis only operates on the compose container ${CONTAINER}. It is not available, so this script stops before touching Docker. ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  const labels = JSON.parse(labelsRaw) as Record<string, string>;
  const ports = JSON.parse(portsRaw) as Record<string, { HostIp: string; HostPort: string }[] | null>;
  const service = labels["com.docker.compose.service"];
  const workingDir = labels["com.docker.compose.project.working_dir"] ?? "";
  if (service !== "redis" || !sameDirectory(workingDir, process.cwd())) {
    throw new Error(
      `test:redis refused to continue: ${CONTAINER} is compose service "${service || "unknown"}" from "${workingDir || "unknown"}", not redis in ${process.cwd()}.`
    );
  }
  const { host, port } = redisEndpoint();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const published = Object.values(ports).flatMap((bindings) => bindings ?? []);
  const matches = published.some(
    (binding) =>
      binding.HostPort === String(port) &&
      (binding.HostIp === "127.0.0.1" || binding.HostIp === "::1" || binding.HostIp === "0.0.0.0" || binding.HostIp === "")
  );
  if (!loopback || !matches) {
    const where = published.map((binding) => `${binding.HostIp}:${binding.HostPort}`).join(", ") || "nothing";
    throw new Error(
      `test:redis refused to continue: REDIS_URL points at ${host}:${port}, not ${CONTAINER} (${where}). This script will not stop another Redis.`
    );
  }
}

async function main(): Promise<void> {
  assertComposeRedisTarget();
  const adminPassword = requiredEnv("REDIS_ADMIN_PASSWORD");
  const webPassword = requiredEnv("REDIS_WEB_PASSWORD");
  const chatPassword = requiredEnv("REDIS_CHAT_WORKER_PASSWORD");
  const docPassword = requiredEnv("REDIS_DOC_WORKER_PASSWORD");

  const webBull = bullConnection("sa_web", webPassword);
  const chatBull = bullConnection("sa_chat_worker", chatPassword);
  const docBull = bullConnection("sa_doc_worker", docPassword);

  await waitForRedis(adminPassword);

  console.log(chalk.bold("\nRedis URL encoding"));
  await check("unencoded @ in password is rejected", async () => {
    try {
      assertRedisUrlPasswordEncoding("redis://sa_web:p@ss@127.0.0.1:6379");
    } catch (err) {
      assert(err instanceof RedisUrlError, `expected RedisUrlError, got ${noperm(err)}`);
      return;
    }
    throw new Error("expected RedisUrlError");
  });
  await check("encoded password and URL without userinfo parse", async () => {
    assertRedisUrlPasswordEncoding("redis://sa_web:p%40ss@127.0.0.1:6379");
    assertRedisUrlPasswordEncoding("redis://127.0.0.1:6379");
  });

  console.log(chalk.bold("\nPersistence config"));
  const admin = new Redis({ ...authOptions("sa_admin", adminPassword), maxRetriesPerRequest: 1 });
  const web = new Redis({ ...authOptions("sa_web", webPassword), maxRetriesPerRequest: 1 });
  const chat = new Redis({
    ...authOptions("sa_chat_worker", chatPassword),
    maxRetriesPerRequest: 1,
  });
  const doc = new Redis({
    ...authOptions("sa_doc_worker", docPassword),
    maxRetriesPerRequest: 1,
  });

  try {
    await check("AOF everysec + noeviction", async () => {
      const appendonly = await admin.config("GET", "appendonly");
      const appendfsync = await admin.config("GET", "appendfsync");
      const policy = await admin.config("GET", "maxmemory-policy");
      assert(configPair(appendonly, "appendonly") === "yes", `appendonly=${String(appendonly)}`);
      assert(
        configPair(appendfsync, "appendfsync") === "everysec",
        `appendfsync=${String(appendfsync)}`
      );
      assert(
        configPair(policy, "maxmemory-policy") === "noeviction",
        `maxmemory-policy=${String(policy)}`
      );
    });

    await check("ACL command lists match the entrypoint snapshot", async () => {
      const list = (await admin.acl("LIST")) as string[];
      const webBlob = aclCommandBlob(list, "sa_web");
      const chatBlob = aclCommandBlob(list, "sa_chat_worker");
      const docBlob = aclCommandBlob(list, "sa_doc_worker");
      const defaultBlob = aclCommandBlob(list, "default");
      assert(
        !list.some((entry) => entry.startsWith("user sa_worker ")),
        "sa_worker must be removed; chat and document are separate users"
      );
      assert(
        defaultBlob.includes(" on ") && !defaultBlob.includes("nopass"),
        `default must be password-protected for AOF replay, not nopass/off: ${defaultBlob}`
      );
      assertCommandsPresent(webBlob, SA_WEB_COMMANDS, "sa_web");
      assertCommandsAbsent(webBlob, FORBIDDEN_COMMANDS, "sa_web");
      assertCommandsAbsent(webBlob, ["bzpopmin", "rename"], "sa_web");
      for (const [username, blob] of [
        ["sa_chat_worker", chatBlob],
        ["sa_doc_worker", docBlob],
      ] as const) {
        assertCommandsPresent(blob, SA_WEB_COMMANDS, username);
        assertCommandsPresent(blob, SA_WORKER_EXTRA, username);
        assertCommandsAbsent(blob, FORBIDDEN_COMMANDS, username);
      }
      assert(webBlob.includes("~wa:idempotency:*"), "sa_web missing idempotency key pattern");
      assert(webBlob.includes("~bull:whatsapp-incoming:*"), "sa_web missing chat queue pattern");
      assert(
        !webBlob.includes("memory-summarization"),
        "sa_web must not have memory-summarization keys"
      );
      assert(!webBlob.includes("admin:"), "sa_web must not have admin: keys");
      assert(chatBlob.includes("~bull:whatsapp-incoming:*"), "chat user missing chat queue");
      assert(chatBlob.includes("~bull:memory-summarization:*"), "chat user missing memory queue");
      assert(chatBlob.includes("~bull:document-ingestion:*"), "chat user missing document queue");
      assert(chatBlob.includes("~admin:l0session:*"), "chat user missing admin session keys");
      assert(chatBlob.includes("~admin:analytics:*"), "chat user missing analytics keys");
      assert(chatBlob.includes("~sa:worker:lease:chat"), "chat user missing its lease key");
      assert(!chatBlob.includes("~sa:worker:lease:doc"), "chat user must not hold the doc lease key");
      assert(docBlob.includes("~bull:document-ingestion:*"), "doc user missing document queue");
      assert(docBlob.includes("~sa:worker:lease:doc"), "doc user missing its lease key");
      assert(!docBlob.includes("whatsapp-incoming"), "doc user must not see the chat queue");
      assert(!docBlob.includes("memory-summarization"), "doc user must not see the memory queue");
      assert(!docBlob.includes("admin:"), "doc user must not see admin keys");
      assert(!docBlob.includes("sa:worker:lease:chat"), "doc user must not hold the chat lease");
    });

    console.log(chalk.bold("\nAuthentication"));
    await check("unauthenticated connection is rejected", async () => {
      const { host, port } = redisEndpoint();
      const errors: string[] = [];
      const anon = new Redis({
        host,
        port,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: 3_000,
        retryStrategy: () => null,
        enableOfflineQueue: false,
      });
      anon.on("error", (err) => errors.push(noperm(err)));
      try {
        await anon.connect();
        await anon.ping();
        errors.push("unauthenticated ping succeeded");
      } catch (err) {
        errors.push(noperm(err));
      } finally {
        anon.disconnect();
      }
      assert(
        errors.some((msg) =>
          /NOAUTH|WRONGPASS|invalid username-password|NOPERM|Authentication required/i.test(msg)
        ),
        `unexpected unauthenticated errors: ${errors.join(" | ")}`
      );
    });

    await check("default user with a wrong password is rejected", async () => {
      const errors: string[] = [];
      const def = new Redis({
        ...authOptions("default", "not-the-password"),
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });
      def.on("error", (err) => errors.push(noperm(err)));
      try {
        await def.connect();
        await def.ping();
        errors.push("default user ping succeeded");
      } catch (err) {
        errors.push(noperm(err));
      } finally {
        def.disconnect();
      }
      assert(
        errors.some((msg) =>
          /WRONGPASS|invalid username-password|NOPERM|NOAUTH|user is disabled/i.test(msg)
        ),
        `unexpected default-user errors: ${errors.join(" | ")}`
      );
    });

    console.log(chalk.bold("\nACL allow / deny"));
    await check("sa_web SET NX / DEL on wa:idempotency:*", async () => {
      const key = `wa:idempotency:aclprobe_${randomUUID()}`;
      const set = await web.set(key, "1", "EX", 30, "NX");
      assert(set === "OK", `SET NX returned ${set}`);
      await web.del(key);
    });

    await check("sa_web Queue.add on chat and document queues", async () => {
      for (const name of [WHATSAPP_INCOMING_QUEUE_NAME, DOCUMENT_INGESTION_QUEUE_NAME]) {
        const queue = new Queue(name, { connection: webBull });
        try {
          const job = await queue.add(
            "acl-probe",
            { probe: true },
            { jobId: `aclprobe_${randomUUID()}`, delay: DELAY_MS }
          );
          assert(job.id, `no job id on ${name}`);
          await job.remove();
        } finally {
          await queue.close();
        }
      }
    });

    await check("sa_web is denied FLUSHALL / KEYS / CONFIG / CLIENT KILL / SCRIPT FLUSH", async () => {
      await expectNoperm(() => web.flushall(), "FLUSHALL");
      await expectNoperm(() => web.keys("*"), "KEYS");
      await expectNoperm(() => web.config("GET", "dir"), "CONFIG GET");
      await expectNoperm(() => web.client("KILL", "TYPE", "normal"), "CLIENT KILL");
      await expectNoperm(() => web.script("FLUSH"), "SCRIPT FLUSH");
    });

    await check("sa_web is denied DEBUG", async () => {
      try {
        await web.debug("HELP");
        throw new Error("DEBUG succeeded");
      } catch (err) {
        const msg = noperm(err);
        assert(
          isNoperm(err) || /DEBUG command not allowed/i.test(msg),
          `expected NOPERM or DEBUG disabled, got ${msg}`
        );
      }
    });

    await check("sa_web cannot touch admin:* or bull:memory-summarization:*", async () => {
      await expectNoperm(() => web.get("admin:l0session:aclprobe"), "GET admin:l0session");
      await expectNoperm(() => web.get("admin:analytics:aclprobe"), "GET admin:analytics");
      await expectNoperm(
        () => web.get("bull:memory-summarization:id"),
        "GET bull:memory-summarization:id"
      );
      const mem = new Queue(MEMORY_SUMMARIZATION_QUEUE_NAME, { connection: webBull });
      try {
        await expectNoperm(
          () => mem.add("acl-probe", { probe: true }, { jobId: `aclprobe_${randomUUID()}` }),
          "Queue.add memory-summarization"
        );
      } finally {
        await mem.close();
      }
    });

    await check("sa_chat_worker is denied FLUSHALL / KEYS / CONFIG and wa:idempotency:*", async () => {
      await expectNoperm(() => chat.flushall(), "chat FLUSHALL");
      await expectNoperm(() => chat.keys("*"), "chat KEYS");
      await expectNoperm(() => chat.config("GET", "dir"), "chat CONFIG GET");
      await expectNoperm(() => chat.get("wa:idempotency:aclprobe"), "chat GET idempotency");
    });

    await check("sa_chat_worker can SET/GET admin session keys", async () => {
      const key = `admin:l0session:aclprobe_${randomUUID()}`;
      await chat.set(key, "1", "EX", 30);
      const value = await chat.get(key);
      assert(value === "1", `GET returned ${value}`);
      await chat.del(key);
    });

    await check("sa_chat_worker consumes chat and memory and can enqueue a document job", async () => {
      await consumeOne(chatBull, WHATSAPP_INCOMING_QUEUE_NAME);
      await consumeOne(chatBull, MEMORY_SUMMARIZATION_QUEUE_NAME);
      const queue = new Queue(DOCUMENT_INGESTION_QUEUE_NAME, { connection: chatBull });
      try {
        const job = await queue.add(
          "acl-probe",
          { probe: true },
          { jobId: `aclprobe_${randomUUID()}`, delay: DELAY_MS }
        );
        assert(job.id, "no job id on document enqueue");
        await job.remove();
      } finally {
        await queue.close();
      }
    });

    await check("lease keys are writable only by the matching role", async () => {
      await chat.set("sa:worker:lease:chat", "probe", "PX", 5_000);
      await chat.del("sa:worker:lease:chat");
      await expectNoperm(
        () => chat.set("sa:worker:lease:doc", "probe", "PX", 5_000),
        "chat SET doc lease"
      );
      await doc.set("sa:worker:lease:doc", "probe", "PX", 5_000);
      await doc.del("sa:worker:lease:doc");
      await expectNoperm(
        () => doc.set("sa:worker:lease:chat", "probe", "PX", 5_000),
        "doc SET chat lease"
      );
    });

    await check("sa_doc_worker consumes only the document queue", async () => {
      await consumeOne(docBull, DOCUMENT_INGESTION_QUEUE_NAME);
      await expectNoperm(() => doc.flushall(), "doc FLUSHALL");
      await expectNoperm(() => doc.keys("*"), "doc KEYS");
      await expectNoperm(() => doc.config("GET", "dir"), "doc CONFIG GET");
      await expectNoperm(() => doc.get("wa:idempotency:aclprobe"), "doc GET idempotency");
      await expectNoperm(() => doc.get("admin:l0session:aclprobe"), "doc GET admin");
      await expectNoperm(() => doc.get("bull:whatsapp-incoming:id"), "doc GET chat meta");
      const chatQueue = new Queue(WHATSAPP_INCOMING_QUEUE_NAME, { connection: docBull });
      try {
        await expectNoperm(
          () => chatQueue.add("acl-probe", { probe: true }, { jobId: `aclprobe_${randomUUID()}` }),
          "doc Queue.add chat"
        );
      } finally {
        await chatQueue.close();
      }
    });
  } finally {
    await admin.quit().catch(() => admin.disconnect());
    await web.quit().catch(() => web.disconnect());
    await chat.quit().catch(() => chat.disconnect());
    await doc.quit().catch(() => doc.disconnect());
  }

  console.log(chalk.bold("\nRestart survival"));
  const crashJobId = `aclprobe_crash_${randomUUID()}`;
  await check("job survives docker kill (hard crash after AOF everysec)", async () => {
    const queue = await enqueueDelayedProbe(webBull, WHATSAPP_INCOMING_QUEUE_NAME, crashJobId);
    const existing = await queue.getJob(crashJobId);
    assert(existing, "delayed job was not visible before docker kill");
    await queue.close();
    await sleep(AOF_FLUSH_MS);
    docker(["kill", CONTAINER]);
    docker(["start", CONTAINER]);
    await waitForRedis(adminPassword);
    await assertJobSurvived(webBull, WHATSAPP_INCOMING_QUEUE_NAME, crashJobId);
  });

  const recreateJobId = `aclprobe_vol_${randomUUID()}`;
  await check("job survives removing and recreating only the redis container", async () => {
    const queue = await enqueueDelayedProbe(webBull, WHATSAPP_INCOMING_QUEUE_NAME, recreateJobId);
    await queue.close();
    await sleep(AOF_FLUSH_MS);
    docker(["compose", "rm", "-sf", "redis"]);
    docker(["compose", "up", "-d", "redis"]);
    await waitForRedis(adminPassword);
    await assertJobSurvived(webBull, WHATSAPP_INCOMING_QUEUE_NAME, recreateJobId);
  });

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
