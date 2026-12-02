// Closed workflow names and the result a router returns to its caller.
// Results carry tool codes and closed policy fields only. They never carry
// the query, a phone, a display name, or an Error.message.

import type { PolicyReasonCode } from "@/lib/domain/agent/policyEngine";
import type { FieldIssue, ToolErrorCode, ToolName, ToolResult } from "@/lib/domain/agent/toolRegistry";

export const WORKFLOW_NAMES = [
  "knowledge_assistant",
  "organizational_intelligence",
  "knowledge_management",
  "safety_crisis",
  "administrative_assistant",
] as const;

export type WorkflowName = (typeof WORKFLOW_NAMES)[number];

export const MAX_WORKFLOW_STEPS = 1;

export type WorkflowFailureCode =
  | ToolErrorCode
  | "UNKNOWN_WORKFLOW"
  | "TOOL_NOT_IN_WORKFLOW"
  | "WORKFLOW_STEP_LIMIT"
  | "INVALID_WORKFLOW_INPUT"
  | "WORKFLOW_FAILED";

export type WorkflowResult =
  | { ok: true; workflow: WorkflowName; tool: ToolName; data: unknown }
  | {
      ok: false;
      workflow: WorkflowName | null;
      tool: ToolName | null;
      code: WorkflowFailureCode;
      issues?: readonly FieldIssue[];
      policyId?: string;
      reasonCode?: PolicyReasonCode;
      approvalId?: string;
    };

const ALLOW_LISTS = new Map<WorkflowName, readonly ToolName[]>([
  ["knowledge_assistant", Object.freeze(["search_knowledge"])],
  ["organizational_intelligence", Object.freeze(["get_staff_summary", "get_user_history"])],
  ["knowledge_management", Object.freeze(["ingest_document"])],
  ["safety_crisis", Object.freeze(["escalate_crisis"])],
  ["administrative_assistant", Object.freeze(["manage_user"])],
]);

const WORKFLOW_NAME_SET: ReadonlySet<string> = new Set(WORKFLOW_NAMES);

export function isWorkflowName(value: string): value is WorkflowName {
  return WORKFLOW_NAME_SET.has(value);
}

export function allowListFor(name: WorkflowName): readonly ToolName[] {
  return ALLOW_LISTS.get(name) ?? Object.freeze([]);
}

export function liftToolResult(workflow: WorkflowName, tool: ToolName, result: ToolResult): WorkflowResult {
  if (result.ok) return { ok: true, workflow, tool, data: result.data };
  return {
    ok: false,
    workflow,
    tool,
    code: result.code,
    ...(result.issues ? { issues: result.issues } : {}),
    ...(result.policyId !== undefined ? { policyId: result.policyId } : {}),
    ...(result.reasonCode !== undefined ? { reasonCode: result.reasonCode } : {}),
    ...(result.approvalId !== undefined ? { approvalId: result.approvalId } : {}),
  };
}
