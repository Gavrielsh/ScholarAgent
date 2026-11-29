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
    await client.query(`DELETE FROM users WHERE phone_number = ANY($1::text[])`, [allPhones]);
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
