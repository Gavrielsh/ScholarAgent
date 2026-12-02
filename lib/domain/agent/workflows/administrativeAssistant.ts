import { completeScopedCall, type ScopedToolInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import type { WorkflowResult } from "@/lib/domain/agent/workflows/types";

export async function runAdministrativeAssistant(
  input: unknown,
  ctx: unknown,
  tools: ScopedToolInvoker
): Promise<WorkflowResult> {
  return completeScopedCall("administrative_assistant", "manage_user", await tools.invoke("manage_user", input, ctx));
}
