// Live tool registry. Built on first use so importing the chat agent does not
// open Redis or the WhatsApp client. Corpus retrieval stays on
// retrieveSimilarDocuments; runBaselineRagCore is not involved.

import { createHash } from "node:crypto";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { withRlsTransaction, withUserTransaction } from "@/lib/core/db";
import { decideApproval } from "@/lib/domain/agent/approvalGate";
import { escalateOverdueCrises } from "@/lib/domain/agent/crisisEscalation";
import { createPgApprovalStore } from "@/lib/domain/agent/pgApprovalStore";
import { createPgCrisisStore } from "@/lib/domain/agent/pgCrisisStore";
import {
  buildProductionRegistry,
  type CrisisAlert,
  type ProductionPorts,
} from "@/lib/domain/agent/productionRegistry";
import { buildOperationalSnapshot, type OperationalSnapshot } from "@/lib/domain/agent/operationalDashboard";
import { MemoryAgentTelemetry } from "@/lib/domain/agent/telemetry";
import type { ToolRegistry } from "@/lib/domain/agent/toolRegistry";
import type { ReportTurn } from "@/lib/domain/agent/organizationalReports";
import {
  deleteAdminManagedUser,
  getAllManagedUsers,
  insertAdminManagedUser,
  listResponderPhones,
  lookupPhoneByUserId,
  redactPhone,
} from "@/lib/security/auth";
import { logError } from "@/lib/core/logger";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const telemetry = new MemoryAgentTelemetry();
let registry: ToolRegistry | undefined;

export function operationalRequestId(messageId: string | null | undefined): string {
  if (messageId && REQUEST_ID_PATTERN.test(messageId)) return messageId;
  return createHash("sha256")
    .update(messageId ?? "operational")
    .digest("hex")
    .slice(0, 32);
}

export function getOperationalTelemetry(): MemoryAgentTelemetry {
  return telemetry;
}

export function getOperationalSnapshot(now = Date.now()): OperationalSnapshot {
  return buildOperationalSnapshot(telemetry, now);
}

export function getLiveToolRegistry(): ToolRegistry {
  if (!registry) {
    registry = buildProductionRegistry({
      ports: livePorts,
      approvals: createPgApprovalStore(),
      crisis: createPgCrisisStore(),
      telemetry,
    });
  }
  return registry;
}

export async function recordDistressHandoff(input: {
  userId: string;
  permissionLevel: AccessLevel;
  messageId: string | null;
}): Promise<void> {
  try {
    await getLiveToolRegistry().invoke(
      "escalate_crisis",
      { reason: "distress" },
      {
        userId: input.userId,
        permissionLevel: input.permissionLevel,
        requestId: operationalRequestId(input.messageId),
      }
    );
  } catch {
    // The Hebrew handoff is still sent. A store failure must not hide it.
  }
}

export async function sweepCrisisFallbacks(): Promise<void> {
  await escalateOverdueCrises(
    createPgCrisisStore(),
    Date.now(),
    {
      notifyFallback(notice) {
        return livePorts.alertCrisis({
          kind: "fallback",
          escalationId: notice.escalationId,
          requesterUserId: notice.requesterUserId,
          requesterPermissionLevel: notice.requesterPermissionLevel,
        });
      },
    },
    telemetry
  );
}

export async function decideLiveApproval(
  approvalId: string,
  decision: "approved" | "denied",
  approver: { userId: string; permissionLevel: AccessLevel }
) {
  return decideApproval(createPgApprovalStore(), approvalId, decision, approver, telemetry);
}

