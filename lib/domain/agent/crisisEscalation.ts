// Opt-in crisis receipt tracking. The live WhatsApp handoff does not use this
// module. A valid escalate_crisis call still returns handedOff when the store
// or the fallback notifier throws. Records keep an opaque user id for dedup
// and the self-ack check, and never keep message text.

import { randomUUID } from "node:crypto";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { safeRecord, type AgentTelemetry } from "@/lib/domain/agent/telemetry";

export const ACK_TIMEOUT_MS = 5 * 60 * 1000;

const USER_ID_MAX = 128;

export const CRISIS_FAULTS = ["store_fault", "notifier_fault", "policy_fault"] as const;
export type CrisisFault = (typeof CRISIS_FAULTS)[number];

export type CrisisStatus = "open" | "acknowledged" | "escalated_fallback" | "resolved";

export interface CrisisRecord {
  escalationId: string;
  requesterUserId: string;
  requesterPermissionLevel: AccessLevel;
  requestId: string;
  reason: "distress";
  status: CrisisStatus;
  openedAt: number;
  ackDeadlineAt: number;
  acknowledgedAt?: number;
  fallbackAt?: number;
  fallbackNotifiedAt?: number;
  resolvedAt?: number;
  responderPermissionLevel?: AccessLevel;
}

export interface CrisisNotice {
  requesterUserId: string;
  escalationId: string;
  requesterPermissionLevel: AccessLevel;
}
export interface CrisisOpenResult {
  escalationId: string;
  deduped: boolean;
  status: CrisisStatus;
}

export type CrisisActionCode =
  | "RESPONDER_FORBIDDEN"
  | "ESCALATION_NOT_FOUND"
  | "ALREADY_ACKNOWLEDGED"
  | "ALREADY_RESOLVED"
  | "CRISIS_NOT_OPEN"
  | "CRISIS_NOT_ACKNOWLEDGED"
  | "CRISIS_ERROR"
  | "INVALID_CONTEXT";

export type CrisisActionResult = { ok: true; status: CrisisStatus } | { ok: false; code: CrisisActionCode };

export interface CrisisFallbackMark {
  notify: boolean;
  notice?: CrisisNotice;
}

export interface CrisisNotifier {
  notifyFallback(notice: CrisisNotice): void | Promise<void>;
}

