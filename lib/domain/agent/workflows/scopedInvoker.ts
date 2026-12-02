// The only object a workflow receives. It can call registry.invoke for names
// in its own frozen allow-list, and at most MAX_WORKFLOW_STEPS times.
// Out-of-scope names never reach the registry.

import type { ToolName, ToolRegistry } from "@/lib/domain/agent/toolRegistry";
import { liftToolResult, MAX_WORKFLOW_STEPS, type WorkflowName, type WorkflowResult } from "@/lib/domain/agent/workflows/types";

export type ScopedInvokeResult =
  | { scoped: true; result: Awaited<ReturnType<ToolRegistry["invoke"]>> }
  | { scoped: false; code: "TOOL_NOT_IN_WORKFLOW" | "WORKFLOW_STEP_LIMIT" };

export interface ScopedToolInvoker {
  readonly allowedTools: readonly ToolName[];
  invoke(name: string, rawInput: unknown, ctx: unknown): Promise<ScopedInvokeResult>;
}

export function completeScopedCall(
  workflow: WorkflowName,
  tool: ToolName,
  called: ScopedInvokeResult
): WorkflowResult {
  if (!called.scoped) return { ok: false, workflow, tool, code: called.code };
  return liftToolResult(workflow, tool, called.result);
}

export function createScopedInvoker(
  registry: ToolRegistry,
  allowed: readonly ToolName[],
  approvalId?: string
): ScopedToolInvoker {
  const frozen = Object.freeze([...allowed]);
  const allowedSet = new Set<ToolName>(frozen);
  let steps = 0;

  return Object.freeze({
    allowedTools: frozen,
    async invoke(name: string, rawInput: unknown, ctx: unknown): Promise<ScopedInvokeResult> {
      steps += 1;
      if (steps > MAX_WORKFLOW_STEPS) return { scoped: false, code: "WORKFLOW_STEP_LIMIT" };
      if (typeof name !== "string" || !allowedSet.has(name as ToolName)) {
        return { scoped: false, code: "TOOL_NOT_IN_WORKFLOW" };
      }
      return { scoped: true, result: await registry.invoke(name, rawInput, ctx, approvalId) };
    },
  });
}
