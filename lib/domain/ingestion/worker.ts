// Document ingestion queue and its BullMQ worker.
//
// Both stay inside lib/domain/ingestion/: the queue definition and the job
// handler are domain concerns. Only the generic plumbing they build on lives in
// lib/core/queue.ts.
//
// IMPORTANT: this file must NOT import lib/domain/ingestion/pipeline.ts at the
// top level. The producer half (enqueueDocumentIngestion) is imported by
// app/api/whatsapp/webhook/route.ts, and a static edge from here to the pipeline
// puts pdf-parse/pdfjs-dist into that route's bundle, where webpack's transform
// breaks it ("Object.defineProperty called on non-object") and the route fails
// to compile. The consumer half loads the pipeline dynamically, inside the job
// processor, so only a process that actually runs jobs ever resolves it.

import { Queue, Worker } from "bullmq";
import {
  currentAttempt,
  getQueueConnection,
  JobTimeoutError,
  lockGraceMs,
  stalledIntervalMs,
  maxAttempts,
  runWithDeadline,
  UploadJobTerminalError,
  UserNotifiedFailureError,
} from "@/lib/core/queue";
import { parsePositiveInt } from "@/lib/core/env";
import {
  DOCUMENT_INGESTION_QUEUE_NAME,
  type ParsedInboundDocumentEvent,
} from "@/lib/domain/whatsapp/types";
import { isAbortError } from "@/lib/core/http/fetchWithTimeout";
import { logError, logInfo, logWarn } from "@/lib/core/logger";
import { redactPhone } from "@/lib/security/auth";
import { markMessageReadAndTyping } from "@/lib/domain/whatsapp/client";
import {
  documentEventFromInbox,
  InboxPayloadError,
  runInboxJob,
  type InboxJobRef,
} from "@/lib/domain/whatsapp/inbox";
import {
  listUploadJobsToEnqueue,
  purgeUploadJobs,
  reclaimStaleUploadJobs,
} from "@/lib/domain/ingestion/uploadJob";

// -------------------------------------------------------------------------
// Queue
// -------------------------------------------------------------------------

/**
 * Lower than the chat queue's 5. An ingestion attempt costs a media download,
 * a full parse, and an embedding run over every chunk; five of those against a
 * genuinely broken document is a large, pointless bill.
 */
const DEFAULT_JOB_ATTEMPTS = 3;
/** Wider than the chat queue's 2s: the usual cause of a retry here is provider throttling. */
const DEFAULT_BACKOFF_MS = 5_000;

export interface HttpUploadJobRef {
  source: "http";
  uploadJobId: string;
}

export type DocumentQueueJob = InboxJobRef | HttpUploadJobRef;

export function isHttpUploadJob(data: DocumentQueueJob): data is HttpUploadJobRef {
  return "source" in data && data.source === "http" && typeof data.uploadJobId === "string";
}

let ingestionQueue: Queue<DocumentQueueJob> | null = null;

function getDocumentIngestionQueue(): Queue<DocumentQueueJob> {
  if (!ingestionQueue) {
    ingestionQueue = new Queue<DocumentQueueJob>(DOCUMENT_INGESTION_QUEUE_NAME, {
      connection: getQueueConnection(),
      defaultJobOptions: {
        attempts: parsePositiveInt(
          process.env.DOCUMENT_INGESTION_JOB_ATTEMPTS,
          DEFAULT_JOB_ATTEMPTS
        ),
        backoff: { type: "exponential", delay: DEFAULT_BACKOFF_MS },
        removeOnComplete: { count: 1_000 },
        removeOnFail: { count: 5_000 },
      },
    });
  }
  return ingestionQueue;
}

/**
 * BullMQ rejects custom job ids containing a colon — it is the separator in the
 * Redis key layout, and `Queue.add` throws `Custom Id cannot contain :`.
 *
 * That rule applies to the whole id, prefix included. This shipped broken
 * because it sanitised the vendor id and then prefixed it with `doc:`, so every
 * document enqueue threw, the webhook answered 503, and Meta retried the
 * delivery until it gave up. The underscore separator is the entire fix; the
 * regression test in documentIngestionQueue.test.ts pins it.
 */
export function documentIngestionJobId(messageId: string): string {
  return `doc_${messageId.replace(/:/g, "_")}`;
}

/**
 * A second line of defence behind the inbox primary key: while the completed
 * job is still retained, BullMQ refuses a job with the same id, so a Meta
 * redelivery cannot start a second ingestion of the same document.
 */
export async function enqueueDocumentInboxJob(ref: InboxJobRef): Promise<string> {
  if (ref.kind !== "document") {
    throw new Error("Document ingestion queue only accepts document inbox jobs.");
  }
  const job = await getDocumentIngestionQueue().add("ingest-document", ref, {
    jobId: documentIngestionJobId(ref.messageId),
  });
  return job.id ?? String(job.name);
}

