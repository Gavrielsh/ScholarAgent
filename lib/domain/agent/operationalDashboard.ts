// Read-only rollup of in-process agent spans. Tool latency and workflow
// latency stay in separate series. An empty collector yields zeros, never NaN.

import type { AgentAttributeKey, AgentSpan, AgentSpanSource } from "@/lib/domain/agent/telemetry";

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
