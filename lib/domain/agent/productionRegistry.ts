// Production executors for the six organizational tools. Ports are injected so
// unit tests never open Postgres, Redis, or WhatsApp. The live process passes
// the real functions from `liveOperations.ts`.
//
// search_knowledge counts RLS-scoped hits. It does not call the bypass retrieval
// path, and it does not replace `runBaselineRagCore`.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import type { ReportDataProvider, ReportQuery, ReportTurn } from "@/lib/domain/agent/organizationalReports";
import { createOrganizationalRegistry } from "@/lib/domain/agent/organizationalTools";
import type { AgentTelemetry } from "@/lib/domain/agent/telemetry";
import type { ApprovalStore } from "@/lib/domain/agent/approvalGate";
import type { CrisisStore } from "@/lib/domain/agent/crisisEscalation";
import type { ToolContext, ToolRegistry } from "@/lib/domain/agent/toolRegistry";

export interface CrisisAlert {
  escalationId: string;
  requesterUserId: string;
  requesterPermissionLevel: AccessLevel;
  kind: "open" | "fallback";
}

export interface ProductionPorts {
  retrieve(query: string, permissionLevel: AccessLevel): Promise<number>;
  loadTurns(query: ReportQuery, permissionLevel: AccessLevel): Promise<readonly ReportTurn[]>;
  historyCount(displayName: string, permissionLevel: AccessLevel): Promise<number>;
  listUsers(): Promise<readonly { phone: string; displayName: string; permissionLevel: AccessLevel }[]>;
  addUser(phone: string, displayName: string, targetLevel: number): Promise<boolean>;
  deleteUser(phone: string, requesterLevel: AccessLevel): Promise<"deleted" | "not_found" | "forbidden">;
  acceptUpload(uploadJobId: string, classificationLevel: AccessLevel, ctx: ToolContext): Promise<void>;
  alertCrisis(alert: CrisisAlert): Promise<void>;
}

export function buildProductionRegistry(options: {
  ports: ProductionPorts;
  approvals?: ApprovalStore;
  crisis?: CrisisStore;
  telemetry?: AgentTelemetry;
  reportNow?: () => number;
}): ToolRegistry {
  const { ports } = options;
  const reports: ReportDataProvider = {
    loadTurns(query) {
      const permissionLevel: AccessLevel = query.allowedLevels.includes(0) ? 0 : 1;
      return ports.loadTurns(query, permissionLevel);
    },
  };
  return createOrganizationalRegistry({
    approvals: options.approvals,
    crisis: options.crisis,
    reports,
    reportNow: options.reportNow,
    telemetry: options.telemetry,
    onCrisisOpen: (event) =>
      ports.alertCrisis({
        escalationId: event.escalationId,
        requesterUserId: event.requesterUserId,
        requesterPermissionLevel: event.requesterPermissionLevel,
        kind: "open",
      }),
    executors: {
      search_knowledge: async (input, ctx) => {
        const query = readString(input, "query");
        return { matchCount: await ports.retrieve(query, ctx.permissionLevel) };
      },
      get_user_history: async (input, ctx) => ({
        matchCount: await ports.historyCount(readString(input, "displayName"), ctx.permissionLevel),
      }),
      ingest_document: async (input, ctx) => {
        const uploadJobId = readString(input, "uploadJobId");
        const classificationLevel = readLevel(input, "classificationLevel");
        await ports.acceptUpload(uploadJobId, classificationLevel, ctx);
        return { accepted: true as const };
      },
      manage_user: async (input, ctx) => runManageUser(input, ctx, ports),
    },
  });
}

interface ManageResult {
  outcome: "accepted" | "denied" | "not_found";
  directory?: readonly { phone: string; displayName: string; permissionLevel: AccessLevel }[];
}

async function runManageUser(input: unknown, ctx: ToolContext, ports: ProductionPorts): Promise<ManageResult> {
  if (!isRecord(input)) return { outcome: "denied" };
  if (input.action === "list") {
    if (ctx.permissionLevel !== 0) return { outcome: "denied" };
    return { outcome: "accepted", directory: await ports.listUsers() };
  }
  if (input.action === "add") {
    const phone = readString(input, "phone");
    const displayName = readString(input, "displayName");
    const targetLevel = readLevel(input, "targetLevel");
    const inserted = await ports.addUser(phone, displayName, targetLevel);
    return { outcome: inserted ? "accepted" : "denied" };
  }
  if (input.action === "delete") {
    const outcome = await ports.deleteUser(readString(input, "phone"), ctx.permissionLevel);
    if (outcome === "deleted") return { outcome: "accepted" };
    if (outcome === "not_found") return { outcome: "not_found" };
    return { outcome: "denied" };
  }
  return { outcome: "denied" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown, key: string): string {
  if (!isRecord(value) || typeof value[key] !== "string") return "";
  return value[key];
}

function readLevel(value: unknown, key: string): AccessLevel {
  if (!isRecord(value)) return 3;
  const level = value[key];
  if (level === 0 || level === 1 || level === 2 || level === 3) return level;
  return 3;
}
