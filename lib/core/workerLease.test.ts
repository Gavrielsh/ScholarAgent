import {
  WorkerLease,
  decideLeaseRefresh,
  isTransientRedisError,
  REFRESH_LEASE_LUA,
  workerLeaseKey,
  type LeaseRedis,
  type LeaseRefreshDecision,
} from "@/lib/core/workerLease";

class FakeRedis implements LeaseRedis {
  throws: unknown[] = [];
  evalResult: unknown = 1;
  setResult: string | null = "OK";
  evals = 0;

  async set(): Promise<string | null> {
    return this.setResult;
  }

  async eval(): Promise<unknown> {
    this.evals += 1;
    if (this.throws.length > 0) {
      throw this.throws.shift();
    }
    return this.evalResult;
  }
}

function connectionError(): Error {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:6379");
  (err as { code?: string }).code = "ECONNREFUSED";
  return err;
}

describe("decideLeaseRefresh", () => {
  const base = { consecutiveFailures: 0, lastSuccessAt: 0, now: 1_000, ttlMs: 15_000 };

  it("exits immediately when the lease was stolen", () => {
    expect(decideLeaseRefresh({ ...base, outcome: "lost" })).toEqual({
      action: "exit",
      reason: "lost",
    });
  });

  it("tolerates one transient failure and exits on the second", () => {
    const first = decideLeaseRefresh({ ...base, outcome: "transient" });
    expect(first).toEqual({ action: "continue", consecutiveFailures: 1 });
    expect(
      decideLeaseRefresh({
        ...base,
        outcome: "transient",
        consecutiveFailures: 1,
      })
    ).toEqual({ action: "exit", reason: "transient" });
  });

  it("exits a transient failure once the TTL has elapsed", () => {
    expect(
      decideLeaseRefresh({
        outcome: "transient",
        consecutiveFailures: 0,
        lastSuccessAt: 0,
        now: 15_000,
        ttlMs: 15_000,
      })
    ).toEqual({ action: "exit", reason: "expired" });
  });

  it("resets the transient count after a successful extend", () => {
    expect(decideLeaseRefresh({ ...base, outcome: "extended", consecutiveFailures: 1 })).toEqual({
      action: "continue",
      consecutiveFailures: 0,
    });
  });
});

describe("WorkerLease", () => {
  it("names one key per role", () => {
    expect(workerLeaseKey("chat")).toBe("sa:worker:lease:chat");
    expect(workerLeaseKey("doc")).toBe("sa:worker:lease:doc");
  });

  it("refuses the lease when the key is already held", async () => {
    const redis = new FakeRedis();
    redis.setResult = null;
    const lease = new WorkerLease(redis, workerLeaseKey("chat"), () => undefined);
    await expect(lease.acquire()).resolves.toBe(false);
  });

  it("exits when a refresh sees the lease was taken", async () => {
    const redis = new FakeRedis();
    redis.evalResult = 0;
    const lost: LeaseRefreshDecision[] = [];
    const lease = new WorkerLease(redis, workerLeaseKey("chat"), (decision) => {
      lost.push(decision);
    });
    await expect(lease.acquire()).resolves.toBe(true);
    const decision = await lease.refresh();
    expect(decision).toEqual({ action: "exit", reason: "lost" });
    expect(lost).toEqual([decision]);
    redis.evalResult = 1;
    await lease.refresh();
    expect(lost).toHaveLength(1);
  });

  it("keeps the process up through one connection blip and exits on the next", async () => {
    const redis = new FakeRedis();
    redis.throws = [connectionError(), connectionError()];
    const lost: string[] = [];
    let now = 0;
    const lease = new WorkerLease(
      redis,
      workerLeaseKey("doc"),
      (decision) => {
        lost.push(decision.reason);
      },
      () => now
    );
    await expect(lease.acquire()).resolves.toBe(true);
    now = 5_000;
    const first = await lease.refresh();
    expect(first).toEqual({ action: "continue", consecutiveFailures: 1 });
    expect(lost).toEqual([]);
    now = 10_000;
    const second = await lease.refresh();
    expect(second).toEqual({ action: "exit", reason: "transient" });
    expect(lost).toEqual(["transient"]);
  });

  it("exits a connection blip when the TTL has already elapsed", async () => {
    const redis = new FakeRedis();
    redis.throws = [connectionError()];
    const lost: string[] = [];
    let now = 0;
    const lease = new WorkerLease(
      redis,
      workerLeaseKey("chat"),
      (decision) => {
        lost.push(decision.reason);
      },
      () => now
    );
    await expect(lease.acquire()).resolves.toBe(true);
    now = 15_000;
    const decision = await lease.refresh();
    expect(decision).toEqual({ action: "exit", reason: "expired" });
    expect(lost).toEqual(["expired"]);
  });

  it("release waits for an in-flight refresh before deleting the key", async () => {
    const order: string[] = [];
    let releaseRefresh: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const redis: LeaseRedis = {
      async set() {
        return "OK";
      },
      async eval(script) {
        if (script === REFRESH_LEASE_LUA) {
          order.push("refresh-start");
          markStarted();
          await gate;
          order.push("refresh-end");
          return 1;
        }
        order.push("release");
        return 1;
      },
    };
    const lease = new WorkerLease(redis, workerLeaseKey("chat"), () => undefined);
    await lease.acquire();
    const refreshing = lease.refresh();
    await started;
    const released = lease.release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(order).toEqual(["refresh-start"]);
    releaseRefresh();
    await refreshing;
    await released;
    expect(order).toEqual(["refresh-start", "refresh-end", "release"]);
  });

  it("treats a non-connection Redis error as fatal", async () => {
    expect(isTransientRedisError(connectionError())).toBe(true);
    expect(isTransientRedisError(new Error("NOPERM this user has no permissions"))).toBe(false);
    const redis = new FakeRedis();
    redis.throws = [new Error("NOPERM this user has no permissions")];
    const lost: string[] = [];
    const lease = new WorkerLease(redis, workerLeaseKey("chat"), (decision) => {
      lost.push(decision.reason);
    });
    await lease.acquire();
    const decision = await lease.refresh();
    expect(decision).toEqual({ action: "exit", reason: "error" });
    expect(lost).toEqual(["error"]);
  });
});
