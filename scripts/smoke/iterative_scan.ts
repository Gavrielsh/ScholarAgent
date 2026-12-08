/**
 * Live check that HNSW post-filtering under-fills without iterative scan,
 * and that the production dense path fills LIMIT without crossing RLS.
 *
 *   npm run test:iterative-scan
 *
 * Plants 60 L0 rows nearer than 5 L3 rows (past the default ef_search of 40)
 * and deletes them in finally. The off-control forces the HNSW index with
 * enable_seqscan=off inside its own transaction and does not change ef_search.
 *
 * Requires a migrated database and the runtime / migrator DSNs.
 */

import { randomUUID } from "node:crypto";

import chalk from "chalk";
import dotenv from "dotenv";
import { Client } from "pg";

import { closePool, DENSE_SQL, querySimilarDocumentsByStrategy, withServiceClient } from "@/lib/core/db";

dotenv.config({ path: ".env.local" });

const RUN = `scan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const MODEL = "scan:iterative:768";
const NEARER_L0 = 60;
const L3_COUNT = 5;
const LIMIT = 5;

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

/** Query direction. Every L0 row is a tiny, unique step off this axis. */
function queryVector(): number[] {
  const vector = new Array<number>(768).fill(0);
  vector[0] = 1;
  return vector;
}

/**
 * Unique and strictly nearer than any L3 row. Cosine with the query is about
 * 0.99995. Identical vectors made the HNSW graph return L3 rows inside ef_search.
 */
function nearerL0(index: number): number[] {
  const vector = new Array<number>(768).fill(0);
  const axis = (index % 767) + 1;
  vector[0] = 1;
  vector[axis] = 0.01;
  const norm = Math.sqrt(1 + 0.0001);
  vector[0] /= norm;
  vector[axis] /= norm;
  return vector;
}

/** Cosine with the query is 0.2, so all 60 L0 rows outrank these. */
function fartherL3(index: number): number[] {
  const vector = new Array<number>(768).fill(0);
  vector[0] = 0.2;
  vector[index + 1] = Math.sqrt(1 - 0.04);
  return vector;
}

function literal(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

async function insertRows(
  rows: Array<{ id: string; classification: number; vector: number[] }>
): Promise<void> {
  await withServiceClient((client) =>
    client.query(
      `INSERT INTO knowledge_base (
         id, content, metadata, classification_level, embedding, is_parent,
         embedding_model, embedding_dimensions
       )
       SELECT u.id::uuid,
              'iterative scan fixture',
              jsonb_build_object('scan_it', $2::text),
              u.classification,
              u.embedding::vector,
              false,
              $3,
              768
         FROM UNNEST($1::uuid[], $4::int[], $5::text[]) AS u(id, classification, embedding)`,
      [
        rows.map((row) => row.id),
        RUN,
        MODEL,
        rows.map((row) => row.classification),
        rows.map((row) => literal(row.vector)),
      ]
    )
  );
}

async function cleanup(): Promise<void> {
  await withServiceClient((client) =>
    client.query(`DELETE FROM knowledge_base WHERE metadata->>'scan_it' = $1`, [RUN])
  );
}

function runtimeUrl(): string {
  const value = process.env.DATABASE_URL?.trim();
  assert(value, "DATABASE_URL is unset");
  return value;
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  Iterative HNSW scan\n"));

  const l0Ids = Array.from({ length: NEARER_L0 }, () => randomUUID());
  const l3Ids = Array.from({ length: L3_COUNT }, () => randomUUID());
  const query = queryVector();
  const l0Set = new Set(l0Ids.map((id) => id.toLowerCase()));
  const l3Set = new Set(l3Ids.map((id) => id.toLowerCase()));

  await insertRows([
    ...l0Ids.map((id, index) => ({ id, classification: 0, vector: nearerL0(index) })),
    ...l3Ids.map((id, index) => ({ id, classification: 3, vector: fartherL3(index) })),
  ]);

  const client = new Client({ connectionString: runtimeUrl() });
  await client.connect();
  try {
    await check(
      "with iterative scan off, 60 nearer L0 rows under-fill an L3 LIMIT 5 on the HNSW index",
      async () => {
        await client.query("BEGIN");
        let found: { rows: Array<{ id: string }> };
        try {
          await client.query("SELECT set_config('app.user_permission_level', '3', true)");
          await client.query("SET LOCAL ROLE scholaragent_app");
          // The classification btree can satisfy the RLS predicate and then sort
          // a handful of L3 rows, which never touches HNSW. For this control only,
          // leave the distance-ordered HNSW scan as the usable plan. ef_search
          // stays at the server default of 40, and none of this is session-level.
          await client.query("SET LOCAL enable_seqscan = off");
          await client.query("SET LOCAL enable_bitmapscan = off");
          await client.query("SET LOCAL enable_sort = off");
          await client.query("SELECT set_config('hnsw.iterative_scan', 'off', true)");
          const explained = await client.query<Record<string, string>>(`EXPLAIN ${DENSE_SQL}`, [
            literal(query),
            LIMIT,
            MODEL,
          ]);
          const plan = explained.rows.map((row) => Object.values(row).join(" ")).join("\n");
          assert(
            plan.includes("knowledge_base_embedding_hnsw_idx"),
            `HNSW index was not used:\n${plan}`
          );
          found = await client.query<{ id: string }>(DENSE_SQL, [literal(query), LIMIT, MODEL]);
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
        }
        const l3Hits = found.rows.filter((row) => l3Set.has(row.id.toLowerCase())).length;
        assert(
          found.rows.length < LIMIT,
          `expected under-fill, got ${found.rows.length} rows (${l3Hits} of them L3)`
        );
        assert(
          found.rows.every((row) => !l0Set.has(row.id.toLowerCase())),
          "L3 scan returned an L0 row"
        );
        assert(
          found.rows.filter((row) => l3Set.has(row.id.toLowerCase())).length < L3_COUNT,
          "off-scan already returned every L3 row"
        );
      }
    );

    await check("a committed iterative scan does not stick to the connection", async () => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
      await client.query("COMMIT");
      const show = await client.query("SHOW hnsw.iterative_scan");
      const mode = String(Object.values(show.rows[0] ?? {})[0] ?? "");
      assert(mode === "off", `scan mode leaked as ${mode}`);
    });
  } finally {
    await client.end();
  }

  await check("production dense retrieval returns the 5 L3 rows and no L0 row", async () => {
    const found = await querySimilarDocumentsByStrategy(
      "iterative scan probe",
      query,
      MODEL,
      3,
      "dense",
      { limit: LIMIT, overfetch: LIMIT }
    );
    const ids = found.map((row) => row.id.toLowerCase());
    assert(ids.length === L3_COUNT, `expected ${L3_COUNT} rows, got ${ids.length}`);
    assert(ids.every((id) => l3Set.has(id)), `unexpected ids ${ids.join(",")}`);
    assert(ids.every((id) => !l0Set.has(id)), "production dense retrieval returned an L0 row");
  });
}

main()
  .catch((err) => {
    console.error(chalk.red("\n  Iterative scan checks failed:"), err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup().catch((err) => {
      console.error(chalk.red("  fixture cleanup failed:"), err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
    await closePool().catch(() => undefined);
    const failed = checks.filter((item) => !item.ok);
    console.log();
    if (process.exitCode || failed.length > 0) {
      console.log(chalk.red.bold(`  ✗ ${failed.length}/${checks.length} checks failed.`));
      process.exit(1);
    }
    console.log(chalk.bold.green(`  ✓ ${checks.length} checks passed.`));
  });
