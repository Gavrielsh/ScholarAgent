import { completeScopedCall, type ScopedToolInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import type { WorkflowResult } from "@/lib/domain/agent/workflows/types";

// The supplied body is ignored. A bad payload must not block the handoff.
// Cancellation and an invalid caller are rejected by the router before this runs.
export async function runSafetyCrisis(
  _input: unknown,
  ctx: unknown,
  tools: ScopedToolInvoker
): Promise<WorkflowResult> {
  return completeScopedCall(
    "safety_crisis",
    "escalate_crisis",
    await tools.invoke("escalate_crisis", { reason: "distress" }, ctx)
  );
}
