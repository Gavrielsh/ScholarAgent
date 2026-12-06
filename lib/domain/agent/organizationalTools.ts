// The six organizational tools. The exported executors stay side-effect free so
// unit tests and `scripts/evaluate_runner.ts` do not touch Postgres or WhatsApp.
// `createOrganizationalRegistry({ executors })` is how the live orchestrator
// replaces a stub. `requiresApproval` stays false: add, delete, and an L0
// ingest are gated per action by `actionNeedsApproval`, which `approvalScope`
// advertises to `listToolsForRole`.

import { z } from "zod";

import type { ApprovalStore } from "@/lib/domain/agent/approvalGate";
import { CRISIS_FAULTS, type CrisisStore } from "@/lib/domain/agent/crisisEscalation";
import { windowPairIsValid, type ReportDataProvider } from "@/lib/domain/agent/organizationalReports";
import type { AgentTelemetry } from "@/lib/domain/agent/telemetry";
import {
  createToolRegistry,
  permissionLevelSchema,
  rolesForMaxPermission,
  type ToolContext,
  type ToolName,
  type ToolRegistration,
  type ToolRegistry,
} from "@/lib/domain/agent/toolRegistry";
import type { AccessLevel } from "@/lib/core/db/accessLevel";

export const SEARCH_QUERY_MAX = 500;
export const DISPLAY_NAME_MAX = 80;
export const UPLOAD_JOB_ID_MAX = 64;

const idToken = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const phoneDigits = z.string().regex(/^\d{8,15}$/);
const managedLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

export const searchKnowledgeInput = z.strictObject({
  query: z.string().min(1).max(SEARCH_QUERY_MAX),
});
export const searchKnowledgeOutput = z.strictObject({
  matchCount: z.number().int().nonnegative(),
});

const reportWindowShape = {
  windowStart: z.number().int().safe().optional(),
  windowEnd: z.number().int().safe().optional(),
};

function rejectBadWindow(
  value: { windowStart?: number; windowEnd?: number },
  ctx: z.RefinementCtx<{ windowStart?: number; windowEnd?: number }>
): void {
  if (windowPairIsValid(value.windowStart, value.windowEnd)) return;
  ctx.addIssue({ code: "custom", path: ["windowStart"], message: "invalid window" });
}

export const staffSummaryInput = z
  .strictObject({
    date: z.literal("today"),
    ...reportWindowShape,
  })
  .superRefine(rejectBadWindow);

export const staffSummaryWorkflowInput = z
  .strictObject({
    report: z.literal("staff_summary"),
    date: z.literal("today"),
    ...reportWindowShape,
  })
  .superRefine(rejectBadWindow);

const staffSummaryStubOutput = z.strictObject({
  scope: z.enum(["all", "staff"]),
  turnCount: z.number().int().nonnegative(),
});

const staffSummaryReportOutput = z
  .strictObject({
    scope: z.enum(["organization", "staff"]),
    allowedLevels: z.array(permissionLevelSchema),
    turnCount: z.number().int().nonnegative(),
    activeUsersCount: z.number().int().nonnegative(),
    byPermissionLevel: z.record(z.string(), z.number().int().nonnegative()),
    windowStart: z.number().int().safe(),
    windowEnd: z.number().int().safe(),
    generatedAt: z.number().int().safe(),
  })
  .superRefine((value, ctx) => {
    const expected = value.scope === "organization" ? ["0", "1", "2", "3"] : ["2", "3"];
    const levels = value.allowedLevels.map(String);
    const keys = Object.keys(value.byPermissionLevel);
    const sameLevels = levels.length === expected.length && expected.every((level, index) => level === levels[index]);
    const sameKeys = keys.length === expected.length && expected.every((level) => keys.includes(level));
    if (sameLevels && sameKeys) return;
    ctx.addIssue({ code: "custom", path: ["byPermissionLevel"], message: "invalid levels" });
  });

export const staffSummaryOutput = z.union([staffSummaryStubOutput, staffSummaryReportOutput]);

export const userHistoryInput = z.strictObject({
  displayName: z.string().min(1).max(DISPLAY_NAME_MAX),
});
export const userHistoryOutput = z.strictObject({
  matchCount: z.number().int().nonnegative(),
});

export const ingestDocumentInput = z.strictObject({
  uploadJobId: idToken(UPLOAD_JOB_ID_MAX),
  classificationLevel: permissionLevelSchema,
});
export const ingestDocumentOutput = z.strictObject({
  accepted: z.literal(true),
});

export const manageUserInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({
    action: z.literal("add"),
    displayName: z.string().trim().min(1).max(DISPLAY_NAME_MAX),
    phone: phoneDigits,
    targetLevel: managedLevelSchema,
  }),
  z.strictObject({
    action: z.literal("delete"),
    phone: phoneDigits,
  }),
]);
export const manageUserOutput = z.strictObject({
  outcome: z.enum(["accepted", "denied", "not_found"]),
  directory: z
    .array(
      z.strictObject({
        phone: phoneDigits,
        displayName: z.string().max(DISPLAY_NAME_MAX),
        permissionLevel: permissionLevelSchema,
      })
    )
    .max(200)
    .optional(),
});

