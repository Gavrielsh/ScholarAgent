// Apply pending SQL migrations in filename order.
// Usage: npm run migrate
//
// Domain-separated files, applied in filename order:
//   001_extensions_and_roles   extensions + scholaragent_{migrator,runtime,app}
//   002_corpus_and_retrieval   knowledge_base, ingested_documents, cascade
//   003_users_chat_and_ops     users, chat_history, user_memories, audit_logs, knowledge_gaps
//   004_rls_policies_and_grants ENABLE/FORCE RLS, policies, explicit GRANT/REVOKE
//   005_rls_chat_and_grants_hardening L0/L1 staff-report scope; L2/L3 own-sender only
//   006_whatsapp_inbox         durable inbound accept-record, FORCE RLS, sweeper functions
//   007_whatsapp_outbox        per-chunk outbound rows, FORCE RLS, attempt-budget reclaim
//   008_upload_jobs            HTTP upload jobs, FORCE RLS, claim/scrub/purge
//   009_embedding_identity     knowledge_base model stamp; legacy rows fail closed
//   010_hebrew_lexical         content_tsv folds Hebrew clitics, niqqud, punctuation
//
// The whole run holds one session advisory lock on a single connection:
//   pg_advisory_lock(1095973203, 1296648807)
// That pair is MIGRATION_ADVISORY_LOCK_A/B in migrations/checksum.ts. It is
// not derived from hashtext, so it does not collide with the transaction
// locks inside 006 and 008. The wait is bounded by MIGRATE_LOCK_TIMEOUT_MS
// (a positive integer, default 30000) via SET LOCAL lock_timeout, which ends
// with the lock transaction. The session lock itself is released in finally.
//
// Each applied file's SHA-256 is stored on schema_migrations.checksum. The
// hash normalizes CR/LF to LF. The SQL executed is the original file, plus
// a checksum UPDATE that starts with a newline and a semicolon so a trailing
// comment cannot swallow it. A NULL checksum is a legacy row and is filled
// without re-executing. A different checksum stops the run before later files.
// MIGRATIONS_DIR overrides the directory (default: this folder).
//
// First boot connects as the Docker bootstrap superuser (DATABASE_URL, with
// DATABASE_MIGRATOR_URL unset or also the superuser). Later runs may use
// DATABASE_MIGRATOR_URL. Password changes require a superuser: the migrator is
// NOCREATEROLE and can change only its own password. See docs/applying_006.md.
// Direct connections only. A transaction-mode pooler would strand this lock.

import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import dotenv from "dotenv";
import { Client } from "pg";

import { parsePositiveInt } from "@/lib/core/env";

import {
  advisoryLockSql,
  advisoryUnlockSql,
  checksumStampSql,
  migrationAction,
  migrationChecksum,
  missingAppliedVersions,
  versionFromFilename,
} from "./checksum";

dotenv.config({ path: ".env.local" });

const SCRIPT_DIR =
  typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;

function assertSqlIdentifier(name: string, source: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error(`${source} ${JSON.stringify(name)} is not a plain SQL identifier.`);
  }
  return name;
}

function migrationsDir(): string {
  const override = process.env.MIGRATIONS_DIR?.trim();
  return override ? resolve(override) : SCRIPT_DIR;
}

function isLockTimeout(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "55P03";
}

