/**
 * Live checks for the migration advisory lock and checksums.
 *
 *   npm run test:migrations
 *
 * Creates a throwaway database as the bootstrap superuser (CREATEDB or
 * superuser) and drops it in finally. Does not edit migrations 001–008 and
 * does not rewrite checksums in the caller's database.
 *
 * CI points DATABASE_URL at postgres://postgres:postgres@localhost/scholaragent
 * for this step, the same override Apply Migrations uses. Role-password env
 * vars are blanked on child processes so a superuser migrate cannot ALTER ROLE
 * on the shared cluster.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import chalk from "chalk";
import dotenv from "dotenv";
import { Client } from "pg";

dotenv.config({ path: ".env.local" });

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const databases: string[] = [];
let admin: Client | null = null;
const tempDirs: string[] = [];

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

function redact(text: string): string {
  return text.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://***");
}

function quoteIdent(name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new Error(`Refusing to quote database name ${JSON.stringify(name)}.`);
  }
  return `"${name}"`;
}

function adminUrl(): string {
  const value = process.env.DATABASE_URL?.trim() || process.env.DATABASE_MIGRATOR_URL?.trim();
  if (!value) throw new Error("DATABASE_URL or DATABASE_MIGRATOR_URL is unset");
  return value;
}

function urlForDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

function runMigrate(
  databaseUrl: string,
  extra: Record<string, string | undefined>,
  onOutput?: (text: string) => void
): Promise<{ code: number; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.DATABASE_URL = databaseUrl;
  env.DATABASE_MIGRATOR_URL = databaseUrl;
  // Blank, not deleted: dotenv and --env-file must not refill these from
  // .env.local. ALTER ROLE is cluster-wide.
  env.PG_MIGRATOR_PASSWORD = "";
  env.PG_RUNTIME_PASSWORD = "";
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "migrations/run.ts"], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    const append = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      if (output.length > 200_000) output = output.slice(-100_000);
      onOutput?.(text);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 120_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: redact(output) });
    });
  });
}

async function createDatabase(base: string): Promise<{ name: string; url: string }> {
  const name = `sa_mig_${randomBytes(4).toString("hex")}`;
  if (!admin) throw new Error("admin connection is not open");
  await admin.query(`CREATE DATABASE ${quoteIdent(name)}`);
  databases.push(name);
  return { name, url: urlForDatabase(base, name) };
}

async function withDatabase<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function writeMigrations(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sa-mig-"));
  tempDirs.push(dir);
  await Promise.all(
    Object.entries(files).map(([filename, sql]) => writeFile(path.join(dir, filename), sql))
  );
  return dir;
}

function stamp(version: string): string {
  return (
    `INSERT INTO schema_migrations (version) VALUES ('${version}')\n` +
    `  ON CONFLICT (version) DO NOTHING;`
  );
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  Migration locks and checksums\n"));
  const base = adminUrl();
  admin = new Client({ connectionString: base, connectionTimeoutMillis: 5_000 });
  await admin.connect();
  const role = await admin.query<{ rolsuper: boolean; rolcreatedb: boolean }>(
    `SELECT rolsuper, rolcreatedb FROM pg_roles WHERE rolname = current_user`
  );
  const privileges = role.rows[0];
  if (!privileges?.rolsuper && !privileges?.rolcreatedb) {
    throw new Error(
      "test:migrations needs a superuser or CREATEDB role. Point DATABASE_URL at the bootstrap superuser."
    );
  }

  await check("a fresh database applies every migration file and a second run only skips", async () => {
    // Same discovery rule as migrations/run.ts, so adding a migration never
    // needs a matching edit here.
    const expected = (await readdir(path.join(process.cwd(), "migrations")))
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => file.slice(0, -".sql".length));
    const { url } = await createDatabase(base);
    const first = await runMigrate(url, {});
    assert(first.code === 0, `first migrate exited ${first.code}\n${first.output}`);
    const applied = await withDatabase(url, async (client) => {
      const result = await client.query<{ version: string; checksum: string | null; applied_at: Date }>(
        `SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version`
      );
      return result.rows;
    });
    const versions = applied.map((row) => row.version);
    assert(
      versions.join() === expected.join(),
      `expected ${expected.length} versions (${expected.join(", ")}), saw ${versions.length} (${versions.join(", ")})`
    );
    assert(
      applied.every((row) => row.version.endsWith(".sql") === false && /^[0-9a-f]{64}$/.test(row.checksum ?? "")),
      "a fresh migrate left a checksum unset"
    );
    const stamps = applied.map((row) => row.applied_at.toISOString());
    const second = await runMigrate(url, {});
    assert(second.code === 0, `second migrate exited ${second.code}\n${second.output}`);
    assert(!second.output.includes("[run]"), "second migrate re-executed a file");
    assert(second.output.includes("[skip]"), "second migrate did not skip");
    const again = await withDatabase(url, async (client) => {
      const result = await client.query<{ applied_at: Date }>(
        `SELECT applied_at FROM schema_migrations ORDER BY version`
      );
      return result.rows.map((row) => row.applied_at.toISOString());
    });
    assert(again.join() === stamps.join(), "skip rewrote applied_at");
  });

  await check("NULL checksums are backfilled without re-executing", async () => {
    const { url } = await createDatabase(base);
    const first = await runMigrate(url, {});
    assert(first.code === 0, `migrate exited ${first.code}\n${first.output}`);
    const before = await withDatabase(url, async (client) => {
      await client.query(`UPDATE schema_migrations SET checksum = NULL`);
      const result = await client.query<{ version: string; checksum: string | null; applied_at: Date }>(
        `SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version`
      );
      return result.rows;
    });
    assert(before.every((row) => row.checksum === null), "checksums were not cleared");
    const backfill = await runMigrate(url, {});
    assert(backfill.code === 0, `backfill exited ${backfill.code}\n${backfill.output}`);
    assert(backfill.output.includes("[backfill]"), "backfill did not record checksums");
    assert(!backfill.output.includes("[run]"), "backfill re-executed a file");
    const after = await withDatabase(url, async (client) => {
      const result = await client.query<{ checksum: string | null; applied_at: Date }>(
        `SELECT checksum, applied_at FROM schema_migrations ORDER BY version`
      );
      return result.rows;
    });
    assert(after.every((row) => /^[0-9a-f]{64}$/.test(row.checksum ?? "")), "backfill left a NULL checksum");
    assert(
      after.map((row) => row.applied_at.toISOString()).join() ===
        before.map((row) => row.applied_at.toISOString()).join(),
      "backfill rewrote applied_at"
    );
  });

  await check("a trailing comment and a missing semicolon still stamp the checksum", async () => {
    const dir = await writeMigrations({
      "001_nosemi.sql":
        "CREATE TABLE nosemi_probe (id int);\n" +
        "INSERT INTO schema_migrations (version) VALUES ('001_nosemi') ON CONFLICT (version) DO NOTHING",
      "002_comment.sql":
        "CREATE TABLE comment_probe (id int);\n" +
        "INSERT INTO schema_migrations (version) VALUES ('002_comment') ON CONFLICT (version) DO NOTHING;\n" +
        "-- trailing comment",
    });
    const { url } = await createDatabase(base);
    const result = await runMigrate(url, { MIGRATIONS_DIR: dir });
    assert(result.code === 0, `migrate exited ${result.code}\n${result.output}`);
    const rows = await withDatabase(url, (client) =>
      client.query<{ version: string; checksum: string | null }>(
        `SELECT version, checksum FROM schema_migrations ORDER BY version`
      )
    );
    assert(rows.rowCount === 2, `expected 2 rows, saw ${rows.rowCount}`);
    assert(
      rows.rows.every((row) => /^[0-9a-f]{64}$/.test(row.checksum ?? "")),
      "stamp was commented out or never ran"
    );
  });

  await check("a changed file fails closed and does not run later SQL", async () => {
    const dir = await writeMigrations({
      "001_mismatch.sql":
        "CREATE TABLE mismatch_probe (note text);\n" +
        "INSERT INTO mismatch_probe (note) VALUES ('original');\n" +
        stamp("001_mismatch"),
    });
    const { url } = await createDatabase(base);
    const first = await runMigrate(url, { MIGRATIONS_DIR: dir });
    assert(first.code === 0, `first migrate exited ${first.code}\n${first.output}`);
    const stored = await withDatabase(url, async (client) => {
      const result = await client.query<{ checksum: string }>(
        `SELECT checksum FROM schema_migrations WHERE version = '001_mismatch'`
      );
      return result.rows[0]?.checksum;
    });
    await writeFile(
      path.join(dir, "001_mismatch.sql"),
      "CREATE TABLE mismatch_probe (note text);\n" +
        "INSERT INTO mismatch_probe (note) VALUES ('changed');\n" +
        stamp("001_mismatch")
    );
    await writeFile(
      path.join(dir, "002_later.sql"),
      "CREATE TABLE later_probe (id int);\n" + stamp("002_later")
    );
    const second = await runMigrate(url, { MIGRATIONS_DIR: dir });
    assert(second.code !== 0, "mismatch migrate exited 0");
    assert(second.output.includes("Checksum mismatch"), second.output);
    assert(second.output.includes("001_mismatch"), "mismatch did not name the version");
    assert(!second.output.includes("[run]  002_later.sql"), "a later file ran after the mismatch");
    const state = await withDatabase(url, async (client) => {
      const note = await client.query<{ note: string }>(`SELECT note FROM mismatch_probe`);
      const checksum = await client.query<{ checksum: string }>(
        `SELECT checksum FROM schema_migrations WHERE version = '001_mismatch'`
      );
      const later = await client.query(`SELECT to_regclass('public.later_probe') AS name`);
      return {
        note: note.rows[0]?.note,
        checksum: checksum.rows[0]?.checksum,
        later: later.rows[0]?.name,
      };
    });
    assert(state.note === "original", `probe note is ${state.note}`);
    assert(state.checksum === stored, "mismatch rewrote the stored checksum");
    assert(state.later === null, "later_probe was created after the mismatch");
  });

  await check("a recorded version with no file fails closed", async () => {
    const dir = await writeMigrations({
      "001_kept.sql": "CREATE TABLE kept_probe (id int);\n" + stamp("001_kept"),
    });
    const { url } = await createDatabase(base);
    const first = await runMigrate(url, { MIGRATIONS_DIR: dir });
    assert(first.code === 0, `migrate exited ${first.code}\n${first.output}`);
    await withDatabase(url, (client) =>
      client.query(`INSERT INTO schema_migrations (version) VALUES ('009_gone')`)
    );
    const second = await runMigrate(url, { MIGRATIONS_DIR: dir });
    assert(second.code !== 0, "missing-file migrate exited 0");
    assert(second.output.includes("009_gone"), second.output);
  });

  await check("two concurrent migrates serialize and apply the fixture once", async () => {
    const dir = await writeMigrations({
      "001_sleep.sql":
        "CREATE TABLE sleep_probe (id int PRIMARY KEY);\n" +
        "INSERT INTO sleep_probe (id) VALUES (1);\n" +
        "SELECT pg_sleep(2);\n" +
        stamp("001_sleep"),
    });
    const { url } = await createDatabase(base);
    const [left, right] = await Promise.all([
      runMigrate(url, { MIGRATIONS_DIR: dir }),
      runMigrate(url, { MIGRATIONS_DIR: dir }),
    ]);
    assert(left.code === 0, `first migrate exited ${left.code}\n${left.output}`);
    assert(right.code === 0, `second migrate exited ${right.code}\n${right.output}`);
    const runs = [left, right].filter((item) => item.output.includes("[run]"));
    const skips = [left, right].filter((item) => item.output.includes("[skip]"));
    assert(runs.length === 1, `expected one runner, saw ${runs.length}`);
    assert(skips.length === 1, `expected one skip, saw ${skips.length}`);
    const count = await withDatabase(url, async (client) => {
      const result = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM sleep_probe`);
      return result.rows[0]?.count;
    });
    assert(count === "1", `sleep_probe rows ${count}`);
  });

  await check("a short lock timeout fails while another migrate holds the lock", async () => {
    const dir = await writeMigrations({
      "001_hold.sql":
        "CREATE TABLE hold_probe (id int);\n" +
        "SELECT pg_sleep(3);\n" +
        stamp("001_hold"),
    });
    const { url } = await createDatabase(base);
    let sawRun = false;
    const holder = runMigrate(url, { MIGRATIONS_DIR: dir }, (text) => {
      if (text.includes("[run]")) sawRun = true;
    });
    const started = Date.now();
    while (!sawRun && Date.now() - started < 20_000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert(sawRun, "holder did not print [run] after taking the lock");
    const waiter = await runMigrate(url, { MIGRATIONS_DIR: dir, MIGRATE_LOCK_TIMEOUT_MS: "500" });
    const held = await holder;
    assert(waiter.code !== 0, "waiter acquired the lock");
    assert(waiter.output.includes("migration advisory lock"), waiter.output);
    assert(waiter.output.includes("500ms"), waiter.output);
    assert(held.code === 0, `holder exited ${held.code}\n${held.output}`);
  });
}

main()
  .catch((err) => {
    console.error(chalk.red("\n  Migration lock checks failed:"), err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (admin) {
      for (const name of databases) {
        await admin
          .query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [name])
          .catch(() => undefined);
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`).catch(() => undefined);
      }
      await admin.end().catch(() => undefined);
    }
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    const failed = checks.filter((item) => !item.ok);
    console.log();
    if (process.exitCode || failed.length > 0) {
      console.log(chalk.red.bold(`  ✗ ${failed.length}/${checks.length} checks failed.`));
      process.exit(1);
    }
    console.log(chalk.bold.green(`  ✓ ${checks.length} checks passed.`));
  });
