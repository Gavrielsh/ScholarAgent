// Distress escalation receipts: the CrisisStore contract, acknowledgement and
// resolution, and the memory and Postgres stores.
//
// A receipt is opened once per inbound message (`request_id`) for an L2 or L3
// requester. The manager alert itself is sent by `escalateDistress` in
// `tools.ts`, once, right after the user's emergency reply. There is no
// overdue sweep. Records keep an opaque users.id and never keep message text.

import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";

import { withUserTransaction } from "@/lib/core/db";
import type { AccessLevel } from "@/lib/core/db/accessLevel";
import type { ApprovalQueryClient, ApprovalTransaction } from "@/lib/domain/agent/approvals";
import { isThenable, readActor } from "@/lib/domain/agent/guards";
import { type AgentTelemetry, safeRecord } from "@/lib/domain/agent/observability";
import { isElevatedRole } from "@/lib/security/auth";

// ---------------------------------------------------------------------------
// Contract and responder actions
// ---------------------------------------------------------------------------

/** Faults an escalate_crisis call can report while still handing off. */
export const CRISIS_FAULTS = ["store_fault", "policy_fault"] as const;
export type CrisisFault = (typeof CRISIS_FAULTS)[number];

export type CrisisStatus = "open" | "acknowledged" | "resolved";

export interface CrisisRecord {
  escalationId: string;
  requesterUserId: string;
  requesterPermissionLevel: AccessLevel;
  requestId: string;
  reason: "distress";
  status: CrisisStatus;
  openedAt: number;
  acknowledgedAt?: number;
  resolvedAt?: number;
  responderPermissionLevel?: AccessLevel;
}

export interface CrisisOpenResult {
  escalationId: string;
  /** True only when this request_id already has a receipt (a retried message). */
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
}

type ResponderAction = "acknowledge" | "resolve";

/** Shared body of acknowledgeCrisis and resolveCrisis. Only L0 and L1 may act. */
async function runResponderAction(
  action: ResponderAction,
  store: CrisisStore,
  escalationId: string,
  responderCtx: unknown,
  telemetry?: AgentTelemetry
): Promise<CrisisActionResult> {
  const responder = readActor(responderCtx);
  if (!responder) return { ok: false, code: "INVALID_CONTEXT" };
  if (!isElevatedRole(responder.permissionLevel)) return { ok: false, code: "RESPONDER_FORBIDDEN" };
  try {
    const pending = action === "acknowledge" ? store.acknowledge(escalationId, responder) : store.resolve(escalationId, responder);
    const result = isThenable(pending) ? await pending : pending;
    if (result.ok) {
      safeRecord(telemetry, (recorder) =>
        recorder.recordCrisis({ outcome: result.status, permissionLevel: responder.permissionLevel })
      );
    }
    return result;
  } catch {
    safeRecord(telemetry, (recorder) =>
      recorder.recordCrisis({ outcome: "fault", permissionLevel: responder.permissionLevel, fault: "store_fault" })
    );
    return { ok: false, code: "CRISIS_ERROR" };
  }
}

export function acknowledgeCrisis(
  store: CrisisStore,
  escalationId: string,
  responderCtx: unknown,
  telemetry?: AgentTelemetry
): Promise<CrisisActionResult> {
  return runResponderAction("acknowledge", store, escalationId, responderCtx, telemetry);
}

export function resolveCrisis(
  store: CrisisStore,
  escalationId: string,
  responderCtx: unknown,
  telemetry?: AgentTelemetry
): Promise<CrisisActionResult> {
  return runResponderAction("resolve", store, escalationId, responderCtx, telemetry);
}

