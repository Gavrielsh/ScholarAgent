import { completeScopedCall, type ScopedToolInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import type { WorkflowResult } from "@/lib/domain/agent/workflows/types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function runOrganizationalIntelligence(
  input: unknown,
  ctx: unknown,
  tools: ScopedToolInvoker
): Promise<WorkflowResult> {
  if (!isRecord(input)) {
    return { ok: false, workflow: "organizational_intelligence", tool: null, code: "INVALID_WORKFLOW_INPUT" };
  }

  if (input.report === "staff_summary") {
    const request: { date: "today"; windowStart?: number; windowEnd?: number } = { date: "today" };
    if (typeof input.windowStart === "number" && typeof input.windowEnd === "number") {
      request.windowStart = input.windowStart;
      request.windowEnd = input.windowEnd;
    }
    return completeScopedCall(
      "organizational_intelligence",
      "get_staff_summary",
      await tools.invoke("get_staff_summary", request, ctx)
    );
  }

  if (input.report === "user_history" && typeof input.displayName === "string") {
    return completeScopedCall(
      "organizational_intelligence",
      "get_user_history",
      await tools.invoke("get_user_history", { displayName: input.displayName }, ctx)
    );
  }

  return { ok: false, workflow: "organizational_intelligence", tool: null, code: "INVALID_WORKFLOW_INPUT" };
}
