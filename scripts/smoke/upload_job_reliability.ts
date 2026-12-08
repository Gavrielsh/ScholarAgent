/**
 * Live HTTP upload job checks.
 *
 *   npm run test:upload
 *
 * Requires a migrated database, Redis, and SUPABASE_JWT_SECRET plus
 * SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) so the route can verify a
 * fixture token. Embeddings are forced to the mock provider. The script runs
 * the document worker's processor in-process. If a doc-worker has already
 * claimed the row, it waits for that worker to finish instead.
 *
 * Fixture names and file bodies are markers. No phone number or token is logged.
 */

import { randomUUID } from "node:crypto";

import { Queue } from "bullmq";
import Redis from "ioredis";
import chalk from "chalk";
import dotenv from "dotenv";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";

import { POST } from "@/app/api/upload/route";
import { GET } from "@/app/api/upload/[jobId]/route";
import { closePool, query, withServiceClient } from "@/lib/core/db";
import { getQueueConnection, UploadJobTerminalError } from "@/lib/core/queue";
import { closeRedisClient } from "@/lib/core/redis";
import { closeDocumentIngestionQueue, uploadJobBullId } from "@/lib/domain/ingestion/worker";
import { insertAdminManagedUser, normalizePhoneNumber } from "@/lib/security/auth";
import { DOCUMENT_INGESTION_QUEUE_NAME } from "@/lib/domain/whatsapp/types";

dotenv.config({ path: ".env.local" });
process.env.EMBEDDING_PROVIDER = "mock";

// The registry stores normalizePhoneNumber(phone), which drops every non-digit.
// A hex run id both shortens the value below 8 digits (insert returns false)
// and makes the later SELECT miss the row that was stored. These phones are
// already digits, 13 long, and do not start with 0, so normalization keeps them.
function numericToken(length: number): string {
  let digits = "";
  while (digits.length < length) {
    digits += randomUUID().replace(/\D/g, "");
  }
  return digits.slice(0, length);
}

function fixturePhone(suffix: "1" | "2"): string {
  const phone = `1555${numericToken(8)}${suffix}`;
  const normalized = normalizePhoneNumber(phone);
  if (normalized !== phone) {
    throw new Error("fixture phone is not stable under normalization");
  }
  return phone;
}

const OWNER_PHONE = fixturePhone("1");
const OTHER_PHONE = fixturePhone("2");
const DOCX_NOTE = "upload-fixture";

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

const checks: Check[] = [];
const jobIds: string[] = [];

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

function issuer(): string {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL)?.trim();
  if (!url) throw new Error("SUPABASE_URL is not set.");
  return `${url.replace(/\/+$/, "")}/auth/v1`;
}

async function tokenFor(userId: string): Promise<string> {
  const secret = process.env.SUPABASE_JWT_SECRET?.trim();
  if (!secret) throw new Error("SUPABASE_JWT_SECRET is not set.");
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(issuer())
    .setAudience("authenticated")
    .setExpirationTime("10m")
    .sign(new TextEncoder().encode(secret));
}

async function userId(phone: string): Promise<string> {
  const result = await query<{ id: string }>(
    `SELECT id FROM users WHERE phone_number = $1`,
    [phone]
  );
  const id = result.rows[0]?.id;
  assert(id, "fixture user id missing");
  return id;
}

function uploadRequest(token: string, file: File, classification = "2"): NextRequest {
  const form = new FormData();
  form.set("file", file);
  form.set("classificationLevel", classification);
  return new NextRequest("http://localhost/api/upload", {
    method: "POST",
    body: form,
    headers: { authorization: `Bearer ${token}` },
  });
}

function statusRequest(token: string, jobId: string): NextRequest {
  return new NextRequest(`http://localhost/api/upload/${jobId}`, {
    headers: { authorization: `Bearer ${token}` },
  });
}

