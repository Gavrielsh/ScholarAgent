// Postgres ApprovalStore. The transaction is withUserTransaction: GUC first,
// then SET LOCAL ROLE scholaragent_app. Rows store a hash and users.id.
// consume flips approved → consumed in one UPDATE so two workers cannot both run.

import type { QueryResultRow } from "pg";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { withUserTransaction } from "@/lib/core/db";
import {
  APPROVAL_TTL_MS,
  type ApprovalBinding,
  type ApprovalRecord,
  type ApprovalStatus,
  type ApprovalStore,
  type ConsumeResult,
  type DecideResult,
} from "@/lib/domain/agent/approvalGate";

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

function isLevel(value: number): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function toRecord(row: ApprovalRow): ApprovalRecord {
  const createdAt = epoch(row.created_at) ?? 0;
  const expiresAt = epoch(row.expires_at) ?? createdAt;
  const decidedAt = epoch(row.decided_at);
  const consumedAt = epoch(row.consumed_at);
  const status = isStatus(row.status) ? row.status : "pending";
  const level = isLevel(row.requester_permission_level) ? row.requester_permission_level : 3;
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
