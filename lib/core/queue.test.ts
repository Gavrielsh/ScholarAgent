import { EventEmitter } from "node:events";

import { Queue, UnrecoverableError } from "bullmq";

import { parseNonNegativeInt, parsePositiveInt } from "@/lib/core/env";
import { logError, logWarn } from "@/lib/core/logger";
import {
  attachWorkerLogging,
  JobTimeoutError,
  lazyQueue,
  lockGraceMs,
  requestWorkerDrain,
  resetWorkerDrainForTests,
  runWithDeadline,
  stalledIntervalMs,
  standardWorkerOptions,
  TerminalNotifyError,
  UserNotifiedFailureError,
} from "@/lib/core/queue";

// No Redis in npm test: Queue is a stub and the connection is fixed.
jest.mock("bullmq", () => ({
  ...jest.requireActual("bullmq"),
  Queue: jest.fn().mockImplementation(() => ({ close: jest.fn().mockResolvedValue(undefined) })),
}));
jest.mock("@/lib/core/redis", () => ({
  resolveRedisConnection: () => ({ url: "redis://queue-test:6379", username: "u", password: "p" }),
}));
jest.mock("@/lib/core/logger", () => ({
  ...jest.requireActual("@/lib/core/logger"),
  logError: jest.fn(),
  logWarn: jest.fn(),
}));

const QueueMock = Queue as unknown as jest.Mock;
const CONNECTION = {
  url: "redis://queue-test:6379",
  username: "u",
  password: "p",
  maxRetriesPerRequest: null,
};

describe("parsePositiveInt", () => {
  it("rejects zero, NaN, and negatives", () => {
    expect(parsePositiveInt("0", 16)).toBe(16);
    expect(parsePositiveInt("abc", 16)).toBe(16);
    expect(parsePositiveInt("-3", 16)).toBe(16);
    expect(parsePositiveInt("32", 16)).toBe(32);
  });

  it("treats a blank or missing value as unset, never as 0", () => {
    // `X=` in a .env file arrives as "". `Number("" ?? 15_000)` is 0, which as a
    // timeout aborts every request instantly — the reason every env read goes
    // through these helpers.
    expect(parsePositiveInt("", 15_000)).toBe(15_000);
    expect(parsePositiveInt("   ", 15_000)).toBe(15_000);
    expect(parsePositiveInt(undefined, 15_000)).toBe(15_000);
  });
});

describe("parseNonNegativeInt", () => {
  it("accepts an explicit zero but falls back for blank, NaN and negatives", () => {
    expect(parseNonNegativeInt("0", 250)).toBe(0);
    expect(parseNonNegativeInt("40", 250)).toBe(40);
    expect(parseNonNegativeInt("", 250)).toBe(250);
    expect(parseNonNegativeInt(undefined, 250)).toBe(250);
    expect(parseNonNegativeInt("abc", 250)).toBe(250);
    expect(parseNonNegativeInt("-1", 250)).toBe(250);
  });
});

describe("terminal job errors", () => {
  it("UserNotifiedFailureError is unrecoverable, so BullMQ files it under `failed` without retrying", () => {
    const err = new UserNotifiedFailureError(new Error("boom"));
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toContain("boom");
    expect(err.cause).toBeInstanceOf(Error);
  });

  it("TerminalNotifyError stays retryable: the user was NOT told, so it must not be unrecoverable", () => {
    expect(new TerminalNotifyError(new Error("send failed"))).not.toBeInstanceOf(UnrecoverableError);
  });
});

