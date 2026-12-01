/**
 * Live checks that incompatible embedding identities are not mixed.
 *
 *   npm run test:embeddings
 *
 * Plants rows on the migrated database through the service connection and
 * deletes every fixture in finally, including when a check throws. Later CI
 * steps (test:rls, eval:seed) must see the corpus this script found.
 *
 * Requires DATABASE_URL (runtime) and DATABASE_MIGRATOR_URL (migrator) after
 * migration 009. Does not call an embedding provider.
 */

import { randomUUID } from "node:crypto";

import chalk from "chalk";
import dotenv from "dotenv";
import { Client } from "pg";

import {
  closePool,
  querySimilarDocumentsByStrategy,
  querySimilarDocumentsByStrategyBypassRls,
  replaceStaleChunkEmbeddings,
  withServiceClient,
} from "@/lib/core/db";

dotenv.config({ path: ".env.local" });

const RUN = `emb_${randomBytesHex()}`;
const MODEL_A = "gemini:gemini-embedding-001:768";
const MODEL_B = "mock:mock:768";
const LEGACY = "legacy:unversioned:768";

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];

function randomBytesHex(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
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

function pgCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function axis(index: number): number[] {
  const vector = new Array<number>(768).fill(0);
  vector[index] = 1;
  return vector;
}

function literal(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

async function insertChunk(input: {
  id: string;
  content: string;
  classification: number;
  vector: number[] | null;
  model: string | null;
  dimensions: number | null;
  documentId?: string;
  isParent?: boolean;
}): Promise<void> {
  await withServiceClient((client) =>
    client.query(
      `INSERT INTO knowledge_base (
         id, content, metadata, classification_level, embedding, is_parent,
         embedding_model, embedding_dimensions
       )
       VALUES (
         $1::uuid, $2, $3::jsonb, $4, $5::vector, $6, $7, $8
       )`,
      [
        input.id,
        input.content,
        JSON.stringify({
          embedding_it: RUN,
          ...(input.documentId ? { document_id: input.documentId } : {}),
        }),
        input.classification,
        input.vector ? literal(input.vector) : null,
        input.isParent === true,
        input.model,
        input.dimensions,
      ]
    )
  );
}

async function insertDocument(id: string): Promise<void> {
  await withServiceClient((client) =>
    client.query(
      `INSERT INTO ingested_documents (
         id, source, filename, mime_type, uploaded_by_user_id,
         classification_level, chunk_count, metadata
       )
       VALUES ($1::uuid, 'upload_api', 'embedding-it.txt', 'text/plain', 'embedding-it', 3, 1, $2::jsonb)`,
      [id, JSON.stringify({ embedding_it: RUN })]
    )
  );
}

async function cleanup(): Promise<void> {
  await withServiceClient(async (client) => {
    await client.query(`DELETE FROM knowledge_base WHERE metadata->>'embedding_it' = $1`, [RUN]);
    await client.query(`DELETE FROM ingested_documents WHERE metadata->>'embedding_it' = $1`, [RUN]);
  });
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  Embedding identity\n"));

  const idA = randomUUID();
  const idB = randomUUID();
  const vectorA = axis(0);
  const vectorB = axis(1);

  await check("dense retrieval does not return a nearer vector from another model", async () => {
    await insertChunk({
      id: idA,
      content: "model A chunk",
      classification: 3,
      vector: vectorA,
      model: MODEL_A,
      dimensions: 768,
    });
    await insertChunk({
      id: idB,
      content: "model B chunk",
      classification: 3,
      vector: vectorB,
      model: MODEL_B,
      dimensions: 768,
    });

    const asA = await querySimilarDocumentsByStrategyBypassRls(
      "model probe",
      vectorB,
      MODEL_A,
      "dense",
      { limit: 5, overfetch: 20 }
    );
    assert(!asA.some((row) => row.id === idB), "model B was returned for a model A query");
    assert(asA.some((row) => row.id === idA), "model A chunk was filtered out of its own query");

    const asB = await querySimilarDocumentsByStrategyBypassRls(
      "model probe",
      vectorB,
      MODEL_B,
      "dense",
      { limit: 5, overfetch: 20 }
    );
    assert(asB.some((row) => row.id === idB), "model B chunk was missing from its own query");
    assert(!asB.some((row) => row.id === idA), "model A was returned for a model B query");
  });

  await check("a vector without an identity violates the check constraint", async () => {
    // Direct connection: the service-pool wrapper logs every error, and this
    // violation is the assertion, not a failure of the suite.
    const connectionString =
      process.env.DATABASE_SERVICE_URL?.trim() || process.env.DATABASE_MIGRATOR_URL?.trim();
    assert(connectionString, "DATABASE_SERVICE_URL or DATABASE_MIGRATOR_URL is unset");
    const client = new Client({ connectionString });
    await client.connect();
    const id = randomUUID();
    try {
      await client.query(
        `INSERT INTO knowledge_base (
           id, content, metadata, classification_level, embedding, embedding_model, embedding_dimensions
         )
         VALUES ($1::uuid, 'unlabeled vector', $2::jsonb, 3, $3::vector, NULL, NULL)`,
        [id, JSON.stringify({ embedding_it: RUN }), literal(axis(2))]
      );
    } catch (err) {
      assert(pgCode(err) === "23514", `expected SQLSTATE 23514, got ${pgCode(err) ?? String(err)}`);
      return;
    } finally {
      await client.end();
    }
    throw new Error("insert of a vector with a null model succeeded");
  });

  await check("a parent with a null embedding and a null model is allowed", async () => {
    const id = randomUUID();
    await insertChunk({
      id,
      content: "parent body",
      classification: 3,
      vector: null,
      model: null,
      dimensions: null,
      isParent: true,
    });
    const found = await withServiceClient(async (client) => {
      const res = await client.query(`SELECT id FROM knowledge_base WHERE id = $1::uuid`, [id]);
      return res.rowCount;
    });
    assert(found === 1, "parent row was not stored");
  });

  await check("an L3 query does not receive an L0 neighbor of the same model", async () => {
    const secret = randomUUID();
    const visible = randomUUID();
    const secretVector = axis(3);
    await insertChunk({
      id: secret,
      content: "l0 embedding fixture",
      classification: 0,
      vector: secretVector,
      model: MODEL_A,
      dimensions: 768,
    });
    await insertChunk({
      id: visible,
      content: "l3 embedding fixture",
      classification: 3,
      vector: axis(4),
      model: MODEL_A,
      dimensions: 768,
    });
    const rows = await querySimilarDocumentsByStrategy(
      "tier probe",
      secretVector,
      MODEL_A,
      3,
      "dense",
      { limit: 5, overfetch: 20 }
    );
    assert(!rows.some((row) => row.id === secret), "L3 retrieved an L0 chunk");
    assert(rows.some((row) => row.id === visible), "L3 missed its own chunk");
  });

  await check("re-embedding moves a chunk into the new identity and out of the old one", async () => {
    const documentId = randomUUID();
    const chunkId = randomUUID();
    const before = axis(5);
    const after = axis(6);
    await insertDocument(documentId);
    await insertChunk({
      id: chunkId,
      content: "stale child body",
      classification: 3,
      vector: before,
      model: LEGACY,
      dimensions: 768,
      documentId,
    });
    const updated = await replaceStaleChunkEmbeddings({
      documentId,
      identity: MODEL_A,
      chunks: [{ id: chunkId, embedding: after }],
    });
    assert(updated === 1, `updated ${updated} chunks`);

    const next = await querySimilarDocumentsByStrategyBypassRls(
      "reembed probe",
      after,
      MODEL_A,
      "dense",
      { limit: 5, overfetch: 20 }
    );
    const previous = await querySimilarDocumentsByStrategyBypassRls(
      "reembed probe",
      before,
      LEGACY,
      "dense",
      { limit: 5, overfetch: 20 }
    );
    assert(next.some((row) => row.id === chunkId), "new identity did not find the chunk");
    assert(!previous.some((row) => row.id === chunkId), "old identity still found the chunk");
  });

  await check("the lexical leg still returns both models", async () => {
    const alpha = randomUUID();
    const beta = randomUUID();
    await insertChunk({
      id: alpha,
      content: "zzalphaembedtoken appears only here",
      classification: 3,
      vector: axis(7),
      model: MODEL_A,
      dimensions: 768,
    });
    await insertChunk({
      id: beta,
      content: "zzbetaembedtoken appears only here",
      classification: 3,
      vector: axis(8),
      model: MODEL_B,
      dimensions: 768,
    });
    const rows = await querySimilarDocumentsByStrategyBypassRls(
      "zzalphaembedtoken zzbetaembedtoken",
      axis(7),
      MODEL_A,
      "sparse",
      { limit: 10, overfetch: 20 }
    );
    assert(rows.some((row) => row.id === alpha), "lexical missed the current-model chunk");
    assert(rows.some((row) => row.id === beta), "lexical filtered out the other model");
  });
}

main()
  .catch((err) => {
    console.error(chalk.red("\n  Embedding identity checks failed:"), err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup().catch((err) => {
      console.error(
        chalk.red("  fixture cleanup failed:"),
        err instanceof Error ? err.message : err
      );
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
