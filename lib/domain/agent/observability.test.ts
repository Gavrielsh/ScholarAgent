// Tests for observability.ts: sanitized spans, safeRecord, nearestRank and the
// operational snapshot, and the scoped organizational report.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { decideApproval, MemoryApprovalStore } from "@/lib/domain/agent/approvals";
import {
  acknowledgeCrisis,
  escalateOverdueCrises,
  MemoryCrisisStore,
  resolveCrisis,
} from "@/lib/domain/agent/crisis";
import {
  AGENT_ATTRIBUTE_KEYS,
  type AgentTelemetry,
  buildOperationalSnapshot,
  buildOrganizationalReport,
  DEFAULT_REPORT_WINDOW_MS,
  MAX_REPORT_WINDOW_MS,
  MemoryAgentTelemetry,
  MemoryReportDataProvider,
  nearestRank,
  type ReportDataProvider,
  type ReportQuery,
  type ReportTurn,
  resolveReportScope,
} from "@/lib/domain/agent/observability";
import {
  createOrganizationalRegistry,
  createToolRegistry,
  escalateCrisisTool,
  evaluatePolicy,
  manageUserTool,
  searchKnowledgeTool,
  staffSummaryTool,
  type ToolContext,
} from "@/lib/domain/agent/tools";
import { routeWorkflow } from "@/lib/domain/agent/workflows/router";
import { resolveReportLevels } from "@/lib/domain/chat/session/adminHistory";

