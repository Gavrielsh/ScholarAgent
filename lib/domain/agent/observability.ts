// Agent observability: sanitized in-process spans, the operational snapshot
// built from them, and the aggregate organizational report.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { isAccessLevel } from "@/lib/domain/agent/guards";

// ---------------------------------------------------------------------------
// Span recording
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Operational snapshot
// ---------------------------------------------------------------------------

// Read-only rollup of in-process agent spans. Tool latency and workflow
// latency stay in separate series. An empty collector yields zeros, never NaN.

export interface SeriesStats {
  calls: number;
  errors: number;
  errorRate: number;
  policyDenies: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface OperationalSnapshot {
  version: 1;
  generatedAt: number;
  tools: SeriesStats & { byTool: Readonly<Record<string, SeriesStats>> };
  workflows: SeriesStats & { byWorkflow: Readonly<Record<string, SeriesStats>> };
  approvals: {
    required: number;
    approved: number;
    denied: number;
    consumed: number;
    expired: number;
    error: number;
  };
  crisis: {
    open: number;
    acknowledged: number;
    resolved: number;
    fallback: number;
    faults: { store_fault: number; notifier_fault: number; policy_fault: number };
  };
}

interface Bucket {
  calls: number;
  errors: number;
  policyDenies: number;
  samples: number[];
}

/**
 * Nearest rank on a copy of the finite, non-negative samples.
 * `ceil(p/100*n) - 1`, clamped to the sorted copy. Empty input is 0.
 */
export function nearestRank(samples: readonly number[], percentile: number): number {
  const usable: number[] = [];
  for (const sample of samples) {
    if (typeof sample === "number" && Number.isFinite(sample) && sample >= 0) usable.push(sample);
  }
  if (usable.length === 0) return 0;
  usable.sort((left, right) => left - right);
  const rank = Math.ceil((percentile / 100) * usable.length) - 1;
  const index = Math.min(usable.length - 1, Math.max(0, rank));
  const value = usable[index];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function rate(errors: number, calls: number): number {
  if (calls <= 0) return 0;
  const value = errors / calls;
  return Number.isFinite(value) ? value : 0;
}

function blankBucket(): Bucket {
  return { calls: 0, errors: 0, policyDenies: 0, samples: [] };
}

function finishBucket(bucket: Bucket): SeriesStats {
  return {
    calls: bucket.calls,
    errors: bucket.errors,
    errorRate: rate(bucket.errors, bucket.calls),
    policyDenies: bucket.policyDenies,
    p50: nearestRank(bucket.samples, 50),
    p95: nearestRank(bucket.samples, 95),
    p99: nearestRank(bucket.samples, 99),
  };
}

function attribute(span: AgentSpan, key: AgentAttributeKey): string | undefined {
  const value = span.attributes[key];
  return typeof value === "string" ? value : undefined;
}

function emptySnapshot(generatedAt: number): OperationalSnapshot {
  const series = finishBucket(blankBucket());
  return {
    version: 1,
    generatedAt,
    tools: { ...series, byTool: Object.freeze({}) },
    workflows: { ...series, byWorkflow: Object.freeze({}) },
    approvals: { required: 0, approved: 0, denied: 0, consumed: 0, expired: 0, error: 0 },
    crisis: {
      open: 0,
      acknowledged: 0,
      resolved: 0,
      fallback: 0,
      faults: { store_fault: 0, notifier_fault: 0, policy_fault: 0 },
    },
  };
}

export function buildOperationalSnapshot(collector: AgentSpanSource, now: number): OperationalSnapshot {
  const generatedAt = Number.isSafeInteger(now) ? now : 0;
  let recorded: readonly AgentSpan[] = [];
  try {
    recorded = collector.spans();
  } catch {
    return emptySnapshot(generatedAt);
  }

  const tools = blankBucket();
  const workflows = blankBucket();
  const byTool = new Map<string, Bucket>();
  const byWorkflow = new Map<string, Bucket>();
  const approvals = { required: 0, approved: 0, denied: 0, consumed: 0, expired: 0, error: 0 };
  const crisis = {
    open: 0,
    acknowledged: 0,
    resolved: 0,
    fallback: 0,
    faults: { store_fault: 0, notifier_fault: 0, policy_fault: 0 },
  };

  const take = (bucket: Bucket, span: AgentSpan, countDeny: boolean) => {
    bucket.calls += 1;
    if (attribute(span, "agent.outcome") !== "ok") bucket.errors += 1;
    if (countDeny && attribute(span, "agent.policy_decision") === "deny") bucket.policyDenies += 1;
    if (typeof span.latencyMs === "number") bucket.samples.push(span.latencyMs);
  };

  for (const item of recorded) {
    if (item.name === "agent.tool") {
      const key = attribute(item, "agent.tool") ?? "unknown";
      take(tools, item, true);
      const child = byTool.get(key) ?? blankBucket();
      take(child, item, true);
      byTool.set(key, child);
    } else if (item.name === "agent.workflow") {
      const key = attribute(item, "agent.workflow") ?? "unknown";
      take(workflows, item, false);
      const child = byWorkflow.get(key) ?? blankBucket();
      take(child, item, false);
      byWorkflow.set(key, child);
    } else if (item.name === "agent.approval") {
      const outcome = attribute(item, "agent.outcome");
      if (outcome === "required") approvals.required += 1;
      else if (outcome === "approved") approvals.approved += 1;
      else if (outcome === "denied") approvals.denied += 1;
      else if (outcome === "consumed") approvals.consumed += 1;
      else if (outcome === "expired") approvals.expired += 1;
      else if (outcome === "error") approvals.error += 1;
    } else if (item.name === "agent.crisis") {
      const outcome = attribute(item, "agent.outcome");
      if (outcome === "open") crisis.open += 1;
      else if (outcome === "acknowledged") crisis.acknowledged += 1;
      else if (outcome === "resolved") crisis.resolved += 1;
      else if (outcome === "fallback") crisis.fallback += 1;
      const fault = attribute(item, "agent.fault");
      if (fault === "store_fault" || fault === "notifier_fault" || fault === "policy_fault") {
        crisis.faults[fault] += 1;
      }
    }
  }

  const toolChildren: Record<string, SeriesStats> = {};
  for (const [key, bucket] of byTool) toolChildren[key] = finishBucket(bucket);
  const workflowChildren: Record<string, SeriesStats> = {};
  for (const [key, bucket] of byWorkflow) workflowChildren[key] = finishBucket(bucket);

  return {
    version: 1,
    generatedAt,
    tools: { ...finishBucket(tools), byTool: Object.freeze(toolChildren) },
    workflows: { ...finishBucket(workflows), byWorkflow: Object.freeze(workflowChildren) },
    approvals,
    crisis,
  };
}

// ---------------------------------------------------------------------------
// Organizational report
// ---------------------------------------------------------------------------

// Aggregate for get_staff_summary. The live registry builds this report from
// the live operations section of `tools.ts` before the Hebrew daily narrative is generated. Scope
// comes from the caller's permission level. Rows from the provider are
// filtered again before they are counted.

export const MAX_REPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

const ORGANIZATION_LEVELS: readonly AccessLevel[] = Object.freeze([0, 1, 2, 3]);
const STAFF_LEVELS: readonly AccessLevel[] = Object.freeze([2, 3]);

export interface ReportTurn {
  userId: unknown;
  permissionLevel: unknown;
  occurredAt: unknown;
  [key: string]: unknown;
}

export interface ReportQuery {
  allowedLevels: readonly AccessLevel[];
  windowStart: number;
  windowEnd: number;
}

export interface ReportDataProvider {
  loadTurns(query: ReportQuery): readonly ReportTurn[] | Promise<readonly ReportTurn[]>;
}

export interface OrganizationalReport {
  scope: "organization" | "staff";
  allowedLevels: AccessLevel[];
  turnCount: number;
  activeUsersCount: number;
  byPermissionLevel: Record<string, number>;
  windowStart: number;
  windowEnd: number;
  generatedAt: number;
}

export type ReportScope =
  | { ok: true; scope: "organization" | "staff"; allowedLevels: AccessLevel[] }
  | { ok: false; code: "FORBIDDEN" };

export function resolveReportScope(level: AccessLevel): ReportScope {
  if (level === 0) return { ok: true, scope: "organization", allowedLevels: [...ORGANIZATION_LEVELS] };
  if (level === 1) return { ok: true, scope: "staff", allowedLevels: [...STAFF_LEVELS] };
  return { ok: false, code: "FORBIDDEN" };
}

export function windowPairIsValid(start: unknown, end: unknown): boolean {
  if (start === undefined && end === undefined) return true;
  if (typeof start !== "number" || typeof end !== "number") return false;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (start >= end) return false;
  return end - start <= MAX_REPORT_WINDOW_MS;
}

export function resolveReportWindow(
  start: number | undefined,
  end: number | undefined,
  now: number
): { windowStart: number; windowEnd: number; generatedAt: number } | null {
  if (!Number.isSafeInteger(now)) return null;
  if (start === undefined && end === undefined) {
    return {
      windowStart: now - DEFAULT_REPORT_WINDOW_MS,
      windowEnd: now,
      generatedAt: now,
    };
  }
  if (!windowPairIsValid(start, end) || typeof start !== "number" || typeof end !== "number") return null;
  return { windowStart: start, windowEnd: end, generatedAt: now };
}

function isKept(row: ReportTurn, allowed: readonly AccessLevel[], windowStart: number, windowEnd: number): boolean {
  if (typeof row.userId !== "string" || row.userId.length === 0 || !/\S/.test(row.userId)) return false;
  if (!isAccessLevel(row.permissionLevel) || !allowed.includes(row.permissionLevel)) return false;
  if (typeof row.occurredAt !== "number" || !Number.isFinite(row.occurredAt)) return false;
  return row.occurredAt >= windowStart && row.occurredAt < windowEnd;
}

export async function buildOrganizationalReport(args: {
  permissionLevel: AccessLevel;
  windowStart?: number;
  windowEnd?: number;
  provider: ReportDataProvider;
  now: () => number;
}): Promise<{ ok: true; report: OrganizationalReport } | { ok: false; code: "FORBIDDEN" }> {
  const scope = resolveReportScope(args.permissionLevel);
  if (!scope.ok) return scope;

  const window = resolveReportWindow(args.windowStart, args.windowEnd, args.now());
  if (!window) throw new Error("report window");

  const loaded = await args.provider.loadTurns({
    allowedLevels: [...scope.allowedLevels],
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
  });
  if (!Array.isArray(loaded)) throw new Error("report rows");

  const counts = new Map<AccessLevel, number>();
  for (const level of scope.allowedLevels) counts.set(level, 0);
  const users = new Set<string>();
  let turnCount = 0;
  for (const row of loaded) {
    if (!isKept(row, scope.allowedLevels, window.windowStart, window.windowEnd)) continue;
    turnCount += 1;
    users.add(row.userId);
    counts.set(row.permissionLevel, (counts.get(row.permissionLevel) ?? 0) + 1);
  }

  const byPermissionLevel: Record<string, number> = {};
  for (const level of scope.allowedLevels) byPermissionLevel[String(level)] = counts.get(level) ?? 0;

  return {
    ok: true,
    report: {
      scope: scope.scope,
      allowedLevels: [...scope.allowedLevels],
      turnCount,
      activeUsersCount: users.size,
      byPermissionLevel,
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      generatedAt: window.generatedAt,
    },
  };
}

export class MemoryReportDataProvider implements ReportDataProvider {
  private readonly turns: ReportTurn[];

  constructor(turns: readonly ReportTurn[]) {
    this.turns = turns.map((turn) => ({ ...turn }));
  }

  loadTurns(query: ReportQuery): ReportTurn[] {
    return this.turns
      .filter(
        (turn) =>
          isAccessLevel(turn.permissionLevel) &&
          query.allowedLevels.includes(turn.permissionLevel) &&
          typeof turn.occurredAt === "number" &&
          turn.occurredAt >= query.windowStart &&
          turn.occurredAt < query.windowEnd
      )
      .map((turn) => ({ ...turn }));
  }
}
