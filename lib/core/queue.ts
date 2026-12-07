// Runtime primitives shared by every BullMQ worker in this repo.
//
// Extracted from whatsappIncomingWorker.ts when the document ingestion worker
// was added: the deadline race and the attempt normalisation are subtle enough
// (see the comments below) that a second hand-rolled copy would drift and
// reintroduce bugs that were already fixed once.

import {
  Queue,
  UnrecoverableError,
  type ConnectionOptions,
  type DefaultJobOptions,
  type Worker,
  type WorkerOptions,
} from "bullmq";

import { parsePositiveInt } from "@/lib/core/env";
import { logError, logWarn } from "@/lib/core/logger";
import { resolveRedisConnection } from "@/lib/core/redis";

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

/** BullMQ connection options (separate pool from the idempotency ioredis client). */
export function getQueueConnection(): ConnectionOptions {
  const { url, username, password } = resolveRedisConnection();
  return {
    url,
    username,
    password,
    maxRetriesPerRequest: null,
  };
}

// ---------------------------------------------------------------------------
// Job errors
// ---------------------------------------------------------------------------

export class JobTimeoutError extends Error {
  constructor(jobId: string, timeoutMs: number) {
    super(`Job ${jobId} exceeded its ${timeoutMs}ms deadline.`);
    this.name = "JobTimeoutError";
  }
}

/**
 * Thrown on the final attempt, AFTER the user has been told the request failed.
 *
 * It extends BullMQ's `UnrecoverableError`, so the job goes straight to the
 * `failed` set instead of being retried or reported as `completed`. That is the
 * point: the user has their apology, but the failure itself must stay visible
 * and inspectable (and retryable by hand with `job.retry()`), not be disguised
 * as a successful job. Contrast with {@link TerminalNotifyError}, where the
 * notice itself could not be delivered.
 */
export class UserNotifiedFailureError extends UnrecoverableError {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(
      cause instanceof Error
        ? `Job failed after the user was notified: ${cause.message}`
        : "Job failed after the user was notified."
    );
    this.name = "UserNotifiedFailureError";
    this.cause = cause;
  }
}

/**
 * Thrown when the terminal user-facing notice (apology / ingestion failure)
 * could not be delivered. Processors throw this only on the final attempt so
 * BullMQ marks the job `failed` and the worker can release the Redis claim —
 * swallowing the send error would complete the job and leave the user silent
 * for the claim TTL.
 */
/**
 * Thrown after an HTTP upload row is already terminal in Postgres.
 *
 * Distinct from UserNotifiedFailureError: nobody was sent a WhatsApp notice.
 * BullMQ still files the job under `failed` so a corpus rejection is not
 * reported as a completed queue job. The status the client polls is the row.
 */
export class UploadJobTerminalError extends UnrecoverableError {
  readonly errorCode: string;

  constructor(errorCode: string) {
    super(`Upload job reached a terminal failure (${errorCode}).`);
    this.name = "UploadJobTerminalError";
    this.errorCode = errorCode;
  }
}

export class TerminalNotifyError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(
      cause instanceof Error
        ? `Terminal WhatsApp notice failed: ${cause.message}`
        : "Terminal WhatsApp notice failed."
    );
    this.name = "TerminalNotifyError";
    this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// Attempt accounting
// ---------------------------------------------------------------------------

/**
 * Normalises BullMQ's attempt counter to a 1-based "current attempt".
 *
 * `attemptsMade` semantics changed across majors: v5 increments it when the job
 * moves to active (so it reads 1 during the first run), earlier versions
 * incremented only on failure (so it read 0). Clamping to a minimum of 1 makes
 * the final-attempt test correct under both, which matters because getting it
 * wrong either suppresses the user's only error message or restores the
 * repeated-apology behaviour the processors exist to prevent.
 *
 * Structurally typed rather than taking `Job<T>` so both workers can pass their
 * own payload type without a cast.
 */
export function currentAttempt(job: { attemptsMade: number }): number {
  return Math.max(1, job.attemptsMade);
}

export function maxAttempts(job: { opts: { attempts?: number } }): number {
  return Math.max(1, job.opts.attempts ?? 1);
}

// ---------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------

/**
 * Fired only when the worker's drain budget expires.
 *
 * SIGTERM itself must not abort this signal: a job that finishes inside the
 * budget completes normally. `requestWorkerDrain` is that later moment.
 */
let drainController = new AbortController();

export function requestWorkerDrain(): void {
  if (!drainController.signal.aborted) drainController.abort();
}

/** Jest-only. Production exits after a drain, so the controller is one-shot. */
export function resetWorkerDrainForTests(): void {
  drainController = new AbortController();
}

