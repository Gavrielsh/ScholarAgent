// Human-in-the-loop approval lifecycle: canonical input hashing, the
// approval rules, the ApprovalStore contract, and its memory and Postgres stores.

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { QueryResultRow } from "pg";

import { withUserTransaction } from "@/lib/core/db";
import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { isAccessLevel, isRecord, isThenable } from "@/lib/domain/agent/guards";
import { type AgentTelemetry, safeRecord } from "@/lib/domain/agent/observability";

// ---------------------------------------------------------------------------
// Approval gate: hashing, rules, decisions, in-memory store
// ---------------------------------------------------------------------------

// Human approval for the few state-changing tool actions that must not run
// on the caller's authority alone. The store is opt-in: a registry without
// one keeps the previous allow-and-execute behavior.
//
// Records bind a SHA-256 of the Zod-parsed input. They never store the
// phone, the display name, or the query. `consume` flips `approved` to
// `consumed` before it returns, so two overlapping calls cannot both run.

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

// ---------------------------------------------------------------------------
// Postgres approval store
// ---------------------------------------------------------------------------

// Postgres ApprovalStore. The transaction is withUserTransaction: GUC first,
// then SET LOCAL ROLE scholaragent_app. Rows store a hash and users.id.
// consume flips approved → consumed in one UPDATE so two workers cannot both run.

