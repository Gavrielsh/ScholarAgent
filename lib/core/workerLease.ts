/**
 * One consumer per role. BullMQ's getWorkers() needs CLIENT LIST, which the
 * ACL does not grant. This lease is a SET NX key the worker commands already
 * allow, once the key pattern is on that user.
 *
 * Refresh is atomic. A stolen lease exits immediately. A dropped connection
 * is allowed once; the second consecutive failure exits, and so does a blip
 * that arrives after the TTL has already elapsed.
 */

import { randomUUID } from "node:crypto";

export const WORKER_LEASE_TTL_MS = 15_000;
export const WORKER_LEASE_REFRESH_MS = 5_000;

export type WorkerRole = "chat" | "doc";

export function workerLeaseKey(role: WorkerRole): string {
  return role === "chat" ? "sa:worker:lease:chat" : "sa:worker:lease:doc";
}

/** Extend only when we still own the token. Returns 1 or 0. */
export const REFRESH_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
  return 1
end
return 0
`;

/** Delete only when we still own the token. */
export const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export type LeaseRefreshOutcome = "extended" | "lost" | "transient" | "error";

export type LeaseRefreshDecision =
  | { action: "continue"; consecutiveFailures: number }
  | { action: "exit"; reason: "lost" | "transient" | "expired" | "error" };

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "NR_CLOSED",
  "CONNECTION_BROKEN",
]);

export function isTransientRedisError(err: unknown): boolean {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code: unknown }).code)
      : "";
  if (TRANSIENT_CODES.has(code)) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|Connection is closed|Socket closed|Stream isn't writeable|enableOfflineQueue|offline queue/i.test(
    message
  );
}

/**
 * EVAL 0 is a lost lease. A transient throw is tolerated once, unless the
 * last successful extend is already older than the TTL.
 */
export function decideLeaseRefresh(input: {
  outcome: LeaseRefreshOutcome;
  consecutiveFailures: number;
  lastSuccessAt: number;
  now: number;
  ttlMs?: number;
}): LeaseRefreshDecision {
  const ttlMs = input.ttlMs ?? WORKER_LEASE_TTL_MS;
  if (input.outcome === "extended") {
    return { action: "continue", consecutiveFailures: 0 };
  }
  if (input.outcome === "lost") {
    return { action: "exit", reason: "lost" };
  }
  if (input.outcome === "error") {
    return { action: "exit", reason: "error" };
  }
  if (input.now - input.lastSuccessAt >= ttlMs) {
    return { action: "exit", reason: "expired" };
  }
  const consecutiveFailures = input.consecutiveFailures + 1;
  if (consecutiveFailures >= 2) {
    return { action: "exit", reason: "transient" };
  }
  return { action: "continue", consecutiveFailures };
}

export interface LeaseRedis {
  set(key: string, value: string, expiryMode: "PX", ttlMs: number, nx: "NX"): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

export class WorkerLease {
  readonly token = randomUUID();
  private consecutiveFailures = 0;
  private lastSuccessAt = 0;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Settles after every refresh that has already been queued. */
  private refreshTail: Promise<void> = Promise.resolve();
  private releasing: Promise<void> | null = null;

  constructor(
    private readonly redis: LeaseRedis,
    readonly key: string,
    private readonly onLost: (reason: LeaseRefreshDecision & { action: "exit" }) => void,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = WORKER_LEASE_TTL_MS
  ) {}

  async acquire(): Promise<boolean> {
    const result = await this.redis.set(this.key, this.token, "PX", this.ttlMs, "NX");
    if (result !== "OK") return false;
    this.lastSuccessAt = this.now();
    this.consecutiveFailures = 0;
    return true;
  }

  startRefreshing(intervalMs = WORKER_LEASE_REFRESH_MS): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.refresh();
    }, intervalMs);
    this.timer.unref?.();
  }

  stopRefreshing(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Stop the timer and wait until a refresh that already started has finished
   * its Redis call. `release()` does this again so a late PEXPIRE cannot land
   * after the delete.
   */
  async drainRefresh(): Promise<void> {
    this.stopRefreshing();
    await this.refreshTail;
  }

  async refresh(): Promise<LeaseRefreshDecision> {
    if (this.stopped) {
      return { action: "continue", consecutiveFailures: this.consecutiveFailures };
    }
    let decision: LeaseRefreshDecision = {
      action: "continue",
      consecutiveFailures: this.consecutiveFailures,
    };
    const run = this.refreshTail.then(async () => {
      if (this.stopped) return;
      decision = await this.performRefresh();
    });
    this.refreshTail = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return decision;
  }

  private async performRefresh(): Promise<LeaseRefreshDecision> {
    let outcome: LeaseRefreshOutcome;
    try {
      const result = await this.redis.eval(
        REFRESH_LEASE_LUA,
        1,
        this.key,
        this.token,
        String(this.ttlMs)
      );
      outcome = Number(result) === 1 ? "extended" : "lost";
    } catch (err) {
      outcome = isTransientRedisError(err) ? "transient" : "error";
    }
    const decision = decideLeaseRefresh({
      outcome,
      consecutiveFailures: this.consecutiveFailures,
      lastSuccessAt: this.lastSuccessAt,
      now: this.now(),
      ttlMs: this.ttlMs,
    });
    if (decision.action === "exit") {
      this.stopRefreshing();
      this.onLost(decision);
      return decision;
    }
    this.consecutiveFailures = decision.consecutiveFailures;
    if (outcome === "extended") this.lastSuccessAt = this.now();
    return decision;
  }

  async release(): Promise<void> {
    if (this.releasing) return this.releasing;
    this.releasing = this.releaseBody();
    return this.releasing;
  }

  private async releaseBody(): Promise<void> {
    await this.drainRefresh();
    try {
      await this.redis.eval(RELEASE_LEASE_LUA, 1, this.key, this.token);
    } catch {
      // Shutdown continues. A leftover key expires with the TTL.
    }
  }
}
