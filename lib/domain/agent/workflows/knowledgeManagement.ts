import { completeScopedCall, type ScopedToolInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import type { WorkflowResult } from "@/lib/domain/agent/workflows/types";

export async function runKnowledgeManagement(
  input: unknown,
  ctx: unknown,
  tools: ScopedToolInvoker
): Promise<WorkflowResult> {
  return completeScopedCall("knowledge_management", "ingest_document", await tools.invoke("ingest_document", input, ctx));
}
