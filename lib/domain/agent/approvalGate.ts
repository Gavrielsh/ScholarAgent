// Human approval for the few state-changing tool actions that must not run
// on the caller's authority alone. The store is opt-in: a registry without
// one keeps the previous allow-and-execute behavior.
//
// Records bind a SHA-256 of the Zod-parsed input. They never store the
// phone, the display name, or the query. `consume` flips `approved` to
// `consumed` before it returns, so two overlapping calls cannot both run.

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { safeRecord, type AgentTelemetry } from "@/lib/domain/agent/telemetry";

export const APPROVAL_TTL_MS = 15 * 60 * 1000;

const USER_ID_MAX = 128;

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "consumed";

export interface ApprovalBinding {
  toolName: string;
  inputHash: string;
  requesterUserId: string;
  requesterPermissionLevel: AccessLevel;
}

export interface ApprovalRecord {
  approvalId: string;
  status: ApprovalStatus;
  toolName: string;
  inputHash: string;
  requesterUserId: string;
  requesterPermissionLevel: AccessLevel;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  consumedAt?: number;
  approverPermissionLevel?: AccessLevel;
}

export type ConsumeResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "APPROVAL_NOT_FOUND"
        | "APPROVAL_MISMATCH"
        | "APPROVAL_EXPIRED"
        | "APPROVAL_DENIED"
        | "APPROVAL_ALREADY_CONSUMED"
        | "APPROVAL_REQUIRED";
      approvalId?: string;
    };

export type DecideResult =
  | { ok: true; status: "approved" | "denied" }
  | {
      ok: false;
      code:
        | "APPROVER_FORBIDDEN"
        | "APPROVAL_NOT_FOUND"
        | "APPROVAL_EXPIRED"
        | "APPROVAL_DENIED"
        | "APPROVAL_ALREADY_CONSUMED"
        | "APPROVAL_NOT_PENDING"
        | "APPROVAL_ERROR"
        | "INVALID_CONTEXT";
    };

export interface ApprovalStore {
  now(): number;
  createPending(binding: ApprovalBinding): ApprovalRecord | Promise<ApprovalRecord>;
  decide(
    approvalId: string,
    approver: { userId: string; permissionLevel: AccessLevel },
    decision: "approved" | "denied"
  ): DecideResult | Promise<DecideResult>;
  consume(approvalId: string, binding: ApprovalBinding): ConsumeResult | Promise<ConsumeResult>;
}

export function canonicalInputHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

/** Sorted-key JSON. Objects differ by insertion order and still hash the same. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function actionNeedsApproval(tool: string, input: unknown): boolean {
  if (tool === "escalate_crisis") return false;
  if (tool === "manage_user" && isRecord(input)) {
    return input.action === "add" || input.action === "delete";
  }
  if (tool === "ingest_document" && isRecord(input)) return input.classificationLevel === 0;
  return false;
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

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readApprover(ctx: unknown): { userId: string; permissionLevel: AccessLevel } | null {
  if (!isRecord(ctx) || typeof ctx.userId !== "string" || !isAccessLevel(ctx.permissionLevel)) return null;
  if (ctx.userId.length === 0 || ctx.userId.length > USER_ID_MAX || !/\S/.test(ctx.userId)) return null;
  return { userId: ctx.userId, permissionLevel: ctx.permissionLevel };
}

/**
 * Only a different L0 may approve or deny. L1–L3 are rejected before the
 * store is read, so a guess cannot reveal that a row exists.
 */