describe("runWithDeadline", () => {
  afterEach(() => {
    resetWorkerDrainForTests();
    delete process.env.BULLMQ_LOCK_GRACE_MS;
    delete process.env.BULLMQ_STALLED_INTERVAL_MS;
  });

  it("aborts the handler only after the drain budget is signalled", async () => {
    let aborted = false;
    const task = runWithDeadline("job-drain", 60_000, async (signal) => {
      expect(signal.aborted).toBe(false);
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true }
        );
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(aborted).toBe(false);
    requestWorkerDrain();
    await task;
    expect(aborted).toBe(true);
  });

  it("keeps the BullMQ lock timings at 30s unless the env value is a positive integer", () => {
    expect(lockGraceMs()).toBe(30_000);
    expect(stalledIntervalMs()).toBe(30_000);
    process.env.BULLMQ_LOCK_GRACE_MS = "0";
    process.env.BULLMQ_STALLED_INTERVAL_MS = "nope";
    expect(lockGraceMs()).toBe(30_000);
    expect(stalledIntervalMs()).toBe(30_000);
    process.env.BULLMQ_LOCK_GRACE_MS = "1000";
    process.env.BULLMQ_STALLED_INTERVAL_MS = "1000";
    expect(lockGraceMs()).toBe(1_000);
    expect(stalledIntervalMs()).toBe(1_000);
  });

  it("does not leave an unhandled rejection when the handler outlives the deadline", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await expect(
        runWithDeadline("job-1", 30, async (signal) => {
          await new Promise<void>((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("late handler failure")), 120);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("aborted"));
              },
              { once: true }
            );
          });
        })
      ).rejects.toBeInstanceOf(JobTimeoutError);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects with JobTimeoutError on schedule even when the handler ignores the abort signal", async () => {
    // A promise that never settles and never listens to `signal` — the shape of
    // a wedged socket or a parser stuck mid-file. If the deadline path awaited
    // the work, this test would hang until Jest's own timeout instead.
    const started = Date.now();

    await expect(runWithDeadline("job-hung", 40, () => new Promise<void>(() => {}))).rejects.toBeInstanceOf(
      JobTimeoutError
    );

    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(35);
    // Generous ceiling: the point is "about the deadline", not "never later".
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe("lazyQueue", () => {
  beforeEach(() => QueueMock.mockClear());

  it("builds the queue on first use, once, with the caller's name and options", () => {
    const options = jest.fn(() => ({ attempts: 3, removeOnComplete: true }));
    const lazy = lazyQueue<{ id: string }>("test-queue", options);

    expect(QueueMock).not.toHaveBeenCalled();
    expect(options).not.toHaveBeenCalled();

    const first = lazy.get();
    const second = lazy.get();

    expect(first).toBe(second);
    expect(options).toHaveBeenCalledTimes(1);
    expect(QueueMock).toHaveBeenCalledTimes(1);
    expect(QueueMock).toHaveBeenCalledWith("test-queue", {
      connection: CONNECTION,
      defaultJobOptions: { attempts: 3, removeOnComplete: true },
    });
  });

  it("closes the queue it built and builds a fresh one afterwards", async () => {
    const lazy = lazyQueue("test-queue", () => ({}));

    await lazy.close(); // nothing built yet: no-op
    const first = lazy.get() as unknown as { close: jest.Mock };
    await lazy.close();
    expect(first.close).toHaveBeenCalledTimes(1);

    const second = lazy.get();
    expect(second).not.toBe(first);
    expect(QueueMock).toHaveBeenCalledTimes(2);
  });
});

describe("standardWorkerOptions", () => {
  const ORIGINAL_GRACE = process.env.BULLMQ_LOCK_GRACE_MS;
  const ORIGINAL_STALLED = process.env.BULLMQ_STALLED_INTERVAL_MS;

  afterEach(() => {
    if (ORIGINAL_GRACE === undefined) delete process.env.BULLMQ_LOCK_GRACE_MS;
    else process.env.BULLMQ_LOCK_GRACE_MS = ORIGINAL_GRACE;
    if (ORIGINAL_STALLED === undefined) delete process.env.BULLMQ_STALLED_INTERVAL_MS;
    else process.env.BULLMQ_STALLED_INTERVAL_MS = ORIGINAL_STALLED;
  });

  it("passes the caller's limiter through and keeps the lock past the deadline", () => {
    process.env.BULLMQ_LOCK_GRACE_MS = "1000";
    process.env.BULLMQ_STALLED_INTERVAL_MS = "2000";

    expect(
      standardWorkerOptions({
        concurrency: 4,
        jobTimeoutMs: 90_000,
        limiter: { max: 10, duration: 1_000 },
      })
    ).toEqual({
      connection: CONNECTION,
      concurrency: 4,
      limiter: { max: 10, duration: 1_000 },
      lockDuration: 91_000,
      stalledInterval: 2_000,
    });
  });

  it("sets no limiter key when the caller has none", () => {
    delete process.env.BULLMQ_LOCK_GRACE_MS;
    delete process.env.BULLMQ_STALLED_INTERVAL_MS;

    const options = standardWorkerOptions({ concurrency: 1, jobTimeoutMs: 60_000 });

    expect("limiter" in options).toBe(false);
    expect(options.lockDuration).toBe(90_000);
    expect(options.stalledInterval).toBe(30_000);
  });
});

describe("attachWorkerLogging", () => {
  it("logs connection errors and stalled jobs under the caller's event names", () => {
    const worker = new EventEmitter();
    attachWorkerLogging(worker as never, { error: "x_worker_error", stalled: "x_job_stalled" });

    const err = new Error("redis down");
    worker.emit("error", err);
    worker.emit("stalled", "job-1", "active");

    expect(logError).toHaveBeenCalledWith("x_worker_error", err);
    expect(logWarn).toHaveBeenCalledWith("x_job_stalled", "Job lock expired and was reclaimed.", {
      jobId: "job-1",
    });
  });
});