/** Maps a row that an UPDATE did not change to the reason it was refused. */
function classify(
  row: { status?: string; requesterUserId?: string } | undefined,
  responderUserId: string,
  action: ResponderAction
): CrisisActionResult {
  if (!row) return { ok: false, code: "ESCALATION_NOT_FOUND" };
  if (row.requesterUserId === responderUserId) return { ok: false, code: "RESPONDER_FORBIDDEN" };
  if (row.status === "resolved") return { ok: false, code: "ALREADY_RESOLVED" };
  if (action === "resolve") return { ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" };
  if (row.status === "acknowledged") return { ok: false, code: "ALREADY_ACKNOWLEDGED" };
  return { ok: false, code: "CRISIS_NOT_OPEN" };
}

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

export class MemoryCrisisStore implements CrisisStore {
  private readonly records = new Map<string, CrisisRecord>();
  private readonly clock: () => number;

  constructor(options?: { now?: () => number }) {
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
    const row: CrisisRecord = {
      escalationId: randomUUID(),
      requesterUserId: binding.requesterUserId,
      requesterPermissionLevel: binding.requesterPermissionLevel,
      requestId: binding.requestId,
      reason: "distress",
      status: "open",
      openedAt: this.now(),
    };
    this.records.set(row.escalationId, row);
    return { escalationId: row.escalationId, deduped: false, status: "open" };
  }

  acknowledge(escalationId: string, responder: { userId: string; permissionLevel: AccessLevel }): CrisisActionResult {
    return this.transition(escalationId, responder, "acknowledge");
  }

  resolve(escalationId: string, responder: { userId: string; permissionLevel: AccessLevel }): CrisisActionResult {
    return this.transition(escalationId, responder, "resolve");
  }

  private transition(
    escalationId: string,
    responder: { userId: string; permissionLevel: AccessLevel },
    action: ResponderAction
  ): CrisisActionResult {
    if (!isElevatedRole(responder.permissionLevel)) return { ok: false, code: "RESPONDER_FORBIDDEN" };
    const row = this.records.get(escalationId);
    const from: CrisisStatus = action === "acknowledge" ? "open" : "acknowledged";
    if (!row || row.requesterUserId === responder.userId || row.status !== from) {
      return classify(row, responder.userId, action);
    }
    const now = this.now();
    if (action === "acknowledge") {
      row.status = "acknowledged";
      row.acknowledgedAt = now;
    } else {
      row.status = "resolved";
      row.resolvedAt = now;
    }
    row.responderPermissionLevel = responder.permissionLevel;
    return { ok: true, status: row.status };
  }
}

// ---------------------------------------------------------------------------
// Postgres crisis store
// ---------------------------------------------------------------------------

// Every call runs in withUserTransaction (GUC first, then SET LOCAL ROLE
// scholaragent_app). Rows store users.id and the tier, never a phone or text.
// Migration 012 drops the one-open-row-per-requester index, so request_id is
// the only dedupe key.

const OPEN_SQL = `
INSERT INTO crisis_escalations (
  requester_user_id, requester_permission_level, request_id, reason, status
) VALUES (
  $1::uuid, $2, $3, 'distress', 'open'
)
ON CONFLICT (request_id) DO NOTHING
RETURNING escalation_id, status
`;

const FIND_SQL = `
SELECT escalation_id, status, requester_user_id
  FROM crisis_escalations
 WHERE request_id = $1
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
   AND status = 'acknowledged'
   AND requester_user_id <> $3::uuid
RETURNING escalation_id
`;

const READ_SQL = `
SELECT escalation_id, status, requester_user_id
  FROM crisis_escalations
 WHERE escalation_id = $1::uuid
`;

interface IdRow extends QueryResultRow {
  escalation_id: string;
  status?: string;
  requester_user_id?: string;
}

function asStatus(value: string | undefined): CrisisStatus {
  return value === "acknowledged" || value === "resolved" ? value : "open";
}

export function createPgCrisisStore(options?: { transaction?: ApprovalTransaction }): CrisisStore {
  const transaction = options?.transaction ?? (withUserTransaction as ApprovalTransaction);

  async function act(
    action: ResponderAction,
    escalationId: string,
    responder: { userId: string; permissionLevel: AccessLevel }
  ): Promise<CrisisActionResult> {
    return transaction(responder.userId, responder.permissionLevel, async (client: ApprovalQueryClient) => {
      const sql = action === "acknowledge" ? ACK_SQL : RESOLVE_SQL;
      const updated = await client.query(sql, [escalationId, responder.permissionLevel, responder.userId]);
      if ((updated.rowCount ?? updated.rows.length) > 0) {
        return { ok: true as const, status: action === "acknowledge" ? ("acknowledged" as const) : ("resolved" as const) };
      }
      const existing = (await client.query<IdRow>(READ_SQL, [escalationId])).rows[0];
      return classify(
        existing ? { status: existing.status, requesterUserId: existing.requester_user_id } : undefined,
        responder.userId,
        action
      );
    });
  }

  return {
    now: () => Date.now(),

    async open(binding): Promise<CrisisOpenResult> {
      return transaction(binding.requesterUserId, binding.requesterPermissionLevel, async (client) => {
        const inserted = await client.query<IdRow>(OPEN_SQL, [
          binding.requesterUserId,
          binding.requesterPermissionLevel,
          binding.requestId,
        ]);
        const created = inserted.rows[0];
        if (created) return { escalationId: created.escalation_id, deduped: false, status: "open" as const };
        const row = (await client.query<IdRow>(FIND_SQL, [binding.requestId])).rows[0];
        if (!row) throw new Error("crisis insert rejected");
        return { escalationId: row.escalation_id, deduped: true, status: asStatus(row.status) };
      });
    },

    acknowledge: (escalationId, responder) => act("acknowledge", escalationId, responder),
    resolve: (escalationId, responder) => act("resolve", escalationId, responder),
  };
}

export const crisisOpenSql = OPEN_SQL;
