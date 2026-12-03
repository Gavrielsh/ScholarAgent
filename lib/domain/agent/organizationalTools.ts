// The six organizational tools. Executors are stubs: they perform no I/O and
// are not called from the chat orchestrator, the webhook, the workers, or the
// evaluation runner. Later stages replace `execute` without changing `invoke`.

import { z } from "zod";

import type { ApprovalStore } from "@/lib/domain/agent/approvalGate";
import { CRISIS_FAULTS, type CrisisStore } from "@/lib/domain/agent/crisisEscalation";
import {
  createToolRegistry,
  permissionLevelSchema,
  rolesForMaxPermission,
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

export const staffSummaryInput = z.strictObject({
  date: z.literal("today"),
});
export const staffSummaryOutput = z.strictObject({
  scope: z.enum(["all", "staff"]),
  turnCount: z.number().int().nonnegative(),
});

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
}): ToolRegistry {
  const registry = createToolRegistry({ approvals: options?.approvals, crisis: options?.crisis });
  // Registered one by one so each tool keeps its own input and output types.
  registry.register(searchKnowledgeTool);
  registry.register(staffSummaryTool);
  registry.register(userHistoryTool);
  registry.register(ingestDocumentTool);
  registry.register(manageUserTool);
  registry.register(escalateCrisisTool);
  return registry;
}
