import { z } from "zod";

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import {
  createOrganizationalRegistry,
  DISPLAY_NAME_MAX,
  escalateCrisisTool,
  ingestDocumentTool,
  manageUserTool,
  ORGANIZATIONAL_TOOLS,
  SEARCH_QUERY_MAX,
  searchKnowledgeTool,
  staffSummaryTool,
  UPLOAD_JOB_ID_MAX,
  userHistoryTool,
} from "@/lib/domain/agent/organizationalTools";
import {
  createToolRegistry,
  REQUEST_ID_MAX,
  rolesForMaxPermission,
  TOOL_NAMES,
  USER_ID_MAX,
  type ToolContext,
  type ToolName,
  type ToolRegistration,
  type ToolResult,
} from "@/lib/domain/agent/toolRegistry";

const USER_ID = "user-DO-NOT-LOG";
const REQUEST_ID = "req-1";
const SECRET_QUERY = "OMEGA-7741 secret query";
const SECRET_PHONE = "035550199";
const SECRET_NAME = "יעל לוינסקי";

const MAX_BY_TOOL: Record<ToolName, AccessLevel> = {
  search_knowledge: 3,
  get_staff_summary: 1,
  get_user_history: 0,
  ingest_document: 1,
  manage_user: 1,
  escalate_crisis: 3,
};

function caller(level: AccessLevel, signal?: AbortSignal): ToolContext {
  return signal
    ? { userId: USER_ID, permissionLevel: level, requestId: REQUEST_ID, signal }
    : { userId: USER_ID, permissionLevel: level, requestId: REQUEST_ID };
}

const PROBE_INPUT: Record<ToolName, unknown> = {
  search_knowledge: { query: "q" },
  get_staff_summary: { date: "today" },
  get_user_history: { displayName: "Ada" },
  ingest_document: { uploadJobId: "job-1", classificationLevel: 3 },
  manage_user: { action: "list" },
  escalate_crisis: { reason: "distress" },
};

function probeTool(
  name: ToolName,
  max: AccessLevel,
  execute: ToolRegistration<unknown, { ok: true }>["execute"],
  requiresApproval = false
): ToolRegistration<unknown, { ok: true }> {
  return {
    name,
    description: `${name} probe`,
    sideEffect: name === "escalate_crisis" ? "escalate" : name === "ingest_document" || name === "manage_user" ? "write" : "read",
    maxPermissionLevel: max,
    allowedRoles: rolesForMaxPermission(max),
    requiresApproval,
    inputSchema: z.unknown(),
    outputSchema: z.strictObject({ ok: z.literal(true) }),
    execute,
  };
}

function issueKeys(result: ToolResult): string[] {
  if (result.ok || !result.issues) return [];
  return result.issues.flatMap((issue) => Object.keys(issue));
}

