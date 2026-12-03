// In-process agent telemetry. This is not `lib/core/telemetry.ts` and it does
// not talk to Langfuse or to a network exporter. Attributes are copied onto
// a fresh object from a closed allow-list. A throw inside a recorder is
// discarded by `safeRecord` and never becomes the caller's result.

export const AGENT_ATTRIBUTE_KEYS = [
  "agent.workflow",
  "agent.tool",
  "agent.permission_level",
  "agent.outcome",
  "agent.policy_id",
  "agent.policy_decision",
  "agent.reason_code",
  "agent.fault",
] as const;

export type AgentAttributeKey = (typeof AGENT_ATTRIBUTE_KEYS)[number];

const TOOLS: ReadonlySet<string> = new Set([
  "search_knowledge",
  "get_staff_summary",
  "get_user_history",
  "ingest_document",
  "manage_user",
  "escalate_crisis",
]);

const WORKFLOWS: ReadonlySet<string> = new Set([
  "knowledge_assistant",
  "organizational_intelligence",
  "knowledge_management",
  "safety_crisis",
  "administrative_assistant",
]);

const DECISIONS: ReadonlySet<string> = new Set(["allow", "deny", "require_approval"]);

const REASONS: ReadonlySet<string> = new Set([
  "allow",
  "invalid_context",
  "unknown_tool",
  "unknown_action",
  "unexpected_field",
  "role_ceiling",
  "classification_above_caller",
  "target_not_outranked",
  "target_level_invalid",
  "metadata_mismatch",
  "delete_caller_only",
  "approval_required",
  "policy_fault",
]);

const FAULTS: ReadonlySet<string> = new Set(["store_fault", "notifier_fault", "policy_fault"]);

const OUTCOMES: ReadonlySet<string> = new Set([
  "ok",
  "INVALID_CONTEXT",
  "UNKNOWN_TOOL",
  "FORBIDDEN",
  "ABORTED",
  "INVALID_INPUT",
  "INVALID_OUTPUT",
  "HANDLER_FAILED",
  "POLICY_DENIED",
  "POLICY_ERROR",
  "APPROVAL_REQUIRED",
  "APPROVAL_MISMATCH",
  "APPROVAL_ALREADY_CONSUMED",
  "APPROVAL_EXPIRED",
  "APPROVAL_DENIED",
  "APPROVAL_ERROR",
  "APPROVAL_NOT_FOUND",
  "UNKNOWN_WORKFLOW",
  "TOOL_NOT_IN_WORKFLOW",
  "WORKFLOW_STEP_LIMIT",
  "INVALID_WORKFLOW_INPUT",
  "WORKFLOW_FAILED",
  "required",
  "approved",
  "denied",
  "consumed",
  "expired",
  "error",
  "open",
  "acknowledged",
  "resolved",
  "fallback",
  "notify_failed",
  "fault",
]);

const POLICY_ID_PATTERN = /^[a-z0-9_.]+$/;

export type AgentSpanName = "agent.tool" | "agent.workflow" | "agent.approval" | "agent.crisis";

export interface AgentSpan {
  name: AgentSpanName;
  attributes: Readonly<Partial<Record<AgentAttributeKey, string>>>;
  latencyMs?: number;
}

export interface ToolTelemetryEvent {
  tool: string | null;
  permissionLevel: number | null;
  outcome: string;
  policyId: string | null;
  decision: string | null;
  reasonCode: string | null;
  fault?: string;
  latencyMs: number;
}

export interface WorkflowTelemetryEvent {
  workflow: string | null;
  tool: string | null;
  permissionLevel: number | null;
  outcome: string;
  latencyMs: number;
}

export interface ApprovalTelemetryEvent {
  outcome: string;
  permissionLevel: number | null;
  tool?: string | null;
}

export interface CrisisTelemetryEvent {
  outcome: string;
  permissionLevel: number | null;
  fault?: string;
}

export interface AgentTelemetry {
  recordTool(event: ToolTelemetryEvent): void;
  recordWorkflow(event: WorkflowTelemetryEvent): void;
  recordApproval(event: ApprovalTelemetryEvent): void;
  recordCrisis(event: CrisisTelemetryEvent): void;
}