export interface CrisisStore {
  now(): number;
  open(binding: {
    requesterUserId: string;
    requesterPermissionLevel: AccessLevel;
    requestId: string;
  }): CrisisOpenResult | Promise<CrisisOpenResult>;
  acknowledge(
    escalationId: string,
    responder: { userId: string; permissionLevel: AccessLevel }
  ): CrisisActionResult | Promise<CrisisActionResult>;
  resolve(
    escalationId: string,
    responder: { userId: string; permissionLevel: AccessLevel }
  ): CrisisActionResult | Promise<CrisisActionResult>;
  overdue(now: number): readonly CrisisNotice[] | Promise<readonly CrisisNotice[]>;
  markFallback(escalationId: string, now: number): CrisisFallbackMark | Promise<CrisisFallbackMark>;
  markNotified(escalationId: string, now: number): void | Promise<void>;
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === "object" && value !== null && typeof (value as Promise<T>).then === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAccessLevel(value: unknown): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function readResponder(ctx: unknown): { userId: string; permissionLevel: AccessLevel } | null {
  if (!isRecord(ctx) || typeof ctx.userId !== "string" || !isAccessLevel(ctx.permissionLevel)) return null;
  if (ctx.userId.length === 0 || ctx.userId.length > USER_ID_MAX || !/\S/.test(ctx.userId)) return null;
  return { userId: ctx.userId, permissionLevel: ctx.permissionLevel };
}

function forbidUnprivileged(responder: { permissionLevel: AccessLevel }): CrisisActionResult | null {
  if (responder.permissionLevel > 1) return { ok: false, code: "RESPONDER_FORBIDDEN" };
  return null;
}

export async function acknowledgeCrisis(
  store: CrisisStore,
  escalationId: string,
  responderCtx: unknown,
  telemetry?: AgentTelemetry
): Promise<CrisisActionResult> {
  const responder = readResponder(responderCtx);
  if (!responder) return { ok: false, code: "INVALID_CONTEXT" };
  const forbidden = forbidUnprivileged(responder);
  if (forbidden) return forbidden;
  try {
    const acknowledged = store.acknowledge(escalationId, responder);
    const result = isThenable(acknowledged) ? await acknowledged : acknowledged;
    if (result.ok) {
      safeRecord(telemetry, (recorder) =>
        recorder.recordCrisis({ outcome: "acknowledged", permissionLevel: responder.permissionLevel })
      );
    }
    return result;
  } catch {
    safeRecord(telemetry, (recorder) =>
      recorder.recordCrisis({
        outcome: "fault",
        permissionLevel: responder.permissionLevel,
        fault: "store_fault",
      })
    );
    return { ok: false, code: "CRISIS_ERROR" };
  }
}

export async function resolveCrisis(
  store: CrisisStore,
  escalationId: string,
  responderCtx: unknown,
  telemetry?: AgentTelemetry
): Promise<CrisisActionResult> {
  const responder = readResponder(responderCtx);
  if (!responder) return { ok: false, code: "INVALID_CONTEXT" };
  const forbidden = forbidUnprivileged(responder);
  if (forbidden) return forbidden;
  try {
    const resolved = store.resolve(escalationId, responder);
    const result = isThenable(resolved) ? await resolved : resolved;
    if (result.ok) {
      safeRecord(telemetry, (recorder) =>
        recorder.recordCrisis({ outcome: "resolved", permissionLevel: responder.permissionLevel })
      );
    }
    return result;
  } catch {
    safeRecord(telemetry, (recorder) =>
      recorder.recordCrisis({
        outcome: "fault",
        permissionLevel: responder.permissionLevel,
        fault: "store_fault",
      })
    );
    return { ok: false, code: "CRISIS_ERROR" };
  }
}

/**
 * Moves each overdue open row to escalated_fallback once, then asks the
 * notifier. A throw skips only that notification. The status is not rewritten
 * when the notifier finishes, and a later sweep retries rows that were never marked notified.
 */
export async function escalateOverdueCrises(
  store: CrisisStore,
  now: number,
  notifier: CrisisNotifier,
  telemetry?: AgentTelemetry
): Promise<void> {
  let batch: readonly CrisisNotice[] = [];
  try {
    const due = store.overdue(now);
    batch = isThenable(due) ? await due : due;
  } catch {
    return;
  }
  for (const item of batch) {
    let marked: CrisisFallbackMark;
    try {
      const fallback = store.markFallback(item.escalationId, now);
      marked = isThenable(fallback) ? await fallback : fallback;
    } catch {
      continue;
    }
    if (!marked.notify || !marked.notice) continue;
    const permissionLevel = marked.notice.requesterPermissionLevel;
    safeRecord(telemetry, (recorder) => recorder.recordCrisis({ outcome: "fallback", permissionLevel }));
    try {
      await notifier.notifyFallback(marked.notice);
    } catch {
      safeRecord(telemetry, (recorder) =>
        recorder.recordCrisis({ outcome: "notify_failed", permissionLevel, fault: "notifier_fault" })
      );
      continue;
    }
    try {
      const noted = store.markNotified(item.escalationId, now);
      if (isThenable(noted)) await noted;
    } catch {
      // The row stays unnotified, so the next sweep retries the notice.
    }
  }
}

export class MemoryCrisisStore implements CrisisStore {
  private readonly records = new Map<string, CrisisRecord>();
  private readonly ackTimeoutMs: number;
  private readonly clock: () => number;

  constructor(options?: { ackTimeoutMs?: number; now?: () => number }) {
    const timeout = options?.ackTimeoutMs;
    this.ackTimeoutMs =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0 ? timeout : ACK_TIMEOUT_MS;
    this.clock = options?.now ?? Date.now;
  }

  now(): number {
    const value = this.clock();
    return Number.isFinite(value) ? value : Date.now();
  }

  get size(): number {
    return this.records.size;
  }

  read(escalationId: string): CrisisRecord | null {
    const row = this.records.get(escalationId);
    return row ? { ...row } : null;
  }

