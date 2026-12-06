import { z } from "zod";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { MemoryApprovalStore } from "@/lib/domain/agent/approvals";
import {
  createOrganizationalRegistry,
  createToolRegistry,
  escalateCrisisTool,
  manageUserTool,
  searchKnowledgeTool,
  type ToolContext,
  type ToolName,
  type ToolRegistry,
} from "@/lib/domain/agent/tools";
import { createScopedInvoker } from "@/lib/domain/agent/workflows/scopedInvoker";
import { routeWorkflow, elapsedMs } from "@/lib/domain/agent/workflows/router";
import {
  allowListFor,
  MAX_WORKFLOW_STEPS,
  WORKFLOW_NAMES,
  type WorkflowName,
  type WorkflowResult,
} from "@/lib/domain/agent/workflows/types";

const USER_ID = "user-DO-NOT-LOG";
const REQUEST_ID = "req-1";
const SECRET_QUERY = "OMEGA-7741 secret query";
const SECRET_PHONE = "035550199";
const SECRET_NAME = "יעל לוינסקי";
const THROWN = `workflow exploded ${SECRET_PHONE} ${SECRET_NAME}`;

const LOG_KEYS = ["latencyMs", "outcome", "permissionLevel", "requestId", "tool", "workflow"];

const ALLOWED: Record<WorkflowName, readonly ToolName[]> = {
  knowledge_assistant: ["search_knowledge"],
  organizational_intelligence: ["get_staff_summary", "get_user_history"],
  knowledge_management: ["ingest_document"],
  safety_crisis: ["escalate_crisis"],
  administrative_assistant: ["manage_user"],
};

function caller(level: AccessLevel, signal?: AbortSignal): ToolContext {
  return signal
    ? { userId: USER_ID, permissionLevel: level, requestId: REQUEST_ID, signal }
    : { userId: USER_ID, permissionLevel: level, requestId: REQUEST_ID };
}

function watch(registry: ToolRegistry): string[] {
  const calls: string[] = [];
  const invoke = registry.invoke.bind(registry);
  registry.invoke = async (name, rawInput, ctx, approvalId) => {
    calls.push(name);
    return invoke(name, rawInput, ctx, approvalId);
  };
  return calls;
}

function failureOf(result: WorkflowResult) {
  if (result.ok) throw new Error("expected a workflow failure");
  return result;
}

function successOf(result: WorkflowResult) {
  if (!result.ok) throw new Error(`expected success, received ${result.code}`);
  return result;
}

