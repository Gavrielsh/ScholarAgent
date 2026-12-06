import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { decideApproval, MemoryApprovalStore } from "@/lib/domain/agent/approvalGate";
import {
  acknowledgeCrisis,
  escalateOverdueCrises,
  MemoryCrisisStore,
  resolveCrisis,
} from "@/lib/domain/agent/crisisEscalation";
import { buildOperationalSnapshot, nearestRank } from "@/lib/domain/agent/operationalDashboard";
import {
  createOrganizationalRegistry,
  escalateCrisisTool,
  manageUserTool,
  searchKnowledgeTool,
} from "@/lib/domain/agent/organizationalTools";
import {
  MemoryAgentTelemetry,
  type AgentTelemetry,
  AGENT_ATTRIBUTE_KEYS,
} from "@/lib/domain/agent/telemetry";
import { createToolRegistry, type ToolContext } from "@/lib/domain/agent/toolRegistry";
import { routeWorkflow } from "@/lib/domain/agent/workflows/router";

const USER_ID = "user-DO-NOT-LOG";
const APPROVER_ID = "approver-l0";
const REQUEST_ID = "req-DO-NOT-STORE";
const SECRET_QUERY = "OMEGA-7741 secret query";
const SECRET_PHONE = "035550199";
const SECRET_NAME = "יעל לוינסקי";
const NOW = 1_700_000_000_000;
const DELETE_INPUT = { action: "delete" as const, phone: SECRET_PHONE };

const TOOL_LOG_KEYS = [
  "decision",
  "latencyMs",
  "outcome",
  "permissionLevel",
  "policyId",
  "reasonCode",
  "requestId",
  "sideEffect",
  "tool",
];
const WORKFLOW_LOG_KEYS = ["latencyMs", "outcome", "permissionLevel", "requestId", "tool", "workflow"];

function caller(level: AccessLevel, userId = USER_ID, requestId = REQUEST_ID): ToolContext {
  return { userId, permissionLevel: level, requestId };
}

function spanText(telemetry: MemoryAgentTelemetry): string {
  return JSON.stringify(telemetry.spans());
}

