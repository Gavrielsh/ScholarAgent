// Deterministic dispatcher for the five workflows. Not imported by the chat
// orchestrator, the webhook, the workers, or the evaluation runner.
//
// A throw from a workflow body (outside invoke) becomes WORKFLOW_FAILED.
// The error text is dropped. latencyMs is always a finite number >= 0.

import { z } from "zod";

import { logInfo } from "@/lib/core/logger";
import {
  DISPLAY_NAME_MAX,
  ingestDocumentInput,
  manageUserInput,
  searchKnowledgeInput,
  staffSummaryWorkflowInput,
} from "@/lib/domain/agent/organizationalTools";
import {
  parseToolContext,
  type FieldIssue,
  type ToolContext,
  type ToolName,
  type ToolRegistry,
} from "@/lib/domain/agent/toolRegistry";
import { runAdministrativeAssistant } from "@/lib/domain/agent/workflows/administrativeAssistant";
import { runKnowledgeAssistant } from "@/lib/domain/agent/workflows/knowledgeAssistant";
import { runKnowledgeManagement } from "@/lib/domain/agent/workflows/knowledgeManagement";
import { runOrganizationalIntelligence } from "@/lib/domain/agent/workflows/organizationalIntelligence";
import { runSafetyCrisis } from "@/lib/domain/agent/workflows/safetyCrisis";
import { createScopedInvoker, type ScopedToolInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import { safeRecord, type AgentTelemetry } from "@/lib/domain/agent/telemetry";
import {
  allowListFor,
  isWorkflowName,
  type WorkflowName,
  type WorkflowResult,
} from "@/lib/domain/agent/workflows/types";

const organizationalIntelligenceInput = z.discriminatedUnion("report", [
  staffSummaryWorkflowInput,
  z.strictObject({
    report: z.literal("user_history"),
    displayName: z.string().min(1).max(DISPLAY_NAME_MAX),
  }),
]);

const WORKFLOW_INPUTS = new Map<Exclude<WorkflowName, "safety_crisis">, z.ZodType>([
  ["knowledge_assistant", searchKnowledgeInput],
  ["organizational_intelligence", organizationalIntelligenceInput],
  ["knowledge_management", ingestDocumentInput],
  ["administrative_assistant", manageUserInput],
]);

type WorkflowRunner = (input: unknown, ctx: ToolContext, tools: ScopedToolInvoker) => Promise<WorkflowResult>;

const RUNNERS = new Map<WorkflowName, WorkflowRunner>([
  ["knowledge_assistant", runKnowledgeAssistant],
  ["organizational_intelligence", runOrganizationalIntelligence],
  ["knowledge_management", runKnowledgeManagement],
  ["safety_crisis", runSafetyCrisis],
  ["administrative_assistant", runAdministrativeAssistant],
]);

export interface RouteWorkflowOptions {
  /** Test seam. Replaces the workflow body after the router checks. */
  run?: WorkflowRunner;
  /** Forwarded to the single tool call. Omitted from the workflow log. */
  approvalId?: string;
  /** Workflow span only. Tool spans stay on the registry collector. */
  telemetry?: AgentTelemetry;
}

export function elapsedMs(started: number): number {
  const elapsed = Date.now() - started;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : 0;
}

function sanitizeIssues(error: z.ZodError): readonly FieldIssue[] {
  return Object.freeze(
    error.issues.map((issue) =>
      Object.freeze({
        path: issue.path.length === 0 ? "$" : issue.path.map((segment) => String(segment)).join("."),
        code: issue.code,
      })
    )
  );
}

function failure(
  code: Extract<WorkflowResult, { ok: false }>["code"],
  workflow: WorkflowName | null,
  extra?: { tool?: ToolName | null; issues?: readonly FieldIssue[] }
): WorkflowResult {
  return {
    ok: false,
    workflow,
    tool: extra?.tool ?? null,
    code,
    ...(extra?.issues ? { issues: extra.issues } : {}),
  };
}

export async function routeWorkflow(
  name: string,
  rawInput: unknown,
  ctx: unknown,
  registry: ToolRegistry,
  options?: RouteWorkflowOptions
): Promise<WorkflowResult> {
  const started = Date.now();
  let workflowLabel: WorkflowName | "unknown" = "unknown";
  let toolLabel: WorkflowResult["tool"] = null;
  let permissionLevel: ToolContext["permissionLevel"] | null = null;
  let requestId: string | null = null;
  let outcome = "WORKFLOW_FAILED";

  const finish = (result: WorkflowResult): WorkflowResult => {
    outcome = result.ok ? "ok" : result.code;
    if (result.workflow) workflowLabel = result.workflow;
    toolLabel = result.tool;
    return result;
  };

  try {
    const parsedCtx = parseToolContext(ctx);
    if (!parsedCtx.ok) {
      const issues = parsedCtx.result.ok ? undefined : parsedCtx.result.issues;
      return finish(failure("INVALID_CONTEXT", null, issues ? { issues } : undefined));
    }
    permissionLevel = parsedCtx.ctx.permissionLevel;
    requestId = parsedCtx.ctx.requestId;

    if (parsedCtx.ctx.signal?.aborted) return finish(failure("ABORTED", null));

    if (typeof name !== "string" || !isWorkflowName(name)) return finish(failure("UNKNOWN_WORKFLOW", null));
    workflowLabel = name;

    let parsedInput: unknown = rawInput;
    if (name !== "safety_crisis") {
      const schema = WORKFLOW_INPUTS.get(name);
      if (!schema) return finish(failure("WORKFLOW_FAILED", name));
      const parsedBody = schema.safeParse(rawInput);
      if (!parsedBody.success) {
        return finish(failure("INVALID_WORKFLOW_INPUT", name, { issues: sanitizeIssues(parsedBody.error) }));
      }
      parsedInput = parsedBody.data;
    }

    const tools = createScopedInvoker(registry, allowListFor(name), options?.approvalId);
    const run = options?.run ?? RUNNERS.get(name);
    if (!run) return finish(failure("UNKNOWN_WORKFLOW", null));

    try {
      return finish(await run(parsedInput, parsedCtx.ctx, tools));
    } catch {
      return finish(failure("WORKFLOW_FAILED", name));
    }
  } catch {
    return finish(failure("WORKFLOW_FAILED", workflowLabel === "unknown" ? null : workflowLabel));
  } finally {
    const latencyMs = elapsedMs(started);
    logInfo("workflow_run", "Workflow finished.", {
      workflow: workflowLabel,
      tool: toolLabel,
      permissionLevel,
      outcome,
      latencyMs,
      requestId,
    });
    safeRecord(options?.telemetry, (recorder) =>
      recorder.recordWorkflow({
        workflow: workflowLabel,
        tool: toolLabel,
        permissionLevel,
        outcome,
        latencyMs,
      })
    );
  }
}