export async function decideApproval(
  store: ApprovalStore,
  approvalId: string,
  decision: "approved" | "denied",
  approverCtx: unknown,
  telemetry?: AgentTelemetry
): Promise<DecideResult> {
  const approver = readApprover(approverCtx);
  if (!approver) return { ok: false, code: "INVALID_CONTEXT" };
  if (approver.permissionLevel !== 0) return { ok: false, code: "APPROVER_FORBIDDEN" };
  try {
    const decided = store.decide(approvalId, approver, decision);
    const result = isThenable(decided) ? await decided : decided;
    if (result.ok) {
      safeRecord(telemetry, (recorder) =>
        recorder.recordApproval({
          outcome: result.status,
          permissionLevel: approver.permissionLevel,
        })
      );
    } else if (result.code === "APPROVAL_EXPIRED" || result.code === "APPROVAL_DENIED" || result.code === "APPROVAL_ERROR") {
      const outcome = result.code === "APPROVAL_EXPIRED" ? "expired" : result.code === "APPROVAL_DENIED" ? "denied" : "error";
      safeRecord(telemetry, (recorder) =>
        recorder.recordApproval({ outcome, permissionLevel: approver.permissionLevel })
      );
    }
    return result;
  } catch {
    safeRecord(telemetry, (recorder) =>
      recorder.recordApproval({ outcome: "error", permissionLevel: approver.permissionLevel })
    );
    return { ok: false, code: "APPROVAL_ERROR" };
  }
}

export class MemoryApprovalStore implements ApprovalStore {
  private readonly records = new Map<string, ApprovalRecord>();
  private readonly ttlMs: number;
  private readonly clock: () => number;

  constructor(options?: { ttlMs?: number; now?: () => number }) {
    const ttl = options?.ttlMs;
    this.ttlMs = typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? ttl : APPROVAL_TTL_MS;
    this.clock = options?.now ?? Date.now;
  }

  now(): number {
    const value = this.clock();
    return Number.isFinite(value) ? value : Date.now();
  }

  get size(): number {
    return this.records.size;
  }

  read(approvalId: string): ApprovalRecord | null {
    const row = this.records.get(approvalId);
    return row ? { ...row } : null;
  }

  createPending(binding: ApprovalBinding): ApprovalRecord {
    const now = this.now();
    const row: ApprovalRecord = {
      approvalId: randomUUID(),
      status: "pending",
      toolName: binding.toolName,
      inputHash: binding.inputHash,
      requesterUserId: binding.requesterUserId,
      requesterPermissionLevel: binding.requesterPermissionLevel,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.records.set(row.approvalId, row);
    return { ...row };
  }

  decide(
    approvalId: string,
    approver: { userId: string; permissionLevel: AccessLevel },
    decision: "approved" | "denied"
  ): DecideResult {
    const row = this.records.get(approvalId);
    if (!row) return { ok: false, code: "APPROVAL_NOT_FOUND" };
    if (row.requesterUserId === approver.userId) return { ok: false, code: "APPROVER_FORBIDDEN" };
    const now = this.now();
    if (row.status === "consumed") return { ok: false, code: "APPROVAL_ALREADY_CONSUMED" };
    if (now >= row.expiresAt || row.status === "expired") {
      row.status = "expired";
      return { ok: false, code: "APPROVAL_EXPIRED" };
    }
    if (row.status === "denied") return { ok: false, code: "APPROVAL_DENIED" };
    if (row.status !== "pending") return { ok: false, code: "APPROVAL_NOT_PENDING" };
    row.status = decision;
    row.decidedAt = now;
    row.approverPermissionLevel = approver.permissionLevel;
    return { ok: true, status: decision };
  }

  consume(approvalId: string, binding: ApprovalBinding): ConsumeResult {
    const row = this.records.get(approvalId);
    if (!row || row.requesterUserId !== binding.requesterUserId) {
      return { ok: false, code: "APPROVAL_NOT_FOUND" };
    }
    if (row.status === "consumed") return { ok: false, code: "APPROVAL_ALREADY_CONSUMED" };
    const now = this.now();
    if (now >= row.expiresAt || row.status === "expired") {
      row.status = "expired";
      return { ok: false, code: "APPROVAL_EXPIRED" };
    }
    if (
      row.toolName !== binding.toolName ||
      row.requesterPermissionLevel !== binding.requesterPermissionLevel ||
      !sameHash(row.inputHash, binding.inputHash)
    ) {
      return { ok: false, code: "APPROVAL_MISMATCH" };
    }
    if (row.status === "denied") return { ok: false, code: "APPROVAL_DENIED" };
    if (row.status === "pending") return { ok: false, code: "APPROVAL_REQUIRED", approvalId: row.approvalId };
    if (row.status !== "approved") return { ok: false, code: "APPROVAL_NOT_FOUND" };
    row.status = "consumed";
    row.consumedAt = now;
    return { ok: true };
  }
}
