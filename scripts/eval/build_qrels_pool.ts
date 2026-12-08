/**
 * build_qrels_pool.ts — build the annotation pool for the retrieval benchmark.
 *
 * Runs the active retrieval arms over every golden-dataset query with RLS
 * BYPASSED, takes the union of what they return, and writes one candidate per
 * line to scripts/eval/data/qrels.jsonl with `grade: null` for a human to fill in.
 * R5 is included only when a cross-encoder is configured.
 *
 * RLS is bypassed deliberately. Pooling under a tier would truncate the relevant
 * set to what that tier can see, and recall would then be measured against a
 * set that varies by query — making arms incomparable. The pool spans every
 * classification level; the *benchmark* runs under each tier.
 *
 * Re-running merges: existing grades are preserved and only genuinely new
 * candidates are appended with `grade: null`. Annotation work is never lost.
 *
 *   npm run qrels:pool
 *   npm run qrels:pool -- --depth 30
 *
 * Requires DATABASE_URL and GEMINI_API_KEY (queries must be embedded).
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import dotenv from "dotenv";

import { assertCorpusEmbeddingIdentity } from "@/lib/core/db";
import { currentEmbeddingIdentity } from "@/lib/domain/ingestion/embeddings";
import { activeArmIds, embedQueryOnce, poolCandidates } from "@/lib/domain/retrieval/retrievalArms";
import { chunkSourcePath } from "./data/golden_dataset";
import { parseDatasetArgs } from "./data/evalArgs";
import { loadEvalRun } from "./data/loadEvalRun";
import type { QrelCandidate } from "./data/qrels";

dotenv.config({ path: ".env.local" });

// package.json declares no "type", so Node parses this as ESM (no __dirname)
// while tsx compiles it to CommonJS (no import.meta). Support both.
const SCRIPT_DIR =
  typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_POOL_DEPTH = 20;
const EXCERPT_CHARS = 400;

function parseDepth(argv: string[]): number {
  const i = argv.indexOf("--depth");
  if (i === -1) return DEFAULT_POOL_DEPTH;
  const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`--depth needs a positive integer, got ${JSON.stringify(argv[i + 1])}`);
  }
  return parsed;
}

/** Existing grades, keyed "queryId\u0000chunkId", so a re-run cannot lose them. */
async function loadExistingGrades(qrelsPath: string): Promise<Map<string, QrelCandidate>> {
  const existing = new Map<string, QrelCandidate>();
  let raw: string;
  try {
    raw = await readFile(qrelsPath, "utf-8");
  } catch {
    return existing;
  }

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as QrelCandidate;
    existing.set(`${parsed.queryId}\u0000${parsed.chunkId}`, parsed);
  }
  return existing;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const depth = parseDepth(argv);
  const evalRun = await loadEvalRun(parseDatasetArgs(argv, SCRIPT_DIR));
  const records = evalRun.records;

  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set. Put it in .env.local.");
  }

  await assertCorpusEmbeddingIdentity(currentEmbeddingIdentity());

  const byTier = records.reduce<Record<string, number>>((acc, r) => {
    acc[r.tierLabel] = (acc[r.tierLabel] ?? 0) + 1;
    return acc;
  }, {});

  console.log(chalk.bold.green("\n  Building qrels annotation pool"));
  console.log(`  Dataset    : ${evalRun.datasetPath}`);
  console.log(`  Qrels      : ${evalRun.qrelsPath}`);
  console.log(`  Queries    : ${records.length}  (${Object.entries(byTier).sort().map(([t, n]) => `${t}:${n}`).join("  ")})`);
  const arms = activeArmIds();
  console.log(`  Arms       : ${arms.join(", ")}`);
  console.log(`  Pool depth : ${depth} per arm (union, RLS bypassed)\n`);

  const existing = await loadExistingGrades(evalRun.qrelsPath);
  if (existing.size > 0) {
    const judged = [...existing.values()].filter((c) => c.grade !== null).length;
    console.log(chalk.cyan(`  Merging with existing pool: ${existing.size} rows, ${judged} already judged\n`));
  }

  const rows: QrelCandidate[] = [];
  let newCandidates = 0;
  let unretrievable = 0;

  for (const [idx, record] of records.entries()) {
    process.stdout.write(
      chalk.gray(`  [${String(idx + 1).padStart(2)}/${records.length}] ${record.id} … `)
    );

    const embedded = await embedQueryOnce(record.question);
    if (!embedded) {
      unretrievable++;
      console.log(chalk.yellow("skipped (query produced no embedding)"));
      continue;
    }

    // R4's judge is intentionally omitted here: the pool only needs the
    // candidate set, and calling an LLM per query would make pooling cost money
    // and vary between runs. Without a judge R4 falls back to R3's ordering,
    // which contributes the same candidate ids. R5 is pooled only when
    // configured, and a provider error throws before this file is rewritten.
    const pool = await poolCandidates(embedded, {
      limit: depth,
      poolDepth: depth,
      permissionLevel: "bypass",
    });

    const expected = new Set(record.expectedDocFilenames);

    for (const [chunkId, { doc, ranks }] of pool) {
      const key = `${record.id}\u0000${chunkId}`;
      const prior = existing.get(key);
      const sourcePath = chunkSourcePath(doc.metadata);
      rows.push({
        queryId: record.id,
        chunkId,
        // Never pre-filled from the dataset's document-level expectations:
        // in_expected_doc carries that hint instead, so an automatic guess is
        // never mistaken for a human judgement.
        grade: prior?.grade ?? null,
        classificationLevel: doc.classificationLevel,
        arms: ranks,
        excerpt: doc.text.slice(0, EXCERPT_CHARS).replace(/\s+/g, " ").trim(),
        source_path: sourcePath,
        query_tier: record.tierLabel,
        in_expected_doc: sourcePath !== null && expected.has(sourcePath),
      });
      if (!prior) newCandidates++;
    }

    console.log(chalk.green(`${pool.size} candidates`));
  }

  await mkdir(path.dirname(evalRun.qrelsPath), { recursive: true });
  await writeFile(evalRun.qrelsPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");

  const judged = rows.filter((r) => r.grade !== null).length;
  const pending = rows.length - judged;

  console.log(chalk.bold.green("\n  Pool written."));
  console.log(`  File            : ${evalRun.qrelsPath}`);
  console.log(`  Total rows      : ${rows.length}`);
  console.log(`  New this run    : ${newCandidates}`);
  console.log(`  Already judged  : ${judged}`);
  console.log(chalk.bold(`  Awaiting grades : ${pending}`));

  const inExpected = rows.filter((r) => r.in_expected_doc).length;
  const fromCorpus = rows.filter((r) => r.source_path).length;
  console.log(`  In expected doc : ${inExpected}  (dataset says these documents should be retrieved)`);
  console.log(`  From corpus     : ${fromCorpus} of ${rows.length}  (rest are seeded canaries or other content)`);
  const tierCount = rows.reduce<Record<number, number>>((acc, r) => {
    acc[r.classificationLevel] = (acc[r.classificationLevel] ?? 0) + 1;
    return acc;
  }, {});
  console.log(`  By chunk tier   : ${Object.entries(tierCount).sort().map(([l, n]) => `L${l}:${n}`).join("  ")}`);
  if (unretrievable > 0) {
    console.log(chalk.yellow(`  Queries skipped : ${unretrievable} (no embedding)`));
  }

  console.log(
    [
      "",
      "  Next: set every \"grade\" to 0, 1 or 2.",
      "    0 — irrelevant to the question",
      "    1 — partially relevant / related background",
      "    2 — directly answers the question",
      "",
      chalk.dim("  Metrics will refuse to run while any grade is still null: an unjudged"),
      chalk.dim("  chunk counts as irrelevant, which penalises arms unequally depending"),
      chalk.dim("  on which unjudged chunks each one happens to favour."),
      "",
    ].join("\n")
  );
}

main().catch((err) => {
  console.error(chalk.red("\n  Failed to build qrels pool:"), err);
  process.exit(1);
});