describe("tool registry", () => {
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

  function lastMeta(): Record<string, unknown> {
    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { meta?: Record<string, unknown> };
    return line.meta ?? {};
  }

  it("registers each organizational tool once and rejects a duplicate", () => {
    const registry = createToolRegistry();
    registry.register(searchKnowledgeTool);
    registry.register(staffSummaryTool);
    registry.register(userHistoryTool);
    registry.register(ingestDocumentTool);
    registry.register(manageUserTool);
    registry.register(escalateCrisisTool);
    expect(registry.listToolsForRole(0).map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(() => registry.register(searchKnowledgeTool)).toThrow(
      "Duplicate tool registration: search_knowledge"
    );
  });

  it("rejects allowedRoles that disagree with maxPermissionLevel and accepts any order", () => {
    const registry = createToolRegistry();
    expect(() =>
      registry.register({ ...searchKnowledgeTool, allowedRoles: ["Volunteer"] })
    ).toThrow("allowedRoles does not match maxPermissionLevel for search_knowledge");

    registry.register({ ...staffSummaryTool, allowedRoles: ["Manager", "Admin"] });
    expect(registry.listToolsForRole(1)[0]?.allowedRoles).toEqual(["Admin", "Manager"]);
  });

  it("copies allowedRoles so a later push cannot widen the tool", () => {
    const registry = createToolRegistry();
    const roles = ["Admin", "Manager", "Staff", "Volunteer"];
    registry.register({ ...searchKnowledgeTool, allowedRoles: roles });
    roles.push("Intruder");
    expect(
      registry.listToolsForRole(3).find((tool) => tool.name === "search_knowledge")?.allowedRoles
    ).toEqual(["Admin", "Manager", "Staff", "Volunteer"]);
  });

  it("freezes stored metadata and every list returned to a caller", () => {
    const registry = createOrganizationalRegistry();
    const listed = registry.listToolsForRole(0);
    expect(Object.isFrozen(listed)).toBe(true);
    expect(Object.isFrozen(listed[0])).toBe(true);
    expect(Object.isFrozen(listed[0]?.allowedRoles)).toBe(true);

    const first = listed[0] as unknown as { requiresApproval: boolean; allowedRoles: string[] };
    expect(() => {
      first.requiresApproval = true;
    }).toThrow(TypeError);
    expect(() => {
      first.allowedRoles.push("Intruder");
    }).toThrow(TypeError);

    expect(registry.listToolsForRole(0)[0]?.requiresApproval).toBe(false);
    expect(registry.listToolsForRole(0)[0]?.allowedRoles).not.toContain("Intruder");
  });

  it("lists only the tools a tier is allowed to invoke", () => {
    const registry = createOrganizationalRegistry();
    const names = (level: unknown) => registry.listToolsForRole(level).map((tool) => tool.name);

    expect(names(0)).toEqual([...TOOL_NAMES]);
    expect(names(1)).toEqual([
      "search_knowledge",
      "get_staff_summary",
      "ingest_document",
      "manage_user",
      "escalate_crisis",
    ]);
    expect(names(2)).toEqual(["search_knowledge", "escalate_crisis"]);
    expect(names(3)).toEqual(["search_knowledge", "escalate_crisis"]);
    for (const level of [-1, 4, 1.5, Number.NaN, "0", null]) {
      expect(names(level)).toEqual([]);
    }
  });

  it("keeps requiresApproval as metadata and still executes", async () => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register({
      ...searchKnowledgeTool,
      requiresApproval: true,
      execute: async () => {
        calls += 1;
        return { matchCount: 1 };
      },
    });

    const result = await registry.invoke("search_knowledge", { query: "hello" }, caller(3));
    expect(result).toEqual({ ok: true, data: { matchCount: 1 } });
    expect(calls).toBe(1);
    expect(registry.listToolsForRole(3)[0]?.requiresApproval).toBe(true);
    expect(ORGANIZATIONAL_TOOLS.every((tool) => tool.requiresApproval === false)).toBe(true);
  });

  it.each(TOOL_NAMES.flatMap((name) => ([0, 1, 2, 3] as const).map((level) => [name, level] as const)))(
    "enforces %s for L%s before execution",
    async (name, level) => {
      const registry = createToolRegistry();
      let calls = 0;
      registry.register(
        probeTool(name, MAX_BY_TOOL[name], async () => {
          calls += 1;
          return { ok: true };
        })
      );

      const result = await registry.invoke(name, PROBE_INPUT[name], caller(level));
      if (level <= MAX_BY_TOOL[name]) {
        expect(result).toEqual({ ok: true, data: { ok: true } });
        expect(calls).toBe(1);
      } else {
        expect(result).toEqual({ ok: false, code: "FORBIDDEN" });
        expect(calls).toBe(0);
      }
    }
  );

  it("returns UNKNOWN_TOOL for prototype keys without logging them", async () => {
    const registry = createOrganizationalRegistry();
    for (const name of ["__proto__", "constructor", "035550199"]) {
      const result = await registry.invoke(name, { query: SECRET_QUERY }, caller(0));
      expect(result).toEqual({ ok: false, code: "UNKNOWN_TOOL" });
    }
    const text = logText();
    expect(text).not.toContain("__proto__");
    expect(text).not.toContain("constructor");
    expect(text).not.toContain(SECRET_PHONE);
    expect(text).not.toContain(SECRET_QUERY);
    expect(lastMeta().tool).toBe("unknown");
  });

  it("rejects a bad context before the tool name is considered", async () => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register(
      probeTool("search_knowledge", 3, async () => {
        calls += 1;
        return { ok: true };
      })
    );

    const result = await registry.invoke("__proto__", {}, {
      userId: USER_ID,
      permissionLevel: -1,
      requestId: REQUEST_ID,
    });
    expect(result).toMatchObject({ ok: false, code: "INVALID_CONTEXT" });
    expect(calls).toBe(0);
    expect(logText()).not.toContain("__proto__");
  });

  it.each([
    ["level -1", { permissionLevel: -1 }],
    ["level 4", { permissionLevel: 4 }],
    ["level 1.5", { permissionLevel: 1.5 }],
    ["level NaN", { permissionLevel: Number.NaN }],
    ["level null", { permissionLevel: null }],
    ["level string", { permissionLevel: "0" }],
    ["empty userId", { userId: "" }],
    ["blank userId", { userId: "   " }],
    ["requestId with a space", { requestId: "req 1" }],
    ["requestId with Hebrew", { requestId: "שלום" }],
    ["requestId over the cap", { requestId: "a".repeat(REQUEST_ID_MAX + 1) }],
    ["userId over the cap", { userId: "u".repeat(USER_ID_MAX + 1) }],
  ])("rejects %s as INVALID_CONTEXT and does not execute", async (_label, patch) => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register(
      probeTool("search_knowledge", 3, async () => {
        calls += 1;
        return { ok: true };
      })
    );

    const result = await registry.invoke("search_knowledge", {}, { ...caller(0), ...patch });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INVALID_CONTEXT");
      expect(issueKeys(result).every((key) => key === "path" || key === "code")).toBe(true);
      expect(result.issues?.length).toBeGreaterThan(0);
    }
    expect(calls).toBe(0);
    expect(lastMeta().requestId).toBeNull();
    expect(lastMeta().permissionLevel).toBeNull();
    expect(lastMeta().policyId).toBeNull();
    expect(lastMeta().decision).toBeNull();
    expect(lastMeta().reasonCode).toBeNull();
  });

  it("rejects a non-object context and a fake signal", async () => {
    const registry = createOrganizationalRegistry();
    const missing = await registry.invoke("search_knowledge", { query: "hello" }, null);
    const listed = await registry.invoke("search_knowledge", { query: "hello" }, ["not-a-context"]);
    const fakeSignal = await registry.invoke("search_knowledge", { query: "hello" }, {
      ...caller(0),
      signal: { aborted: false },
    });

    for (const result of [missing, listed, fakeSignal]) {
      expect(result).toMatchObject({ ok: false, code: "INVALID_CONTEXT" });
    }
    if (!missing.ok) expect(missing.issues).toEqual([{ path: "$", code: "invalid_type" }]);
    expect(logText()).not.toContain(USER_ID);
  });

  it("reports unknown input keys and bad types as path and code only", async () => {
    const registry = createOrganizationalRegistry();
    const unknownKey = await registry.invoke(
      "search_knowledge",
      { query: "hello", [SECRET_NAME]: "secret" },
      caller(3)
    );
    const badType = await registry.invoke("search_knowledge", { query: 12 }, caller(3));
    const empty = await registry.invoke("search_knowledge", { query: "" }, caller(3));
    const tooLong = await registry.invoke(
      "search_knowledge",
      { query: "a".repeat(SEARCH_QUERY_MAX + 1) },
      caller(3)
    );
    const atCap = await registry.invoke(
      "search_knowledge",
      { query: "a".repeat(SEARCH_QUERY_MAX) },
      caller(3)
    );

    expect(unknownKey).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
      issues: [{ path: "$", code: "unrecognized_keys" }],
    });
    expect(badType).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
      issues: [{ path: "query", code: "invalid_type" }],
    });
    expect(empty).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
      issues: [{ path: "query", code: "too_small" }],
    });
    expect(tooLong).toMatchObject({
      ok: false,
      code: "INVALID_INPUT",
      issues: [{ path: "query", code: "too_big" }],
    });
    expect(atCap).toEqual({ ok: true, data: { matchCount: 0 } });

    const serialized = JSON.stringify([unknownKey, badType, empty, tooLong]);
    expect(serialized).not.toContain(SECRET_NAME);
    expect(serialized).not.toContain("Unrecognized key");
    expect(issueKeys(unknownKey)).toEqual(["path", "code"]);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("rejects a manage_user target of L0 and phone lengths outside 8..15", async () => {
    const registry = createOrganizationalRegistry();
    const peer = await registry.invoke(
      "manage_user",
      { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 0 },
      caller(0)
    );
    const shortPhone = await registry.invoke(
      "manage_user",
      { action: "add", displayName: "Ada", phone: "1234567", targetLevel: 2 },
      caller(0)
    );
    const longPhone = await registry.invoke(
      "manage_user",
      { action: "add", displayName: "Ada", phone: "1".repeat(16), targetLevel: 2 },
      caller(0)
    );
    const minPhone = await registry.invoke(
      "manage_user",
      { action: "add", displayName: "A".repeat(DISPLAY_NAME_MAX), phone: "1".repeat(8), targetLevel: 2 },
      caller(0)
    );
    const longName = await registry.invoke(
      "manage_user",
      { action: "add", displayName: "A".repeat(DISPLAY_NAME_MAX + 1), phone: "1".repeat(8), targetLevel: 2 },
      caller(0)
    );
    const maxPhone = await registry.invoke(
      "manage_user",
      { action: "delete", phone: "1".repeat(15) },
      caller(1)
    );

    expect(peer).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(shortPhone).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(longPhone).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(minPhone).toEqual({ ok: true, data: { outcome: "accepted" } });
    expect(longName).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(maxPhone).toEqual({ ok: true, data: { outcome: "accepted" } });
    if (!peer.ok) {
      expect(peer.issues?.some((issue) => issue.path === "targetLevel")).toBe(true);
      expect(issueKeys(peer).every((key) => key === "path" || key === "code")).toBe(true);
    }
    const serialized = JSON.stringify([peer, shortPhone, longPhone]);
    expect(serialized).not.toContain(SECRET_NAME);
    expect(serialized).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_PHONE);
  });

  it("does not validate input when the role is already forbidden", async () => {
    const registry = createOrganizationalRegistry();
    const result = await registry.invoke(
      "manage_user",
      { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 0 },
      caller(3)
    );
    expect(result).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(lastMeta().policyId).toBeNull();
    expect(lastMeta().decision).toBeNull();
    expect(lastMeta().reasonCode).toBeNull();
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_PHONE);
  });

  it("rejects an output that adds a field or uses a bad type", async () => {
    const registry = createToolRegistry();
    registry.register({
      ...searchKnowledgeTool,
      execute: async () => JSON.parse(`{"matchCount":0,"leaked":${JSON.stringify(SECRET_NAME)}}`),
    });
    const extra = await registry.invoke("search_knowledge", { query: "hello" }, caller(2));

    const typed = createToolRegistry();
    typed.register({
      ...searchKnowledgeTool,
      execute: async () => JSON.parse('{"matchCount":"0"}'),
    });
    const bad = await typed.invoke("search_knowledge", { query: "hello" }, caller(2));

    expect(extra).toMatchObject({
      ok: false,
      code: "INVALID_OUTPUT",
      issues: [{ path: "$", code: "unrecognized_keys" }],
    });
    expect(bad).toMatchObject({
      ok: false,
      code: "INVALID_OUTPUT",
      issues: [{ path: "matchCount", code: "invalid_type" }],
    });
    expect(JSON.stringify(extra)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("stops on an already-aborted signal before input validation and execute", async () => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register({
      ...searchKnowledgeTool,
      execute: async () => {
        calls += 1;
        return { matchCount: 1 };
      },
    });
    const controller = new AbortController();
    controller.abort();

    const result = await registry.invoke("search_knowledge", { query: "" }, caller(0, controller.signal));
    expect(result).toEqual({ ok: false, code: "ABORTED" });
    expect(calls).toBe(0);
  });

  it("maps a handler abort to ABORTED and any other throw to HANDLER_FAILED", async () => {
    const aborted = createToolRegistry();
    const controller = new AbortController();
    aborted.register({
      ...searchKnowledgeTool,
      execute: async () => {
        controller.abort();
        const err = new Error(`cancelled ${SECRET_PHONE} ${SECRET_NAME}`);
        err.name = "AbortError";
        throw err;
      },
    });
    const abortResult = await aborted.invoke(
      "search_knowledge",
      { query: SECRET_QUERY },
      caller(0, controller.signal)
    );

    const failed = createToolRegistry();
    failed.register({
      ...searchKnowledgeTool,
      execute: async () => {
        throw new Error(`boom ${SECRET_PHONE} ${SECRET_NAME}`);
      },
    });
    const failResult = await failed.invoke("search_knowledge", { query: SECRET_QUERY }, caller(0));

    expect(abortResult).toEqual({ ok: false, code: "ABORTED" });
    expect(failResult).toEqual({ ok: false, code: "HANDLER_FAILED" });
    const text = logText();
    expect(text).not.toContain(SECRET_PHONE);
    expect(text).not.toContain(SECRET_NAME);
    expect(text).not.toContain(SECRET_QUERY);
    expect(text).not.toContain(USER_ID);
    expect(JSON.stringify([abortResult, failResult])).not.toContain(SECRET_PHONE);
  });

  it("logs the allow-list and nothing else on a successful call", async () => {
    const registry = createOrganizationalRegistry();
    const result = await registry.invoke(
      "search_knowledge",
      { query: SECRET_QUERY },
      caller(2)
    );

    expect(result).toEqual({ ok: true, data: { matchCount: 0 } });
    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as {
      event: string;
      message: string;
      meta: Record<string, unknown>;
    };
    expect(line.event).toBe("tool_registry_invoke");
    expect(line.message).toBe("Tool invocation finished.");
    expect(Object.keys(line.meta).sort()).toEqual([
      "decision",
      "latencyMs",
      "outcome",
      "permissionLevel",
      "policyId",
      "reasonCode",
      "requestId",
      "sideEffect",
      "tool",
    ]);
    expect(line.meta).toMatchObject({
      tool: "search_knowledge",
      permissionLevel: 2,
      sideEffect: "read",
      outcome: "ok",
      requestId: REQUEST_ID,
      policyId: "search_knowledge.allow",
      decision: "allow",
      reasonCode: "allow",
    });
    expect(typeof line.meta.latencyMs).toBe("number");
    expect(logText()).not.toContain(USER_ID);
    expect(logText()).not.toContain(SECRET_QUERY);
  });

  it("serves stub outputs for every allowed tool and denies the others", async () => {
    const registry = createOrganizationalRegistry();

    expect(await registry.invoke("search_knowledge", { query: "hello" }, caller(3))).toEqual({
      ok: true,
      data: { matchCount: 0 },
    });
    expect(await registry.invoke("get_staff_summary", { date: "today" }, caller(3))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await registry.invoke("get_staff_summary", { date: "today" }, caller(1))).toEqual({
      ok: true,
      data: { scope: "staff", turnCount: 0 },
    });
    expect(await registry.invoke("get_user_history", { displayName: "Ada" }, caller(1))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await registry.invoke("get_user_history", { displayName: "Ada" }, caller(0))).toEqual({
      ok: true,
      data: { matchCount: 0 },
    });
    expect(
      await registry.invoke(
        "ingest_document",
        { uploadJobId: "job-1", classificationLevel: 4 },
        caller(0)
      )
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(
      await registry.invoke(
        "ingest_document",
        { uploadJobId: "job-1", classificationLevel: 2 },
        caller(2)
      )
    ).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(
      await registry.invoke(
        "ingest_document",
        { uploadJobId: "a".repeat(UPLOAD_JOB_ID_MAX), classificationLevel: 1 },
        caller(1)
      )
    ).toEqual({ ok: true, data: { accepted: true } });
    expect(
      await registry.invoke(
        "ingest_document",
        { uploadJobId: "a".repeat(UPLOAD_JOB_ID_MAX + 1), classificationLevel: 1 },
        caller(1)
      )
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(await registry.invoke("manage_user", { action: "list" }, caller(2))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await registry.invoke("manage_user", { action: "list" }, caller(0))).toEqual({
      ok: true,
      data: { outcome: "accepted" },
    });
    expect(await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3))).toEqual({
      ok: true,
      data: { handedOff: true },
    });

    expect(searchKnowledgeTool.sideEffect).toBe("read");
    expect(staffSummaryTool.sideEffect).toBe("read");
    expect(userHistoryTool.sideEffect).toBe("read");
    expect(ingestDocumentTool.sideEffect).toBe("write");
    expect(manageUserTool.sideEffect).toBe("write");
    expect(escalateCrisisTool.sideEffect).toBe("escalate");
  });

  it("denies an L1 document classified above the caller and does not execute", async () => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register({
      ...ingestDocumentTool,
      execute: async () => {
        calls += 1;
        return { accepted: true };
      },
    });

    const denied = await registry.invoke(
      "ingest_document",
      { uploadJobId: "job-1", classificationLevel: 0 },
      caller(1)
    );
    const allowed = await registry.invoke(
      "ingest_document",
      { uploadJobId: "job-1", classificationLevel: 1 },
      caller(1)
    );

    expect(denied).toEqual({
      ok: false,
      code: "POLICY_DENIED",
      policyId: "ingest_document.classification",
      reasonCode: "classification_above_caller",
    });
    expect(allowed).toEqual({ ok: true, data: { accepted: true } });
    expect(calls).toBe(1);
    expect(logText()).not.toContain(USER_ID);
  });

  it("enforces manage_user outranking and leaves delete to the handler", async () => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register({
      ...manageUserTool,
      execute: async () => {
        calls += 1;
        return { outcome: "accepted" as const };
      },
    });

    const peer = await registry.invoke(
      "manage_user",
      { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 1 },
      caller(1)
    );
    const staff = await registry.invoke(
      "manage_user",
      { action: "add", displayName: "Ada", phone: "1".repeat(8), targetLevel: 2 },
      caller(1)
    );
    const adminAddsManager = await registry.invoke(
      "manage_user",
      { action: "add", displayName: "Ada", phone: "1".repeat(8), targetLevel: 1 },
      caller(0)
    );
    const deletion = await registry.invoke(
      "manage_user",
      { action: "delete", phone: SECRET_PHONE },
      caller(1)
    );

    expect(peer).toEqual({
      ok: false,
      code: "POLICY_DENIED",
      policyId: "manage_user.add",
      reasonCode: "target_not_outranked",
    });
    expect(staff).toEqual({ ok: true, data: { outcome: "accepted" } });
    expect(adminAddsManager).toEqual({ ok: true, data: { outcome: "accepted" } });
    expect(deletion).toEqual({ ok: true, data: { outcome: "accepted" } });
    expect(calls).toBe(3);
    expect(lastMeta()).toMatchObject({
      policyId: "manage_user.delete",
      decision: "allow",
      reasonCode: "delete_caller_only",
    });
    expect(JSON.stringify(peer)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(deletion)).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_PHONE);
  });

  it("returns POLICY_ERROR when the evaluator throws and does not execute", async () => {
    const registry = createToolRegistry({
      evaluate() {
        throw new Error(`policy exploded ${SECRET_PHONE} ${SECRET_NAME}`);
      },
    });
    let calls = 0;
    registry.register({
      ...searchKnowledgeTool,
      execute: async () => {
        calls += 1;
        return { matchCount: 1 };
      },
    });

    const result = await registry.invoke("search_knowledge", { query: SECRET_QUERY }, caller(0));
    expect(result).toEqual({ ok: false, code: "POLICY_ERROR" });
    expect(calls).toBe(0);
    expect(lastMeta()).toMatchObject({ decision: "deny", policyId: null, reasonCode: "policy_fault" });
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain("policy exploded");
  });

  it("returns APPROVAL_REQUIRED only from the policy decision, and deny wins", async () => {
    let calls = 0;
    const approving = createToolRegistry({
      evaluate: () => ({
        decision: "require_approval",
        policyId: "search_knowledge.allow",
        reasonCode: "approval_required",
      }),
    });
    approving.register({
      ...searchKnowledgeTool,
      requiresApproval: false,
      execute: async () => {
        calls += 1;
        return { matchCount: 1 };
      },
    });
    const held = await approving.invoke("search_knowledge", { query: "hello" }, caller(3));

    const denying = createToolRegistry({
      evaluate: () => ({
        decision: "deny",
        policyId: "search_knowledge.allow",
        reasonCode: "role_ceiling",
      }),
    });
    denying.register({
      ...searchKnowledgeTool,
      requiresApproval: true,
      execute: async () => {
        calls += 1;
        return { matchCount: 1 };
      },
    });
    const denied = await denying.invoke("search_knowledge", { query: "hello" }, caller(3));

    expect(held).toEqual({
      ok: false,
      code: "APPROVAL_REQUIRED",
      policyId: "search_knowledge.allow",
      reasonCode: "approval_required",
    });
    expect(denied).toEqual({
      ok: false,
      code: "POLICY_DENIED",
      policyId: "search_knowledge.allow",
      reasonCode: "role_ceiling",
    });
    expect(calls).toBe(0);
  });

  it("does not let requiresApproval block escalate_crisis", async () => {
    const registry = createToolRegistry();
    let calls = 0;
    registry.register({
      ...escalateCrisisTool,
      requiresApproval: true,
      execute: async () => {
        calls += 1;
        return { handedOff: true };
      },
    });

    const result = await registry.invoke(
      "escalate_crisis",
      { reason: "distress", note: SECRET_NAME },
      caller(3)
    );
    expect(result).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(calls).toBe(0);

    const allowed = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(allowed).toEqual({ ok: true, data: { handedOff: true } });
    expect(calls).toBe(1);
    expect(lastMeta()).toMatchObject({
      policyId: "escalate_crisis.unconditional",
      decision: "allow",
      reasonCode: "allow",
    });
  });
});