describe("deterministic workflows", () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  function logText(): string {
    return logSpy.mock.calls.map((call) => String(call[0])).join("\n");
  }

  function workflowLines(): { message: string; meta: Record<string, unknown> }[] {
    return logSpy.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { event?: string; message?: string; meta?: Record<string, unknown> })
      .filter((line) => line.event === "workflow_run")
      .map((line) => ({ message: line.message ?? "", meta: line.meta ?? {} }));
  }

  function expectClosedLog(
    meta: Record<string, unknown>,
    expected: Record<string, unknown>
  ): void {
    expect(Object.keys(meta).sort()).toEqual(LOG_KEYS);
    expect(meta).toMatchObject(expected);
    expect(meta.latencyMs).toEqual(expect.any(Number));
    expect(Number.isFinite(meta.latencyMs)).toBe(true);
    expect(meta.latencyMs as number).toBeGreaterThanOrEqual(0);
  }

  it("freezes one allow-list per workflow", () => {
    expect(MAX_WORKFLOW_STEPS).toBe(1);
    expect([...WORKFLOW_NAMES]).toEqual([
      "knowledge_assistant",
      "organizational_intelligence",
      "knowledge_management",
      "safety_crisis",
      "administrative_assistant",
    ]);
    for (const name of WORKFLOW_NAMES) {
      const list = allowListFor(name);
      expect(list).toEqual(ALLOWED[name]);
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => {
        (list as ToolName[]).push("search_knowledge");
      }).toThrow(TypeError);
    }
  });

  it("does not let a caller widen the invoker allow-list after construction", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    const roles: ToolName[] = ["search_knowledge"];
    const invoker = createScopedInvoker(registry, roles);
    roles.push("manage_user");
    expect(Object.isFrozen(invoker.allowedTools)).toBe(true);
    expect(await invoker.invoke("manage_user", { action: "list" }, caller(0))).toEqual({
      scoped: false,
      code: "TOOL_NOT_IN_WORKFLOW",
    });
    expect(calls).toEqual([]);
  });

  it("stops at one step and never calls the registry for an out-of-scope name", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    const invoker = createScopedInvoker(registry, allowListFor("knowledge_assistant"));

    const first = await invoker.invoke("search_knowledge", { query: "q" }, caller(0));
    const second = await invoker.invoke("search_knowledge", { query: "q" }, caller(0));
    expect(first.scoped).toBe(true);
    expect(second).toEqual({ scoped: false, code: "WORKFLOW_STEP_LIMIT" });
    expect(calls).toEqual(["search_knowledge"]);

    const blocked = createScopedInvoker(registry, allowListFor("administrative_assistant"));
    expect(await blocked.invoke("search_knowledge", { query: "q" }, caller(0))).toEqual({
      scoped: false,
      code: "TOOL_NOT_IN_WORKFLOW",
    });
    expect(await blocked.invoke("manage_user", { action: "list" }, caller(0))).toEqual({
      scoped: false,
      code: "WORKFLOW_STEP_LIMIT",
    });
    expect(calls).toEqual(["search_knowledge"]);
  });

  it("returns TOOL_NOT_IN_WORKFLOW from the router without invoking the registry", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);

    const knowledge = await routeWorkflow("knowledge_assistant", { query: "q" }, caller(0), registry, {
      async run(_input, ctx, tools) {
        const called = await tools.invoke("manage_user", { action: "list" }, ctx);
        if (!called.scoped) {
          return { ok: false, workflow: "knowledge_assistant", tool: "manage_user", code: called.code };
        }
        return { ok: true, workflow: "knowledge_assistant", tool: "manage_user", data: called.result };
      },
    });
    expect(knowledge).toEqual({
      ok: false,
      workflow: "knowledge_assistant",
      tool: "manage_user",
      code: "TOOL_NOT_IN_WORKFLOW",
    });

    const admin = await routeWorkflow("administrative_assistant", { action: "list" }, caller(0), registry, {
      async run(_input, ctx, tools) {
        const called = await tools.invoke("search_knowledge", { query: "q" }, ctx);
        if (!called.scoped) {
          return { ok: false, workflow: "administrative_assistant", tool: "search_knowledge", code: called.code };
        }
        return { ok: true, workflow: "administrative_assistant", tool: "search_knowledge", data: called.result };
      },
    });
    expect(admin).toEqual({
      ok: false,
      workflow: "administrative_assistant",
      tool: "search_knowledge",
      code: "TOOL_NOT_IN_WORKFLOW",
    });
    expect(calls).toEqual([]);
  });

  it("rejects unknown workflow names and logs the closed label unknown", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    for (const name of ["__proto__", "constructor", SECRET_PHONE]) {
      logSpy.mockClear();
      const result = failureOf(await routeWorkflow(name, { query: "q" }, caller(0), registry));
      expect(result).toEqual({ ok: false, workflow: null, tool: null, code: "UNKNOWN_WORKFLOW" });
      expect(workflowLines()).toHaveLength(1);
      expectClosedLog(workflowLines()[0].meta, {
        workflow: "unknown",
        tool: null,
        permissionLevel: 0,
        outcome: "UNKNOWN_WORKFLOW",
        requestId: REQUEST_ID,
      });
      expect(logText()).not.toContain(name);
    }
    expect(calls).toEqual([]);
    expect(logText()).not.toContain(USER_ID);
  });

  it("searches for every tier and logs only the six workflow fields", async () => {
    const registry = createOrganizationalRegistry();
    for (const level of [0, 1, 2, 3] as const) {
      logSpy.mockClear();
      const result = successOf(
        await routeWorkflow("knowledge_assistant", { query: SECRET_QUERY }, caller(level), registry)
      );
      expect(result).toEqual({
        ok: true,
        workflow: "knowledge_assistant",
        tool: "search_knowledge",
        data: { matchCount: 0 },
      });
      expect(workflowLines()).toHaveLength(1);
      expect(workflowLines()[0].message).toBe("Workflow finished.");
      expectClosedLog(workflowLines()[0].meta, {
        workflow: "knowledge_assistant",
        tool: "search_knowledge",
        permissionLevel: level,
        outcome: "ok",
        requestId: REQUEST_ID,
      });
      expect(logText()).not.toContain(SECRET_QUERY);
      expect(logText()).not.toContain(USER_ID);
    }
  });

  it("runs staff summary and per-user history for the tiers the policy allows", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);

    for (const level of [0, 1] as const) {
      const result = successOf(
        await routeWorkflow(
          "organizational_intelligence",
          { report: "staff_summary", date: "today" },
          caller(level),
          registry
        )
      );
      expect(result.tool).toBe("get_staff_summary");
      expect(result.data).toEqual({ scope: "staff", turnCount: 0 });
    }
    for (const level of [2, 3] as const) {
      const result = failureOf(
        await routeWorkflow(
          "organizational_intelligence",
          { report: "staff_summary", date: "today" },
          caller(level),
          registry
        )
      );
      expect(result.code).toBe("FORBIDDEN");
      expect(result.tool).toBe("get_staff_summary");
    }

    const history = successOf(
      await routeWorkflow(
        "organizational_intelligence",
        { report: "user_history", displayName: SECRET_NAME },
        caller(0),
        registry
      )
    );
    expect(history).toEqual({
      ok: true,
      workflow: "organizational_intelligence",
      tool: "get_user_history",
      data: { matchCount: 0 },
    });
    expect(JSON.stringify(history)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_NAME);

    for (const level of [1, 2, 3] as const) {
      const result = failureOf(
        await routeWorkflow(
          "organizational_intelligence",
          { report: "user_history", displayName: "Ada" },
          caller(level),
          registry
        )
      );
      expect(result.code).toBe("FORBIDDEN");
      expect(result.tool).toBe("get_user_history");
    }

    expect(calls).not.toContain("search_knowledge");
    expect(calls).not.toContain("manage_user");
  });

  it("rejects a staff report that also carries a history field before any tool call", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    const result = failureOf(
      await routeWorkflow(
        "organizational_intelligence",
        { report: "staff_summary", date: "today", displayName: SECRET_NAME },
        caller(0),
        registry
      )
    );
    expect(result.code).toBe("INVALID_WORKFLOW_INPUT");
    expect(result.tool).toBeNull();
    expect(result.issues?.every((issue) => Object.keys(issue).sort().join() === "code,path")).toBe(true);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(calls).toEqual([]);
  });

  it("allows ingest only when the classification covers the caller", async () => {
    const registry = createOrganizationalRegistry();
    const allowed = successOf(
      await routeWorkflow(
        "knowledge_management",
        { uploadJobId: "job-1", classificationLevel: 0 },
        caller(0),
        registry
      )
    );
    expect(allowed.data).toEqual({ accepted: true });

    const denied = failureOf(
      await routeWorkflow(
        "knowledge_management",
        { uploadJobId: "job-1", classificationLevel: 0 },
        caller(1),
        registry
      )
    );
    expect(denied.code).toBe("POLICY_DENIED");
    expect(denied.policyId).toBe("ingest_document.classification");
    expect(denied.reasonCode).toBe("classification_above_caller");
    expect(denied.tool).toBe("ingest_document");

    const covered = successOf(
      await routeWorkflow(
        "knowledge_management",
        { uploadJobId: "job-1", classificationLevel: 1 },
        caller(1),
        registry
      )
    );
    expect(covered.data).toEqual({ accepted: true });

    for (const level of [2, 3] as const) {
      const result = failureOf(
        await routeWorkflow(
          "knowledge_management",
          { uploadJobId: "job-1", classificationLevel: 3 },
          caller(level),
          registry
        )
      );
      expect(result.code).toBe("FORBIDDEN");
    }
  });

  it("enforces the management hierarchy and keeps the phone off the result and the log", async () => {
    let executed = 0;
    const registry = createToolRegistry();
    registry.register({
      ...manageUserTool,
      execute: async () => {
        executed += 1;
        return { outcome: "accepted" as const };
      },
    });

    const peer = failureOf(
      await routeWorkflow(
        "administrative_assistant",
        { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 1 },
        caller(1),
        registry
      )
    );
    expect(peer.code).toBe("POLICY_DENIED");
    expect(peer.policyId).toBe("manage_user.add");
    expect(peer.reasonCode).toBe("target_not_outranked");
    expect(executed).toBe(0);
    expect(JSON.stringify(peer)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(peer)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);

    const added = successOf(
      await routeWorkflow(
        "administrative_assistant",
        { action: "add", displayName: "Ada", phone: SECRET_PHONE, targetLevel: 2 },
        caller(1),
        registry
      )
    );
    expect(added.data).toEqual({ outcome: "accepted" });
    expect(executed).toBe(1);

    const listed = successOf(
      await routeWorkflow("administrative_assistant", { action: "list" }, caller(0), registry)
    );
    expect(listed.data).toEqual({ outcome: "accepted" });

    const removed = successOf(
      await routeWorkflow(
        "administrative_assistant",
        { action: "delete", phone: SECRET_PHONE },
        caller(1),
        registry
      )
    );
    expect(removed.data).toEqual({ outcome: "accepted" });
    expect(JSON.stringify(removed)).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_PHONE);

    for (const level of [2, 3] as const) {
      const result = failureOf(
        await routeWorkflow("administrative_assistant", { action: "list" }, caller(level), registry)
      );
      expect(result.code).toBe("FORBIDDEN");
    }
  });

  it("hands off a crisis for every valid tier and ignores a bad body", async () => {
    const registry = createToolRegistry();
    registry.register({ ...escalateCrisisTool, requiresApproval: true });
    const calls = watch(registry);

    for (const level of [0, 1, 2, 3] as const) {
      const result = successOf(
        await routeWorkflow(
          "safety_crisis",
          { reason: "nope", note: SECRET_NAME },
          caller(level),
          registry
        )
      );
      expect(result).toEqual({
        ok: true,
        workflow: "safety_crisis",
        tool: "escalate_crisis",
        data: { handedOff: true },
      });
      expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    }
    expect(calls).toEqual(["escalate_crisis", "escalate_crisis", "escalate_crisis", "escalate_crisis"]);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain("nope");
  });

  it("does not run a cancelled or invalid job, including a crisis handoff", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    const controller = new AbortController();
    controller.abort();

    for (const name of ["safety_crisis", "knowledge_assistant"] as const) {
      const result = failureOf(await routeWorkflow(name, { reason: "distress" }, caller(0, controller.signal), registry));
      expect(result).toEqual({ ok: false, workflow: null, tool: null, code: "ABORTED" });
    }

    for (const permissionLevel of [-1, Number.NaN, null, "0"]) {
      const result = failureOf(
        await routeWorkflow(
          "safety_crisis",
          { reason: "distress" },
          { userId: USER_ID, permissionLevel, requestId: REQUEST_ID },
          registry
        )
      );
      expect(result.code).toBe("INVALID_CONTEXT");
      expect(result.workflow).toBeNull();
      expect(result.issues?.every((issue) => Object.keys(issue).sort().join() === "code,path")).toBe(true);
    }

    expect(calls).toEqual([]);
    const early = workflowLines().at(-1)?.meta ?? {};
    expectClosedLog(early, {
      workflow: "unknown",
      tool: null,
      permissionLevel: null,
      outcome: "INVALID_CONTEXT",
      requestId: null,
    });
  });

  it("propagates registry failures without rewriting them", async () => {
    const denied = createToolRegistry({
      evaluate() {
        throw new Error(`policy exploded ${SECRET_PHONE}`);
      },
    });
    denied.register(searchKnowledgeTool);
    const policyError = failureOf(
      await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(0), denied)
    );
    expect(policyError.code).toBe("POLICY_ERROR");
    expect(JSON.stringify(policyError)).not.toContain("policy exploded");
    expect(logText()).not.toContain("policy exploded");
    expect(logText()).not.toContain(SECRET_PHONE);

    let executed = 0;
    const approval = createToolRegistry({ approvals: new MemoryApprovalStore({ now: () => 1_000 }) });
    approval.register({
      ...manageUserTool,
      execute: async () => {
        executed += 1;
        return { outcome: "accepted" as const };
      },
    });
    const held = failureOf(
      await routeWorkflow(
        "administrative_assistant",
        { action: "add", displayName: "Ada", phone: SECRET_PHONE, targetLevel: 2 },
        caller(0),
        approval
      )
    );
    expect(held.code).toBe("APPROVAL_REQUIRED");
    expect(held.reasonCode).toBe("approval_required");
    expect(held.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(executed).toBe(0);
    expect(logText()).not.toContain(SECRET_PHONE);

    const strict = createToolRegistry();
    strict.register({
      ...searchKnowledgeTool,
      inputSchema: z.strictObject({ query: z.literal("only-this") }),
    });
    const invalid = failureOf(await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(0), strict));
    expect(invalid.code).toBe("INVALID_INPUT");
    expect(invalid.issues?.every((issue) => Object.keys(issue).sort().join() === "code,path")).toBe(true);

    const malformed = createToolRegistry();
    malformed.register({
      ...searchKnowledgeTool,
      execute: async () => ({ matchCount: 0, leaked: SECRET_NAME }),
    });
    const output = failureOf(await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(0), malformed));
    expect(output.code).toBe("INVALID_OUTPUT");
    expect(JSON.stringify(output)).not.toContain(SECRET_NAME);

    const crashing = createToolRegistry();
    crashing.register({
      ...searchKnowledgeTool,
      execute: () => {
        throw new Error(`handler exploded ${SECRET_PHONE}`);
      },
    });
    const handler = failureOf(await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(0), crashing));
    expect(handler.code).toBe("HANDLER_FAILED");
    expect(JSON.stringify(handler)).not.toContain("handler exploded");
    expect(logText()).not.toContain("handler exploded");

    const aborting = createToolRegistry();
    aborting.register({
      ...searchKnowledgeTool,
      execute: () => {
        const err = new Error(SECRET_PHONE);
        err.name = "AbortError";
        throw err;
      },
    });
    const aborted = failureOf(await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(0), aborting));
    expect(aborted.code).toBe("ABORTED");
    expect(logText()).not.toContain(SECRET_PHONE);
  });

  it("returns WORKFLOW_FAILED when the workflow body throws, without the error text", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    for (const thrown of [new Error(THROWN), THROWN]) {
      logSpy.mockClear();
      const result = failureOf(
        await routeWorkflow("knowledge_assistant", { query: "hello" }, caller(0), registry, {
          run() {
            throw thrown;
          },
        })
      );
      expect(result).toEqual({
        ok: false,
        workflow: "knowledge_assistant",
        tool: null,
        code: "WORKFLOW_FAILED",
      });
      expect(JSON.stringify(result)).not.toContain(THROWN);
      expect(JSON.stringify(result)).not.toContain(SECRET_PHONE);
      expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
      expect(workflowLines()).toHaveLength(1);
      expectClosedLog(workflowLines()[0].meta, {
        workflow: "knowledge_assistant",
        tool: null,
        permissionLevel: 0,
        outcome: "WORKFLOW_FAILED",
        requestId: REQUEST_ID,
      });
      expect(logText()).not.toContain("workflow exploded");
      expect(logText()).not.toContain(SECRET_PHONE);
      expect(logText()).not.toContain(SECRET_NAME);
    }
    expect(calls).toEqual([]);
  });

  it("rejects an unknown workflow field without copying the key into the result or the log", async () => {
    const registry = createOrganizationalRegistry();
    const calls = watch(registry);
    const result = failureOf(
      await routeWorkflow(
        "knowledge_assistant",
        { query: "hello", [SECRET_NAME]: true },
        caller(0),
        registry
      )
    );
    expect(result.code).toBe("INVALID_WORKFLOW_INPUT");
    expect(result.issues?.every((issue) => Object.keys(issue).sort().join() === "code,path")).toBe(true);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(calls).toEqual([]);
  });

  it("does not mutate a frozen input or context", async () => {
    const registry = createOrganizationalRegistry();
    const input = Object.freeze({ query: SECRET_QUERY });
    const ctx = Object.freeze(caller(0));
    const beforeInput = JSON.stringify(input);
    const beforeCtx = JSON.stringify(ctx);
    await routeWorkflow("knowledge_assistant", input, ctx, registry);
    expect(JSON.stringify(input)).toBe(beforeInput);
    expect(JSON.stringify(ctx)).toBe(beforeCtx);
  });

  it("records a finite non-negative latency on success and on an early failure", async () => {
    const registry = createOrganizationalRegistry();
    await routeWorkflow("knowledge_assistant", { query: "q" }, caller(2), registry);
    expectClosedLog(workflowLines()[0].meta, { outcome: "ok", workflow: "knowledge_assistant" });

    logSpy.mockClear();
    await routeWorkflow("knowledge_assistant", { query: "q" }, null, registry);
    expectClosedLog(workflowLines()[0].meta, { outcome: "INVALID_CONTEXT", workflow: "unknown" });
  });

  it("clamps a backwards clock to zero on both paths", async () => {
    const registry = createOrganizationalRegistry();
    const now = jest.spyOn(Date, "now");
    try {
      let tick = 10_000;
      now.mockImplementation(() => {
        const current = tick;
        tick -= 250;
        return current;
      });

      await routeWorkflow("knowledge_assistant", { query: "q" }, caller(0), registry);
      expect(workflowLines()[0].meta.latencyMs).toBe(0);

      logSpy.mockClear();
      await routeWorkflow("safety_crisis", { reason: "distress" }, { permissionLevel: -1 }, registry);
      expect(workflowLines()[0].meta.outcome).toBe("INVALID_CONTEXT");
      expect(workflowLines()[0].meta.latencyMs).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it("clamps a non-finite clock delta", () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(Number.NaN);
    try {
      expect(elapsedMs(1)).toBe(0);
    } finally {
      now.mockRestore();
    }
  });
});
