import { completeScopedCall, type ScopedToolInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import type { WorkflowResult } from "@/lib/domain/agent/workflows/types";

export async function runKnowledgeAssistant(
  input: unknown,
  ctx: unknown,
  tools: ScopedToolInvoker
): Promise<WorkflowResult> {
  return completeScopedCall("knowledge_assistant", "search_knowledge", await tools.invoke("search_knowledge", input, ctx));
}
