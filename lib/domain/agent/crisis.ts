// Distress escalation: crisis receipts, acknowledgement and resolution, the
// fallback SLA sweep, and the CrisisStore contract with memory and Postgres stores.

import { randomUUID } from "node:crypto";
import type { QueryResultRow } from "pg";

import { withUserTransaction } from "@/lib/core/db";
import type { AccessLevel } from "@/lib/core/db/accessLevel";
import type { ApprovalQueryClient, ApprovalTransaction } from "@/lib/domain/agent/approvals";
import { isAccessLevel, isRecord, isThenable } from "@/lib/domain/agent/guards";
import { type AgentTelemetry, safeRecord } from "@/lib/domain/agent/observability";

// ---------------------------------------------------------------------------
// Crisis escalation: receipts, SLA, fallback sweep, in-memory store
// ---------------------------------------------------------------------------

// Crisis receipt tracking. The live WhatsApp handoff records a row through
// `recordDistressHandoff` in `tools.ts`, and the chat worker sweeps overdue
// rows through `sweepCrisisFallbacks`. A valid escalate_crisis call still
// returns handedOff when the store or the notifier throws. Records keep an
// opaque user id and never keep message text.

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

// ---------------------------------------------------------------------------
// Postgres crisis store
// ---------------------------------------------------------------------------

// Postgres CrisisStore. Open, acknowledge, resolve, and the fallback sweep all
// run as scholaragent_app. The sweep actor is an L0 GUC, not a person. A notice
// carries the opaque users.id and the permission level, never a phone or message text.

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

function toNotice(row: IdRow): CrisisNotice | undefined {
  if (typeof row.requester_user_id !== "string" || row.requester_user_id.length === 0) return undefined;
  if (!isAccessLevel(row.requester_permission_level)) return undefined;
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