const livePorts: ProductionPorts = {
  async retrieve(query, permissionLevel) {
    const { retrieveSimilarDocuments } = await import("@/lib/domain/ingestion/retrieval");
    const documents = await retrieveSimilarDocuments(query, permissionLevel);
    return documents.length;
  },

  async loadTurns(query, permissionLevel) {
    const result = await withRlsTransaction(permissionLevel, (client) =>
      client.query<{ user_id: string; permission_level: number; occurred_ms: string | number }>(
        `SELECT u.id::text AS user_id,
                u.permission_level,
                (EXTRACT(EPOCH FROM ch.occurred_at) * 1000)::bigint AS occurred_ms
           FROM chat_history ch
           INNER JOIN users u ON u.phone_number = ch.sender_id
          WHERE ch.occurred_at >= to_timestamp($1 / 1000.0)
            AND ch.occurred_at < to_timestamp($2 / 1000.0)`,
        [query.windowStart, query.windowEnd]
      )
    );
    const turns: ReportTurn[] = [];
    for (const row of result.rows) {
      const occurredAt = typeof row.occurred_ms === "number" ? row.occurred_ms : Number(row.occurred_ms);
      if (!Number.isFinite(occurredAt)) continue;
      turns.push({ userId: row.user_id, permissionLevel: row.permission_level, occurredAt });
    }
    return turns;
  },

  async historyCount(displayName, permissionLevel) {
    const { fetchTodayChatHistoryForPhone, findUsersByDisplayName } = await import(
      "@/lib/domain/chat/session/adminHistory"
    );
    const matches = await findUsersByDisplayName(displayName, permissionLevel);
    const first = matches[0];
    if (!first) return 0;
    const rows = await fetchTodayChatHistoryForPhone(first.phoneNumber, permissionLevel);
    return rows.length;
  },

  async listUsers() {
    const users = await getAllManagedUsers();
    return users.map((user) => ({
      phone: user.phone_number,
      displayName: user.display_name,
      permissionLevel: user.permission_level,
    }));
  },

  addUser(phone, displayName, targetLevel) {
    return insertAdminManagedUser(phone, displayName, targetLevel);
  },

  deleteUser(phone, requesterLevel) {
    return deleteAdminManagedUser(phone, requesterLevel);
  },

  async acceptUpload(uploadJobId, classificationLevel, ctx) {
    const found = await withUserTransaction(ctx.userId, ctx.permissionLevel, (client) =>
      client.query<{ classification_level: number; status: string }>(
        `SELECT classification_level, status
           FROM upload_jobs
          WHERE id = $1::uuid`,
        [uploadJobId]
      )
    );
    const row = found.rows[0];
    if (!row || row.classification_level !== classificationLevel) {
      throw new Error("ingest rejected");
    }
    if (row.status !== "queued" && row.status !== "processing") {
      throw new Error("ingest rejected");
    }
    const { enqueueHttpUploadJob } = await import("@/lib/domain/ingestion/worker");
    await enqueueHttpUploadJob(uploadJobId);
  },

  async alertCrisis(alert: CrisisAlert) {
    const responders = await listResponderPhones();
    const body = await crisisAlertBody(alert);
    let delivered = 0;
    const { sendWhatsAppTextMessage } = await import("@/lib/domain/whatsapp/client");
    for (const to of responders) {
      try {
        await sendWhatsAppTextMessage({ to, body });
        delivered += 1;
      } catch {
        logError("crisis_alert_send_failed", new Error("crisis notify failed"), {
          phone: redactPhone(to),
        });
      }
    }
    if (responders.length > 0 && delivered === 0) {
      throw new Error("crisis notify failed");
    }
  },
};

async function crisisAlertBody(alert: CrisisAlert): Promise<string> {
  if (alert.kind === "fallback") {
    return "פניית מצוקה לא אושרה בתוך חמש דקות.";
  }
  try {
    const phone = await lookupPhoneByUserId(alert.requesterUserId);
    if (!phone) return "פניית מצוקה חדשה ממתינה למענה אנושי.";
    return `פניית מצוקה חדשה ממתינה למענה אנושי. הפונה: ${phone}`;
  } catch {
    return "פניית מצוקה חדשה ממתינה למענה אנושי.";
  }
}