export interface ApprovalQueryClient {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

export type ApprovalTransaction = <T>(
  userId: string,
  permissionLevel: AccessLevel,
  fn: (client: ApprovalQueryClient) => Promise<T>
) => Promise<T>;

const INSERT_SQL = `
INSERT INTO approval_records (
  status, tool_name, input_hash, requester_user_id, requester_permission_level, expires_at
) VALUES (
  'pending', $1, $2, $3::uuid, $4, now() + make_interval(secs => $5)
)
RETURNING approval_id, status, tool_name, input_hash, requester_user_id,
          requester_permission_level, created_at, expires_at, decided_at, consumed_at,
          approver_permission_level
`;

const DECIDE_SQL = `
UPDATE approval_records
   SET status = $2,
       decided_at = now(),
       approver_user_id = $3::uuid,
       approver_permission_level = 0
 WHERE approval_id = $1::uuid
   AND status = 'pending'
   AND expires_at > now()
   AND requester_user_id <> $3::uuid
RETURNING approval_id, status
`;

const CONSUME_SQL = `
UPDATE approval_records
   SET status = 'consumed',
       consumed_at = now()
 WHERE approval_id = $1::uuid
   AND status = 'approved'
   AND tool_name = $2
   AND input_hash = $3
   AND requester_user_id = $4::uuid
   AND requester_permission_level = $5
   AND expires_at > now()
RETURNING approval_id
`;

const READ_SQL = `
SELECT approval_id, status, tool_name, input_hash, requester_user_id,
       requester_permission_level, created_at, expires_at, decided_at, consumed_at,
       approver_permission_level
  FROM approval_records
 WHERE approval_id = $1::uuid
`;

interface ApprovalRow extends QueryResultRow {
  approval_id: string;
  status: string;
  tool_name: string;
  input_hash: string;
  requester_user_id: string;
  requester_permission_level: number;
  created_at: Date | string;
  expires_at: Date | string;
  decided_at?: Date | string | null;
  consumed_at?: Date | string | null;
  approver_permission_level?: number | null;
}

function epoch(value: Date | string | number | null | undefined): number | undefined {
  if (value == null) return undefined;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isStatus(value: string): value is ApprovalStatus {
  return value === "pending" || value === "approved" || value === "denied" || value === "expired" || value === "consumed";
}

function toRecord(row: ApprovalRow): ApprovalRecord {
  const createdAt = epoch(row.created_at) ?? 0;
  const expiresAt = epoch(row.expires_at) ?? createdAt;
  const decidedAt = epoch(row.decided_at);
  const consumedAt = epoch(row.consumed_at);
  const status = isStatus(row.status) ? row.status : "pending";
  const level = isAccessLevel(row.requester_permission_level) ? row.requester_permission_level : 3;
  const record: ApprovalRecord = {
    approvalId: row.approval_id,
    status,
    toolName: row.tool_name,
    inputHash: row.input_hash,
    requesterUserId: row.requester_user_id,
    requesterPermissionLevel: level,
    createdAt,
    expiresAt,
  };
  if (decidedAt !== undefined) record.decidedAt = decidedAt;
  if (consumedAt !== undefined) record.consumedAt = consumedAt;
  if (row.approver_permission_level === 0) record.approverPermissionLevel = 0;
  return record;
}

export function createPgApprovalStore(options?: { transaction?: ApprovalTransaction }): ApprovalStore {
  const transaction = options?.transaction ?? (withUserTransaction as ApprovalTransaction);
  const ttlSeconds = Math.floor(APPROVAL_TTL_MS / 1000);

  return {
    now: () => Date.now(),

    async createPending(binding: ApprovalBinding): Promise<ApprovalRecord> {
      const inserted = await transaction(binding.requesterUserId, binding.requesterPermissionLevel, (client) =>
        client.query<ApprovalRow>(INSERT_SQL, [
          binding.toolName,
          binding.inputHash,
          binding.requesterUserId,
          binding.requesterPermissionLevel,
          ttlSeconds,
        ])
      );
      const row = inserted.rows[0];
      if (!row) throw new Error("approval insert rejected");
      return toRecord(row);
    },

    async decide(approvalId, approver, decision): Promise<DecideResult> {
      return transaction(approver.userId, approver.permissionLevel, async (client) => {
        const updated = await client.query<ApprovalRow>(DECIDE_SQL, [approvalId, decision, approver.userId]);
        if ((updated.rowCount ?? updated.rows.length) > 0) return { ok: true as const, status: decision };
        const existing = await client.query<ApprovalRow>(READ_SQL, [approvalId]);
        const row = existing.rows[0];
        if (!row) return { ok: false as const, code: "APPROVAL_NOT_FOUND" as const };
        if (row.requester_user_id === approver.userId) return { ok: false as const, code: "APPROVER_FORBIDDEN" as const };
        if (row.status === "consumed") return { ok: false as const, code: "APPROVAL_ALREADY_CONSUMED" as const };
        if (row.status === "denied") return { ok: false as const, code: "APPROVAL_DENIED" as const };
        if (row.status === "expired" || (epoch(row.expires_at) ?? 0) <= Date.now()) {
          return { ok: false as const, code: "APPROVAL_EXPIRED" as const };
        }
        if (row.status !== "pending") return { ok: false as const, code: "APPROVAL_NOT_PENDING" as const };
        return { ok: false as const, code: "APPROVAL_NOT_FOUND" as const };
      });
    },

    async consume(approvalId, binding): Promise<ConsumeResult> {
      return transaction(binding.requesterUserId, binding.requesterPermissionLevel, async (client) => {
        const updated = await client.query(CONSUME_SQL, [
          approvalId,
          binding.toolName,
          binding.inputHash,
          binding.requesterUserId,
          binding.requesterPermissionLevel,
        ]);
        if ((updated.rowCount ?? updated.rows.length) > 0) return { ok: true as const };
        const existing = await client.query<ApprovalRow>(READ_SQL, [approvalId]);
        const row = existing.rows[0];
        if (!row || row.requester_user_id !== binding.requesterUserId) {
          return { ok: false as const, code: "APPROVAL_NOT_FOUND" as const };
        }
        if (row.status === "consumed") return { ok: false as const, code: "APPROVAL_ALREADY_CONSUMED" as const };
        if (row.status === "expired" || (epoch(row.expires_at) ?? 0) <= Date.now()) {
          return { ok: false as const, code: "APPROVAL_EXPIRED" as const };
        }
        if (
          row.tool_name !== binding.toolName ||
          row.input_hash !== binding.inputHash ||
          row.requester_permission_level !== binding.requesterPermissionLevel
        ) {
          return { ok: false as const, code: "APPROVAL_MISMATCH" as const };
        }
        if (row.status === "denied") return { ok: false as const, code: "APPROVAL_DENIED" as const };
        if (row.status === "pending") {
          return { ok: false as const, code: "APPROVAL_REQUIRED" as const, approvalId: row.approval_id };
        }
        return { ok: false as const, code: "APPROVAL_NOT_FOUND" as const };
      });
    },
  };
}

export const approvalInsertSql = INSERT_SQL;
export const approvalConsumeSql = CONSUME_SQL;
