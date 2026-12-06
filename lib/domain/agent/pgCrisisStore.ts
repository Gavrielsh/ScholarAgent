// Postgres CrisisStore. Open, acknowledge, resolve, and the fallback sweep all
// run as scholaragent_app. The sweep actor is an L0 GUC, not a person. A notice
// carries the opaque users.id and the permission level, never a phone or message text.

import type { QueryResultRow } from "pg";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { withUserTransaction } from "@/lib/core/db";
import {
  ACK_TIMEOUT_MS,
  type CrisisActionResult,
  type CrisisFallbackMark,
  type CrisisNotice,
  type CrisisOpenResult,
  type CrisisStatus,
  type CrisisStore,
} from "@/lib/domain/agent/crisisEscalation";
import type { ApprovalQueryClient, ApprovalTransaction } from "@/lib/domain/agent/pgApprovalStore";

/** Level-0 operational identity for the overdue sweep. Not a users row and not a phone. */
export const CRISIS_SWEEP_ACTOR_ID = "00000000-0000-4000-8000-000000000001";

const OPEN_SQL = `
INSERT INTO crisis_escalations (
  requester_user_id, requester_permission_level, request_id, reason, status, ack_deadline_at
) VALUES (
  $1::uuid, $2, $3, 'distress', 'open', now() + make_interval(secs => $4)
)
ON CONFLICT DO NOTHING
RETURNING escalation_id, status
`;

const FIND_SQL = `
SELECT escalation_id, status, requester_user_id
  FROM crisis_escalations
 WHERE request_id = $1
    OR (requester_user_id = $2::uuid AND status <> 'resolved')
 ORDER BY opened_at ASC
 LIMIT 1
`;

const ACK_SQL = `
UPDATE crisis_escalations
   SET status = 'acknowledged',
       acknowledged_at = now(),
       responder_permission_level = $2
 WHERE escalation_id = $1::uuid
   AND status = 'open'
   AND requester_user_id <> $3::uuid
RETURNING escalation_id
`;

const RESOLVE_SQL = `
UPDATE crisis_escalations
   SET status = 'resolved',
       resolved_at = now(),
       responder_permission_level = $2
 WHERE escalation_id = $1::uuid
   AND status IN ('acknowledged', 'escalated_fallback')
   AND requester_user_id <> $3::uuid
RETURNING escalation_id
`;

const READ_SQL = `
SELECT escalation_id, status, requester_user_id, requester_permission_level, fallback_notified_at
  FROM crisis_escalations
 WHERE escalation_id = $1::uuid
`;

const OVERDUE_SQL = `
SELECT escalation_id, requester_user_id, requester_permission_level
  FROM crisis_escalations
 WHERE (status = 'open' AND ack_deadline_at <= now())
    OR (status = 'escalated_fallback' AND fallback_notified_at IS NULL)
`;

const FALLBACK_SQL = `
UPDATE crisis_escalations
   SET status = 'escalated_fallback',
       fallback_at = now()
 WHERE escalation_id = $1::uuid
   AND status = 'open'
   AND ack_deadline_at <= now()
RETURNING escalation_id, requester_user_id, requester_permission_level
`;

const NOTIFIED_SQL = `
UPDATE crisis_escalations
   SET fallback_notified_at = now()
 WHERE escalation_id = $1::uuid
   AND status = 'escalated_fallback'
   AND fallback_notified_at IS NULL
`;

interface IdRow extends QueryResultRow {
  escalation_id: string;
  status?: string;
  requester_user_id?: string;
  requester_permission_level?: number;
  fallback_notified_at?: Date | string | null;
}

function isLevel(value: unknown): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function toNotice(row: IdRow): CrisisNotice | undefined {
  if (typeof row.requester_user_id !== "string" || row.requester_user_id.length === 0) return undefined;
  if (!isLevel(row.requester_permission_level)) return undefined;
  return {
    escalationId: row.escalation_id,
    requesterUserId: row.requester_user_id,
    requesterPermissionLevel: row.requester_permission_level,
  };
}