async function applyRolePassword(
  client: Client,
  role: string,
  password: string | undefined
): Promise<void> {
  const trimmed = password?.trim();
  if (!trimmed) return;
  const ident = assertSqlIdentifier(role, "role");
  const escapedPass = trimmed.replace(/'/g, "''");
  await client.query(
    `DO $do$ BEGIN EXECUTE format('ALTER ROLE %I WITH PASSWORD %L', '${ident}', '${escapedPass}'); END $do$;`
  );
  console.log(`[role] password set for ${ident}`);
}

async function acquireMigrationLock(client: Client, timeoutMs: number): Promise<void> {
  try {
    await client.query(advisoryLockSql(timeoutMs));
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (isLockTimeout(err)) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for the migration advisory lock ` +
          "(1095973203, 1296648807). Another migrate is still running."
      );
    }
    throw err;
  }
}

async function resetRole(client: Client): Promise<void> {
  try {
    await client.query("RESET ROLE");
  } catch {
    // A failed file leaves the transaction aborted. ROLLBACK already ran.
  }
}

async function applyFile(client: Client, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await resetRole(client);
  }
}

async function main(): Promise<void> {
  const connectionString =
    process.env.DATABASE_MIGRATOR_URL?.trim() || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_MIGRATOR_URL or DATABASE_URL is not set.");
  }

  const timeoutMs = parsePositiveInt(process.env.MIGRATE_LOCK_TIMEOUT_MS, DEFAULT_LOCK_TIMEOUT_MS);
  const directory = migrationsDir();
  const client = new Client({ connectionString });
  let locked = false;

  try {
    await client.connect();
    await acquireMigrationLock(client, timeoutMs);
    locked = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    await client.query(`
      ALTER TABLE schema_migrations
        ADD COLUMN IF NOT EXISTS checksum TEXT;
    `);

    const filenames = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
    const { rows } = await client.query<{ version: string; checksum: string | null }>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version;"
    );
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));
    const missing = missingAppliedVersions([...applied.keys()], filenames);
    if (missing.length > 0) {
      throw new Error(
        `Applied migration version(s) missing from ${directory}: ${missing.join(", ")}. ` +
          "Refusing to continue."
      );
    }

    for (const filename of filenames) {
      const version = versionFromFilename(filename);
      const sql = await readFile(join(directory, filename), "utf8");
      const checksum = migrationChecksum(sql);
      const action = migrationAction(applied.has(version) ? applied.get(version) : undefined, checksum);

      if (action === "mismatch") {
        throw new Error(
          `Checksum mismatch for applied migration ${version}. ` +
            "The file no longer matches schema_migrations.checksum. Refusing to run this file or any later file."
        );
      }
      if (action === "skip") {
        console.log(`[skip] ${filename} — already applied`);
        continue;
      }
      if (action === "backfill") {
        await client.query(
          `UPDATE schema_migrations SET checksum = $1 WHERE version = $2 AND checksum IS NULL`,
          [checksum, version]
        );
        console.log(`[backfill] ${filename} — recorded checksum`);
        continue;
      }

      console.log(`[run]  ${filename}`);
      await applyFile(client, sql + checksumStampSql(version, checksum));
      console.log(`[done] ${filename}`);
    }

    const actor = await client.query<{ rolname: string; rolsuper: boolean }>(
      `SELECT rolname, rolsuper FROM pg_roles WHERE rolname = current_user`
    );
    const roleName = actor.rows[0]?.rolname ?? "unknown";
    const wantsPassword = Boolean(
      process.env.PG_MIGRATOR_PASSWORD?.trim() || process.env.PG_RUNTIME_PASSWORD?.trim()
    );
    if (actor.rows[0]?.rolsuper !== true) {
      if (wantsPassword) {
        console.warn(
          `[role] skipped password changes. Connected as ${roleName}, which is not a superuser. ` +
            `scholaragent_migrator is NOCREATEROLE and cannot ALTER ROLE scholaragent_runtime ` +
            `(SQLSTATE 42501). SQL migrations were applied. Rotate passwords as the bootstrap ` +
            `superuser; see docs/applying_006.md.`
        );
      }
    } else {
      await applyRolePassword(client, "scholaragent_migrator", process.env.PG_MIGRATOR_PASSWORD);
      await applyRolePassword(client, "scholaragent_runtime", process.env.PG_RUNTIME_PASSWORD);
    }

    console.log("All migrations complete.");
  } finally {
    if (locked) {
      await client.query(advisoryUnlockSql()).catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
