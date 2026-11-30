/**
 * Multi-table RLS integration suite.
 *
 * Connects as scholaragent_runtime, then enters scholaragent_app via
 * withRlsTransaction / withSenderTransaction / withAppRoleTransaction.
 * Fixture rows are planted through withServiceClient (migrator, BYPASSRLS)
 * and the users registry via query() (runtime GRANTs). Assertions never use
 * the service pool.
 *
 *   npm run test:rls
 *
 * Requires a migrated database (npm run migrate) and the runtime / migrator
 * DSNs in .env.local. Every check runs; the process exits non-zero if any
 * failed, so one regression cannot hide another.
 */

import { randomUUID } from "node:crypto";

import chalk from "chalk";
import dotenv from "dotenv";

import {
  closePool,
  query,
  withAppRoleTransaction,
  withRlsTransaction,
  withSenderTransaction,
  withServiceClient,
  withUserTransaction,
} from "@/lib/core/db";
import {
  deleteAdminManagedUser,
  insertAdminManagedUser,
} from "@/lib/security/auth";

dotenv.config({ path: ".env.local" });

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];

function pgCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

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

async function expectDenied(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (pgCode(err) === "42501") return;
    throw new Error(`expected SQLSTATE 42501, got ${pgCode(err) ?? String(err)}`);
  }
  throw new Error("expected permission/RLS denial, but the statement succeeded");
}

async function expectSqlState(state: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (pgCode(err) === state) return;
    throw new Error(`expected SQLSTATE ${state}, got ${pgCode(err) ?? String(err)}`);
  }
  throw new Error(`expected SQLSTATE ${state}, but the statement succeeded`);
}