export function createPgCrisisStore(options?: { transaction?: ApprovalTransaction }): CrisisStore {
  const transaction = options?.transaction ?? (withUserTransaction as ApprovalTransaction);
  const timeoutSeconds = Math.floor(ACK_TIMEOUT_MS / 1000);

  async function read(
    client: ApprovalQueryClient,
    escalationId: string
  ): Promise<IdRow | undefined> {
    const existing = await client.query<IdRow>(READ_SQL, [escalationId]);
    return existing.rows[0];
  }

  return {
    now: () => Date.now(),

    async open(binding): Promise<CrisisOpenResult> {
      return transaction(binding.requesterUserId, binding.requesterPermissionLevel, async (client) => {
        const inserted = await client.query<IdRow>(OPEN_SQL, [
          binding.requesterUserId,
          binding.requesterPermissionLevel,
          binding.requestId,
          timeoutSeconds,
        ]);
        const created = inserted.rows[0];
        if (created) {
          return { escalationId: created.escalation_id, deduped: false, status: "open" as const };
        }
        const found = await client.query<IdRow>(FIND_SQL, [binding.requestId, binding.requesterUserId]);
        const row = found.rows[0];
        if (!row?.status) throw new Error("crisis insert rejected");
        return {
          escalationId: row.escalation_id,
          deduped: true,
          status: row.status as CrisisStatus,
        };
      });
    },

    async acknowledge(escalationId, responder): Promise<CrisisActionResult> {
      return transaction(responder.userId, responder.permissionLevel, async (client) => {
        const updated = await client.query(ACK_SQL, [escalationId, responder.permissionLevel, responder.userId]);
        if ((updated.rowCount ?? updated.rows.length) > 0) return { ok: true as const, status: "acknowledged" as const };
        return classify(await read(client, escalationId), responder.userId, "open");
      });
    },

    async resolve(escalationId, responder): Promise<CrisisActionResult> {
      return transaction(responder.userId, responder.permissionLevel, async (client) => {
        const updated = await client.query(RESOLVE_SQL, [escalationId, responder.permissionLevel, responder.userId]);
        if ((updated.rowCount ?? updated.rows.length) > 0) return { ok: true as const, status: "resolved" as const };
        return classify(await read(client, escalationId), responder.userId, "resolve");
      });
    },

    async overdue(): Promise<readonly CrisisNotice[]> {
      const listed = await transaction(CRISIS_SWEEP_ACTOR_ID, 0, (client) => client.query<IdRow>(OVERDUE_SQL));
      return listed.rows.flatMap((row) => {
        const notice = toNotice(row);
        return notice ? [notice] : [];
      });
    },

    async markFallback(escalationId): Promise<CrisisFallbackMark> {
      return transaction(CRISIS_SWEEP_ACTOR_ID, 0, async (client) => {
        const updated = await client.query<IdRow>(FALLBACK_SQL, [escalationId]);
        const created = updated.rows[0] ? toNotice(updated.rows[0]) : undefined;
        if (created) return { notify: true, notice: created };
        const existing = await read(client, escalationId);
        const notice = existing ? toNotice(existing) : undefined;
        if (!existing || !notice || existing.status !== "escalated_fallback" || existing.fallback_notified_at != null) {
          return { notify: false };
        }
        return { notify: true, notice };
      });
    },

    async markNotified(escalationId): Promise<void> {
      await transaction(CRISIS_SWEEP_ACTOR_ID, 0, (client) => client.query(NOTIFIED_SQL, [escalationId]));
    },
  };
}

function classify(row: IdRow | undefined, responderUserId: string, kind: "open" | "resolve"): CrisisActionResult {
  if (!row) return { ok: false, code: "ESCALATION_NOT_FOUND" };
  if (row.requester_user_id === responderUserId) return { ok: false, code: "RESPONDER_FORBIDDEN" };
  if (kind === "resolve") {
    if (row.status === "resolved") return { ok: false, code: "ALREADY_RESOLVED" };
    return { ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" };
  }
  if (row.status === "acknowledged") return { ok: false, code: "ALREADY_ACKNOWLEDGED" };
  if (row.status === "resolved") return { ok: false, code: "ALREADY_RESOLVED" };
  if (row.status !== "open") return { ok: false, code: "CRISIS_NOT_OPEN" };
  return { ok: false, code: "ESCALATION_NOT_FOUND" };
}

export const crisisOpenSql = OPEN_SQL;
export const crisisFallbackSql = FALLBACK_SQL;