/**
 * Races a handler against a wall-clock deadline.
 *
 * BullMQ v5 removed the per-job `opts.timeout` that v3 had, so a deadline has to
 * be enforced inside the processor. The AbortController is the important half:
 * without it the losing promise keeps running in the background, still holding
 * sockets and still able to send a WhatsApp reply long after the job "failed".
 *
 * The work promise is retained and sunk after abort so a late rejection cannot
 * become an `unhandledRejection` that tears down the worker process.
 */
export async function runWithDeadline(
  jobId: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const onDrain = () => controller.abort();
  if (drainController.signal.aborted) onDrain();
  else drainController.signal.addEventListener("abort", onDrain, { once: true });

  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new JobTimeoutError(jobId, timeoutMs));
    }, timeoutMs);
    timer.unref?.();
  });

  const work = run(controller.signal);

  try {
    await Promise.race([work, deadline]);
  } finally {
    drainController.signal.removeEventListener("abort", onDrain);
    // Always clear the timer and abort: on the success path this releases the
    // handle immediately instead of leaving it pending for the full timeout,
    // and on the failure path it cancels any still-in-flight fetch.
    clearTimeout(timer);
    controller.abort();
    // Deliberately NOT awaited. An await inside `finally` holds the rejection
    // from the race above until `work` settles, so a handler that ignores the
    // AbortSignal (a wedged socket, a parser mid-file) would stop the deadline
    // from ever propagating and pin the worker slot for good. The catch still
    // runs, so a late rejection is logged and never becomes an
    // `unhandledRejection`.
    void work.catch((err) => {
      logWarn(
        "job_orphaned_after_deadline",
        err instanceof Error ? err.message : String(err),
        { jobId }
      );
    });
  }
}

/**
 * The BullMQ lock must outlive our own deadline, or a wedged handler is declared
 * *stalled* and duplicated onto another worker instead of failing cleanly here.
 */
export const LOCK_GRACE_MS = 30_000;

/** Positive integer, or 30000 when the env value is blank, zero, or not a number. */
export function lockGraceMs(): number {
  return parsePositiveInt(process.env.BULLMQ_LOCK_GRACE_MS, LOCK_GRACE_MS);
}

/** Positive integer, or 30000 when the env value is blank, zero, or not a number. */
export function stalledIntervalMs(): number {
  return parsePositiveInt(process.env.BULLMQ_STALLED_INTERVAL_MS, LOCK_GRACE_MS);
}

// ---------------------------------------------------------------------------
// Queue and worker construction
// ---------------------------------------------------------------------------

/** A queue built on first use and dropped (and closed) on `close()`. */
export interface LazyQueue<T> {
  get(): Queue<T>;
  close(): Promise<void>;
}

/**
 * The caller owns the queue name and every job option. `defaultJobOptions` is
 * called once, on first use, so env-derived values are read then and not at
 * import time.
 */
export function lazyQueue<T>(
  name: string,
  defaultJobOptions: () => DefaultJobOptions
): LazyQueue<T> {
  let queue: Queue<T> | null = null;
  return {
    get(): Queue<T> {
      if (!queue) {
        queue = new Queue<T>(name, {
          connection: getQueueConnection(),
          defaultJobOptions: defaultJobOptions(),
        });
      }
      return queue;
    },
    async close(): Promise<void> {
      if (!queue) return;
      const current = queue;
      queue = null;
      await current.close();
    },
  };
}

/**
 * Worker options every worker here shares: the shared connection, and a lock
 * that outlives the job deadline (defaults stay at 30s; tests may shorten both
 * so a killed process's lock expires quickly). Concurrency, the deadline and
 * the optional rate limit are the caller's.
 */
export function standardWorkerOptions(input: {
  concurrency: number;
  jobTimeoutMs: number;
  limiter?: { max: number; duration: number };
}): WorkerOptions {
  return {
    connection: getQueueConnection(),
    concurrency: input.concurrency,
    ...(input.limiter ? { limiter: input.limiter } : {}),
    lockDuration: input.jobTimeoutMs + lockGraceMs(),
    stalledInterval: stalledIntervalMs(),
  };
}

/**
 * Connection-level and stalled-job logging under the caller's event names.
 * Without an "error" listener BullMQ emits on an EventEmitter with no
 * listener, which crashes the process.
 */
export function attachWorkerLogging(
  worker: Pick<Worker, "on">,
  events: { error: string; stalled: string }
): void {
  worker.on("error", (err) => {
    // Connection-level problems (Redis down, auth failure).
    logError(events.error, err);
  });

  worker.on("stalled", (jobId) => {
    logWarn(events.stalled, "Job lock expired and was reclaimed.", { jobId });
  });
}
