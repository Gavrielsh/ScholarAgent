/**
 * Live check that Hebrew lexical normalization meets the right chunk and
 * does not cross RLS.
 *
 *   npm run test:hebrew
 *
 * Fixtures use a nonce so the existing corpus cannot satisfy the query.
 * Deletes those rows in finally.
 *
 * Requires a migrated database and the runtime / migrator DSNs.
 */

import { randomUUID } from "node:crypto";

import chalk from "chalk";
import dotenv from "dotenv";

import { closePool, querySimilarDocumentsByStrategy, withServiceClient } from "@/lib/core/db";
import { normalizeHebrewLexical } from "@/lib/core/hebrewLexical";

dotenv.config({ path: ".env.local" });

const RUN = `heb_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const IDENTITY = "hebrew:lexical:768";
const STEM = "קסמלוזק";
const POINTED = "קַסְמְלוֹזְק";
const CANTILLATED = "ק\u0591סמלוזק";
const PREFIXED = `ה${STEM}`;
const GERSHAYIM = "זק״תסמ";
const JOINED = "זקתסמ";
const MAQAF = "קסמלו־זקת";
const SPACED = "קסמלו זקת";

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

const PARITY = [
  "המלגה",
  "במלגה",
  "למלגה",
  "והמלגה",
  "מלגה",
  "שלום",
  "בן",
  "הבן",
  "כלב",
  "הבית",
  "ילדים",
  "מלגות",
  "מַלְגָה",
  "מ\u0591לגה",
  "דו״ח",
  'דו"ח',
  "דוח",
  "ג׳ונס",
  "ג'ונס",
  "תל־אביב",
  "תל-אביב",
  "תל אביב",
  "מלגה scholarship 4,500",
  "מוקד 03-5550199",
  "בתאריך 2026-11-18",
  "don't",
  "scholarships",
  "budget or travel and expenses not frozen",
];

async function insertRow(id: string, content: string, classification: number): Promise<void> {
  await withServiceClient((client) =>
    client.query(
      `INSERT INTO knowledge_base (id, content, metadata, classification_level, is_parent)
       VALUES ($1::uuid, $2, jsonb_build_object('heb_lex', $3::text), $4, false)`,
      [id, content, RUN, classification]
    )
  );
}

async function cleanup(): Promise<void> {
  await withServiceClient((client) =>
    client.query(`DELETE FROM knowledge_base WHERE metadata->>'heb_lex' = $1`, [RUN])
  );
}

async function search(query: string, level: 0 | 3): Promise<string[]> {
  const found = await querySimilarDocumentsByStrategy(
    query,
    new Array(768).fill(0),
    IDENTITY,
    level,
    "sparse",
    { limit: 5, overfetch: 5 }
  );
  return found.map((row) => row.id.toLowerCase());
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  Hebrew lexical retrieval\n"));
  const l0Id = randomUUID();
  const l3Id = randomUUID();
  const l0 = l0Id.toLowerCase();
  const l3 = l3Id.toLowerCase();

  await insertRow(l0Id, `${PREFIXED} ${GERSHAYIM} ${MAQAF}`, 0);
  await insertRow(l3Id, `${POINTED} ${JOINED} ${SPACED}`, 3);

  await check("stored chunk text keeps niqqud", async () => {
    const stored = await withServiceClient(async (client) => {
      const result = await client.query<{ content: string }>(
        `SELECT content FROM knowledge_base WHERE id = $1::uuid`,
        [l3Id]
      );
      return result.rows[0]?.content ?? "";
    });
    assert(stored.includes(POINTED), "pointed text was rewritten in content");
  });

  await check("SQL hebrew_lexical_text matches the JavaScript normalizer", async () => {
    const js = PARITY.map((input) => normalizeHebrewLexical(input));
    const rows = await withServiceClient(async (client) => {
      const result = await client.query<{
        input: string;
        sql_text: string;
        sql_vector: string;
        js_vector: string;
      }>(
        `SELECT input,
                public.hebrew_lexical_text(input) AS sql_text,
                to_tsvector('simple', public.hebrew_lexical_text(input))::text AS sql_vector,
                to_tsvector('simple', js)::text AS js_vector
           FROM UNNEST($1::text[], $2::text[]) AS sample(input, js)`,
        [PARITY, js]
      );
      return result.rows;
    });
    assert(rows.length === PARITY.length, `parity returned ${rows.length} rows`);
    for (const row of rows) {
      const expected = normalizeHebrewLexical(row.input);
      assert(row.sql_text === expected, `text mismatch for ${row.input}: sql=${row.sql_text} js=${expected}`);
      assert(row.sql_vector === row.js_vector, `tsvector mismatch for ${row.input}`);
    }
  });

  await check("a surface lexeme outranks the same lexeme stored only as a stripped clitic", async () => {
    const ranks = await withServiceClient(async (client) => {
      const result = await client.query<{ surface_rank: number; stripped_rank: number }>(
        `SELECT ts_rank_cd(public.hebrew_lexical_vector('לגה'), websearch_to_tsquery('simple', 'לגה')) AS surface_rank,
                ts_rank_cd(public.hebrew_lexical_vector('מלגה'), websearch_to_tsquery('simple', 'לגה')) AS stripped_rank`
      );
      return result.rows[0];
    });
    assert(ranks, "rank query returned no row");
    assert(
      Number(ranks.surface_rank) > Number(ranks.stripped_rank),
      `expected surface ${ranks.surface_rank} to outrank stripped ${ranks.stripped_rank}`
    );
    const weights = await withServiceClient(async (client) => {
      const result = await client.query<{ vector: string }>(
        `SELECT public.hebrew_lexical_vector('המלגה')::text AS vector`
      );
      return result.rows[0]?.vector ?? "";
    });
    // Weight D is the default and is omitted from a tsvector's text form.
    assert(/'המלגה':\d+A/.test(weights), `surface weight missing in ${weights}`);
    assert(/'מלגה':\d+(?![A-C])/.test(weights), `stripped weight missing in ${weights}`);
  });

  const queries = [STEM, PREFIXED, POINTED, CANTILLATED, GERSHAYIM, JOINED, MAQAF, SPACED];
  for (const query of queries) {
    await check(`L3 ${query} returns the L3 chunk and not the L0 chunk`, async () => {
      const ids = await search(query, 3);
      assert(ids.includes(l3), `L3 chunk missing for ${query}: ${ids.join(",")}`);
      assert(!ids.includes(l0), `L0 chunk leaked for ${query}: ${ids.join(",")}`);
    });
  }

  await check("L0 can see both the prefixed chunk and the unprefixed chunk", async () => {
    const ids = await search(PREFIXED, 0);
    assert(ids.includes(l0), `L0 chunk missing: ${ids.join(",")}`);
    assert(ids.includes(l3), `L3 chunk missing from L0: ${ids.join(",")}`);
  });
}

main()
  .catch((err) => {
    console.error(chalk.red("\n  Hebrew lexical checks failed:"), err instanceof Error ? err.message : err);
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