export function uploadJobBullId(uploadJobId: string): string {
  return `upl_${uploadJobId.replace(/:/g, "_")}`;
}

/**
 * Thin wake-up for one HTTP upload. The file stays in upload_jobs.
 * A job id that is already queued is returned as-is so the sweeper and the
 * route can both try without creating a second copy.
 */
export async function enqueueHttpUploadJob(uploadJobId: string): Promise<string> {
  const queue = getDocumentIngestionQueue();
  const jobId = uploadJobBullId(uploadJobId);
  const existing = await queue.getJob(jobId);
  if (existing) return existing.id ?? jobId;
  try {
    const job = await queue.add(
      "ingest-upload",
      { source: "http", uploadJobId },
      { jobId }
    );
    return job.id ?? jobId;
  } catch (err) {
    const raced = await queue.getJob(jobId);
    if (raced) return raced.id ?? jobId;
    throw err;
  }
}

const UPLOAD_SWEEP_MIN_AGE_SECONDS = 10;

/** Re-enqueue queued upload rows and rows whose processing lease expired. */
export async function sweepUploadJobs(): Promise<number> {
  const jobTimeoutMs = parsePositiveInt(process.env.DOCUMENT_JOB_TIMEOUT_MS, DEFAULT_JOB_TIMEOUT_MS);
  const leaseSeconds = Math.ceil((jobTimeoutMs + 60_000) / 1000);
  const reclaimed = await reclaimStaleUploadJobs(leaseSeconds);
  if (reclaimed.promoted > 0) {
    logWarn(
      "upload_jobs_promoted_failed",
      "Upload jobs were marked failed because they used their attempt budget.",
      { count: reclaimed.promoted }
    );
  }
  const waiting = await listUploadJobsToEnqueue(UPLOAD_SWEEP_MIN_AGE_SECONDS);
  const ids = [...new Set([...reclaimed.ids, ...waiting])];
  let enqueued = 0;
  for (const id of ids) {
    try {
      await enqueueHttpUploadJob(id);
      enqueued += 1;
    } catch (err) {
      logError("upload_sweep_enqueue_failed", err, { jobId: id });
    }
  }
  if (enqueued > 0) {
    logInfo("upload_sweep_reenqueued", "Re-enqueued upload jobs that were not on a live worker.", {
      count: enqueued,
    });
  }
  return enqueued;
}

export async function purgeExpiredUploadJobs(): Promise<number> {
  return purgeUploadJobs();
}

export async function enqueueDocumentIngestion(
  event: ParsedInboundDocumentEvent
): Promise<string> {
  if (!event.messageId) {
    throw new Error("Document ingestion job requires a message id.");
  }
  return enqueueDocumentInboxJob({
    messageId: event.messageId,
    senderId: event.senderId,
    kind: "document",
  });
}

export async function closeDocumentIngestionQueue(): Promise<void> {
  if (!ingestionQueue) return;
  const queue = ingestionQueue;
  ingestionQueue = null;
  await queue.close();
}

// -------------------------------------------------------------------------
// Worker
// -------------------------------------------------------------------------

/**
 * Deliberately far below the chat worker's 5.
 *
 * Each job holds a multi-megabyte buffer, a parsed document, and every chunk's
 * 768-float vector in memory at once, and they all queue behind the same Gemini
 * quota. Two concurrent ingestions saturate that quota; five just make each one
 * slower while multiplying peak RSS.
 */
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_RATE_LIMIT_MAX = 4;
const DEFAULT_RATE_LIMIT_DURATION_MS = 60_000;

/**
 * Hard wall-clock ceiling for one ingestion.
 *
 * Much wider than the chat worker's 90s because the work is genuinely long:
 * a 60s media download, PDF parsing, then up to 25 embedding slices that each
 * retry a 429 with up to 62s of backoff. Individual HTTP calls keep their own
 * deadlines; this is the backstop for a stall *between* them.
 */
const DEFAULT_JOB_TIMEOUT_MS = 300_000;

function documentJobLogFields(data: DocumentQueueJob | undefined): {
  messageId: string | null;
  senderId: string | null;
  uploadJobId: string | null;
} {
  if (!data) return { messageId: null, senderId: null, uploadJobId: null };
  if (isHttpUploadJob(data)) {
    return { messageId: null, senderId: null, uploadJobId: data.uploadJobId };
  }
  return {
    messageId: data.messageId,
    senderId: redactPhone(data.senderId),
    uploadJobId: null,
  };
}

