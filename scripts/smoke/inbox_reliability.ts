/**
 * Live inbox failure-window checks.
 *
 *   npm run test:inbox
 *
 * Requires a migrated database and the runtime / migrator DSNs in .env.local.
 * Graph calls are intercepted locally. Redis is required for the webhook
 * enqueue checks. The Redis-down check stops the compose container and starts
 * it again. The Postgres-down check points the webhook pool at a closed port.
 *
 * Does not run the chat pipeline, so chat_history and alreadyReplied are not
 * on this path.
 */

import { createHmac, randomUUID } from "node:crypto";

import chalk from "chalk";
import dotenv from "dotenv";
import { NextRequest } from "next/server";

import { POST } from "@/app/api/whatsapp/webhook/route";
import { closePool, withServiceClient } from "@/lib/core/db";
import { closeRedisClient } from "@/lib/core/redis";
import { closeDocumentIngestionQueue } from "@/lib/domain/ingestion/worker";
import { sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import {
  claimInboxMessage,
  insertInboxMessage,
  reclaimStaleInbox,
  resetRegisteredFloodAckForTests,
  runInboxJob,
  type InboxJobRef,
} from "@/lib/domain/whatsapp/inbox";
import {
  closeWhatsAppIncomingQueue,
  getWhatsAppIncomingQueue,
  whatsappIncomingJobId,
} from "@/lib/domain/whatsapp/worker";
import { META_SIGNATURE_HEADER } from "@/lib/security/crypto";

dotenv.config({ path: ".env.local" });

if (!process.env.WHATSAPP_ACCESS_TOKEN?.trim()) {
  process.env.WHATSAPP_ACCESS_TOKEN = "inbox-reliability-token";
}
if (!process.env.WHATSAPP_PHONE_NUMBER_ID?.trim()) {
  process.env.WHATSAPP_PHONE_NUMBER_ID = "000000000000000";
}

const RUN = randomUUID().slice(0, 8);
const SENDER = `+1555000${RUN.slice(0, 4)}`;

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

async function inboxStatus(messageId: string): Promise<{
  status: string;
  payload: { stub?: boolean; messageBody?: string };
  count: number;
} | null> {
  return withServiceClient(async (client) => {
    const result = await client.query<{
      status: string;
      payload: { stub?: boolean; messageBody?: string };
    }>(`SELECT status, payload FROM whatsapp_inbox WHERE message_id = $1`, [messageId]);
    const row = result.rows[0];
    if (!row) return null;
    return { status: row.status, payload: row.payload, count: result.rowCount ?? 0 };
  });
}

function webhookBody(messageId: string, text: string, sender = SENDER): string {
  return JSON.stringify({
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  from: sender,
                  id: messageId,
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

function signedRequest(rawBody: string): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secret = process.env.WHATSAPP_APP_SECRET?.trim();
  if (secret) {
    const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
    headers[META_SIGNATURE_HEADER] = `sha256=${digest}`;
  }
  return new NextRequest("http://localhost/api/whatsapp/webhook", {
    method: "POST",
    body: rawBody,
    headers,
  });
}

async function postWebhook(messageId: string, text: string, sender = SENDER): Promise<number> {
  const response = await POST(signedRequest(webhookBody(messageId, text, sender)));
  return response.status;
}

function graphUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

async function registeredCapAck(): Promise<void> {
  console.log(chalk.bold("\n  Registered sender over the high cap\n"));
  const sender = `+1555120${RUN}`;
  const originalFetch = globalThis.fetch;
  const graph = { calls: 0, bodies: [] as string[] };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = graphUrl(input);
    if (url.includes("graph.facebook.com") || url.includes("/messages")) {
      graph.calls += 1;
      graph.bodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ messages: [{ id: "wamid.OUT" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    await check("a registered sender above 120 gets exactly one acknowledgment", async () => {
      resetRegisteredFloodAckForTests();
      await withServiceClient(async (client) => {
        await client.query(
          `INSERT INTO users (phone_number, display_name, permission_level)
           VALUES ($1, 'inbox cap', 3)`,
          [sender]
        );
        await client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           SELECT 'wamid.inbox.${RUN}.cap.' || i, $1, 'chat', '{"messageBody":"cap"}'::jsonb
             FROM generate_series(1, 120) AS i`,
          [sender]
        );
      });
      const first = await postWebhook(`wamid.inbox.${RUN}.cap.over.1`, "still here", sender);
      for (let attempt = 0; attempt < 50 && graph.calls < 1; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const second = await postWebhook(`wamid.inbox.${RUN}.cap.over.2`, "and again", sender);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert(first === 200 && second === 200, `statuses ${first} ${second}`);
      assert(graph.calls === 1, `Graph calls: ${graph.calls}`);
      const sent = graph.bodies.join("\n");
      assert(sent.includes("יש עומס כבד כרגע"), "ack did not mention the heavy load");
      assert(sent.includes("נסו שוב בקרוב"), "ack did not ask for a short retry");
      assert(
        sent.includes("אם ההודעה דחופה נסו שוב בעוד כמה דקות"),
        "ack did not tell an urgent sender to try again in a few minutes"
      );
      assert(!sent.includes("התקבלה"), "ack claimed the message was received");
      const extra = await withServiceClient(async (client) => {
        const result = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
             FROM whatsapp_inbox
            WHERE sender_id = $1
              AND message_id LIKE $2`,
          [sender, `wamid.inbox.${RUN}.cap.over.%`]
        );
        return Number(result.rows[0]?.count ?? 0);
      });
      assert(extra === 0, `stored ${extra} rows past the cap`);
    });
  } finally {
    globalThis.fetch = originalFetch;
    await withServiceClient(async (client) => {
      await client.query(`DELETE FROM whatsapp_inbox WHERE sender_id = $1`, [sender]);
      await client.query(`DELETE FROM users WHERE phone_number = $1`, [sender]);
    }).catch(() => undefined);
  }
}

async function duplicateDelivery(): Promise<void> {
  console.log(chalk.bold("\n  Duplicate delivery\n"));
  const messageId = `wamid.inbox.${RUN}.dup`;

  await check("two inserts leave one inbox row", async () => {
    const first = await insertInboxMessage({
      messageId,
      senderId: SENDER,
      kind: "chat",
      payload: { messageBody: "once" },
    });
    const second = await insertInboxMessage({
      messageId,
      senderId: SENDER,
      kind: "chat",
      payload: { messageBody: "twice" },
    });
    assert(first === "inserted", `first was ${first}`);
    assert(second === "duplicate", `second was ${second}`);
    const row = await inboxStatus(messageId);
    assert(row?.count === 1, `count ${row?.count}`);
    assert(row?.payload.messageBody === "once", "duplicate insert overwrote the body");
  });

  await check("two webhook deliveries ACK and leave one row", async () => {
    const id = `wamid.inbox.${RUN}.httpdup`;
    const first = await postWebhook(id, "hello");
    const second = await postWebhook(id, "hello again");
    assert(first === 200, `first status ${first}`);
    assert(second === 200, `second status ${second}`);
    const row = await inboxStatus(id);
    assert(row?.status === "received", `status ${row?.status}`);
    assert(row?.payload.messageBody === "hello", "second delivery replaced the body");
  });
}

async function crashBeforeEnqueue(): Promise<void> {
  console.log(chalk.bold("\n  Crash after insert, before enqueue\n"));
  const messageId = `wamid.inbox.${RUN}.crash`;
  const ref: InboxJobRef = { messageId, senderId: SENDER, kind: "chat" };

  await check("a received row older than 10s is returned for re-enqueue", async () => {
    await insertInboxMessage({
      messageId,
      senderId: SENDER,
      kind: "chat",
      payload: { messageBody: "held" },
    });
    await withServiceClient((client) =>
      client.query(
        `UPDATE whatsapp_inbox SET created_at = now() - interval '30 seconds' WHERE message_id = $1`,
        [messageId]
      )
    );
    const rows = await reclaimStaleInbox();
    assert(
      rows.some((row) => row.messageId === messageId),
      "sweeper did not see the un-enqueued row"
    );
    const row = await inboxStatus(messageId);
    assert(row?.status === "received", `status became ${row?.status}`);
    assert(row?.payload.messageBody === "held", "body was scrubbed before a worker ran");
  });

  await check("re-enqueue uses the same job id and does not carry the body", async () => {
    const { enqueueWhatsAppInboxJob } = await import("@/lib/domain/whatsapp/worker");
    const first = await enqueueWhatsAppInboxJob(ref);
    const second = await enqueueWhatsAppInboxJob(ref);
    assert(first === second, `job ids differ: ${first} vs ${second}`);
    const job = await getWhatsAppIncomingQueue().getJob(whatsappIncomingJobId(messageId));
    assert(job, "job was not stored");
    assert(job.data.kind === "chat", "job kind was not chat");
    assert(job.data.senderId === SENDER, "job sender did not match");
    assert(!("messageBody" in job.data), "job data contains the message body");
  });
}

async function killedWorker(): Promise<void> {
  console.log(chalk.bold("\n  Worker killed mid-job\n"));
  const messageId = `wamid.inbox.${RUN}.killed`;
  const ref: InboxJobRef = { messageId, senderId: SENDER, kind: "chat" };
  const originalFetch = globalThis.fetch;
  const graph = { calls: 0 };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("graph.facebook.com") || url.includes("/messages")) {
      graph.calls += 1;
      return new Response(JSON.stringify({ messages: [{ id: "wamid.OUT" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    await check("lease expiry, sweeper, second pass: one done row and one Graph send", async () => {
      await insertInboxMessage({
        messageId,
        senderId: SENDER,
        kind: "chat",
        payload: { messageBody: "in progress" },
      });
      const claimed = await claimInboxMessage(ref);
      assert(claimed, "first pass did not claim the row");
      const callsBeforeKill = graph.calls;
      assert(callsBeforeKill === 0, "Graph was called before the kill");

      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET claimed_at = now() - interval '3 minutes'
            WHERE message_id = $1`,
          [messageId]
        )
      );

      const reclaimed = await reclaimStaleInbox();
      assert(
        reclaimed.some((row) => row.messageId === messageId),
        "stale processing row was not reclaimed"
      );

      await runInboxJob(ref, 2, 5, async () => {
        await sendWhatsAppTextMessage({ to: SENDER, body: "fixture reply" });
      });

      assert(graph.calls === 1, `Graph calls: ${graph.calls}`);
      const row = await inboxStatus(messageId);
      assert(row?.status === "done", `status ${row?.status}`);
      assert(row?.payload.stub === true, `payload ${JSON.stringify(row?.payload)}`);
      assert(row?.payload.messageBody === undefined, "message text survived completion");

      await runInboxJob(ref, 3, 5, async () => {
        graph.calls += 10;
      });
      assert(graph.calls === 1, `a terminal row ran the handler again (${graph.calls})`);

      const history = await withServiceClient((client) =>
        client.query(`SELECT 1 FROM chat_history WHERE message_id = $1 OR sender_id = $2`, [
          messageId,
          SENDER,
        ])
      );
      assert((history.rowCount ?? 0) === 0, "recovery wrote chat_history");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function redisDown(): Promise<void> {
  console.log(chalk.bold("\n  Redis down at enqueue\n"));
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);

  await check("webhook ACKs 200 when enqueue cannot reach Redis", async () => {
    await exec("docker", ["stop", "scholaragent-redis"]);
    let status = 0;
    let failure: unknown;
    try {
      const messageId = `wamid.inbox.${RUN}.noredis`;
      status = await postWebhook(messageId, "held while redis is down");
      const row = await inboxStatus(messageId);
      assert(row?.status === "received", `status ${row?.status}`);
      assert(row?.payload.messageBody === "held while redis is down", "body was not stored");
    } catch (err) {
      failure = err;
    } finally {
      await exec("docker", ["start", "scholaragent-redis"]);
    }
    if (failure) throw failure;
    assert(status === 200, `status ${status}`);
  });
}

async function postgresDown(): Promise<void> {
  console.log(chalk.bold("\n  Postgres down in the webhook\n"));

  await check("webhook returns 503 when the inbox insert cannot reach Postgres", async () => {
    const savedUrl = process.env.DATABASE_URL;
    const savedRuntime = process.env.RUNTIME_DATABASE_URL;
    // A closed port, not a stopped server: CI's Postgres is a service container
    // without the compose name, and stopping it would take the rest of the job
    // down. The webhook pool is the thing under test.
    const unreachable = "postgresql://scholaragent_runtime:runtime@127.0.0.1:1/scholaragent";
    process.env.DATABASE_URL = unreachable;
    process.env.RUNTIME_DATABASE_URL = unreachable;
    await closePool();
    try {
      const status = await postWebhook(`wamid.inbox.${RUN}.nopg`, "should not be stored");
      assert(status === 503, `status ${status}`);
    } finally {
      if (savedUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedUrl;
      if (savedRuntime === undefined) delete process.env.RUNTIME_DATABASE_URL;
      else process.env.RUNTIME_DATABASE_URL = savedRuntime;
      await closePool();
    }
  });
}

async function cleanup(): Promise<void> {
  await withServiceClient((client) =>
    client.query(`DELETE FROM whatsapp_inbox WHERE message_id LIKE $1 OR sender_id = $2`, [
      `wamid.inbox.${RUN}.%`,
      SENDER,
    ])
  );
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  WhatsApp inbox reliability\n"));
  console.log(chalk.dim(`  run ${RUN} sender ${SENDER}\n`));

  try {
    await duplicateDelivery();
    await crashBeforeEnqueue();
    await killedWorker();
    await registeredCapAck();
    await redisDown();
    await postgresDown();
  } finally {
    try {
      await cleanup();
    } catch (err) {
      console.error(chalk.red("  fixture cleanup failed:"), err);
      process.exitCode = 1;
    }
    await closeWhatsAppIncomingQueue().catch(() => undefined);
    await closeDocumentIngestionQueue().catch(() => undefined);
    await closeRedisClient().catch(() => undefined);
    await closePool().catch(() => undefined);
  }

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
  console.error(chalk.red("\n  Inbox reliability failed:"), err);
  process.exit(1);
});
