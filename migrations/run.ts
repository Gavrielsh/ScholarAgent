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
//
// First boot connects as the Docker bootstrap superuser (DATABASE_URL, with
// DATABASE_MIGRATOR_URL unset or also the superuser). Later runs may use
// DATABASE_MIGRATOR_URL. Password changes require a superuser: the migrator is
// NOCREATEROLE and can change only its own password. See docs/applying_006.md.

import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import dotenv from "dotenv";
import { Pool } from "pg";

dotenv.config({ path: ".env.local" });

const SCRIPT_DIR =
  typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));

function assertSqlIdentifier(name: string, source: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error(`${source} ${JSON.stringify(name)} is not a plain SQL identifier.`);
  }
  return name;
}

async function applyRolePassword(
  pool: Pool,
  role: string,
  password: string | undefined
): Promise<void> {
  const trimmed = password?.trim();
  if (!trimmed) return;
  const ident = assertSqlIdentifier(role, "role");
  const escapedPass = trimmed.replace(/'/g, "''");
  await pool.query(
    `DO $do$ BEGIN EXECUTE format('ALTER ROLE %I WITH PASSWORD %L', '${ident}', '${escapedPass}'); END $do$;`
  );
  console.log(`[role] password set for ${ident}`);
}

async function main(): Promise<void> {
  const connectionString =
    process.env.DATABASE_MIGRATOR_URL?.trim() || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_MIGRATOR_URL or DATABASE_URL is not set.");
  }

  const pool = new Pool({ connectionString });

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ DEFAULT now()
      );
    `);

    const { rows } = await pool.query<{ version: string }>(
      "SELECT version FROM schema_migrations ORDER BY version;"
    );
    const applied = new Set(rows.map((r) => r.version));

    const files = (await readdir(SCRIPT_DIR)).filter((f) => f.endsWith(".sql")).sort();

    for (const file of files) {
      const version = file.replace(".sql", "");
      if (applied.has(version)) {
        console.log(`[skip] ${file} — already applied`);
        continue;
      }

      const sql = await readFile(join(SCRIPT_DIR, file), "utf-8");
      console.log(`[run]  ${file}`);
      const client = await pool.connect();
      try {
        await client.query(sql);
      } finally {
        try {
          await client.query("RESET ROLE");
        } catch {
          // Connection may already be aborted; release() still returns it.
        }
        client.release();
      }
      console.log(`[done] ${file}`);
    }

    const actor = await pool.query<{ rolname: string; rolsuper: boolean }>(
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
      await applyRolePassword(pool, "scholaragent_migrator", process.env.PG_MIGRATOR_PASSWORD);
      await applyRolePassword(pool, "scholaragent_runtime", process.env.PG_RUNTIME_PASSWORD);
    }

    console.log("All migrations complete.");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