export interface AgentSpanSource {
  spans(): readonly AgentSpan[];
}

export function safeRecord(telemetry: AgentTelemetry | undefined, record: (telemetry: AgentTelemetry) => void): void {
  if (!telemetry) return;
  try {
    record(telemetry);
  } catch {
    // The call already finished. A recorder failure must not replace its result.
  }
}

function closed(value: string | null | undefined, allowed: ReadonlySet<string>): string {
  if (typeof value === "string" && allowed.has(value)) return value;
  return "unknown";
}

function permissionLevel(value: number | null | undefined): string {
  if (value === 0 || value === 1 || value === 2 || value === 3) return String(value);
  return "none";
}

/** Keeps a policy id only when it cannot carry a phone or a free-form label. */
export function sanitizePolicyId(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0 || value.length > 64) return "unknown";
  if (!POLICY_ID_PATTERN.test(value) || /\d{8,}/.test(value)) return "unknown";
  return value;
}

function latencySample(value: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function span(
  name: AgentSpanName,
  attributes: Partial<Record<AgentAttributeKey, string>>,
  latencyMs?: number
): AgentSpan {
  const copy: Partial<Record<AgentAttributeKey, string>> = {};
  for (const key of AGENT_ATTRIBUTE_KEYS) {
    const value = attributes[key];
    if (typeof value === "string") copy[key] = value;
  }
  const recorded: AgentSpan = { name, attributes: Object.freeze(copy) };
  if (latencyMs !== undefined) recorded.latencyMs = latencyMs;
  return Object.freeze(recorded);
}

export class MemoryAgentTelemetry implements AgentTelemetry, AgentSpanSource {
  private readonly items: AgentSpan[] = [];

  spans(): readonly AgentSpan[] {
    return this.items.map((item) =>
      Object.freeze({
        name: item.name,
        attributes: Object.freeze({ ...item.attributes }),
        ...(item.latencyMs !== undefined ? { latencyMs: item.latencyMs } : {}),
      })
    );
  }

  recordTool(event: ToolTelemetryEvent): void {
    const latencyMs = latencySample(event.latencyMs);
    const fault = typeof event.fault === "string" && FAULTS.has(event.fault) ? event.fault : undefined;
    this.items.push(
      span(
        "agent.tool",
        {
          "agent.tool": closed(event.tool, TOOLS),
          "agent.permission_level": permissionLevel(event.permissionLevel),
          "agent.outcome": closed(event.outcome, OUTCOMES),
          "agent.policy_id": sanitizePolicyId(event.policyId),
          "agent.policy_decision": event.decision ? closed(event.decision, DECISIONS) : "none",
          "agent.reason_code": event.reasonCode ? closed(event.reasonCode, REASONS) : "unknown",
          ...(fault ? { "agent.fault": fault } : {}),
        },
        latencyMs
      )
    );
  }

  recordWorkflow(event: WorkflowTelemetryEvent): void {
    const latencyMs = latencySample(event.latencyMs);
    this.items.push(
      span(
        "agent.workflow",
        {
          "agent.workflow": closed(event.workflow, WORKFLOWS),
          "agent.tool": closed(event.tool, TOOLS),
          "agent.permission_level": permissionLevel(event.permissionLevel),
          "agent.outcome": closed(event.outcome, OUTCOMES),
        },
        latencyMs
      )
    );
  }

  recordApproval(event: ApprovalTelemetryEvent): void {
    this.items.push(
      span("agent.approval", {
        "agent.tool": event.tool ? closed(event.tool, TOOLS) : "unknown",
        "agent.permission_level": permissionLevel(event.permissionLevel),
        "agent.outcome": closed(event.outcome, OUTCOMES),
      })
    );
  }

  recordCrisis(event: CrisisTelemetryEvent): void {
    const fault = typeof event.fault === "string" && FAULTS.has(event.fault) ? event.fault : undefined;
    this.items.push(
      span("agent.crisis", {
        "agent.permission_level": permissionLevel(event.permissionLevel),
        "agent.outcome": closed(event.outcome, OUTCOMES),
        ...(fault ? { "agent.fault": fault } : {}),
      })
    );
  }
}