export function createDocumentIngestionWorker(): Worker<DocumentQueueJob> {
  const concurrency = parsePositiveInt(
    process.env.DOCUMENT_QUEUE_CONCURRENCY,
    DEFAULT_CONCURRENCY
  );
  const rateLimitMax = parsePositiveInt(
    process.env.DOCUMENT_QUEUE_RATE_LIMIT_MAX,
    DEFAULT_RATE_LIMIT_MAX
  );
  const rateLimitDurationMs = parsePositiveInt(
    process.env.DOCUMENT_QUEUE_RATE_LIMIT_DURATION_MS,
    DEFAULT_RATE_LIMIT_DURATION_MS
  );
  const jobTimeoutMs = parsePositiveInt(
    process.env.DOCUMENT_JOB_TIMEOUT_MS,
    DEFAULT_JOB_TIMEOUT_MS
  );

  const worker = new Worker<DocumentQueueJob>(
    DOCUMENT_INGESTION_QUEUE_NAME,
    async (job) => {
      const attempt = currentAttempt(job);
      const attempts = maxAttempts(job);

      if (isHttpUploadJob(job.data)) {
        const uploadJobId = job.data.uploadJobId;
        await runWithDeadline(job.id ?? uploadJobId, jobTimeoutMs, async (signal) => {
          const { processHttpUpload } = await import("@/lib/domain/ingestion/httpUpload");
          await processHttpUpload(uploadJobId, { attempt, maxAttempts: attempts, signal });
        });
        return;
      }

      const ref = job.data;
      await runWithDeadline(job.id ?? "<unknown>", jobTimeoutMs, async (signal) => {
        await runInboxJob(ref, attempt, attempts, async (claim) => {
          const event = documentEventFromInbox(ref, claim.payload);
          if (!event) {
            throw new InboxPayloadError();
          }

          // Ingestion can run for minutes with no visible feedback, so the read
          // receipt is the admin's only immediate signal that the file arrived.
          // markMessageReadAndTyping never throws — a Graph API blip cannot fail
          // the job. No typing keep-alive: this is not a conversational turn.
          if (event.messageId) {
            await markMessageReadAndTyping(event.messageId, signal);
          }

          // Loaded here rather than at module scope: see the note at the top of
          // this file. Node caches the module, so only the first job on this
          // process pays for resolving it.
          const { processDocumentIngestion } = await import("@/lib/domain/ingestion/pipeline");

          return await processDocumentIngestion(event, { attempt, maxAttempts: attempts, signal });
        });
      });
    },
    {
      connection: getQueueConnection(),
      concurrency,
      limiter: { max: rateLimitMax, duration: rateLimitDurationMs },
      // The lock must outlive the job deadline. Defaults stay at 30s; tests
      // may shorten both so a killed process's lock expires quickly.
      lockDuration: jobTimeoutMs + lockGraceMs(),
      stalledInterval: stalledIntervalMs(),
    }
  );

  worker.on("completed", (job) => {
    const fields = documentJobLogFields(job.data);
    logInfo("document_queue_job_completed", "Document ingestion job finished.", {
      jobId: job.id,
      ...fields,
      attempt: currentAttempt(job),
    });
  });

  worker.on("failed", (job, err) => {
    const timedOut = err instanceof JobTimeoutError;
    const fields = documentJobLogFields(job?.data);

    // Terminal failures stay in BullMQ's `failed` set (bounded by `removeOnFail`
    // on the queue) for inspection and manual `job.retry()`. Not removed here:
    // the earlier "remove it and release the claim so Meta redelivers" recovery
    // could not fire, because Meta stops redelivering once the webhook has
    // ACKed, and it erased the only record of why a document never landed.
    logError("document_queue_job_failed", err, {
      jobId: job?.id ?? null,
      ...fields,
      attemptsMade: job?.attemptsMade ?? null,
      // True when the admin already received the WhatsApp failure notice.
      userNotified: err instanceof UserNotifiedFailureError,
      uploadTerminal: err instanceof UploadJobTerminalError,
      timedOut,
      aborted: !timedOut && isAbortError(err),
    });
  });

  worker.on("error", (err) => {
    // Connection-level problems (Redis down, auth failure). Without this handler
    // BullMQ emits on an EventEmitter with no listener, which crashes the process.
    logError("document_worker_error", err);
  });

  worker.on("stalled", (jobId) => {
    logWarn("document_queue_job_stalled", "Job lock expired and was reclaimed.", { jobId });
  });

  logInfo("document_worker_config", "Document ingestion worker initialised.", {
    concurrency,
    rateLimitMax,
    rateLimitDurationMs,
    jobTimeoutMs,
    lockDurationMs: jobTimeoutMs + lockGraceMs(),
  });

  return worker;
}