  open(binding: {
    requesterUserId: string;
    requesterPermissionLevel: AccessLevel;
    requestId: string;
  }): CrisisOpenResult {
    for (const row of this.records.values()) {
      if (row.requestId === binding.requestId) {
        return { escalationId: row.escalationId, deduped: true, status: row.status };
      }
    }
    for (const row of this.records.values()) {
      if (row.requesterUserId === binding.requesterUserId && row.status !== "resolved") {
        return { escalationId: row.escalationId, deduped: true, status: row.status };
      }
    }
    const now = this.now();
    const row: CrisisRecord = {
      escalationId: randomUUID(),
      requesterUserId: binding.requesterUserId,
      requesterPermissionLevel: binding.requesterPermissionLevel,
      requestId: binding.requestId,
      reason: "distress",
      status: "open",
      openedAt: now,
      ackDeadlineAt: now + this.ackTimeoutMs,
    };
    this.records.set(row.escalationId, row);
    return { escalationId: row.escalationId, deduped: false, status: "open" };
  }

  acknowledge(escalationId: string, responder: { userId: string; permissionLevel: AccessLevel }): CrisisActionResult {
    if (responder.permissionLevel > 1) return { ok: false, code: "RESPONDER_FORBIDDEN" };
    const row = this.records.get(escalationId);
    if (!row) return { ok: false, code: "ESCALATION_NOT_FOUND" };
    if (row.requesterUserId === responder.userId) return { ok: false, code: "RESPONDER_FORBIDDEN" };
    if (row.status === "acknowledged") return { ok: false, code: "ALREADY_ACKNOWLEDGED" };
    if (row.status === "resolved") return { ok: false, code: "ALREADY_RESOLVED" };
    if (row.status !== "open") return { ok: false, code: "CRISIS_NOT_OPEN" };
    row.status = "acknowledged";
    row.acknowledgedAt = this.now();
    row.responderPermissionLevel = responder.permissionLevel;
    return { ok: true, status: "acknowledged" };
  }

  resolve(escalationId: string, responder: { userId: string; permissionLevel: AccessLevel }): CrisisActionResult {
    if (responder.permissionLevel > 1) return { ok: false, code: "RESPONDER_FORBIDDEN" };
    const row = this.records.get(escalationId);
    if (!row) return { ok: false, code: "ESCALATION_NOT_FOUND" };
    if (row.requesterUserId === responder.userId) return { ok: false, code: "RESPONDER_FORBIDDEN" };
    if (row.status === "resolved") return { ok: false, code: "ALREADY_RESOLVED" };
    if (row.status !== "acknowledged" && row.status !== "escalated_fallback") {
      return { ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" };
    }
    row.status = "resolved";
    row.resolvedAt = this.now();
    row.responderPermissionLevel = responder.permissionLevel;
    return { ok: true, status: "resolved" };
  }

  overdue(now: number): readonly CrisisNotice[] {
    const notices: CrisisNotice[] = [];
    for (const row of this.records.values()) {
      const dueOpen = row.status === "open" && now >= row.ackDeadlineAt;
      const unnotified = row.status === "escalated_fallback" && row.fallbackNotifiedAt === undefined;
      if (!dueOpen && !unnotified) continue;
      notices.push({
        requesterUserId: row.requesterUserId,
        escalationId: row.escalationId,
        requesterPermissionLevel: row.requesterPermissionLevel,
      });
    }
    return notices;
  }

  markFallback(escalationId: string, now: number): CrisisFallbackMark {
    const row = this.records.get(escalationId);
    if (!row) return { notify: false };
    const notice = {
      escalationId: row.escalationId,
      requesterUserId: row.requesterUserId,
      requesterPermissionLevel: row.requesterPermissionLevel,
    };
    if (row.status === "escalated_fallback") {
      return { notify: row.fallbackNotifiedAt === undefined, notice };
    }
    if (row.status !== "open" || now < row.ackDeadlineAt) return { notify: false };
    row.status = "escalated_fallback";
    row.fallbackAt = now;
    return { notify: true, notice };
  }

  markNotified(escalationId: string, now: number): void {
    const row = this.records.get(escalationId);
    if (!row || row.status !== "escalated_fallback" || row.fallbackNotifiedAt !== undefined) return;
    row.fallbackNotifiedAt = now;
  }
}