function sameSet(got: readonly string[], expected: readonly string[]): void {
  const a = [...got].sort().join(",");
  const b = [...expected].sort().join(",");
  if (a !== b) throw new Error(`expected {${b}}, got {${a}}`);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const RUN = String(Date.now()).slice(-8);
const phones = {
  l0: `155${RUN}0`,
  l1: `155${RUN}1`,
  l1peer: `155${RUN}6`,
  l2: `155${RUN}2`,
  l2peer: `155${RUN}7`,
  l3: `155${RUN}3`,
  l3victim: `155${RUN}8`,
};

const allPhones = Object.values(phones);
const MARKER = `rls-it-${RUN}`;

const kbIds = {
  l0: randomUUID(),
  l1: randomUUID(),
  l2: randomUUID(),
  l3: randomUUID(),
};

const docIds = {
  l0: randomUUID(),
  l1: randomUUID(),
  l2: randomUUID(),
  l3: randomUUID(),
};

async function seed(): Promise<void> {
  for (const [key, phone] of Object.entries(phones)) {
    const level = key.startsWith("l0")
      ? 0
      : key.startsWith("l1")
        ? 1
        : key.startsWith("l2")
          ? 2
          : 3;
    const inserted = await insertAdminManagedUser(phone, `RLS IT ${key}`, level);
    assert(inserted, `failed to insert fixture user ${key} (${phone})`);
  }

  await withServiceClient(async (client) => {
    for (const level of [0, 1, 2, 3] as const) {
      const id = kbIds[`l${level}` as keyof typeof kbIds];
      await client.query(
        `INSERT INTO knowledge_base (id, content, metadata, classification_level)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [id, `${MARKER} kb L${level}`, JSON.stringify({ rls_it: RUN }), level]
      );
      const docId = docIds[`l${level}` as keyof typeof docIds];
      await client.query(
        `INSERT INTO ingested_documents
           (id, source, filename, mime_type, uploaded_by_user_id, classification_level, metadata)
         VALUES ($1, 'rls-it', $2, 'text/plain', $3, $4, $5::jsonb)`,
        [docId, `${MARKER}-doc-L${level}.txt`, "rls-it", level, JSON.stringify({ rls_it: RUN })]
      );
    }

    for (const phone of [phones.l0, phones.l1, phones.l2, phones.l2peer, phones.l3]) {
      await client.query(
        `INSERT INTO chat_history (sender_id, role, content)
         VALUES ($1, 'user', $2)`,
        [phone, `${MARKER} chat ${phone}`]
      );
    }

    for (const phone of [phones.l0, phones.l1, phones.l2, phones.l3]) {
      await client.query(
        `INSERT INTO user_memories (sender_id, summary)
         VALUES ($1, $2)`,
        [phone, `${MARKER} memory ${phone}`]
      );
    }
  });
}

async function cleanup(): Promise<void> {
  await withServiceClient(async (client) => {
    await client.query(`DELETE FROM knowledge_base WHERE metadata->>'rls_it' = $1`, [RUN]);
    await client.query(`DELETE FROM knowledge_base WHERE content LIKE $1`, [`${MARKER}%`]);
    await client.query(`DELETE FROM ingested_documents WHERE metadata->>'rls_it' = $1`, [RUN]);
    await client.query(`DELETE FROM chat_history WHERE sender_id = ANY($1::text[])`, [allPhones]);
    await client.query(`DELETE FROM user_memories WHERE sender_id = ANY($1::text[])`, [allPhones]);
    await client.query(`DELETE FROM audit_logs WHERE user_id = $1`, [MARKER]);
    await client.query(`DELETE FROM knowledge_gaps WHERE asker_id = $1`, [MARKER]);
    await client.query(
      `DELETE FROM upload_jobs
        WHERE uploaded_by IN (
          SELECT id FROM users WHERE phone_number = ANY($1::text[]) OR phone_number = $2
        )`,
      [allPhones, `155${RUN}9`]
    );
    await client.query(`DELETE FROM users WHERE phone_number = ANY($1::text[])`, [allPhones]);
    await client.query(
      `DELETE FROM whatsapp_outbox
        WHERE sender_id = ANY($1::text[])
           OR base_key LIKE $2
           OR idempotency_key LIKE $2`,
      [allPhones, `rlsit${RUN}%`]
    );
    await client.query(
      `DELETE FROM whatsapp_inbox
        WHERE message_id LIKE $1
           OR sender_id = ANY($2::text[])
           OR sender_id LIKE $3`,
      [`rlsit${RUN}%`, allPhones, `+1998${RUN}%`]
    );
    await client.query(
      `DELETE FROM whatsapp_inbox
        WHERE sender_id = $1 OR sender_id = $2 OR message_id LIKE $3`,
      [`155${RUN}9`, `+1997${RUN}01`, `rlsit${RUN}-reg-%`]
    );
    await client.query(`DELETE FROM users WHERE phone_number = $1`, [`155${RUN}9`]);
  });
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

async function identities(): Promise<void> {
  console.log(chalk.bold("\n  Identities\n"));

  await check("query() runs as scholaragent_runtime", async () => {
    const r = await query<{ current_user: string }>("SELECT current_user");
    assert(r.rows[0]?.current_user === "scholaragent_runtime", `got ${r.rows[0]?.current_user}`);
  });

  await check("withRlsTransaction enters scholaragent_app", async () => {
    const user = await withRlsTransaction(3, async (c) => {
      const r = await c.query<{ current_user: string }>("SELECT current_user");
      return r.rows[0]?.current_user;
    });
    assert(user === "scholaragent_app", `got ${user}`);
  });

  await check("withAppRoleTransaction enters scholaragent_app", async () => {
    const user = await withAppRoleTransaction(async (c) => {
      const r = await c.query<{ current_user: string }>("SELECT current_user");
      return r.rows[0]?.current_user;
    });
    assert(user === "scholaragent_app", `got ${user}`);
  });
}

async function knowledgeAndDocuments(): Promise<void> {
  console.log(chalk.bold("\n  knowledge_base / ingested_documents\n"));

  const kbByLevel = async (level: 0 | 1 | 2 | 3): Promise<string[]> =>
    withRlsTransaction(level, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM knowledge_base WHERE id = ANY($1::uuid[])`,
        [Object.values(kbIds)]
      );
      return r.rows.map((row) => row.id);
    });

  const docsByLevel = async (level: 0 | 1 | 2 | 3): Promise<string[]> =>
    withRlsTransaction(level, async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ingested_documents WHERE id = ANY($1::uuid[])`,
        [Object.values(docIds)]
      );
      return r.rows.map((row) => row.id);
    });

  await check("L0 reads kb L0–L3", async () => {
    sameSet(await kbByLevel(0), [kbIds.l0, kbIds.l1, kbIds.l2, kbIds.l3]);
  });
  await check("L1 reads kb L1–L3, not L0", async () => {
    sameSet(await kbByLevel(1), [kbIds.l1, kbIds.l2, kbIds.l3]);
  });
  await check("L2 reads kb L2–L3, not L0/L1", async () => {
    sameSet(await kbByLevel(2), [kbIds.l2, kbIds.l3]);
  });
  await check("L3 reads kb L3 only", async () => {
    sameSet(await kbByLevel(3), [kbIds.l3]);
  });

  await check("L0 reads ingested_documents L0–L3", async () => {
    sameSet(await docsByLevel(0), [docIds.l0, docIds.l1, docIds.l2, docIds.l3]);
  });
  await check("L2 cannot read ingested_documents L0/L1", async () => {
    sameSet(await docsByLevel(2), [docIds.l2, docIds.l3]);
  });
  await check("L3 cannot read ingested_documents L0–L2", async () => {
    sameSet(await docsByLevel(3), [docIds.l3]);
  });

  await check("L0 can INSERT knowledge_base at classification 0", async () => {
    await withRlsTransaction(0, (c) =>
      c.query(
        `INSERT INTO knowledge_base (content, metadata, classification_level)
         VALUES ($1, $2::jsonb, 0)`,
        [`${MARKER} write L0`, JSON.stringify({ rls_it: RUN })]
      )
    );
  });

  await check("L1 can INSERT knowledge_base at classification 1", async () => {
    await withRlsTransaction(1, (c) =>
      c.query(
        `INSERT INTO knowledge_base (content, metadata, classification_level)
         VALUES ($1, $2::jsonb, 1)`,
        [`${MARKER} write L1`, JSON.stringify({ rls_it: RUN })]
      )
    );
  });

  await check("L1 cannot INSERT knowledge_base at classification 0", async () => {
    await expectDenied(() =>
      withRlsTransaction(1, (c) =>
        c.query(
          `INSERT INTO knowledge_base (content, metadata, classification_level)
           VALUES ($1, $2::jsonb, 0)`,
          [`${MARKER} write L1-as-L0`, JSON.stringify({ rls_it: RUN })]
        )
      )
    );
  });

  await check("L2 cannot INSERT knowledge_base", async () => {
    await expectDenied(() =>
      withRlsTransaction(2, (c) =>
        c.query(
          `INSERT INTO knowledge_base (content, metadata, classification_level)
           VALUES ($1, $2::jsonb, 3)`,
          [`${MARKER} write L2`, JSON.stringify({ rls_it: RUN })]
        )
      )
    );
  });

  await check("L3 cannot INSERT ingested_documents", async () => {
    await expectDenied(() =>
      withRlsTransaction(3, (c) =>
        c.query(
          `INSERT INTO ingested_documents
             (source, filename, mime_type, uploaded_by_user_id, classification_level, metadata)
           VALUES ('rls-it', $1, 'text/plain', 'rls-it', 3, $2::jsonb)`,
          [`${MARKER}-doc-L3-write.txt`, JSON.stringify({ rls_it: RUN })]
        )
      )
    );
  });

  await check("L2 DELETE on knowledge_base affects zero rows", async () => {
    const deleted = await withRlsTransaction(2, async (c) => {
      const r = await c.query(`DELETE FROM knowledge_base WHERE id = $1 RETURNING id`, [
        kbIds.l3,
      ]);
      return r.rowCount ?? 0;
    });
    assert(deleted === 0, `L2 deleted ${deleted} row(s)`);
    const stillThere = await withRlsTransaction(0, async (c) => {
      const r = await c.query(`SELECT 1 FROM knowledge_base WHERE id = $1`, [kbIds.l3]);
      return r.rowCount ?? 0;
    });
    assert(stillThere === 1, "L3 kb row missing after L2 DELETE");
  });
}

async function chatHistory(): Promise<void> {
  console.log(chalk.bold("\n  chat_history\n"));

  const sendersAt = async (
    level: 0 | 1 | 2 | 3
  ): Promise<string[]> =>
    withRlsTransaction(level, async (c) => {
      const r = await c.query<{ sender_id: string }>(
        `SELECT sender_id FROM chat_history WHERE sender_id = ANY($1::text[])`,
        [allPhones]
      );
      return r.rows.map((row) => row.sender_id);
    });

  await check("L2 with only a permission GUC cannot read any chat_history", async () => {
    sameSet(await sendersAt(2), []);
  });
  await check("L3 with only a permission GUC cannot read any chat_history", async () => {
    sameSet(await sendersAt(3), []);
  });

  await check("L2 sender path reads own chat_history only", async () => {
    const rows = await withSenderTransaction(phones.l2, async (c) => {
      const r = await c.query<{ sender_id: string }>(
        `SELECT sender_id FROM chat_history WHERE sender_id = ANY($1::text[])`,
        [allPhones]
      );
      return r.rows.map((row) => row.sender_id);
    });
    sameSet(rows, [phones.l2]);
  });

  await check("L2 cannot read a peer L2 transcript", async () => {
    const rows = await withSenderTransaction(phones.l2, async (c) => {
      const r = await c.query<{ sender_id: string }>(
        `SELECT sender_id FROM chat_history WHERE sender_id = $1`,
        [phones.l2peer]
      );
      return r.rows;
    });
    assert(rows.length === 0, `peer rows: ${rows.length}`);
  });

  await check("L1 staff path reads L2/L3 transcripts, not L0/L1", async () => {
    sameSet(await sendersAt(1), [phones.l2, phones.l2peer, phones.l3]);
  });

  await check("L0 staff path reads every fixture transcript", async () => {
    sameSet(await sendersAt(0), [phones.l0, phones.l1, phones.l2, phones.l2peer, phones.l3]);
  });

  await check("L2 can INSERT own chat_history", async () => {
    await withSenderTransaction(phones.l2, (c) =>
      c.query(
        `INSERT INTO chat_history (sender_id, role, content) VALUES ($1, 'user', $2)`,
        [phones.l2, `${MARKER} own insert`]
      )
    );
  });

  await check("L2 cannot INSERT a peer's chat_history", async () => {
    await expectDenied(() =>
      withSenderTransaction(phones.l2, (c) =>
        c.query(
          `INSERT INTO chat_history (sender_id, role, content) VALUES ($1, 'user', $2)`,
          [phones.l2peer, `${MARKER} peer insert`]
        )
      )
    );
  });

  await check("permission GUC alone cannot INSERT chat_history", async () => {
    await expectDenied(() =>
      withRlsTransaction(0, (c) =>
        c.query(
          `INSERT INTO chat_history (sender_id, role, content) VALUES ($1, 'user', $2)`,
          [phones.l0, `${MARKER} guc insert`]
        )
      )
    );
  });
}

async function userMemories(): Promise<void> {
  console.log(chalk.bold("\n  user_memories\n"));

  const sendersAt = async (level: 0 | 1 | 2 | 3): Promise<string[]> =>
    withRlsTransaction(level, async (c) => {
      const r = await c.query<{ sender_id: string }>(
        `SELECT sender_id FROM user_memories WHERE sender_id = ANY($1::text[])`,
        [allPhones]
      );
      return r.rows.map((row) => row.sender_id);
    });

  await check("L1–L3 with only a permission GUC cannot read user_memories", async () => {
    sameSet(await sendersAt(1), []);
    sameSet(await sendersAt(2), []);
    sameSet(await sendersAt(3), []);
  });

  await check("L0 reads every fixture memory", async () => {
    sameSet(await sendersAt(0), [phones.l0, phones.l1, phones.l2, phones.l3]);
  });

  await check("L2 sender path reads own memory only", async () => {
    const rows = await withSenderTransaction(phones.l2, async (c) => {
      const r = await c.query<{ sender_id: string }>(
        `SELECT sender_id FROM user_memories WHERE sender_id = ANY($1::text[])`,
        [allPhones]
      );
      return r.rows.map((row) => row.sender_id);
    });
    sameSet(rows, [phones.l2]);
  });

  await check("L1 sender path cannot read an L3 memory", async () => {
    const rows = await withSenderTransaction(phones.l1, async (c) => {
      const r = await c.query(
        `SELECT sender_id FROM user_memories WHERE sender_id = $1`,
        [phones.l3]
      );
      return r.rows;
    });
    assert(rows.length === 0, `L1 saw L3 memory`);
  });

  await check("L3 UPDATE on another sender's memory affects zero rows", async () => {
    const updated = await withSenderTransaction(phones.l3, async (c) => {
      const r = await c.query(
        `UPDATE user_memories SET summary = $1 WHERE sender_id = $2 RETURNING sender_id`,
        [`${MARKER} hijack`, phones.l2]
      );
      return r.rowCount ?? 0;
    });
    assert(updated === 0, `L3 updated ${updated} memory row(s)`);
    const summary = await withSenderTransaction(phones.l2, async (c) => {
      const r = await c.query<{ summary: string }>(
        `SELECT summary FROM user_memories WHERE sender_id = $1`,
        [phones.l2]
      );
      return r.rows[0]?.summary;
    });
    assert(summary === `${MARKER} memory ${phones.l2}`, `L2 memory was rewritten: ${summary}`);
  });
}

async function usersRegistry(): Promise<void> {
  console.log(chalk.bold("\n  users\n"));

  await check("scholaragent_app cannot INSERT users", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(
          `INSERT INTO users (phone_number, display_name, permission_level)
           VALUES ($1, 'nope', 3)`,
          [`155${RUN}9`]
        )
      )
    );
  });

  await check("scholaragent_app cannot UPDATE users", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`UPDATE users SET display_name = 'x' WHERE phone_number = $1`, [phones.l3])
      )
    );
  });

  await check("scholaragent_app cannot DELETE users", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`DELETE FROM users WHERE phone_number = $1`, [phones.l3])
      )
    );
  });

  await check("L1 cannot delete a peer L1", async () => {
    const outcome = await deleteAdminManagedUser(phones.l1peer, 1);
    assert(outcome === "forbidden", `got ${outcome}`);
  });

  await check("L1 cannot delete L0", async () => {
    const outcome = await deleteAdminManagedUser(phones.l0, 1);
    assert(outcome === "forbidden", `got ${outcome}`);
  });

  await check("L1 can delete L3", async () => {
    const outcome = await deleteAdminManagedUser(phones.l3victim, 1);
    assert(outcome === "deleted", `got ${outcome}`);
  });
}

async function auditAndGaps(): Promise<void> {
  console.log(chalk.bold("\n  audit_logs / knowledge_gaps\n"));

  await check("scholaragent_app can INSERT audit_logs", async () => {
    await withAppRoleTransaction((c) =>
      c.query(
        `INSERT INTO audit_logs (query, user_id, retrieved_chunk_ids, latency_ms)
         VALUES ($1, $2, '{}', 1)`,
        [MARKER, MARKER]
      )
    );
  });

  await check("scholaragent_app can SELECT audit_logs", async () => {
    const r = await withAppRoleTransaction((c) =>
      c.query(`SELECT 1 FROM audit_logs WHERE user_id = $1`, [MARKER])
    );
    assert((r.rowCount ?? 0) >= 1, "inserted row not visible");
  });

  await check("scholaragent_app cannot UPDATE audit_logs", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`UPDATE audit_logs SET latency_ms = 0 WHERE user_id = $1`, [MARKER])
      )
    );
  });

  await check("scholaragent_app cannot DELETE audit_logs", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`DELETE FROM audit_logs WHERE user_id = $1`, [MARKER])
      )
    );
  });

  await check("scholaragent_app can INSERT knowledge_gaps", async () => {
    await withAppRoleTransaction((c) =>
      c.query(
        `INSERT INTO knowledge_gaps
           (question, asker_id, asker_permission_level, signal, retrieved_count)
         VALUES ($1, $2, 3, 'empty_retrieval', 0)`,
        [MARKER, MARKER]
      )
    );
  });

  await check("scholaragent_app cannot SELECT knowledge_gaps", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`SELECT 1 FROM knowledge_gaps WHERE asker_id = $1`, [MARKER])
      )
    );
  });

  await check("scholaragent_app cannot UPDATE knowledge_gaps", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`UPDATE knowledge_gaps SET status = 'wont_fix' WHERE asker_id = $1`, [MARKER])
      )
    );
  });

  await check("scholaragent_app cannot DELETE knowledge_gaps", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((c) =>
        c.query(`DELETE FROM knowledge_gaps WHERE asker_id = $1`, [MARKER])
      )
    );
  });
}

async function inboxRow(
  messageId: string
): Promise<{ status: string; payload: { stub?: boolean; messageBody?: string }; last_error: string | null } | null> {
  return withServiceClient(async (client) => {
    const result = await client.query<{
      status: string;
      payload: { stub?: boolean; messageBody?: string };
      last_error: string | null;
    }>(
      `SELECT status, payload, last_error FROM whatsapp_inbox WHERE message_id = $1`,
      [messageId]
    );
    return result.rows[0] ?? null;
  });
}

async function insertInbox(senderId: string, messageId: string, kind: "chat" | "document" = "chat"): Promise<void> {
  await withSenderTransaction(senderId, (client) =>
    client.query(
      `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [messageId, senderId, kind, JSON.stringify({ messageBody: "fixture text", caption: "fixture" })]
    )
  );
}

async function whatsappInbox(): Promise<void> {
  console.log(chalk.bold("\n  whatsapp_inbox\n"));

  const ids = {
    l0: `rlsit${RUN}-l0`,
    l1: `rlsit${RUN}-l1`,
    l2: `rlsit${RUN}-l2`,
    l3: `rlsit${RUN}-l3`,
    machine: `rlsit${RUN}-machine`,
    fresh: `rlsit${RUN}-fresh`,
    document: `rlsit${RUN}-document`,
    ancient: `rlsit${RUN}-ancient`,
    scrub: `rlsit${RUN}-scrub`,
    purgeKeep: `rlsit${RUN}-purge-keep`,
    purgeDone: `rlsit${RUN}-purge-done`,
    purgeUnknown: `rlsit${RUN}-purge-unknown`,
    purgeFailed: `rlsit${RUN}-purge-failed`,
    purgeDead: `rlsit${RUN}-purge-dead`,
  };
  const unknownSender = `+1998${RUN}0000`;

  // Drop leftovers from a run that died inside the same flood window. These
  // prefixes are fixture-only; Meta message ids are not shaped like this.
  await withServiceClient((client) =>
    client.query(
      `DELETE FROM whatsapp_inbox
        WHERE message_id LIKE 'rlsit%'
           OR message_id LIKE 'flood%'
           OR sender_id LIKE '+1998%'`
    )
  );

  await insertInbox(phones.l0, ids.l0);
  await insertInbox(phones.l1, ids.l1);
  await insertInbox(phones.l2, ids.l2);
  await insertInbox(phones.l3, ids.l3);

  await check("L3 sees only their inbox row", async () => {
    const rows = await withSenderTransaction(phones.l3, (client) =>
      client.query<{ message_id: string }>(
        `SELECT message_id FROM whatsapp_inbox WHERE message_id LIKE $1`,
        [`rlsit${RUN}-l%`]
      )
    );
    sameSet(
      rows.rows.map((row) => row.message_id),
      [ids.l3]
    );
  });

  await check("L1 with their own sender_id does not see another sender", async () => {
    const rows = await withSenderTransaction(phones.l1, (client) =>
      client.query<{ message_id: string }>(
        `SELECT message_id FROM whatsapp_inbox WHERE message_id = ANY($1::text[])`,
        [[ids.l0, ids.l1, ids.l2, ids.l3]]
      )
    );
    sameSet(
      rows.rows.map((row) => row.message_id),
      [ids.l1]
    );
  });

  await check("L1 permission alone sees no inbox rows", async () => {
    const rows = await withRlsTransaction(1, (client) =>
      client.query<{ message_id: string }>(
        `SELECT message_id FROM whatsapp_inbox WHERE message_id = ANY($1::text[])`,
        [[ids.l0, ids.l1, ids.l2, ids.l3]]
      )
    );
    assert(rows.rowCount === 0, `L1 saw ${rows.rowCount} inbox rows`);
  });

  await check("L0 reads every fixture inbox row", async () => {
    const rows = await withRlsTransaction(0, (client) =>
      client.query<{ message_id: string }>(
        `SELECT message_id FROM whatsapp_inbox WHERE message_id = ANY($1::text[])`,
        [[ids.l0, ids.l1, ids.l2, ids.l3]]
      )
    );
    sameSet(
      rows.rows.map((row) => row.message_id),
      [ids.l0, ids.l1, ids.l2, ids.l3]
    );
  });

  await check("empty GUC selects no inbox rows", async () => {
    const rows = await withAppRoleTransaction((client) =>
      client.query(`SELECT 1 FROM whatsapp_inbox WHERE message_id = $1`, [ids.l3])
    );
    assert(rows.rowCount === 0, "empty GUC returned an inbox row");
  });

  await check("L0 cannot update another sender's inbox row", async () => {
    const updated = await withRlsTransaction(0, (client) =>
      client.query(`UPDATE whatsapp_inbox SET attempts = 9 WHERE message_id = $1`, [ids.l3])
    );
    assert(updated.rowCount === 0, `L0 updated ${updated.rowCount} foreign inbox rows`);
    const row = await inboxRow(ids.l3);
    assert(row?.status === "received", `status became ${row?.status}`);
  });

  await check("app cannot insert a terminal inbox status", async () => {
    await expectSqlState("SAF03", () =>
      withSenderTransaction(phones.l3, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, status, payload)
           VALUES ($1, $2, 'chat', 'done', '{"stub":true}'::jsonb)`,
          [`rlsit${RUN}-insert-done`, phones.l3]
        )
      )
    );
  });

  await insertInbox(phones.l3, ids.machine);
  await withSenderTransaction(phones.l3, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = 'processing',
              claimed_at = now() - interval '3 minutes',
              attempts = 1
        WHERE message_id = $1`,
      [ids.machine]
    )
  );

  await check("GUCs cannot reset processing to received", async () => {
    await expectSqlState("SAF03", () =>
      withSenderTransaction(phones.l3, async (client) => {
        await client.query(`SELECT set_config('app.user_permission_level', '0', true)`);
        await client.query(`SELECT set_config('app.sender_id', $1, true)`, [phones.l3]);
        await client.query(`SELECT set_config('app.inbox_reclaim', 'on', true)`);
        await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`);
        await client.query(
          `UPDATE whatsapp_inbox SET status = 'received', claimed_at = NULL WHERE message_id = $1`,
          [ids.machine]
        );
      })
    );
    const row = await inboxRow(ids.machine);
    assert(row?.status === "processing", `status became ${row?.status}`);
  });

  await check("SET ROLE scholaragent_app cannot reset processing to received", async () => {
    await expectSqlState("SAF03", () =>
      withSenderTransaction(phones.l3, async (client) => {
        await client.query(`SET LOCAL ROLE scholaragent_app`);
        await client.query(
          `UPDATE whatsapp_inbox SET status = 'received' WHERE message_id = $1`,
          [ids.machine]
        );
      })
    );
  });

  await check("app cannot SET ROLE scholaragent_migrator", async () => {
    await expectDenied(() =>
      withSenderTransaction(phones.l3, (client) => client.query(`SET LOCAL ROLE scholaragent_migrator`))
    );
  });

  await check("app cannot disable the status trigger", async () => {
    await expectDenied(() =>
      withSenderTransaction(phones.l3, (client) =>
        client.query(`ALTER TABLE whatsapp_inbox DISABLE TRIGGER whatsapp_inbox_guard`)
      )
    );
    const row = await inboxRow(ids.machine);
    assert(row?.status === "processing", `status became ${row?.status}`);
  });

  await check("row_security = off does not reset processing to received", async () => {
    // A non-bypass role may set this GUC. Postgres then errors (42501) when a
    // policy would have applied, instead of skipping the policy. Either that
    // or the status trigger (SAF03) is a refusal; the row must stay put.
    let code: string | undefined;
    try {
      await withSenderTransaction(phones.l3, async (client) => {
        await client.query(`SET LOCAL row_security = off`);
        await client.query(
          `UPDATE whatsapp_inbox SET status = 'received' WHERE message_id = $1`,
          [ids.machine]
        );
      });
    } catch (err) {
      code = pgCode(err);
    }
    assert(code === "42501" || code === "SAF03", `expected 42501 or SAF03, got ${code ?? "success"}`);
    const row = await inboxRow(ids.machine);
    assert(row?.status === "processing", `status became ${row?.status}`);
  });

  await check("runtime cannot UPDATE whatsapp_inbox directly", async () => {
    await expectDenied(() =>
      query(`UPDATE whatsapp_inbox SET status = 'received' WHERE message_id = $1`, [ids.machine])
    );
    const row = await inboxRow(ids.machine);
    assert(row?.status === "processing", `status became ${row?.status}`);
  });

  await check("reclaim_stale_inbox resets a stale chat lease with no GUC", async () => {
    const result = await query<{ message_id: string }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      result.rows.some((row) => row.message_id === ids.machine),
      "stale chat row was not reclaimed"
    );
    const row = await inboxRow(ids.machine);
    assert(row?.status === "received", `status is ${row?.status}`);
  });

  await insertInbox(phones.l2, ids.fresh);
  await withSenderTransaction(phones.l2, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = 'processing', claimed_at = now(), attempts = 1
        WHERE message_id = $1`,
      [ids.fresh]
    )
  );
  await insertInbox(phones.l2, ids.document, "document");
  await withSenderTransaction(phones.l2, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = 'processing',
              claimed_at = now() - interval '3 minutes',
              attempts = 1
        WHERE message_id = $1`,
      [ids.document]
    )
  );

  await check("reclaim leaves a fresh lease and a document inside 330s", async () => {
    const result = await query<{ message_id: string }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    const idsReturned = result.rows.map((row) => row.message_id);
    assert(!idsReturned.includes(ids.fresh), "fresh lease was reset");
    assert(!idsReturned.includes(ids.document), "document lease inside 330s was reset");
    assert((await inboxRow(ids.fresh))?.status === "processing", "fresh row left processing");
    assert((await inboxRow(ids.document))?.status === "processing", "document row left processing");
  });

  await check("only release_inbox_lease resets a fresh processing row", async () => {
    await expectDenied(() =>
      withSenderTransaction(phones.l2, (client) =>
        client.query(`SELECT release_inbox_lease($1)`, [ids.fresh])
      )
    );
    const released = await query<{ release_inbox_lease: boolean }>(
      `SELECT release_inbox_lease($1)`,
      [ids.fresh]
    );
    assert(released.rows[0]?.release_inbox_lease === true, "release did not reset the row");
    assert((await inboxRow(ids.fresh))?.status === "received", "fresh row was not received");
    assert((await inboxRow(ids.document))?.status === "processing", "release touched another row");
  });

  await check("app cannot EXECUTE reclaim, release, or purge", async () => {
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT * FROM reclaim_stale_inbox()`))
    );
    await expectDenied(() =>
      withSenderTransaction(phones.l0, (client) =>
        client.query(`SELECT release_inbox_lease($1)`, [ids.l0])
      )
    );
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT purge_whatsapp_inbox()`))
    );
  });

  await insertInbox(phones.l3, ids.ancient);
  await withServiceClient((client) =>
    client.query(
      `UPDATE whatsapp_inbox SET created_at = now() - interval '25 hours' WHERE message_id = $1`,
      [ids.ancient]
    )
  );

  await check("reclaim promotes a 24h-old row to dead and scrubs it", async () => {
    const result = await query<{ message_id: string | null; dead_promoted: number }>(
      `SELECT message_id, dead_promoted FROM reclaim_stale_inbox()`
    );
    assert(
      !result.rows.some((row) => row.message_id === ids.ancient),
      "ancient row was returned as retryable work"
    );
    const promoted = result.rows.reduce((max, row) => Math.max(max, Number(row.dead_promoted) || 0), 0);
    assert(promoted >= 1, `dead_promoted was ${promoted}`);
    const row = await inboxRow(ids.ancient);
    assert(row?.status === "dead", `status is ${row?.status}`);
    assert(row?.last_error === "stuck_timeout", `last_error is ${row?.last_error}`);
    assert(row?.payload?.stub === true, `payload is ${JSON.stringify(row?.payload)}`);
    assert(row?.payload?.messageBody === undefined, "message text survived stuck_timeout");
  });

  await insertInbox(phones.l3, ids.scrub);
  await withSenderTransaction(phones.l3, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = 'processing', claimed_at = now(), attempts = 1
        WHERE message_id = $1`,
      [ids.scrub]
    )
  );

  await check("last_error rejects anything outside ^[a-z0-9_]{1,64}$", async () => {
    await expectSqlState("23514", () =>
      withSenderTransaction(phones.l3, (client) =>
        client.query(
          `UPDATE whatsapp_inbox
              SET status = 'failed', last_error = $2
            WHERE message_id = $1`,
          [ids.scrub, "user said hello"]
        )
      )
    );
    const row = await inboxRow(ids.scrub);
    assert(row?.status === "processing", `rejected last_error still changed status to ${row?.status}`);
    assert(row?.payload?.messageBody === "fixture text", "payload changed on a rejected write");
  });

  await check("scrub runs when app code leaves the message body in place", async () => {
    await withSenderTransaction(phones.l3, (client) =>
      client.query(
        `UPDATE whatsapp_inbox
            SET status = 'done',
                payload = '{"messageBody":"secret student text","caption":"names.pdf"}'::jsonb,
                last_error = 'job_ok'
          WHERE message_id = $1`,
        [ids.scrub]
      )
    );
    const row = await inboxRow(ids.scrub);
    assert(row?.status === "done", `status is ${row?.status}`);
    assert(row?.payload?.stub === true, `payload is ${JSON.stringify(row?.payload)}`);
    assert(row?.payload?.messageBody === undefined, "message text survived done");
    assert(row?.last_error === "job_ok", `last_error is ${row?.last_error}`);
  });

  await check("app cannot move a done row backwards", async () => {
    await expectSqlState("SAF03", () =>
      withSenderTransaction(phones.l3, (client) =>
        client.query(`UPDATE whatsapp_inbox SET status = 'received' WHERE message_id = $1`, [
          ids.scrub,
        ])
      )
    );
  });

  await check("scholaragent_app cannot DELETE whatsapp_inbox", async () => {
    await expectDenied(() =>
      withSenderTransaction(phones.l3, (client) =>
        client.query(`DELETE FROM whatsapp_inbox WHERE message_id = $1`, [ids.l3])
      )
    );
  });

  await insertInbox(phones.l0, ids.purgeKeep);
  await withSenderTransaction(phones.l0, (client) =>
    client.query(`UPDATE whatsapp_inbox SET status = 'processing' WHERE message_id = $1`, [ids.purgeKeep])
  );
  await withSenderTransaction(phones.l0, (client) =>
    client.query(
      `UPDATE whatsapp_inbox SET status = 'done', last_error = 'job_ok' WHERE message_id = $1`,
      [ids.purgeKeep]
    )
  );
  await insertInbox(phones.l0, ids.purgeDone);
  await withSenderTransaction(phones.l0, async (client) => {
    await client.query(`UPDATE whatsapp_inbox SET status = 'processing' WHERE message_id = $1`, [
      ids.purgeDone,
    ]);
    await client.query(
      `UPDATE whatsapp_inbox SET status = 'done', last_error = 'job_ok' WHERE message_id = $1`,
      [ids.purgeDone]
    );
  });
  await withSenderTransaction(unknownSender, async (client) => {
    await client.query(
      `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
       VALUES ($1, $2, 'chat', '{"messageBody":"unknown"}'::jsonb)`,
      [ids.purgeUnknown, unknownSender]
    );
    await client.query(`UPDATE whatsapp_inbox SET status = 'processing' WHERE message_id = $1`, [
      ids.purgeUnknown,
    ]);
    await client.query(`UPDATE whatsapp_inbox SET status = 'done' WHERE message_id = $1`, [
      ids.purgeUnknown,
    ]);
  });
  await insertInbox(phones.l2, ids.purgeFailed);
  await withSenderTransaction(phones.l2, async (client) => {
    await client.query(`UPDATE whatsapp_inbox SET status = 'processing' WHERE message_id = $1`, [
      ids.purgeFailed,
    ]);
    await client.query(
      `UPDATE whatsapp_inbox SET status = 'failed', last_error = 'job_exhausted' WHERE message_id = $1`,
      [ids.purgeFailed]
    );
  });
  await withServiceClient(async (client) => {
    await client.query(
      `UPDATE whatsapp_inbox SET updated_at = now() - interval '25 hours' WHERE message_id = $1`,
      [ids.purgeKeep]
    );
    await client.query(
      `UPDATE whatsapp_inbox SET updated_at = now() - interval '8 days' WHERE message_id = $1`,
      [ids.purgeDone]
    );
    await client.query(
      `UPDATE whatsapp_inbox SET updated_at = now() - interval '25 hours' WHERE message_id = $1`,
      [ids.purgeUnknown]
    );
    await client.query(
      `UPDATE whatsapp_inbox SET updated_at = now() - interval '31 days' WHERE message_id = $1`,
      [ids.purgeFailed]
    );
    await client.query(
      `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, status, payload, updated_at)
       VALUES ($1, $2, 'chat', 'dead', '{"stub":true}'::jsonb, now() - interval '91 days')`,
      [ids.purgeDead, phones.l0]
    );
  });

  await check("purge removes expired metadata and keeps a recent registered done row", async () => {
    const first = await query<{ purge_whatsapp_inbox: number }>(`SELECT purge_whatsapp_inbox()`);
    assert((first.rows[0]?.purge_whatsapp_inbox ?? 0) >= 4, "purge did not remove the expired rows");
    assert((await inboxRow(ids.purgeKeep))?.status === "done", "25h registered done row was purged");
    assert((await inboxRow(ids.purgeDone)) === null, "8-day done row survived");
    assert((await inboxRow(ids.purgeUnknown)) === null, "unknown sender done row survived 24h");
    assert((await inboxRow(ids.purgeFailed)) === null, "31-day failed row survived");
    assert((await inboxRow(ids.purgeDead)) === null, "91-day dead row survived");
    const second = await query<{ purge_whatsapp_inbox: number }>(`SELECT purge_whatsapp_inbox()`);
    const removedAgain = second.rows[0]?.purge_whatsapp_inbox ?? 0;
    assert(removedAgain === 0, `second purge removed ${removedAgain} rows`);
  });

  const capPhone = `155${RUN}9`;
  const unknownCapPhone = `+1997${RUN}01`;
  await withServiceClient((client) =>
    client.query(
      `INSERT INTO users (phone_number, display_name, permission_level)
       VALUES ($1, 'inbox cap', 3)
       ON CONFLICT (phone_number) DO NOTHING`,
      [capPhone]
    )
  );

  await check("registered sender is accepted from 21 through 120", async () => {
    await withServiceClient((client) =>
      client.query(
        `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
         SELECT 'rlsit${RUN}-reg-' || i, $1, 'chat', '{"messageBody":"cap"}'::jsonb
           FROM generate_series(1, 20) AS i`,
        [capPhone]
      )
    );
    await insertInbox(capPhone, `rlsit${RUN}-reg-21`);
    const at21 = await inboxRow(`rlsit${RUN}-reg-21`);
    assert(at21?.status === "received", "registered sender was dropped at 21");
    await withServiceClient((client) =>
      client.query(
        `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
         SELECT 'rlsit${RUN}-reg-b-' || i, $1, 'chat', '{"messageBody":"cap"}'::jsonb
           FROM generate_series(1, 99) AS i`,
        [capPhone]
      )
    );
    const filled = await withServiceClient(async (client) => {
      const result = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM whatsapp_inbox
          WHERE sender_id = $1
            AND created_at > now() - interval '10 minutes'`,
        [capPhone]
      );
      return Number(result.rows[0]?.count ?? 0);
    });
    assert(filled === 120, `expected 120 rows before the high cap, have ${filled}`);
  });

  await check("registered sender above 120 is rejected", async () => {
    await expectSqlState("SAF04", () => insertInbox(capPhone, `rlsit${RUN}-reg-over`));
    assert((await inboxRow(`rlsit${RUN}-reg-over`)) === null, "row was stored past the high cap");
  });

  await check("unknown sender is capped at 20", async () => {
    await withServiceClient((client) =>
      client.query(
        `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
         SELECT 'rlsit${RUN}-unk-' || i, $1, 'chat', '{"messageBody":"cap"}'::jsonb
           FROM generate_series(1, 20) AS i`,
        [unknownCapPhone]
      )
    );
    await expectSqlState("SAF01", () => insertInbox(unknownCapPhone, `rlsit${RUN}-unk-over`));
    assert((await inboxRow(`rlsit${RUN}-unk-over`)) === null, "unknown sender stored a 21st row");
  });

  await check("global flood cap does not block a sender who is already in users", async () => {
    const existing = await withServiceClient(async (client) => {
      const result = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM whatsapp_inbox
          WHERE created_at > now() - interval '1 minute'`
      );
      return Number(result.rows[0]?.count ?? 0);
    });
    const need = Math.max(0, 300 - existing);
    if (need > 0) {
      await withServiceClient((client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           SELECT 'flood${RUN}-' || i,
                  '+1998${RUN}' || lpad(i::text, 4, '0'),
                  'chat',
                  '{"messageBody":"flood"}'::jsonb
             FROM generate_series(1, $1::int) AS i`,
          [need]
        )
      );
    }
    await expectSqlState("SAF02", () =>
      withSenderTransaction(`+1998${RUN}9999`, (client) =>
        client.query(
          `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
           VALUES ($1, $2, 'chat', '{"messageBody":"blocked"}'::jsonb)`,
          [`flood${RUN}-blocked`, `+1998${RUN}9999`]
        )
      )
    );
    await insertInbox(phones.l0, `rlsit${RUN}-registered-during-flood`);
    const saved = await inboxRow(`rlsit${RUN}-registered-during-flood`);
    assert(saved?.status === "received", "registered sender was rejected by the global cap");
  });
}

async function plantProcessing(
  senderId: string,
  messageId: string,
  kind: "chat" | "document",
  attempts: number,
  claimedAt: "now" | "stale-chat" | "stale-document"
): Promise<void> {
  await insertInbox(senderId, messageId, kind);
  const claimed =
    claimedAt === "now"
      ? "now()"
      : claimedAt === "stale-chat"
        ? "now() - interval '3 minutes'"
        : "now() - interval '6 minutes'";
  await withSenderTransaction(senderId, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = 'processing', claimed_at = ${claimed}, attempts = $2
        WHERE message_id = $1`,
      [messageId, attempts]
    )
  );
}

async function whatsappOutbox(): Promise<void> {
  console.log(chalk.bold("\n  whatsapp_outbox\n"));

  const sender = phones.l3;
  const other = phones.l2;
  const base = `rlsit${RUN}-ob`;
  const poison = {
    retry: `rlsit${RUN}-poison-retry`,
    chat: `rlsit${RUN}-poison-chat`,
    docOk: `rlsit${RUN}-poison-doc-ok`,
    doc: `rlsit${RUN}-poison-doc`,
    live: `rlsit${RUN}-poison-live`,
    released: `rlsit${RUN}-poison-released`,
    ancient: `rlsit${RUN}-poison-ancient`,
  };

  await check("chat retry under the attempt budget is still reclaimed", async () => {
    await plantProcessing(sender, poison.retry, "chat", 4, "stale-chat");
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      result.rows.some((row) => row.message_id === poison.retry),
      "chat row under the budget was not returned"
    );
    const row = await inboxRow(poison.retry);
    assert(row?.status === "received", `status is ${row?.status}`);
    assert(row?.last_error == null, `last_error is ${row?.last_error}`);
  });

  await check("chat row at the attempt budget is dead immediately", async () => {
    await plantProcessing(sender, poison.chat, "chat", 5, "stale-chat");
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      !result.rows.some((row) => row.message_id === poison.chat),
      "exhausted chat row was returned as work"
    );
    const row = await inboxRow(poison.chat);
    assert(row?.status === "dead", `status is ${row?.status}`);
    assert(row?.last_error === "attempts_exhausted", `last_error is ${row?.last_error}`);
    assert(row?.payload?.stub === true, "exhausted row was not scrubbed");
    assert(row?.payload?.messageBody === undefined, "message text survived attempts_exhausted");
  });

  await check("document retry under the attempt budget is still reclaimed", async () => {
    await plantProcessing(other, poison.docOk, "document", 2, "stale-document");
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      result.rows.some((row) => row.message_id === poison.docOk),
      "document row under the budget was not returned"
    );
    assert((await inboxRow(poison.docOk))?.status === "received", "document retry was not reset");
  });

  await check("document row at the attempt budget is dead immediately", async () => {
    await plantProcessing(other, poison.doc, "document", 3, "stale-document");
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      !result.rows.some((row) => row.message_id === poison.doc),
      "exhausted document row was returned as work"
    );
    const row = await inboxRow(poison.doc);
    assert(row?.status === "dead", `status is ${row?.status}`);
    assert(row?.last_error === "attempts_exhausted", `last_error is ${row?.last_error}`);
  });

  await check("a fresh lease at the budget stays in flight", async () => {
    await plantProcessing(sender, poison.live, "chat", 5, "now");
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      !result.rows.some((row) => row.message_id === poison.live),
      "in-flight last attempt was reclaimed"
    );
    const row = await inboxRow(poison.live);
    assert(row?.status === "processing", `status is ${row?.status}`);
    assert(row?.last_error == null, `last_error is ${row?.last_error}`);
  });

  await check("a released row at the budget is dead on the next reclaim", async () => {
    await plantProcessing(sender, poison.released, "chat", 5, "now");
    const released = await query<{ release_inbox_lease: boolean }>(
      `SELECT release_inbox_lease($1)`,
      [poison.released]
    );
    assert(released.rows[0]?.release_inbox_lease === true, "lease was not released");
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      !result.rows.some((row) => row.message_id === poison.released),
      "released exhausted row was returned as work"
    );
    const row = await inboxRow(poison.released);
    assert(row?.status === "dead", `status is ${row?.status}`);
    assert(row?.last_error === "attempts_exhausted", `last_error is ${row?.last_error}`);
  });

  await check("24h backstop still marks stuck_timeout", async () => {
    await insertInbox(sender, poison.ancient);
    await withServiceClient((client) =>
      client.query(
        `UPDATE whatsapp_inbox
            SET created_at = now() - interval '25 hours', attempts = 1
          WHERE message_id = $1`,
        [poison.ancient]
      )
    );
    const result = await query<{ message_id: string | null }>(
      `SELECT message_id FROM reclaim_stale_inbox()`
    );
    assert(
      !result.rows.some((row) => row.message_id === poison.ancient),
      "24h row was returned as work"
    );
    const row = await inboxRow(poison.ancient);
    assert(row?.status === "dead", `status is ${row?.status}`);
    assert(row?.last_error === "stuck_timeout", `last_error is ${row?.last_error}`);
  });

  await check("claim_stuck_notices lists budget and timeout deaths only", async () => {
    const result = await query<{ message_id: string }>(
      `SELECT message_id FROM claim_stuck_notices(100000)`
    );
    const ids = result.rows.map((row) => row.message_id);
    assert(ids.includes(poison.chat), "attempts_exhausted row was not listed");
    assert(ids.includes(poison.ancient), "stuck_timeout row was not listed");
    assert(!ids.includes(poison.retry), "a live retry was listed for a stuck notice");
    await withSenderTransaction(sender, (client) =>
      client.query(
        `INSERT INTO whatsapp_outbox
           (idempotency_key, base_key, sequence, sender_id, inbox_message_id, kind, body)
         VALUES ($1, $2, 1, $3, $4, 'stuck', 'notice-fixture')`,
        [`${poison.chat}:stuck:1`, `${poison.chat}:stuck`, sender, poison.chat]
      )
    );
    const again = await query<{ message_id: string }>(
      `SELECT message_id FROM claim_stuck_notices(100000)`
    );
    assert(
      !again.rows.some((row) => row.message_id === poison.chat),
      "a row that already has a stuck group was listed again"
    );
  });

  await check("runtime cannot read or write whatsapp_outbox", async () => {
    await expectDenied(() => query(`SELECT body FROM whatsapp_outbox WHERE base_key = $1`, [base]));
    await expectDenied(() =>
      query(
        `INSERT INTO whatsapp_outbox
           (idempotency_key, base_key, sequence, sender_id, kind, body)
         VALUES ($1, $2, 1, $3, 'assistant', 'runtime')`,
        [`${base}:1`, base, sender]
      )
    );
    await expectDenied(() =>
      query(`UPDATE whatsapp_outbox SET body = 'runtime' WHERE base_key = $1`, [`${poison.chat}:stuck`])
    );
    await expectDenied(() => query(`DELETE FROM whatsapp_outbox WHERE base_key = $1`, [`${poison.chat}:stuck`]));
  });

  await check("app reads its own outbox body; runtime table privilege is not required", async () => {
    const body = await withSenderTransaction(sender, async (client) => {
      const result = await client.query<{ body: string }>(
        `SELECT body FROM whatsapp_outbox WHERE idempotency_key = $1`,
        [`${poison.chat}:stuck:1`]
      );
      return result.rows[0]?.body;
    });
    assert(body === "notice-fixture", "sender transaction could not read the outbox body");
  });

  await check("chunk 2 is rejected until chunk 1 exists", async () => {
    await expectSqlState("SAF06", () =>
      withSenderTransaction(sender, (client) =>
        client.query(
          `INSERT INTO whatsapp_outbox
             (idempotency_key, base_key, sequence, sender_id, kind, body)
           VALUES ($1, $2, 2, $3, 'assistant', 'chunk-2')`,
          [`${base}:2`, base, sender]
        )
      )
    );
  });

  await check("a mismatched idempotency key is rejected", async () => {
    await expectSqlState("SAF07", () =>
      withSenderTransaction(sender, (client) =>
        client.query(
          `INSERT INTO whatsapp_outbox
             (idempotency_key, base_key, sequence, sender_id, kind, body)
           VALUES ($1, $2, 1, $3, 'assistant', 'chunk-1')`,
          [`${base}:wrong`, base, sender]
        )
      )
    );
  });

  await withSenderTransaction(sender, async (client) => {
    await client.query(
      `INSERT INTO whatsapp_outbox
         (idempotency_key, base_key, sequence, sender_id, kind, body)
       VALUES ($1, $2, 1, $3, 'assistant', 'chunk-1')`,
      [`${base}:1`, base, sender]
    );
    await client.query(
      `INSERT INTO whatsapp_outbox
         (idempotency_key, base_key, sequence, sender_id, kind, body)
       VALUES ($1, $2, 2, $3, 'assistant', 'chunk-2')`,
      [`${base}:2`, base, sender]
    );
  });

  await check("chunk 2 cannot be sent before chunk 1", async () => {
    await expectSqlState("SAF05", () =>
      withSenderTransaction(sender, (client) =>
        client.query(
          `UPDATE whatsapp_outbox SET status = 'sending', claimed_at = now() WHERE idempotency_key = $1`,
          [`${base}:2`]
        )
      )
    );
    const first = await withSenderTransaction(sender, async (client) => {
      const result = await client.query<{ status: string }>(
        `UPDATE whatsapp_outbox
            SET status = 'sending', claimed_at = now()
          WHERE idempotency_key = $1
          RETURNING status`,
        [`${base}:1`]
      );
      return result.rows[0]?.status;
    });
    assert(first === "sending", `chunk 1 status is ${first}`);
    await expectSqlState("SAF05", () =>
      withSenderTransaction(sender, (client) =>
        client.query(
          `UPDATE whatsapp_outbox SET status = 'sending' WHERE idempotency_key = $1`,
          [`${base}:2`]
        )
      )
    );
  });

  await check("sent scrubs the body and then the next chunk may be claimed", async () => {
    await withSenderTransaction(sender, (client) =>
      client.query(
        `UPDATE whatsapp_outbox
            SET status = 'sent', body = 'still-here'
          WHERE idempotency_key = $1`,
        [`${base}:1`]
      )
    );
    const row = await withServiceClient(async (client) => {
      const result = await client.query<{ status: string; body: string | null }>(
        `SELECT status, body FROM whatsapp_outbox WHERE idempotency_key = $1`,
        [`${base}:1`]
      );
      return result.rows[0];
    });
    assert(row?.status === "sent", `status is ${row?.status}`);
    assert(row?.body == null, "sent row kept its body");
    const second = await withSenderTransaction(sender, async (client) => {
      const result = await client.query<{ status: string }>(
        `UPDATE whatsapp_outbox SET status = 'sending', claimed_at = now()
          WHERE idempotency_key = $1 RETURNING status`,
        [`${base}:2`]
      );
      return result.rows[0]?.status;
    });
    assert(second === "sending", `chunk 2 status is ${second}`);
  });

  await check("app cannot reset a sending chunk; release_outbox_lease can", async () => {
    await expectSqlState("SAF03", () =>
      withSenderTransaction(sender, (client) =>
        client.query(`UPDATE whatsapp_outbox SET status = 'pending' WHERE idempotency_key = $1`, [
          `${base}:2`,
        ])
      )
    );
    await expectDenied(() =>
      withSenderTransaction(sender, (client) =>
        client.query(`SELECT release_outbox_lease($1)`, [`${base}:2`])
      )
    );
    const released = await query<{ release_outbox_lease: boolean }>(
      `SELECT release_outbox_lease($1)`,
      [`${base}:2`]
    );
    assert(released.rows[0]?.release_outbox_lease === true, "outbox lease was not released");
    const row = await withServiceClient(async (client) => {
      const result = await client.query<{ status: string; body: string | null }>(
        `SELECT status, body FROM whatsapp_outbox WHERE idempotency_key = $1`,
        [`${base}:2`]
      );
      return result.rows[0];
    });
    assert(row?.status === "pending", `status is ${row?.status}`);
    assert(row?.body === "chunk-2", "release dropped the chunk body");
  });

  await check("the attempt past the budget becomes dead without a send", async () => {
    const budgetBase = `rlsit${RUN}-ob-budget`;
    await withSenderTransaction(sender, (client) =>
      client.query(
        `INSERT INTO whatsapp_outbox
           (idempotency_key, base_key, sequence, sender_id, kind, body)
         VALUES ($1, $2, 1, $3, 'assistant', 'budget-chunk')`,
        [`${budgetBase}:1`, budgetBase, sender]
      )
    );
    await withServiceClient((client) =>
      client.query(`UPDATE whatsapp_outbox SET attempts = 5 WHERE idempotency_key = $1`, [
        `${budgetBase}:1`,
      ])
    );
    const claimed = await withSenderTransaction(sender, async (client) => {
      const result = await client.query<{ status: string; body: string | null; attempts: number }>(
        `UPDATE whatsapp_outbox
            SET status = 'sending', claimed_at = now()
          WHERE idempotency_key = $1
          RETURNING status, body, attempts`,
        [`${budgetBase}:1`]
      );
      return result.rows[0];
    });
    assert(claimed?.status === "dead", `status is ${claimed?.status}`);
    assert(claimed?.attempts === 6, `attempts is ${claimed?.attempts}`);
    assert(claimed?.body == null, "dead row kept its body");
  });

  await check("another sender and L1 cannot see the outbox row", async () => {
    const foreign = await withSenderTransaction(other, (client) =>
      client.query(`SELECT 1 FROM whatsapp_outbox WHERE base_key = $1`, [base])
    );
    assert(foreign.rowCount === 0, "another sender read the outbox row");
    const l1 = await withRlsTransaction(1, (client) =>
      client.query(`SELECT 1 FROM whatsapp_outbox WHERE base_key = $1`, [base])
    );
    assert(l1.rowCount === 0, "L1 read the outbox row");
    const empty = await withAppRoleTransaction((client) =>
      client.query(`SELECT 1 FROM whatsapp_outbox WHERE base_key = $1`, [base])
    );
    assert(empty.rowCount === 0, "empty GUC read the outbox row");
    const l0 = await withRlsTransaction(0, (client) =>
      client.query<{ idempotency_key: string }>(
        `SELECT idempotency_key FROM whatsapp_outbox WHERE base_key = $1 ORDER BY sequence`,
        [base]
      )
    );
    sameSet(
      l0.rows.map((row) => row.idempotency_key),
      [`${base}:1`, `${base}:2`]
    );
  });

  await check("L0 cannot update another sender's outbox row", async () => {
    const updated = await withRlsTransaction(0, (client) =>
      client.query(`UPDATE whatsapp_outbox SET attempts = 9 WHERE idempotency_key = $1`, [`${base}:1`])
    );
    assert(updated.rowCount === 0, `L0 updated ${updated.rowCount} outbox rows`);
  });

  await check("app cannot delete or execute outbox recovery functions", async () => {
    await expectDenied(() =>
      withSenderTransaction(sender, (client) =>
        client.query(`DELETE FROM whatsapp_outbox WHERE idempotency_key = $1`, [`${base}:2`])
      )
    );
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT * FROM reclaim_stale_outbox()`))
    );
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT purge_whatsapp_outbox()`))
    );
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT * FROM claim_stuck_notices(1)`))
    );
  });

  await check("purge removes an old dead chunk and keeps a fresh one", async () => {
    const oldKey = `rlsit${RUN}-ob-old:1`;
    await withServiceClient((client) =>
      client.query(
        `INSERT INTO whatsapp_outbox
           (idempotency_key, base_key, sequence, sender_id, kind, status, updated_at)
         VALUES ($1, $2, 1, $3, 'apology', 'dead', now() - interval '91 days')`,
        [oldKey, `rlsit${RUN}-ob-old`, sender]
      )
    );
    const removed = await query<{ purge_whatsapp_outbox: number }>(`SELECT purge_whatsapp_outbox()`);
    assert(Number(removed.rows[0]?.purge_whatsapp_outbox) >= 1, "purge removed nothing");
    const gone = await withServiceClient(async (client) => {
      const result = await client.query(`SELECT 1 FROM whatsapp_outbox WHERE idempotency_key = $1`, [
        oldKey,
      ]);
      return result.rowCount;
    });
    assert(gone === 0, "old dead chunk survived purge");
    const kept = await withServiceClient(async (client) => {
      const result = await client.query(`SELECT 1 FROM whatsapp_outbox WHERE idempotency_key = $1`, [
        `${base}:2`,
      ]);
      return result.rowCount;
    });
    assert(kept === 1, "fresh chunk was purged");
  });
}

async function uploadJobs(): Promise<void> {
  console.log(chalk.bold("\n  upload_jobs\n"));

  const listed = await query<{ id: string; phone_number: string }>(
    `SELECT id, phone_number FROM users WHERE phone_number = ANY($1::text[])`,
    [[phones.l0, phones.l1, phones.l1peer]]
  );
  const byPhone = new Map(listed.rows.map((row) => [row.phone_number, row.id]));
  const l0 = byPhone.get(phones.l0);
  const l1 = byPhone.get(phones.l1);
  const peer = byPhone.get(phones.l1peer);
  assert(l0 && l1 && peer, "fixture user ids missing");

  const visibleId = randomUUID();
  const claimId = randomUUID();
  const bytes = Buffer.from("rls-fixture");

  async function insertJob(userId: string, level: 0 | 1, id: string): Promise<void> {
    await withUserTransaction(userId, level, (client) =>
      client.query(
        `INSERT INTO upload_jobs (
           id, uploaded_by, file_bytes, mime_type, filename, classification_level, size_bytes
         ) VALUES ($1, $2, $3, 'text/plain', 'rls-fixture.txt', $4, $5)`,
        [id, userId, bytes, level, bytes.length]
      )
    );
  }

  await check("the uploader can read the job status and not the bytes", async () => {
    await insertJob(l1, 1, visibleId);
    const seen = await withUserTransaction(l1, 1, (client) =>
      client.query<{ status: string }>(`SELECT status FROM upload_jobs WHERE id = $1`, [visibleId])
    );
    assert(seen.rows[0]?.status === "queued", "owner did not see the queued job");
    await expectDenied(() =>
      withUserTransaction(l1, 1, (client) =>
        client.query(`SELECT file_bytes FROM upload_jobs WHERE id = $1`, [visibleId])
      )
    );
  });

  await check("another L1 cannot see the job, and an empty GUC sees nothing", async () => {
    const other = await withUserTransaction(peer, 1, (client) =>
      client.query(`SELECT id FROM upload_jobs WHERE id = $1`, [visibleId])
    );
    assert(other.rowCount === 0, "peer L1 read the job");
    const l1Only = await withRlsTransaction(1, (client) =>
      client.query(`SELECT id FROM upload_jobs WHERE id = $1`, [visibleId])
    );
    assert(l1Only.rowCount === 0, "L1 without a user id read the job");
    const empty = await withAppRoleTransaction((client) =>
      client.query(`SELECT id FROM upload_jobs WHERE id = $1`, [visibleId])
    );
    assert(empty.rowCount === 0, "empty GUC read the job");
  });

  await check("L0 can read another user's job status", async () => {
    const seen = await withRlsTransaction(0, (client) =>
      client.query<{ id: string }>(`SELECT id FROM upload_jobs WHERE id = $1`, [visibleId])
    );
    assert(seen.rows[0]?.id === visibleId, "L0 did not see the job");
    const asUser = await withUserTransaction(l0, 0, (client) =>
      client.query(`SELECT id FROM upload_jobs WHERE id = $1`, [visibleId])
    );
    assert(asUser.rowCount === 1, "L0 user transaction did not see the job");
  });

  await check("the app role cannot insert a job for someone else or a terminal status", async () => {
    await expectDenied(() =>
      withUserTransaction(l1, 1, (client) =>
        client.query(
          `INSERT INTO upload_jobs (
             id, uploaded_by, file_bytes, mime_type, filename, classification_level, size_bytes
           ) VALUES ($1, $2, $3, 'text/plain', 'rls-fixture.txt', 1, $4)`,
          [randomUUID(), l0, bytes, bytes.length]
        )
      )
    );
    await expectDenied(() =>
      withUserTransaction(l1, 1, (client) =>
        client.query(
          `INSERT INTO upload_jobs (
             id, uploaded_by, status, file_bytes, mime_type, filename, classification_level, size_bytes
           ) VALUES ($1, $2, 'failed', $3, 'text/plain', 'rls-fixture.txt', 1, $4)`,
          [randomUUID(), l1, bytes, bytes.length]
        )
      )
    );
  });

  await check("the app role cannot update, delete, or execute worker functions", async () => {
    await expectDenied(() =>
      withUserTransaction(l1, 1, (client) =>
        client.query(`UPDATE upload_jobs SET attempts = 9 WHERE id = $1`, [visibleId])
      )
    );
    await expectDenied(() =>
      withUserTransaction(l1, 1, (client) =>
        client.query(`DELETE FROM upload_jobs WHERE id = $1`, [visibleId])
      )
    );
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT * FROM claim_upload_job($1)`, [visibleId]))
    );
    await expectDenied(() =>
      withAppRoleTransaction((client) => client.query(`SELECT purge_upload_jobs()`))
    );
    await expectDenied(() => query(`UPDATE upload_jobs SET attempts = 9 WHERE id = $1`, [visibleId]));
  });

  await check("claim returns the bytes once and complete scrubs them", async () => {
    await insertJob(l1, 1, claimId);
    const first = await query<{ attempts: number; file_bytes: Buffer }>(
      `SELECT attempts, file_bytes FROM claim_upload_job($1)`,
      [claimId]
    );
    assert(first.rowCount === 1, "claim returned no row");
    assert(first.rows[0]?.attempts === 1, "claim did not increment attempts");
    assert(first.rows[0]?.file_bytes.equals(bytes), "claim did not return the staged bytes");
    const second = await query(`SELECT id FROM claim_upload_job($1)`, [claimId]);
    assert(second.rowCount === 0, "a second claim returned a row");
    const done = await query<{ complete_upload_job: boolean }>(
      `SELECT complete_upload_job($1, $1, 1) AS complete_upload_job`,
      [claimId]
    );
    assert(done.rows[0]?.complete_upload_job === true, "complete did not settle the row");
    const stored = await withServiceClient(async (client) => {
      const result = await client.query<{ status: string; file_bytes: Buffer | null }>(
        `SELECT status, file_bytes FROM upload_jobs WHERE id = $1`,
        [claimId]
      );
      return result.rows[0];
    });
    assert(stored?.status === "completed", "job was not completed");
    assert(stored?.file_bytes === null, "completed job kept its bytes");
  });

  await check("a terminal update scrubs bytes even when the writer forgets", async () => {
    const id = randomUUID();
    await withServiceClient((client) =>
      client.query(
        `INSERT INTO upload_jobs (
           id, uploaded_by, status, file_bytes, mime_type, filename, classification_level, size_bytes
         ) VALUES ($1, $2, 'processing', $3, 'text/plain', 'rls-fixture.txt', 1, $4)`,
        [id, l1, bytes, bytes.length]
      )
    );
    await withServiceClient((client) =>
      client.query(`UPDATE upload_jobs SET status = 'failed', error_code = 'ingest_failed' WHERE id = $1`, [
        id,
      ])
    );
    const stored = await withServiceClient(async (client) => {
      const result = await client.query<{ file_bytes: Buffer | null }>(
        `SELECT file_bytes FROM upload_jobs WHERE id = $1`,
        [id]
      );
      return result.rows[0]?.file_bytes ?? null;
    });
    assert(stored === null, "failed job kept its bytes");
  });

  await check("an eleventh in-flight job is rejected", async () => {
    for (let i = 0; i < 10; i += 1) {
      await insertJob(peer, 1, randomUUID());
    }
    await expectSqlState("UPL01", () => insertJob(peer, 1, randomUUID()));
  });

  await check("purge drops an old completed job and keeps a recent failure", async () => {
    const oldCompleted = randomUUID();
    const recentFailed = randomUUID();
    const oldFailed = randomUUID();
    const staged = Buffer.from("rls-fixture");
    await withServiceClient(async (client) => {
      for (const id of [oldCompleted, recentFailed, oldFailed]) {
        await client.query(
          `INSERT INTO upload_jobs (
             id, uploaded_by, status, file_bytes, mime_type, filename, classification_level, size_bytes
           ) VALUES ($1, $2, 'processing', $3, 'text/plain', 'rls-fixture.txt', 1, $4)`,
          [id, l0, staged, staged.length]
        );
      }
      await client.query(`UPDATE upload_jobs SET status = 'completed' WHERE id = $1`, [oldCompleted]);
      await client.query(
        `UPDATE upload_jobs SET status = 'failed', error_code = 'ingest_failed' WHERE id = ANY($1::uuid[])`,
        [[recentFailed, oldFailed]]
      );
      await client.query(
        `UPDATE upload_jobs SET updated_at = now() - interval '8 days' WHERE id = ANY($1::uuid[])`,
        [[oldCompleted, recentFailed]]
      );
      await client.query(
        `UPDATE upload_jobs SET updated_at = now() - interval '31 days' WHERE id = $1`,
        [oldFailed]
      );
    });
    const removed = await query<{ purge_upload_jobs: number }>(`SELECT purge_upload_jobs()`);
    assert(Number(removed.rows[0]?.purge_upload_jobs) >= 2, "purge removed fewer than two rows");
    const left = await withServiceClient(async (client) => {
      const result = await client.query<{ id: string }>(
        `SELECT id FROM upload_jobs WHERE id = ANY($1::uuid[])`,
        [[oldCompleted, recentFailed, oldFailed]]
      );
      return result.rows.map((row) => row.id);
    });
    sameSet(left, [recentFailed]);
  });
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  ScholarAgent multi-table RLS integration\n"));
  console.log(chalk.dim(`  fixture marker ${MARKER}\n`));

  try {
    await seed();
    await identities();
    await knowledgeAndDocuments();
    await chatHistory();
    await userMemories();
    await usersRegistry();
    await auditAndGaps();
    await whatsappInbox();
    await whatsappOutbox();
    await uploadJobs();
  } finally {
    try {
      await cleanup();
    } catch (err) {
      console.error(chalk.red("  fixture cleanup failed:"), err);
      process.exitCode = 1;
    }
    await closePool();
  }

  const failed = checks.filter((c) => !c.ok);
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
  console.error(chalk.red("\n  RLS integration failed:"), err);
  void closePool().finally(() => process.exit(1));
});