describe("agent telemetry", () => {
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

describe("organizational reports", () => {
  const USER_ID = "user-DO-NOT-LOG";
  const REQUEST_ID = "req-1";
  const SECRET_QUERY = "OMEGA-7741 secret query";
  const SECRET_PHONE = "035550199";
  const SECRET_NAME = "יעל לוינסקי";
  const NOW = 1_700_000_000_000;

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

  function caller(level: AccessLevel, userId = USER_ID): ToolContext {
    return { userId, permissionLevel: level, requestId: REQUEST_ID };
  }

  function turn(level: AccessLevel, userId: string, occurredAt: number, extra: Record<string, unknown> = {}): ReportTurn {
    return { userId, permissionLevel: level, occurredAt, ...extra };
  }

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

  function registry(provider: ReportDataProvider, now: () => number = () => NOW) {
    return createOrganizationalRegistry({ reports: provider, reportNow: now });
  }

  it("locks L0 and L1 scope to the live report levels and forbids L2 and L3", () => {
    expect(resolveReportScope(0)).toEqual({
      ok: true,
      scope: "organization",
      allowedLevels: resolveReportLevels(0),
    });
    expect(resolveReportScope(1)).toEqual({
      ok: true,
      scope: "staff",
      allowedLevels: resolveReportLevels(1),
    });
    expect(resolveReportLevels(0)).toEqual([0, 1, 2, 3]);
    expect(resolveReportLevels(1)).toEqual([2, 3]);
    expect(resolveReportScope(2)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(resolveReportScope(3)).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("keeps the stub summary and the history stub when no report provider is attached", async () => {
    const tools = createOrganizationalRegistry();
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(0))).toEqual({
      ok: true,
      data: { scope: "staff", turnCount: 0 },
    });
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(1))).toEqual({
      ok: true,
      data: { scope: "staff", turnCount: 0 },
    });
    expect(await tools.invoke("get_user_history", { displayName: "Ada" }, caller(0))).toEqual({
      ok: true,
      data: { matchCount: 0 },
    });
    expect(await tools.invoke("get_user_history", { displayName: "Ada" }, caller(1))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
  });

  it("counts every tier for L0 and only L2 and L3 for L1", async () => {
    const rows = [
      turn(0, "user-l0", NOW - 10),
      turn(1, "user-l1", NOW - 20),
      turn(2, USER_ID, NOW - 30, { content: SECRET_QUERY, phone: SECRET_PHONE, displayName: SECRET_NAME }),
      turn(2, USER_ID, NOW - DEFAULT_REPORT_WINDOW_MS),
      turn(3, "user-l3", NOW - 40),
      turn(3, "   ", NOW - 40),
      turn(2, "", NOW - 40),
    ];
    rows.push({ userId: "bad-level", permissionLevel: -1, occurredAt: NOW - 5, content: SECRET_QUERY });
    const seen: ReportQuery[] = [];
    const provider: ReportDataProvider = {
      loadTurns(query) {
        seen.push(query);
        return rows;
      },
    };
    const tools = registry(provider);

    const admin = await tools.invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(admin).toEqual({
      ok: true,
      data: {
        scope: "organization",
        allowedLevels: [0, 1, 2, 3],
        turnCount: 5,
        activeUsersCount: 4,
        byPermissionLevel: { "0": 1, "1": 1, "2": 2, "3": 1 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });

    const manager = await tools.invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(manager).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 3,
        activeUsersCount: 2,
        byPermissionLevel: { "2": 2, "3": 1 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });
    expect(seen.map((query) => query.allowedLevels)).toEqual([
      [0, 1, 2, 3],
      [2, 3],
    ]);
    expect(JSON.stringify(manager)).not.toContain(USER_ID);
    expect(JSON.stringify(manager)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(manager)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(manager)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(admin)).not.toContain(USER_ID);
    expect(JSON.stringify(admin)).not.toContain(SECRET_QUERY);
    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { meta: Record<string, unknown> };
    expect(Object.keys(line.meta).sort()).toEqual(TOOL_LOG_KEYS);
    expect(logText()).not.toContain(USER_ID);
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("drops out-of-scope rows even when the provider returns them to an L1 caller", async () => {
    const leaked = turn(0, SECRET_PHONE, NOW - 5, { displayName: SECRET_NAME, content: SECRET_QUERY });
    const peer = turn(1, "manager-id", NOW - 5);
    const kept = turn(2, USER_ID, NOW - 5);
    const atEnd = turn(2, "boundary-user", NOW);
    const provider: ReportDataProvider = {
      loadTurns() {
        return [leaked, peer, kept, atEnd];
      },
    };
    const result = await registry(provider).invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(result).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 1,
        activeUsersCount: 1,
        byPermissionLevel: { "2": 1, "3": 0 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(result)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(result)).not.toContain(USER_ID);
    expect(JSON.stringify(result)).not.toContain("manager-id");
  });

  it("does not call the provider for L2 or L3", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        throw new Error(`provider touched ${SECRET_QUERY}`);
      },
    };
    const tools = registry(provider);
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(2))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(3))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(
      await buildOrganizationalReport({
        permissionLevel: 2,
        provider,
        now: () => NOW,
      })
    ).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(calls).toBe(0);
    expect(logText()).not.toContain(SECRET_QUERY);
  });

  it("rejects a caller-supplied scope before the provider runs", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        return [];
      },
    };
    const tools = registry(provider);
    const injected = await tools.invoke(
      "get_staff_summary",
      { date: "today", scope: "organization", allowedLevels: [0, 1, 2, 3] },
      caller(1)
    );
    expect(injected).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(JSON.stringify(injected)).not.toContain("organization");
    const workflow = await routeWorkflow(
      "organizational_intelligence",
      { report: "staff_summary", date: "today", scope: "organization" },
      caller(1),
      tools
    );
    expect(workflow).toMatchObject({ ok: false, code: "INVALID_WORKFLOW_INPUT", tool: null });
    expect(calls).toBe(0);
  });

  it("rejects an inverted, partial, or oversized window", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        return [];
      },
    };
    const tools = registry(provider);
    const oversizedEnd = MAX_REPORT_WINDOW_MS + 1;
    const cases = [
      { windowStart: 20, windowEnd: 10 },
      { windowStart: 10, windowEnd: 10 },
      { windowStart: 10 },
      { windowEnd: 10 },
      { windowStart: 1.5, windowEnd: 10 },
      { windowStart: 0, windowEnd: oversizedEnd },
    ];
    for (const window of cases) {
      const result = await tools.invoke("get_staff_summary", { date: "today", ...window }, caller(0));
      expect(result).toMatchObject({ ok: false, code: "INVALID_INPUT" });
      expect(JSON.stringify(result)).not.toContain(String(oversizedEnd));
      const decision = evaluatePolicy("get_staff_summary", staffSummaryTool, { date: "today", ...window }, caller(0));
      expect(decision).toEqual({
        decision: "deny",
        policyId: "get_staff_summary.input",
        reasonCode: "unknown_action",
      });
      expect(JSON.stringify(decision)).not.toContain(String(oversizedEnd));
    }
    const workflow = await routeWorkflow(
      "organizational_intelligence",
      { report: "staff_summary", date: "today", windowStart: 20, windowEnd: 10 },
      caller(0),
      tools
    );
    expect(workflow).toMatchObject({ ok: false, code: "INVALID_WORKFLOW_INPUT", tool: null });
    expect(calls).toBe(0);

    const exact = await tools.invoke(
      "get_staff_summary",
      { date: "today", windowStart: 0, windowEnd: MAX_REPORT_WINDOW_MS },
      caller(1)
    );
    expect(exact).toMatchObject({
      ok: true,
      data: { scope: "staff", windowStart: 0, windowEnd: MAX_REPORT_WINDOW_MS, generatedAt: NOW },
    });
  });

  it("returns a zeroed report when the window has no rows", async () => {
    const memory = new MemoryReportDataProvider([
      turn(0, "admin-user", NOW - 5),
      turn(2, "staff-user", NOW - DEFAULT_REPORT_WINDOW_MS - 1),
    ]);
    expect(
      memory
        .loadTurns({
          allowedLevels: [2, 3],
          windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
          windowEnd: NOW,
        })
        .map((row) => row.userId)
    ).toEqual([]);
    const provider: ReportDataProvider = {
      loadTurns: () => [],
    };
    const result = await registry(provider).invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(result).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 0,
        activeUsersCount: 0,
        byPermissionLevel: { "2": 0, "3": 0 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });
    expect(JSON.stringify(result)).not.toContain("NaN");
  });

  it("fails closed when the provider throws and does not leak the error text", async () => {
    const provider: ReportDataProvider = {
      loadTurns() {
        throw new Error(`report exploded ${SECRET_QUERY} ${SECRET_PHONE} ${SECRET_NAME}`);
      },
    };
    const result = await registry(provider).invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(result).toEqual({ ok: false, code: "HANDLER_FAILED" });
    expect(JSON.stringify(result)).not.toContain("report exploded");
    expect(JSON.stringify(result)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(result)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain("report exploded");
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("does not mutate provider rows or the caller context, and repeats the same report", async () => {
    const rows = [
      turn(2, USER_ID, NOW - 50, { content: SECRET_QUERY, phone: SECRET_PHONE, displayName: SECRET_NAME }),
      turn(0, SECRET_PHONE, NOW - 10, { displayName: SECRET_NAME }),
    ];
    const snapshot = JSON.stringify(rows);
    const ctx = caller(1);
    const ctxSnapshot = { ...ctx };
    const provider: ReportDataProvider = {
      loadTurns() {
        return rows;
      },
    };
    const first = await buildOrganizationalReport({
      permissionLevel: 1,
      provider,
      now: () => NOW,
    });
    const second = await buildOrganizationalReport({
      permissionLevel: 1,
      provider,
      now: () => NOW,
    });
    expect(first).toEqual(second);
    expect(JSON.stringify(rows)).toBe(snapshot);
    expect(ctx).toEqual(ctxSnapshot);
    expect(JSON.stringify(first)).not.toContain(USER_ID);
    expect(JSON.stringify(first)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(first)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(first)).not.toContain(SECRET_QUERY);
    await registry(provider).invoke("get_staff_summary", { date: "today" }, ctx);
    expect(ctx).toEqual(ctxSnapshot);

    const forwarded = await routeWorkflow(
      "organizational_intelligence",
      { report: "staff_summary", date: "today", windowStart: NOW - 1_000, windowEnd: NOW },
      caller(0),
      registry(provider)
    );
    expect(forwarded).toMatchObject({
      ok: true,
      tool: "get_staff_summary",
      data: { scope: "organization", windowStart: NOW - 1_000, windowEnd: NOW, generatedAt: NOW },
    });
  });

  it("leaves per-user history as a stub even when a report provider is attached", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        return [turn(3, USER_ID, NOW - 5, { content: SECRET_QUERY })];
      },
    };
    const tools = registry(provider);
    expect(await tools.invoke("get_user_history", { displayName: SECRET_NAME }, caller(0))).toEqual({
      ok: true,
      data: { matchCount: 0 },
    });
    expect(await tools.invoke("get_user_history", { displayName: "Ada" }, caller(1))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(calls).toBe(0);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_QUERY);
  });
});