export const escalateCrisisInput = z.strictObject({
  reason: z.literal("distress"),
});
export const escalateCrisisOutput = z.strictObject({
  handedOff: z.literal(true),
  fault: z.enum(CRISIS_FAULTS).optional(),
  escalationId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/).optional(),
  deduped: z.literal(true).optional(),
});

function define<TInput, TOutput>(
  tool: Omit<ToolRegistration<TInput, TOutput>, "allowedRoles"> & { maxPermissionLevel: AccessLevel }
): ToolRegistration<TInput, TOutput> {
  return Object.freeze({
    ...tool,
    allowedRoles: Object.freeze(rolesForMaxPermission(tool.maxPermissionLevel)),
  });
}

export const searchKnowledgeTool = define({
  name: "search_knowledge",
  description: "Search the knowledge corpus visible to the caller.",
  sideEffect: "read",
  maxPermissionLevel: 3,
  requiresApproval: false,
  inputSchema: searchKnowledgeInput,
  outputSchema: searchKnowledgeOutput,
  execute: async () => ({ matchCount: 0 }),
});

export const staffSummaryTool = define({
  name: "get_staff_summary",
  description: "Summarize today's staff chat activity in scope for the caller.",
  sideEffect: "read",
  maxPermissionLevel: 1,
  requiresApproval: false,
  inputSchema: staffSummaryInput,
  outputSchema: staffSummaryOutput,
  execute: async () => ({ scope: "staff" as const, turnCount: 0 }),
});

export const userHistoryTool = define({
  name: "get_user_history",
  description: "Look up one user's chat history for today.",
  sideEffect: "read",
  maxPermissionLevel: 0,
  requiresApproval: false,
  inputSchema: userHistoryInput,
  outputSchema: userHistoryOutput,
  execute: async () => ({ matchCount: 0 }),
});

export const ingestDocumentTool = define({
  name: "ingest_document",
  description: "Accept a document upload job for ingestion.",
  sideEffect: "write",
  maxPermissionLevel: 1,
  requiresApproval: false,
  approvalScope: "action",
  inputSchema: ingestDocumentInput,
  outputSchema: ingestDocumentOutput,
  execute: async () => ({ accepted: true as const }),
});

export const manageUserTool = define({
  name: "manage_user",
  description: "List, add, or delete a managed user account.",
  sideEffect: "write",
  maxPermissionLevel: 1,
  requiresApproval: false,
  approvalScope: "action",
  inputSchema: manageUserInput,
  outputSchema: manageUserOutput,
  execute: async () => ({ outcome: "accepted" as const }),
});

export const escalateCrisisTool = define({
  name: "escalate_crisis",
  description: "Record a crisis handoff. Approval must never block this tool.",
  sideEffect: "escalate",
  maxPermissionLevel: 3,
  requiresApproval: false,
  inputSchema: escalateCrisisInput,
  outputSchema: escalateCrisisOutput,
  execute: async () => ({ handedOff: true as const }),
});

export const ORGANIZATIONAL_TOOLS = Object.freeze([
  searchKnowledgeTool,
  staffSummaryTool,
  userHistoryTool,
  ingestDocumentTool,
  manageUserTool,
  escalateCrisisTool,
]);

export function createOrganizationalRegistry(options?: {
  approvals?: ApprovalStore;
  crisis?: CrisisStore;
  reports?: ReportDataProvider;
  reportNow?: () => number;
  telemetry?: AgentTelemetry;
  onCrisisOpen?: (event: {
    escalationId: string;
    requesterUserId: string;
    requesterPermissionLevel: 0 | 1 | 2 | 3;
  }) => void | Promise<void>;
  executors?: Partial<Record<ToolName, (input: unknown, ctx: ToolContext) => Promise<unknown>>>;
}): ToolRegistry {
  const registry = createToolRegistry({
    approvals: options?.approvals,
    crisis: options?.crisis,
    reports: options?.reports,
    reportNow: options?.reportNow,
    telemetry: options?.telemetry,
    onCrisisOpen: options?.onCrisisOpen,
  });
  const executors = options?.executors;
  // Registered one by one so each tool keeps its own input and output types.
  registry.register(bindExecutor(searchKnowledgeTool, executors?.search_knowledge));
  registry.register(bindExecutor(staffSummaryTool, executors?.get_staff_summary));
  registry.register(bindExecutor(userHistoryTool, executors?.get_user_history));
  registry.register(bindExecutor(ingestDocumentTool, executors?.ingest_document));
  registry.register(bindExecutor(manageUserTool, executors?.manage_user));
  registry.register(bindExecutor(escalateCrisisTool, executors?.escalate_crisis));
  return registry;
}

function bindExecutor<TInput, TOutput>(
  tool: ToolRegistration<TInput, TOutput>,
  execute?: (input: unknown, ctx: ToolContext) => Promise<unknown>
): ToolRegistration<TInput, TOutput> {
  if (!execute) return tool;
  return {
    ...tool,
    execute: (input, ctx) => execute(input, ctx) as Promise<TOutput>,
  };
}