async function assertQueued(jobId: string): Promise<void> {
  const queue = new Queue(DOCUMENT_INGESTION_QUEUE_NAME, { connection: getQueueConnection() });
  try {
    const job = await queue.getJob(uploadJobBullId(jobId));
    assert(job, "document queue has no job for the upload");
    const data = job.data as Record<string, unknown>;
    assert(data.source === "http", "queue payload is not an HTTP upload");
    assert(data.uploadJobId === jobId, "queue payload job id mismatch");
    assert(!("fileBytes" in data) && !("bytes" in data) && !("text" in data), "queue payload carries a body");
    await job.remove().catch(() => undefined);
  } finally {
    await queue.close();
  }
}

async function readStatus(
  token: string,
  jobId: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await GET(statusRequest(token, jobId), {
    params: Promise.resolve({ jobId }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function bytesLeft(jobId: string): Promise<Buffer | null> {
  return withServiceClient(async (client) => {
    const result = await client.query<{ file_bytes: Buffer | null }>(
      `SELECT file_bytes FROM upload_jobs WHERE id = $1`,
      [jobId]
    );
    return result.rows[0]?.file_bytes ?? null;
  });
}

async function settle(jobId: string, expectCode?: string): Promise<void> {
  const { processHttpUpload } = await import("@/lib/domain/ingestion/httpUpload");
  try {
    await processHttpUpload(jobId, {
      attempt: 1,
      maxAttempts: 3,
      signal: new AbortController().signal,
    });
    assert(!expectCode, "processor completed a job that should have failed");
  } catch (err) {
    if (err instanceof UploadJobTerminalError) {
      if (expectCode) assert(err.errorCode === expectCode, `error code ${err.errorCode}`);
      return;
    }
    if (err instanceof Error && err.message === "upload_job_lease_held") return;
    throw err;
  }
}

async function waitForStatus(
  token: string,
  jobId: string,
  status: string
): Promise<Record<string, unknown>> {
  let last = "";
  for (let i = 0; i < 30; i += 1) {
    const read = await readStatus(token, jobId);
    last = String(read.body.status ?? read.status);
    if (read.body.status === status) return read.body;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`status stayed ${last}`);
}

async function removeOwnQueueJobs(): Promise<void> {
  if (jobIds.length === 0) return;
  // sa_web can enqueue, but Job.remove() on a waiting job runs LREM, which
  // that user is denied. The swallowed error in assertQueued left both
  // accepted uploads on document-ingestion. The doc worker owns that queue.
  const url = process.env.REDIS_DOC_WORKER_URL?.trim();
  if (!url) throw new Error("REDIS_DOC_WORKER_URL is unset");
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
  });
  const queue = new Queue(DOCUMENT_INGESTION_QUEUE_NAME, {
    connection: { url, maxRetriesPerRequest: 1, connectTimeout: 5_000, commandTimeout: 5_000 },
  });
  try {
    for (const id of jobIds) {
      const bullId = uploadJobBullId(id);
      await redis.del(`bull:${DOCUMENT_INGESTION_QUEUE_NAME}:${bullId}:lock`);
      const job = await queue.getJob(bullId);
      if (job) await job.remove();
    }
  } finally {
    await queue.close().catch(() => undefined);
    redis.disconnect();
  }
}

async function cleanup(): Promise<void> {
  await removeOwnQueueJobs();
  await withServiceClient(async (client) => {
    if (jobIds.length > 0) {
      await client.query(`DELETE FROM knowledge_base WHERE metadata->>'document_id' = ANY($1::text[])`, [
        jobIds,
      ]);
      await client.query(
        `DELETE FROM ingested_documents WHERE id = ANY($1::uuid[]) OR external_message_id = ANY($1::text[])`,
        [jobIds]
      );
    }
    await client.query(
      `DELETE FROM upload_jobs
        WHERE uploaded_by IN (SELECT id FROM users WHERE phone_number = ANY($1::text[]))`,
      [[OWNER_PHONE, OTHER_PHONE]]
    );
    await client.query(`DELETE FROM users WHERE phone_number = ANY($1::text[])`, [
      [OWNER_PHONE, OTHER_PHONE],
    ]);
  });
}

async function main(): Promise<void> {
  console.log(chalk.bold("\n  HTTP upload jobs\n"));
  const ownerInserted = await insertAdminManagedUser(OWNER_PHONE, "Upload IT", 1);
  const otherInserted = await insertAdminManagedUser(OTHER_PHONE, "Upload IT peer", 1);
  assert(ownerInserted && otherInserted, "could not insert fixture users");
  const owner = await userId(OWNER_PHONE);
  const other = await userId(OTHER_PHONE);
  const ownerToken = await tokenFor(owner);
  const otherToken = await tokenFor(other);

  try {
    await check("a text file is accepted, queued, processed, and scrubbed", async () => {
      const response = await POST(
        uploadRequest(ownerToken, new File([DOCX_NOTE], "fixture.txt", { type: "text/plain" }))
      );
      assert(response.status === 202, `status ${response.status}`);
      const accepted = (await response.json()) as { jobId?: string; status?: string };
      assert(accepted.jobId && accepted.status === "queued", "202 body is missing the job");
      jobIds.push(accepted.jobId);
      await assertQueued(accepted.jobId);
      await settle(accepted.jobId);
      const body = await waitForStatus(ownerToken, accepted.jobId, "completed");
      assert(body.documentId === accepted.jobId, "document id is not the job id");
      assert(typeof body.chunkCount === "number" && body.chunkCount > 0, "chunk count missing");
      assert((await bytesLeft(accepted.jobId)) === null, "completed job kept its bytes");
      const hidden = await readStatus(otherToken, accepted.jobId);
      assert(hidden.status === 404, `peer status ${hidden.status}`);
    });

    await check("a corrupt PDF fails once and the bytes are scrubbed", async () => {
      const response = await POST(
        uploadRequest(
          ownerToken,
          new File([Buffer.from("%PDF-1.1\nbad")], "fixture.pdf", { type: "application/pdf" })
        )
      );
      assert(response.status === 202, `status ${response.status}`);
      const accepted = (await response.json()) as { jobId?: string };
      assert(accepted.jobId, "202 body is missing the job");
      jobIds.push(accepted.jobId);
      await assertQueued(accepted.jobId);
      await settle(accepted.jobId, "extraction_failed");
      const body = await waitForStatus(ownerToken, accepted.jobId, "failed");
      assert(body.errorCode === "extraction_failed", `error code ${String(body.errorCode)}`);
      assert(typeof body.error === "string" && body.error.length > 0, "missing client sentence");
      assert(!JSON.stringify(body).includes("%PDF"), "status body contains file bytes");
      const stored = await withServiceClient(async (client) => {
        const result = await client.query<{ attempts: number; file_bytes: Buffer | null }>(
          `SELECT attempts, file_bytes FROM upload_jobs WHERE id = $1`,
          [accepted.jobId]
        );
        return result.rows[0];
      });
      assert(stored?.attempts === 1, `attempts ${stored?.attempts}`);
      assert(stored?.file_bytes === null, "failed job kept its bytes");
    });

    await check("an eleventh in-flight job is 429", async () => {
      const staged = Buffer.from("upload-fixture");
      await withServiceClient(async (client) => {
        for (let i = 0; i < 10; i += 1) {
          await client.query(
            `INSERT INTO upload_jobs (
               id, uploaded_by, status, file_bytes, mime_type, filename,
               classification_level, size_bytes, claimed_at
             ) VALUES ($1, $2, 'processing', $3, 'text/plain', 'fixture.txt', 2, $4, now())`,
            [randomUUID(), owner, staged, staged.length]
          );
        }
      });
      const response = await POST(
        uploadRequest(ownerToken, new File(["upload-fixture"], "fixture.txt", { type: "text/plain" }))
      );
      assert(response.status === 429, `status ${response.status}`);
    });
  } finally {
    try {
      await cleanup();
    } catch (err) {
      console.error(chalk.red("  fixture cleanup failed:"), err);
      process.exitCode = 1;
    }
    await closeDocumentIngestionQueue().catch(() => undefined);
    await closeRedisClient().catch(() => undefined);
    await closePool().catch(() => undefined);
  }

  const failed = checks.filter((item) => !item.ok);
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
  console.error(chalk.red("\n  Upload job checks failed:"), err);
  void cleanup()
    .catch(() => undefined)
    .finally(() => {
      void closePool().finally(() => process.exit(1));
    });
});