describe("agent telemetry", () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  function logText(): string {
    return [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .map((call) => String(call[0]))
      .join("\n");
  }

  it("records sanitized tool, workflow, policy, approval, and crisis spans", async () => {
    const telemetry = new MemoryAgentTelemetry();
    const denied = createToolRegistry({
      telemetry,
      evaluate: () => ({ decision: "deny", policyId: "search_knowledge.role", reasonCode: "role_ceiling" }),
    });
    denied.register(searchKnowledgeTool);
    const denial = await denied.invoke("search_knowledge", { query: SECRET_QUERY }, caller(1));
    expect(denial).toMatchObject({ ok: false, code: "POLICY_DENIED" });

    const workflowOnly = new MemoryAgentTelemetry();
    await routeWorkflow(
      "knowledge_assistant",
      { query: "hello" },
      caller(2),
      createOrganizationalRegistry(),
      { telemetry: workflowOnly }
    );
    expect(workflowOnly.spans().map((span) => span.name)).toEqual(["agent.workflow"]);

    const shared = new MemoryAgentTelemetry();
    const tools = createOrganizationalRegistry({ telemetry: shared });
    const ran = await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(2), tools, { telemetry: shared });
    expect(ran).toMatchObject({ ok: true, tool: "search_knowledge" });
    expect(shared.spans().map((span) => span.name).sort()).toEqual(["agent.tool", "agent.workflow"]);

    const approvals = new MemoryApprovalStore({ now: () => NOW });
    const gated = createToolRegistry({ approvals, telemetry });
    gated.register(manageUserTool);
    const held = await gated.invoke("manage_user", DELETE_INPUT, caller(0));
    expect(held).toMatchObject({ ok: false, code: "APPROVAL_REQUIRED" });
    const approvalId = "approvalId" in held && typeof held.approvalId === "string" ? held.approvalId : "";
    expect(await decideApproval(approvals, approvalId, "approved", caller(0, APPROVER_ID), telemetry)).toEqual({
      ok: true,
      status: "approved",
    });
    expect(await gated.invoke("manage_user", DELETE_INPUT, caller(0), approvalId)).toMatchObject({
      ok: true,
      data: { outcome: "accepted" },
    });

    const crises = new MemoryCrisisStore({ now: () => NOW });
    const crisisTools = createToolRegistry({ crisis: crises, telemetry });
    crisisTools.register(escalateCrisisTool);
    const opened = await crisisTools.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(opened).toMatchObject({ ok: true, data: { handedOff: true } });
    const escalationId =
      opened.ok && opened.data && typeof opened.data === "object" && "escalationId" in opened.data
        ? String((opened.data as { escalationId: unknown }).escalationId)
        : "";
    expect(await acknowledgeCrisis(crises, escalationId, caller(0, APPROVER_ID), telemetry)).toEqual({
      ok: true,
      status: "acknowledged",
    });
    expect(await resolveCrisis(crises, escalationId, caller(1, "closer-l1"), telemetry)).toEqual({
      ok: true,
      status: "resolved",
    });

    const overdue = new MemoryCrisisStore({ now: () => NOW });
    const overdueTools = createToolRegistry({ crisis: overdue, telemetry });
    overdueTools.register(escalateCrisisTool);
    await overdueTools.invoke("escalate_crisis", { reason: "distress" }, caller(2, "volunteer-user", "req-overdue"));
    await escalateOverdueCrises(
      overdue,
      NOW + 5 * 60 * 1000,
      {
        notifyFallback() {
          throw new Error(`notify exploded ${SECRET_QUERY}`);
        },
      },
      telemetry
    );

    const names = telemetry.spans().map((span) => `${span.name}:${span.attributes["agent.outcome"]}`);
    expect(names).toEqual(
      expect.arrayContaining([
        "agent.tool:POLICY_DENIED",
        "agent.tool:APPROVAL_REQUIRED",
        "agent.approval:required",
        "agent.approval:approved",
        "agent.approval:consumed",
        "agent.tool:ok",
        "agent.crisis:open",
        "agent.crisis:acknowledged",
        "agent.crisis:resolved",
        "agent.crisis:fallback",
        "agent.crisis:notify_failed",
      ])
    );
    const deniedSpan = telemetry.spans().find((span) => span.attributes["agent.outcome"] === "POLICY_DENIED");
    expect(deniedSpan?.attributes["agent.policy_decision"]).toBe("deny");
    expect(deniedSpan?.attributes["agent.policy_id"]).toBe("search_knowledge.role");
    expect(deniedSpan?.attributes["agent.reason_code"]).toBe("role_ceiling");
    for (const span of telemetry.spans()) {
      expect(Object.keys(span.attributes).every((key) => (AGENT_ATTRIBUTE_KEYS as readonly string[]).includes(key))).toBe(
        true
      );
    }
    const toolLine = logSpy.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { event?: string; meta?: Record<string, unknown> })
      .find((line) => line.event === "tool_registry_invoke");
    const workflowLine = logSpy.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { event?: string; meta?: Record<string, unknown> })
      .find((line) => line.event === "workflow_run");
    expect(Object.keys(toolLine?.meta ?? {}).sort()).toEqual(TOOL_LOG_KEYS);
    expect(Object.keys(workflowLine?.meta ?? {}).sort()).toEqual(WORKFLOW_LOG_KEYS);

    const snapshot = buildOperationalSnapshot(telemetry, NOW);
    expect(snapshot.approvals).toEqual({
      required: 1,
      approved: 1,
      denied: 0,
      consumed: 1,
      expired: 0,
      error: 0,
    });
    expect(snapshot.crisis.open).toBe(2);
    expect(snapshot.crisis.acknowledged).toBe(1);
    expect(snapshot.crisis.resolved).toBe(1);
    expect(snapshot.crisis.fallback).toBe(1);
    expect(snapshot.crisis.faults.notifier_fault).toBe(1);
    expect(snapshot.tools.policyDenies).toBe(1);
    expect(snapshot.workflows.calls).toBe(0);
    expect(shared.spans().some((span) => span.name === "agent.workflow")).toBe(true);
    expect(shared.spans().some((span) => span.name === "agent.tool")).toBe(true);
  });

  it("keeps a throwing recorder from breaking invoke, workflows, approval, and crisis", async () => {
    const exploding: AgentTelemetry = {
      recordTool() {
        throw new Error(`telemetry exploded ${SECRET_QUERY} ${SECRET_PHONE} ${SECRET_NAME}`);
      },
      recordWorkflow() {
        throw new Error(`telemetry exploded ${SECRET_QUERY} ${USER_ID}`);
      },
      recordApproval() {
        throw new Error(`telemetry exploded ${SECRET_PHONE}`);
      },
      recordCrisis() {
        throw new Error(`telemetry exploded ${SECRET_NAME} ${SECRET_QUERY}`);
      },
    };
    const crises = new MemoryCrisisStore({ now: () => NOW });
    const tools = createToolRegistry({ crisis: crises, telemetry: exploding });
    tools.register(escalateCrisisTool);
    const opened = await tools.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(opened).toMatchObject({ ok: true, data: { handedOff: true } });
    const escalationId =
      opened.ok && opened.data && typeof opened.data === "object" && "escalationId" in opened.data
        ? String((opened.data as { escalationId: unknown }).escalationId)
        : "";
    const workflow = await routeWorkflow("safety_crisis", { reason: "distress" }, caller(1), tools, {
      telemetry: exploding,
    });
    expect(workflow).toMatchObject({ ok: true, data: { handedOff: true } });
    expect(await acknowledgeCrisis(crises, escalationId, caller(0, APPROVER_ID), exploding)).toEqual({
      ok: true,
      status: "acknowledged",
    });
    expect(crises.read(escalationId)?.status).toBe("acknowledged");
    const second = new MemoryCrisisStore({ now: () => NOW });
    const swept = second.open({
      requesterUserId: "responder-target",
      requesterPermissionLevel: 3,
      requestId: "req-sweep",
    });
    await expect(
      escalateOverdueCrises(
        second,
        NOW + 5 * 60 * 1000,
        {
          notifyFallback() {
            throw new Error(`notify exploded ${SECRET_PHONE}`);
          },
        },
        exploding
      )
    ).resolves.toBeUndefined();
    expect(second.read(swept.escalationId)?.status).toBe("escalated_fallback");
    expect(second.read(swept.escalationId)?.fallbackNotifiedAt).toBeUndefined();

    const approvals = new MemoryApprovalStore({ now: () => NOW });
    const gated = createToolRegistry({ approvals, telemetry: exploding });
    gated.register(manageUserTool);
    const held = await gated.invoke("manage_user", DELETE_INPUT, caller(0));
    const approvalId = "approvalId" in held && typeof held.approvalId === "string" ? held.approvalId : "";
    expect(await decideApproval(approvals, approvalId, "approved", caller(0, APPROVER_ID), exploding)).toEqual({
      ok: true,
      status: "approved",
    });
    expect(JSON.stringify(opened)).not.toContain("telemetry exploded");
    expect(JSON.stringify(workflow)).not.toContain("telemetry exploded");
    expect(logText()).not.toContain("telemetry exploded");
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("drops identifiers and stores an unsafe policy id as unknown", async () => {
    const telemetry = new MemoryAgentTelemetry();
    const tools = createToolRegistry({
      telemetry,
      evaluate: () => ({ decision: "deny", policyId: SECRET_PHONE, reasonCode: "role_ceiling" }),
    });
    tools.register(searchKnowledgeTool);
    const denied = await tools.invoke(
      "search_knowledge",
      { query: SECRET_QUERY, note: SECRET_NAME },
      caller(0),
      SECRET_PHONE
    );
    expect(denied).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    const crises = new MemoryCrisisStore({ now: () => NOW });
    const crisisTools = createToolRegistry({
      crisis: crises,
      telemetry,
      evaluate: () => ({ decision: "deny", policyId: SECRET_PHONE, reasonCode: "role_ceiling" }),
    });
    crisisTools.register(escalateCrisisTool);
    const opened = await crisisTools.invoke("escalate_crisis", { reason: "distress" }, caller(3, USER_ID, REQUEST_ID));
    const escalationId =
      opened.ok && opened.data && typeof opened.data === "object" && "escalationId" in opened.data
        ? String((opened.data as { escalationId: unknown }).escalationId)
        : "";
    expect(escalationId).not.toBe("");
    const snapshot = buildOperationalSnapshot(telemetry, NOW);
    const recorded = `${spanText(telemetry)}\n${JSON.stringify(snapshot)}`;
    expect(recorded).not.toContain(SECRET_PHONE);
    expect(recorded).not.toContain(SECRET_NAME);
    expect(recorded).not.toContain(SECRET_QUERY);
    expect(recorded).not.toContain(USER_ID);
    expect(recorded).not.toContain(REQUEST_ID);
    expect(recorded).not.toContain(escalationId);
    expect(telemetry.spans().some((span) => span.attributes["agent.policy_id"] === "unknown")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(telemetry.spans()[0]?.attributes ?? {}, "requestId")).toBe(false);
  });

  it("returns zeros for an empty collector and nearest-rank percentiles without mutating samples", () => {
    const empty = buildOperationalSnapshot(new MemoryAgentTelemetry(), NOW);
    expect(empty.generatedAt).toBe(NOW);
    expect(empty.tools).toMatchObject({ calls: 0, errors: 0, errorRate: 0, policyDenies: 0, p50: 0, p95: 0, p99: 0 });
    expect(empty.workflows).toMatchObject({ calls: 0, errors: 0, errorRate: 0, policyDenies: 0, p50: 0, p95: 0, p99: 0 });
    expect(empty.approvals).toEqual({ required: 0, approved: 0, denied: 0, consumed: 0, expired: 0, error: 0 });
    expect(empty.crisis.faults).toEqual({ store_fault: 0, notifier_fault: 0, policy_fault: 0 });
    expect(JSON.stringify(empty)).not.toContain("NaN");
    expect(Number.isNaN(empty.tools.p99)).toBe(false);
    expect(Number.isNaN(empty.workflows.errorRate)).toBe(false);

    const samples = [10, 20, 30, 40, 100];
    const frozen = [...samples];
    expect(nearestRank(samples, 50)).toBe(30);
    expect(nearestRank(samples, 95)).toBe(100);
    expect(nearestRank(samples, 99)).toBe(100);
    expect(nearestRank([], 95)).toBe(0);
    expect(samples).toEqual(frozen);

    const telemetry = new MemoryAgentTelemetry();
    for (const latencyMs of samples) {
      telemetry.recordTool({
        tool: "search_knowledge",
        permissionLevel: 1,
        outcome: "ok",
        policyId: "search_knowledge.allow",
        decision: "allow",
        reasonCode: "allow",
        latencyMs,
      });
    }
    telemetry.recordWorkflow({
      workflow: "knowledge_assistant",
      tool: "search_knowledge",
      permissionLevel: 1,
      outcome: "ok",
      latencyMs: 1000,
    });
    const before = spanText(telemetry);
    const snapshot = buildOperationalSnapshot(telemetry, NOW);
    expect(snapshot.tools.p50).toBe(30);
    expect(snapshot.tools.p95).toBe(100);
    expect(snapshot.tools.p99).toBe(100);
    expect(snapshot.workflows.p50).toBe(1000);
    expect(snapshot.workflows.p95).toBe(1000);
    expect(snapshot.tools.byTool.search_knowledge?.p50).toBe(30);
    expect(spanText(telemetry)).toBe(before);
  });
});
