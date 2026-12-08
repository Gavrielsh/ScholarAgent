/**
 * Live outbox checks. Postgres only. The send callback stands in for Graph,
 * so a crash window can be counted without a network call.
 *
 *   npm run test:outbox
 *
 * Requires a database that has migrations 001–007 applied.
 */

import { randomUUID } from "node:crypto";

import chalk from "chalk";
import dotenv from "dotenv";

import { closePool, query, withSenderTransaction, withServiceClient } from "@/lib/core/db";
import { FALLBACK_ERROR_MESSAGE, WHATSAPP_TEXT_CHAR_LIMIT } from "@/lib/domain/whatsapp/client";
import { interactiveMenuBody, parseInteractiveMenu } from "@/lib/domain/whatsapp/interactiveMenus";
import { sweepOutbound } from "@/lib/domain/whatsapp/sweep";
import {
  STUCK_NOTICE_TEXT,
  claimStuckNotices,
  deliverOutbound,
  reclaimStaleOutbox,
  stageStuckNotice,
} from "@/lib/domain/whatsapp/outbox";

dotenv.config({ path: ".env.local" });

const RUN = randomUUID().slice(0, 8);
const SENDER = `155${RUN.replace(/\D/g, "").padEnd(8, "0").slice(0, 8)}4`;
const PREFIX = `outbox${RUN}`;

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
let fetchCalls = 0;

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`  ${chalk.green("✓")} ${name}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    checks.push({ name, ok: false, detail });
    console.log(`  ${chalk.red("✗")} ${name}${chalk.dim(` — ${detail}`)}`);
  }
}

function pgCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function expectDenied(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (pgCode(err) === "42501") return;
    throw new Error(`expected SQLSTATE 42501, got ${pgCode(err) ?? String(err)}`);
  }
  throw new Error("expected permission denial, but the statement succeeded");
}

async function expectThrow(fn: () => Promise<unknown>, needle: string): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    assert(message.includes(needle), `expected failure containing ${needle}`);
    return;
  }
  throw new Error(`expected failure containing ${needle}`);
}

function fourChunkBody(): string {
  return "a".repeat(WHATSAPP_TEXT_CHAR_LIMIT * 3 + 5);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function chunkStates(baseKey: string): Promise<{ sequence: number; status: string; body: string | null }[]> {
  return withServiceClient(async (client) => {
    const result = await client.query<{ sequence: number; status: string; body: string | null }>(
      `SELECT sequence, status, body
         FROM whatsapp_outbox
        WHERE base_key = $1
        ORDER BY sequence`,
      [baseKey]
    );
    return result.rows.map((row) => ({ ...row, sequence: Number(row.sequence) }));
  });
}

async function cleanup(): Promise<void> {
  await withServiceClient(async (client) => {
    await client.query(
      `DELETE FROM whatsapp_outbox WHERE sender_id = $1 OR base_key LIKE $2`,
      [SENDER, `${PREFIX}%`]
    );
    await client.query(
      `DELETE FROM whatsapp_inbox WHERE sender_id = $1 OR message_id LIKE $2`,
      [SENDER, `${PREFIX}%`]
    );
  });
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  WhatsApp outbox reliability\n"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("outbox test refused a network call");
  }) as typeof fetch;

  try {
    const crashBase = `${PREFIX}-crash`;
    const dupBase = `${PREFIX}-dup`;
    const deadId = `${PREFIX}-dead`;
    const deadBase = `${deadId}:assistant`;

    await check("a crash after chunk 2 of 4 resumes only chunks 3 and 4", async () => {
      const first: number[] = [];
      await expectThrow(
        () =>
          deliverOutbound({
            key: crashBase,
            senderId: SENDER,
            body: fourChunkBody(),
            kind: "assistant",
            send: async (chunk) => {
              first.push(chunk.sequence);
            },
            afterChunkSent: async (chunk) => {
              if (chunk.sequence === 2) throw new Error("crash-after-2");
            },
          }),
        "crash-after-2"
      );
      assert(first.join(",") === "1,2", `first send was ${first.join(",")}`);

      const second: number[] = [];
      await deliverOutbound({
        key: crashBase,
        senderId: SENDER,
        body: fourChunkBody(),
        kind: "assistant",
        send: async (chunk) => {
          second.push(chunk.sequence);
        },
      });
      assert(second.join(",") === "3,4", `resume sent ${second.join(",")}`);
      const rows = await chunkStates(crashBase);
      assert(rows.length === 4, `group has ${rows.length} rows`);
      assert(
        rows.every((row) => row.status === "sent" && row.body == null),
        "a resumed chunk was not sent or kept its body"
      );
    });

    await check("a crash after Graph accepts chunk 3 duplicates only that chunk", async () => {
      const first: number[] = [];
      await expectThrow(
        () =>
          deliverOutbound({
            key: dupBase,
            senderId: SENDER,
            body: fourChunkBody(),
            kind: "assistant",
            send: async (chunk) => {
              first.push(chunk.sequence);
            },
            beforeMarkSent: async (chunk) => {
              if (chunk.sequence === 3) throw new Error("crash-after-2xx");
            },
          }),
        "crash-after-2xx"
      );
      assert(first.join(",") === "1,2,3", `first send was ${first.join(",")}`);

      await expectDenied(() => query(`SELECT body FROM whatsapp_outbox WHERE base_key = $1`, [dupBase]));
      const readable = await withSenderTransaction(SENDER, async (client) => {
        const result = await client.query<{ body: string | null }>(
          `SELECT body FROM whatsapp_outbox WHERE idempotency_key = $1`,
          [`${dupBase}:3`]
        );
        return result.rows[0]?.body ?? null;
      });
      assert(readable != null && readable.startsWith("a"), "sender transaction could not read the in-flight chunk");

      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `UPDATE whatsapp_outbox
              SET claimed_at = now() - interval '3 minutes'
            WHERE idempotency_key = $1 AND status = 'sending'`,
          [`${dupBase}:3`]
        )
      );

      const listed = await reclaimStaleOutbox();
      const ref = listed.find((row) => row.baseKey === dupBase && row.sequence === 3);
      assert(ref != null, "stale in-flight chunk was not listed");
      assert(!("body" in ref), "reclaim returned a body");

      const second: number[] = [];
      await deliverOutbound({
        key: dupBase,
        senderId: SENDER,
        body: fourChunkBody(),
        kind: "assistant",
        send: async (chunk) => {
          second.push(chunk.sequence);
        },
      });
      assert(second.join(",") === "3,4", `resume sent ${second.join(",")}`);
      const duplicateOnly = first.filter((sequence) => second.includes(sequence));
      assert(duplicateOnly.join(",") === "3", `duplicated sequences ${duplicateOnly.join(",")}`);
    });

    await check("a dead assistant reply fails the inbox row", async () => {
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"messageBody":"fixture"}'::jsonb)`,
          [deadId, SENDER]
        )
      );
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'processing', claimed_at = now(), attempts = 1
            WHERE message_id = $1`,
          [deadId]
        )
      );

      const body = "a".repeat(WHATSAPP_TEXT_CHAR_LIMIT + 5);
      await expectThrow(
        () =>
          deliverOutbound({
            key: deadBase,
            senderId: SENDER,
            body,
            kind: "assistant",
            inboxMessageId: deadId,
            send: async () => {
              throw new Error("graph-down");
            },
          }),
        "graph-down"
      );
      await withServiceClient((client) =>
        client.query(`UPDATE whatsapp_outbox SET attempts = 4 WHERE idempotency_key = $1`, [
          `${deadBase}:1`,
        ])
      );

      const second: number[] = [];
      await expectThrow(
        () =>
          deliverOutbound({
            key: deadBase,
            senderId: SENDER,
            body,
            kind: "assistant",
            inboxMessageId: deadId,
            send: async (chunk) => {
              if (chunk.idempotencyKey.startsWith(`${deadBase}:`)) second.push(chunk.sequence);
              throw new Error("graph-down");
            },
          }),
        "graph-down"
      );
      assert(second.join(",") === "1", `last attempt sent ${second.join(",")}`);

      const inbox = await withServiceClient(async (client) => {
        const result = await client.query<{
          status: string;
          last_error: string | null;
          payload: { stub?: boolean; messageBody?: string };
        }>(`SELECT status, last_error, payload FROM whatsapp_inbox WHERE message_id = $1`, [deadId]);
        return result.rows[0];
      });
      assert(inbox?.status === "failed", `inbox status is ${inbox?.status}`);
      assert(inbox?.last_error === "outbox_dead", `inbox last_error is ${inbox?.last_error}`);
      assert(inbox?.payload?.stub === true, "inbox payload was not scrubbed");
      assert(inbox?.payload?.messageBody === undefined, "inbox payload kept message text");

      const rows = await chunkStates(deadBase);
      assert(rows.length === 2, `dead group has ${rows.length} rows`);
      assert(
        rows.every((row) => row.status === "dead" && row.body == null),
        "an unsent chunk stayed sendable after the reply died"
      );

      const notices = await claimStuckNotices(100000);
      assert(
        !notices.some((notice) => notice.messageId === deadId),
        "outbox_dead was treated as a stuck notice"
      );

      const apology = await chunkStates(`${deadId}:apology`);
      assert(apology.length === 1, `apology rows ${apology.length}`);
      await expectThrow(
        () =>
          deliverOutbound({
            key: deadBase,
            senderId: SENDER,
            body,
            kind: "assistant",
            inboxMessageId: deadId,
            send: async () => {
              throw new Error("graph-down");
            },
          }),
        "graph-down"
      );
      const apologyAgain = await chunkStates(`${deadId}:apology`);
      assert(apologyAgain.length === 1, `apology was inserted again (${apologyAgain.length})`);
    });

    await check("a partial answer sends one apology and no stuck notice", async () => {
      const id = `${PREFIX}-partial`;
      const base = `${id}:assistant`;
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"messageBody":"fixture"}'::jsonb)`,
          [id, SENDER]
        )
      );
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'processing', claimed_at = now(), attempts = 1
            WHERE message_id = $1`,
          [id]
        )
      );
      const body = "b".repeat(WHATSAPP_TEXT_CHAR_LIMIT + 5);
      let apologies = 0;
      const send = async (chunk: { sequence: number; body: string }): Promise<void> => {
        if (chunk.body === FALLBACK_ERROR_MESSAGE) {
          apologies += 1;
          return;
        }
        if (chunk.sequence > 1) throw new Error("graph-down");
      };
      await expectThrow(
        () =>
          deliverOutbound({
            key: base,
            senderId: SENDER,
            body,
            kind: "assistant",
            inboxMessageId: id,
            send,
          }),
        "graph-down"
      );
      await withServiceClient((client) =>
        client.query(`UPDATE whatsapp_outbox SET attempts = 4 WHERE idempotency_key = $1`, [
          `${base}:2`,
        ])
      );
      const result = await deliverOutbound({
        key: base,
        senderId: SENDER,
        body,
        kind: "assistant",
        inboxMessageId: id,
        send,
      });
      assert(result === "dead", `partial result ${result}`);
      assert(apologies === 1, `apologies ${apologies}`);
      const again = await deliverOutbound({
        key: base,
        senderId: SENDER,
        body,
        kind: "assistant",
        inboxMessageId: id,
        send,
      });
      assert(again === "dead", `repeat result ${again}`);
      assert(apologies === 1, `apology was sent again (${apologies})`);
      const chunks = await chunkStates(base);
      assert(chunks[0]?.status === "sent", `chunk 1 is ${chunks[0]?.status}`);
      assert(chunks[1]?.status === "dead", `chunk 2 is ${chunks[1]?.status}`);
      const apology = await chunkStates(`${id}:apology`);
      assert(
        apology.length === 1 && apology[0]?.status === "sent" && apology[0]?.body == null,
        "partial answer did not leave one sent apology"
      );
      const notices = await claimStuckNotices(100000);
      assert(
        !notices.some((notice) => notice.messageId === id),
        "a partial answer was listed for the stuck notice"
      );
    });

    await check("a zero-row sent update does not send again or fail the inbox", async () => {
      const id = `${PREFIX}-zero`;
      const key = `${id}:assistant`;
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"messageBody":"fixture"}'::jsonb)`,
          [id, SENDER]
        )
      );
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'processing', claimed_at = now(), attempts = 1
            WHERE message_id = $1`,
          [id]
        )
      );
      let calls = 0;
      let release = (): void => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = (): void => undefined;
      const claimed = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const first = deliverOutbound({
        key,
        senderId: SENDER,
        body: "zero-row-fixture",
        kind: "assistant",
        inboxMessageId: id,
        send: async () => {
          calls += 1;
          entered();
          await hold;
        },
      });
      try {
        await Promise.race([
          claimed,
          wait(5_000).then(() => {
            throw new Error("zero-row caller did not reach the mock");
          }),
        ]);
        await withServiceClient((client) =>
          client.query(
            `UPDATE whatsapp_outbox SET status = 'sent' WHERE idempotency_key = $1 AND status = 'sending'`,
            [`${key}:1`]
          )
        );
      } finally {
        release();
      }
      const result = await first;
      assert(result === "sent", `zero-row result ${result}`);
      assert(calls === 1, `zero-row mock ran ${calls} times`);
      const rows = await chunkStates(key);
      assert(
        rows.length === 1 && rows[0]?.status === "sent",
        "zero-row update did not leave one sent row"
      );
      const inbox = await withServiceClient(async (client) => {
        const found = await client.query<{ status: string; last_error: string | null }>(
          `SELECT status, last_error FROM whatsapp_inbox WHERE message_id = $1`,
          [id]
        );
        return found.rows[0];
      });
      assert(inbox?.status === "processing", `inbox status is ${inbox?.status}`);
      assert(inbox?.last_error == null, `inbox last_error is ${inbox?.last_error}`);
    });

    await check("the stuck notice is staged as the sender and is not sent", async () => {
      const stuckId = `${PREFIX}-stuck`;
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"messageBody":"fixture"}'::jsonb)`,
          [stuckId, SENDER]
        )
      );
      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'dead', last_error = 'attempts_exhausted'
            WHERE message_id = $1`,
          [stuckId]
        )
      );
      const before = await claimStuckNotices(100000);
      assert(
        before.some((notice) => notice.messageId === stuckId),
        "attempts_exhausted row was not waiting for a notice"
      );

      await expectDenied(() =>
        query(
          `INSERT INTO whatsapp_outbox
             (idempotency_key, base_key, sequence, sender_id, kind, body)
           VALUES ($1, $2, 1, $3, 'stuck', 'runtime')`,
          [`${stuckId}:stuck:1`, `${stuckId}:stuck`, SENDER]
        )
      );
      await stageStuckNotice(stuckId, SENDER);

      const stored = await withSenderTransaction(SENDER, async (client) => {
        const result = await client.query<{ body: string | null; status: string }>(
          `SELECT body, status FROM whatsapp_outbox WHERE idempotency_key = $1`,
          [`${stuckId}:stuck:1`]
        );
        return result.rows[0];
      });
      assert(stored?.status === "pending", `stuck row status is ${stored?.status}`);
      assert(stored?.body === STUCK_NOTICE_TEXT, "stuck notice body did not match");
      const after = await claimStuckNotices(100000);
      assert(
        !after.some((notice) => notice.messageId === stuckId),
        "staged stuck notice was listed again"
      );
    });

    await check("two concurrent callers send a pending chunk once", async () => {
      const key = `${PREFIX}-race`;
      let calls = 0;
      const send = async (): Promise<void> => {
        calls += 1;
        await wait(300);
      };
      const results = await Promise.allSettled([
        deliverOutbound({ key, senderId: SENDER, body: "race-fixture", kind: "assistant", send }),
        deliverOutbound({ key, senderId: SENDER, body: "race-fixture", kind: "assistant", send }),
      ]);
      let finished = 0;
      let held = 0;
      for (const result of results) {
        if (result.status === "fulfilled") {
          finished += 1;
          continue;
        }
        held += 1;
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        assert(message === "outbox_lease_held", `refused with ${message}`);
      }
      assert(calls === 1, `graph calls ${calls}`);
      assert(finished === 1 && held === 1, `finished ${finished}, refused ${held}`);
      const rows = await chunkStates(key);
      assert(
        rows.length === 1 && rows[0]?.status === "sent" && rows[0]?.body == null,
        "race did not leave one sent row"
      );
    });

    await check("a backdated lease lets the next caller send once", async () => {
      const key = `${PREFIX}-takeover`;
      let firstCalls = 0;
      let secondCalls = 0;
      let releaseFirst = (): void => undefined;
      const hold = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let entered = (): void => undefined;
      const claimed = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const first = deliverOutbound({
        key,
        senderId: SENDER,
        body: "takeover-fixture",
        kind: "assistant",
        send: async () => {
          firstCalls += 1;
          entered();
          await hold;
        },
      });
      try {
        await Promise.race([
          claimed,
          wait(5_000).then(() => {
            throw new Error("first caller did not reach the mock");
          }),
        ]);
        await withSenderTransaction(SENDER, (client) =>
          client.query(
            `UPDATE whatsapp_outbox
                SET claimed_at = now() - interval '3 minutes'
              WHERE idempotency_key = $1 AND status = 'sending'`,
            [`${key}:1`]
          )
        );
        await deliverOutbound({
          key,
          senderId: SENDER,
          body: "takeover-fixture",
          kind: "assistant",
          send: async () => {
            secondCalls += 1;
          },
        });
        assert(secondCalls === 1, `takeover sent ${secondCalls} times`);
      } finally {
        releaseFirst();
        await first;
      }
      assert(firstCalls === 1, `in-flight mock ran ${firstCalls} times`);
      const rows = await chunkStates(key);
      assert(
        rows.length === 1 && rows[0]?.status === "sent" && rows[0]?.body == null,
        "takeover did not leave one sent row"
      );
    });

    await check("the sweeper resumes an interactive menu and does not send it twice", async () => {
      const id = `${PREFIX}-menu`;
      const key = `${id}:interactive`;
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"messageBody":"fixture"}'::jsonb)`,
          [id, SENDER]
        )
      );
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'processing', claimed_at = now(), attempts = 1
            WHERE message_id = $1`,
          [id]
        )
      );
      await expectThrow(
        () =>
          deliverOutbound({
            key,
            senderId: SENDER,
            body: interactiveMenuBody({ menu: "l0_history" }),
            kind: "interactive",
            inboxMessageId: id,
            send: async () => {
              throw new Error("graph-down");
            },
          }),
        "graph-down"
      );
      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_outbox SET created_at = now() - interval '1 minute' WHERE base_key = $1`,
          [key]
        )
      );
      let menus = 0;
      const send = async (kind: string, _to: string, body: string): Promise<void> => {
        if (kind !== "interactive") throw new Error("unexpected-kind");
        const menu = parseInteractiveMenu(body);
        assert(menu.menu === "l0_history", "interactive resume was not the history menu");
        menus += 1;
      };
      await sweepOutbound({ senderId: SENDER, send });
      assert(menus === 1, `interactive resumes ${menus}`);
      const settled = await withServiceClient(async (client) => {
        const found = await client.query<{ status: string }>(
          `SELECT status FROM whatsapp_inbox WHERE message_id = $1`,
          [id]
        );
        return found.rows[0]?.status;
      });
      assert(settled === "done", `interactive inbox is ${settled}`);
      await sweepOutbound({ senderId: SENDER, send });
      assert(menus === 1, `interactive resume sent again (${menus})`);
    });

    await check("the sweeper sends the stuck notice once", async () => {
      const id = `${PREFIX}-stuck-send`;
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"stub":true}'::jsonb)`,
          [id, SENDER]
        )
      );
      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_inbox SET status = 'dead', last_error = 'stuck_timeout' WHERE message_id = $1`,
          [id]
        )
      );
      let notices = 0;
      const send = async (kind: string, _to: string, body: string): Promise<void> => {
        if (kind !== "stuck") throw new Error("unexpected-kind");
        assert(body === STUCK_NOTICE_TEXT, "stuck notice text drifted");
        notices += 1;
      };
      await sweepOutbound({ senderId: SENDER, send });
      assert(notices === 1, `stuck sends ${notices}`);
      const row = await chunkStates(`${id}:stuck`);
      assert(row.length === 1 && row[0]?.status === "sent", "stuck notice was not sent");
      await sweepOutbound({ senderId: SENDER, send });
      assert(notices === 1, `stuck notice was sent again (${notices})`);
    });

    await check("a sent receipt does not finish the inbox and the flag skips resume", async () => {
      const id = `${PREFIX}-receipt`;
      const key = `${id}:doc-receipt`;
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'document', '{"filename":"fixture.txt"}'::jsonb)`,
          [id, SENDER]
        )
      );
      await withSenderTransaction(SENDER, (client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'processing', claimed_at = now(), attempts = 1
            WHERE message_id = $1`,
          [id]
        )
      );
      await expectThrow(
        () =>
          deliverOutbound({
            key,
            senderId: SENDER,
            body: "receipt-fixture",
            kind: "doc-receipt",
            inboxMessageId: id,
            send: async () => {
              throw new Error("graph-down");
            },
          }),
        "graph-down"
      );
      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_outbox SET created_at = now() - interval '1 minute' WHERE base_key = $1`,
          [key]
        )
      );
      await sweepOutbound({
        senderId: SENDER,
        send: async (kind) => {
          if (kind !== "doc-receipt") throw new Error("unexpected-kind");
        },
      });
      const after = await withServiceClient(async (client) => {
        const found = await client.query<{ status: string }>(
          `SELECT status FROM whatsapp_inbox WHERE message_id = $1`,
          [id]
        );
        return found.rows[0]?.status;
      });
      assert(after === "processing", `receipt inbox is ${after}`);

      const held = `${PREFIX}-held`;
      await deliverOutbound({
        key: `${held}:assistant`,
        senderId: SENDER,
        body: "held-fixture",
        kind: "assistant",
        send: async () => {
          throw new Error("graph-down");
        },
      }).catch(() => undefined);
      await withServiceClient((client) =>
        client.query(
          `UPDATE whatsapp_outbox SET created_at = now() - interval '1 minute' WHERE base_key = $1`,
          [`${held}:assistant`]
        )
      );
      const previous = process.env.WHATSAPP_OUTBOX_ENABLED;
      process.env.WHATSAPP_OUTBOX_ENABLED = "false";
      try {
        await sweepOutbound({
          senderId: SENDER,
          send: async () => {
            throw new Error("flag-off-sent");
          },
        });
      } finally {
        if (previous === undefined) delete process.env.WHATSAPP_OUTBOX_ENABLED;
        else process.env.WHATSAPP_OUTBOX_ENABLED = previous;
      }
      const heldRows = await chunkStates(`${held}:assistant`);
      assert(heldRows[0]?.status === "pending", `flag-off resume left ${heldRows[0]?.status}`);
    });

    await check("the outbox path made no network call", async () => {
      assert(fetchCalls === 0, `network calls: ${fetchCalls}`);
    });
  } finally {
    globalThis.fetch = originalFetch;
    try {
      await cleanup();
    } catch (err) {
      console.error(chalk.red("  fixture cleanup failed:"), err instanceof Error ? err.message : err);
      process.exitCode = 1;
    }
    await closePool();
  }

  const failed = checks.filter((item) => !item.ok);
  console.log();
  if (failed.length === 0) {
    console.log(chalk.bold.green(`  ✓ ${checks.length} checks passed.`));
    return;
  }
  console.log(chalk.red.bold(`  ✗ ${failed.length}/${checks.length} checks failed.`));
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(chalk.red("\n  Outbox reliability failed:"), err instanceof Error ? err.message : err);
  void closePool().finally(() => process.exit(1));
});
