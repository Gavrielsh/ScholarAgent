// Tests for tools.ts and guards.ts: exact tier validation, the policy engine,
// the registry and invoke path, the six tools, the production registry, and
// the live wiring (transactions, the summary model, alerts, and retrieval are
// mocked).

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { withRlsTransaction, withUserTransaction } from "@/lib/core/db";
import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { decideApproval, MemoryApprovalStore } from "@/lib/domain/agent/approvals";
import { acknowledgeCrisis, MemoryCrisisStore } from "@/lib/domain/agent/crisis";
import {
  isAccessLevel,
  isRecord,
  isThenable,
  POLICY_ID_PATTERN,
  readActor,
  USER_ID_MAX,
} from "@/lib/domain/agent/guards";
import {
  applyPrecedence,
  buildProductionRegistry,
  classificationCoversCaller,
  createOrganizationalRegistry,
  createToolRegistry,
  DISPLAY_NAME_MAX,
  escalateCrisisTool,
  escalateDistress,
  evaluatePolicy,
  getLiveToolRegistry,
  ingestDocumentTool,
  manageUserTool,
  operationalRequestId,
  ORGANIZATIONAL_TOOLS,
  outranksManagedLevel,
  type PolicyDecision,
  type ProductionPorts,
  REQUEST_ID_MAX,
  rolesForMaxPermission,
  SEARCH_QUERY_MAX,
  searchKnowledgeTool,
  staffSummaryTool,
  TOOL_NAMES,
  type ToolContext,
  type ToolName,
  type ToolRegistration,
  type ToolResult,
  UPLOAD_JOB_ID_MAX,
  userHistoryTool,
} from "@/lib/domain/agent/tools";
import { getLlmAdapter } from "@/lib/domain/chat/llm";
import { fetchTodayChatHistoryForPhone, findUsersByDisplayName } from "@/lib/domain/chat/session/adminHistory";
import {
  retrieveSimilarDocuments,
  retrieveSimilarDocumentsBypassRls,
} from "@/lib/domain/ingestion/retrieval";
import { enqueueHttpUploadJob } from "@/lib/domain/ingestion/worker";
import { sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import { canClassifyAtLevel, listResponderPhones } from "@/lib/security/auth";

jest.mock("@/lib/core/db", () => ({
  ...jest.requireActual("@/lib/core/db"),
  withUserTransaction: jest.fn(),
  withRlsTransaction: jest.fn(),
}));
jest.mock("@/lib/security/auth", () => ({
  ...jest.requireActual("@/lib/security/auth"),
  listResponderPhones: jest.fn(),
}));
jest.mock("@/lib/domain/whatsapp/client", () => ({
  ...jest.requireActual("@/lib/domain/whatsapp/client"),
  sendWhatsAppTextMessage: jest.fn(),
}));
jest.mock("@/lib/domain/ingestion/retrieval", () => ({
  ...jest.requireActual("@/lib/domain/ingestion/retrieval"),
  retrieveSimilarDocuments: jest.fn(),
  retrieveSimilarDocumentsBypassRls: jest.fn(),
}));
jest.mock("@/lib/domain/ingestion/worker", () => ({ enqueueHttpUploadJob: jest.fn() }));
jest.mock("@/lib/domain/chat/llm", () => ({
  ...jest.requireActual("@/lib/domain/chat/llm"),
  getLlmAdapter: jest.fn(),
}));
jest.mock("@/lib/domain/chat/session/adminHistory", () => ({
  ...jest.requireActual("@/lib/domain/chat/session/adminHistory"),
  findUsersByDisplayName: jest.fn(),
  fetchTodayChatHistoryForPhone: jest.fn(),
}));

describe("agent guards", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const NOT_TIERS: unknown[] = [-1, 4, null, undefined, "0", 0.5, Number.NaN, true, [], {}];

  it("accepts exactly 0, 1, 2, and 3 as a tier", () => {
    for (const level of [0, 1, 2, 3]) expect(isAccessLevel(level)).toBe(true);
    for (const value of NOT_TIERS) expect(isAccessLevel(value)).toBe(false);
  });

  it("rejects -1 and null before any <= comparison can treat them as privileged", async () => {
    for (const permissionLevel of [-1, null]) {
      expect(-1 <= 0 && (null as unknown as number) <= 0).toBe(true);
      const ctx = { userId: "user-1", permissionLevel, requestId: "req-1" };
      expect(evaluatePolicy("search_knowledge", { query: "q" }, ctx, searchKnowledgeTool)).toMatchObject({
        decision: "deny",
        reasonCode: "invalid_context",
      });
      expect(await createOrganizationalRegistry().invoke("search_knowledge", { query: "q" }, ctx)).toMatchObject({
        ok: false,
        code: "INVALID_CONTEXT",
      });
      expect(await decideApproval(new MemoryApprovalStore(), "id", "approved", ctx)).toEqual({
        ok: false,
        code: "INVALID_CONTEXT",
      });
      expect(await acknowledgeCrisis(new MemoryCrisisStore(), "id", ctx)).toMatchObject({ ok: false });
    }
  });

  it("treats only plain objects as records and only objects with then as thenables", () => {
    expect(isRecord({})).toBe(true);
    for (const value of [null, [], "x", 1, undefined]) expect(isRecord(value)).toBe(false);
    expect(isThenable(Promise.resolve(1))).toBe(true);
    expect(isThenable({ then: () => undefined })).toBe(true);
    for (const value of [null, 1, { then: 1 }, "then"]) expect(isThenable(value)).toBe(false);
  });

  it("reads an actor only with an opaque, non-blank id inside the shared cap", () => {
    expect(readActor({ userId: "u-1", permissionLevel: 0 })).toEqual({ userId: "u-1", permissionLevel: 0 });
    expect(readActor({ userId: "u".repeat(USER_ID_MAX), permissionLevel: 3 })).not.toBeNull();
    for (const ctx of [
      { userId: "u".repeat(USER_ID_MAX + 1), permissionLevel: 0 },
      { userId: "", permissionLevel: 0 },
      { userId: " \t", permissionLevel: 0 },
      { userId: 7, permissionLevel: 0 },
      { userId: "u-1", permissionLevel: -1 },
      { userId: "u-1", permissionLevel: null },
      null,
      [],
    ]) {
      expect(readActor(ctx)).toBeNull();
    }
  });

  it("applies the same user id cap to the tool context, approvers, and responders", async () => {
    const longId = "u".repeat(USER_ID_MAX + 1);
    const registry = createOrganizationalRegistry();
    expect(
      await registry.invoke("search_knowledge", { query: "q" }, { userId: longId, permissionLevel: 0, requestId: "r" })
    ).toMatchObject({ ok: false, code: "INVALID_CONTEXT" });
    expect(
      await decideApproval(new MemoryApprovalStore(), "id", "approved", { userId: longId, permissionLevel: 0 })
    ).toEqual({ ok: false, code: "INVALID_CONTEXT" });
    expect(await acknowledgeCrisis(new MemoryCrisisStore(), "id", { userId: longId, permissionLevel: 0 })).toMatchObject({
      ok: false,
    });
  });

  it("matches only closed dotted policy ids", () => {
    expect(POLICY_ID_PATTERN.test("search_knowledge.allow")).toBe(true);
    for (const value of ["", "Search", "+972501234567", "a b", "x-y"]) {
      expect(POLICY_ID_PATTERN.test(value)).toBe(false);
    }
  });
});

describe("policy engine", () => {
  const LEVELS = [0, 1, 2, 3] as const;
  const SECRET_QUERY = "OMEGA-7741 secret query";
  const SECRET_PHONE = "035550199";
  const SECRET_NAME = "יעל לוינסקי";

  function ctx(permissionLevel: number) {
    return { userId: "user-DO-NOT-LOG", permissionLevel, requestId: "req-1" };
  }

  function decisionText(decision: PolicyDecision): string {
    return JSON.stringify(decision);
  }

  it("uses the same classification comparison as the live upload helper", () => {
    for (const caller of LEVELS) {
      for (const target of LEVELS) {
        expect(classificationCoversCaller(target, caller)).toBe(
          canClassifyAtLevel({ userId: "u", permissionLevel: caller, roleName: "r" }, target)
        );
      }
    }
  });

  it("is the one outranking rule: L0 manages L1–L3, an L1 never touches L0 or a peer L1", () => {
    expect([0, 1, 2, 3].map((target) => outranksManagedLevel(0, target as AccessLevel))).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect([0, 1, 2, 3].map((target) => outranksManagedLevel(1, target as AccessLevel))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    for (const requester of LEVELS) {
      for (const target of LEVELS) {
        if (target <= requester) expect(outranksManagedLevel(requester, target)).toBe(false);
      }
    }
  });

  it("lets deny win over require_approval and over the metadata flag", () => {
    const denied: PolicyDecision = Object.freeze({
      decision: "deny",
      policyId: "manage_user.add",
      reasonCode: "target_not_outranked",
    });
    const allowed: PolicyDecision = Object.freeze({
      decision: "allow",
      policyId: "search_knowledge.allow",
      reasonCode: "allow",
    });
    const held: PolicyDecision = Object.freeze({
      decision: "require_approval",
      policyId: "manage_user.add",
      reasonCode: "approval_required",
    });

    expect(applyPrecedence(denied, true)).toBe(denied);
    expect(applyPrecedence(held, false).decision).toBe("require_approval");
    expect(applyPrecedence(allowed, true)).toEqual({
      decision: "require_approval",
      policyId: "search_knowledge.allow",
      reasonCode: "approval_required",
    });
    expect(applyPrecedence(allowed, false)).toBe(allowed);
  });

  it("does not mutate the input or the context", () => {
    const input = Object.freeze({ query: SECRET_QUERY, [SECRET_NAME]: "secret" });
    const caller = Object.freeze(ctx(1));
    const beforeInput = JSON.stringify(input);
    const beforeCaller = JSON.stringify(caller);

    const decision = evaluatePolicy("search_knowledge", searchKnowledgeTool, input, caller);

    expect(decision).toEqual({
      decision: "deny",
      policyId: "search_knowledge.input",
      reasonCode: "unexpected_field",
    });
    expect(Object.isFrozen(decision)).toBe(true);
    expect(JSON.stringify(input)).toBe(beforeInput);
    expect(JSON.stringify(caller)).toBe(beforeCaller);
    expect(decisionText(decision)).not.toContain(SECRET_QUERY);
    expect(decisionText(decision)).not.toContain(SECRET_NAME);
  });

  it("denies a tampered context, an unknown tool, and a mismatched name without throwing", () => {
    for (const permissionLevel of [-1, 4, 1.5, Number.NaN, null, "0"]) {
      const decision = evaluatePolicy("search_knowledge", searchKnowledgeTool, { query: "q" }, ctx(permissionLevel as number));
      expect(decision).toEqual({
        decision: "deny",
        policyId: "default.invalid_context",
        reasonCode: "invalid_context",
      });
    }
    expect(evaluatePolicy("__proto__", { name: "__proto__" }, {}, ctx(0))).toEqual({
      decision: "deny",
      policyId: "default.unknown_tool",
      reasonCode: "unknown_tool",
    });
    expect(evaluatePolicy("constructor", { name: "constructor" }, {}, ctx(0)).reasonCode).toBe("unknown_tool");
    expect(evaluatePolicy("ingest_document", searchKnowledgeTool, { query: "q" }, ctx(0))).toEqual({
      decision: "deny",
      policyId: "default.metadata_mismatch",
      reasonCode: "metadata_mismatch",
    });
    expect(evaluatePolicy("search_knowledge", null, { query: "q" }, ctx(0)).reasonCode).toBe("unknown_tool");
  });

  it("allows search for every tier and staff summary only for L0 and L1", () => {
    for (const level of LEVELS) {
      expect(
        evaluatePolicy("search_knowledge", searchKnowledgeTool, { query: SECRET_QUERY }, ctx(level)).decision
      ).toBe("allow");
    }
    expect(evaluatePolicy("get_staff_summary", staffSummaryTool, { date: "today" }, ctx(0)).decision).toBe("allow");
    expect(evaluatePolicy("get_staff_summary", staffSummaryTool, { date: "today" }, ctx(1)).decision).toBe("allow");
    expect(evaluatePolicy("get_staff_summary", staffSummaryTool, { date: "today" }, ctx(2))).toEqual({
      decision: "deny",
      policyId: "get_staff_summary.role",
      reasonCode: "role_ceiling",
    });
    const wrongDate = evaluatePolicy("get_staff_summary", staffSummaryTool, { date: "yesterday" }, ctx(0));
    expect(wrongDate.reasonCode).toBe("unknown_action");
    expect(decisionText(wrongDate)).not.toContain("yesterday");
    const scoped = evaluatePolicy(
      "get_staff_summary",
      staffSummaryTool,
      { date: "today", [SECRET_NAME]: "all" },
      ctx(0)
    );
    expect(scoped.reasonCode).toBe("unexpected_field");
    expect(decisionText(scoped)).not.toContain(SECRET_NAME);
  });

  it("allows per-user history only for L0", () => {
    expect(
      evaluatePolicy("get_user_history", userHistoryTool, { displayName: SECRET_NAME }, ctx(0)).decision
    ).toBe("allow");
    for (const level of [1, 2, 3] as const) {
      expect(evaluatePolicy("get_user_history", userHistoryTool, { displayName: SECRET_NAME }, ctx(level))).toEqual({
        decision: "deny",
        policyId: "get_user_history.role",
        reasonCode: "role_ceiling",
      });
    }
    const decision = evaluatePolicy("get_user_history", userHistoryTool, { displayName: SECRET_NAME }, ctx(0));
    expect(decisionText(decision)).not.toContain(SECRET_NAME);
  });

  it("denies a classification above the caller and does not clamp it", () => {
    expect(
      evaluatePolicy("ingest_document", ingestDocumentTool, { uploadJobId: "job-1", classificationLevel: 0 }, ctx(1))
    ).toEqual({
      decision: "deny",
      policyId: "ingest_document.classification",
      reasonCode: "classification_above_caller",
    });
    for (const classificationLevel of [1, 2, 3] as const) {
      expect(
        evaluatePolicy(
          "ingest_document",
          ingestDocumentTool,
          { uploadJobId: "job-1", classificationLevel },
          ctx(1)
        ).decision
      ).toBe("allow");
    }
    expect(
      evaluatePolicy("ingest_document", ingestDocumentTool, { uploadJobId: "job-1", classificationLevel: 0 }, ctx(0))
        .decision
    ).toBe("allow");
    expect(
      evaluatePolicy("ingest_document", ingestDocumentTool, { uploadJobId: "job-1", classificationLevel: 0 }, ctx(2))
        .reasonCode
    ).toBe("role_ceiling");
    expect(
      evaluatePolicy("ingest_document", ingestDocumentTool, { uploadJobId: "job-1", classificationLevel: 4 }, ctx(0))
        .reasonCode
    ).toBe("unknown_action");
  });

  it("outranks on add, allows list, and does not judge a delete target", () => {
    expect(
      evaluatePolicy(
        "manage_user",
        manageUserTool,
        { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 1 },
        ctx(1)
      )
    ).toEqual({
      decision: "deny",
      policyId: "manage_user.add",
      reasonCode: "target_not_outranked",
    });
    expect(
      evaluatePolicy(
        "manage_user",
        manageUserTool,
        { action: "add", displayName: "Ada", phone: "11111111", targetLevel: 2 },
        ctx(1)
      ).decision
    ).toBe("allow");
    expect(
      evaluatePolicy(
        "manage_user",
        manageUserTool,
        { action: "add", displayName: "Ada", phone: "11111111", targetLevel: 1 },
        ctx(0)
      ).decision
    ).toBe("allow");
    expect(
      evaluatePolicy(
        "manage_user",
        manageUserTool,
        { action: "add", displayName: "Ada", phone: "11111111", targetLevel: 0 },
        ctx(0)
      ).reasonCode
    ).toBe("target_level_invalid");
    expect(evaluatePolicy("manage_user", manageUserTool, { action: "list" }, ctx(0)).decision).toBe("allow");
    expect(evaluatePolicy("manage_user", manageUserTool, { action: "list" }, ctx(1))).toEqual({
      decision: "deny",
      policyId: "manage_user.list",
      reasonCode: "role_ceiling",
    });
    expect(evaluatePolicy("manage_user", manageUserTool, { action: "delete", phone: SECRET_PHONE }, ctx(1))).toEqual({
      decision: "allow",
      policyId: "manage_user.delete",
      reasonCode: "delete_caller_only",
    });
    expect(evaluatePolicy("manage_user", manageUserTool, { action: "promote" }, ctx(0)).reasonCode).toBe(
      "unknown_action"
    );
    expect(evaluatePolicy("manage_user", manageUserTool, { action: "list" }, ctx(2)).reasonCode).toBe("role_ceiling");

    const denied = evaluatePolicy(
      "manage_user",
      manageUserTool,
      { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 1 },
      ctx(1)
    );
    expect(decisionText(denied)).not.toContain(SECRET_NAME);
    expect(decisionText(denied)).not.toContain(SECRET_PHONE);
  });

  it("allows crisis for every valid tier and never asks for approval", () => {
    const meta = { ...escalateCrisisTool, requiresApproval: true };
    for (const level of LEVELS) {
      const decision = evaluatePolicy(
        "escalate_crisis",
        meta,
        { reason: "nope", phone: SECRET_PHONE, note: SECRET_NAME },
        ctx(level)
      );
      expect(decision).toEqual({
        decision: "allow",
        policyId: "escalate_crisis.unconditional",
        reasonCode: "allow",
      });
      expect(decisionText(decision)).not.toContain(SECRET_PHONE);
      expect(decisionText(decision)).not.toContain(SECRET_NAME);
    }
  });
});

describe("tool registry", () => {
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
    manage_user: { action: "add", displayName: "Ada", phone: "11111111", targetLevel: 3 },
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
      "fault",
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
      data: { userFound: false, messageCount: 0 },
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

  it("does not hold a call on a policy require_approval decision, and deny still wins", async () => {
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

    expect(held).toEqual({ ok: true, data: { matchCount: 1 } });
    expect(denied).toEqual({
      ok: false,
      code: "POLICY_DENIED",
      policyId: "search_knowledge.allow",
      reasonCode: "role_ceiling",
    });
    expect(calls).toBe(1);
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

describe("production organizational registry", () => {
  const USER_ID = "11111111-1111-4111-8111-111111111111";
  const SECRET_PHONE = "035550199";
  const NOW = 1_700_000_100_000;
  const MIDNIGHT = 1_700_000_000_000;

  function caller(level: 0 | 1 | 2 | 3): ToolContext {
    return { userId: USER_ID, permissionLevel: level, requestId: "req-1" };
  }

  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function ports(overrides: Partial<ProductionPorts> = {}): ProductionPorts {
    return {
      retrieve: async () => 2,
      loadStaffDay: async () => ({
        windowStart: MIDNIGHT,
        turns: [
          { userId: USER_ID, permissionLevel: 2, occurredAt: MIDNIGHT + 10 },
          { userId: "other", permissionLevel: 3, occurredAt: MIDNIGHT + 20 },
        ],
        transcript: "=== staff (L2) ===\n[user] hello",
      }),
      userHistory: async () => ({ userFound: false, messageCount: 0 }),
      listUsers: async () => [{ phone: SECRET_PHONE, displayName: "יעל", permissionLevel: 2 }],
      addUser: async () => true,
      deleteUser: async () => "deleted",
      acceptUpload: async () => undefined,
      ...overrides,
    };
  }

  it("advertises action-level approval only on the ingest tool", () => {
    expect(manageUserTool.requiresApproval).toBe(false);
    expect(ingestDocumentTool.requiresApproval).toBe(false);
    expect(manageUserTool.approvalScope).toBeUndefined();
    expect(ingestDocumentTool.approvalScope).toBe("action");
    const listed = createOrganizationalRegistry().listToolsForRole(0);
    expect(listed.find((tool) => tool.name === "manage_user")?.approvalScope).toBeUndefined();
    expect(listed.find((tool) => tool.name === "ingest_document")?.approvalScope).toBe("action");
  });

  it("counts only RLS-scoped retrieval and never reaches the bypass path", async () => {
    const source = readFileSync(join(process.cwd(), "lib/domain/agent/tools.ts"), "utf8");
    expect(source).not.toContain("Bypass");
    let seenLevel = -1;
    const registry = buildProductionRegistry({
      ports: ports({
        retrieve: async (_query, level) => {
          seenLevel = level;
          return 3;
        },
      }),
    });
    expect(await registry.invoke("search_knowledge", { query: "hello" }, caller(2))).toEqual({
      ok: true,
      data: { matchCount: 3 },
    });
    expect(seenLevel).toBe(2);
  });

  it("builds the staff summary and its transcript from one load, from local midnight", async () => {
    const loads: number[] = [];
    const registry = buildProductionRegistry({
      ports: ports({
        loadStaffDay: async (level) => {
          loads.push(level);
          return ports().loadStaffDay(level);
        },
      }),
      reportNow: () => NOW,
    });
    const summary = await registry.invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(loads).toEqual([1]);
    expect(summary).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 2,
        activeUsersCount: 2,
        byPermissionLevel: { "2": 1, "3": 1 },
        windowStart: MIDNIGHT,
        windowEnd: NOW,
        generatedAt: NOW,
        transcript: "=== staff (L2) ===\n[user] hello",
      },
    });

    const failing = buildProductionRegistry({
      ports: ports({
        loadStaffDay: async () => {
          throw new Error(`db down ${SECRET_PHONE}`);
        },
      }),
    });
    const failed = await failing.invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(failed).toEqual({ ok: false, code: "HANDLER_FAILED" });
    expect(JSON.stringify(failed)).not.toContain(SECRET_PHONE);
  });

  it("tells a missing user apart from a user who was silent today", async () => {
    const statuses = [
      { userFound: false, messageCount: 0 },
      { userFound: true, messageCount: 0 },
      { userFound: true, messageCount: 2, transcript: "[09:00] משתמש: שלום" },
    ];
    for (const status of statuses) {
      const registry = buildProductionRegistry({ ports: ports({ userHistory: async () => status }) });
      expect(await registry.invoke("get_user_history", { displayName: "יעל" }, caller(0))).toEqual({
        ok: true,
        data: status,
      });
    }
  });

  it("denies the directory to L1 in the policy, before the handler runs", async () => {
    let listed = 0;
    const registry = buildProductionRegistry({
      ports: ports({
        listUsers: async () => {
          listed += 1;
          return [{ phone: SECRET_PHONE, displayName: "יעל", permissionLevel: 2 }];
        },
      }),
    });
    expect(await registry.invoke("manage_user", { action: "list" }, caller(1))).toEqual({
      ok: false,
      code: "POLICY_DENIED",
      policyId: "manage_user.list",
      reasonCode: "role_ceiling",
    });
    expect(listed).toBe(0);
    expect(await registry.invoke("manage_user", { action: "list" }, caller(0))).toMatchObject({
      ok: true,
      data: { outcome: "accepted", directory: [{ phone: SECRET_PHONE }] },
    });
  });

  it("adds and deletes directly for L0 and L1 and reports each outcome", async () => {
    const registry = buildProductionRegistry({
      ports: ports({
        addUser: async (phone) => phone !== SECRET_PHONE,
        deleteUser: async (phone) => (phone === SECRET_PHONE ? "not_found" : "forbidden"),
      }),
    });
    const add = { action: "add" as const, displayName: "Ada", phone: "0541234567", targetLevel: 2 as const };
    for (const level of [0, 1] as const) {
      expect(await registry.invoke("manage_user", add, caller(level))).toEqual({
        ok: true,
        data: { outcome: "accepted" },
      });
    }
    expect(await registry.invoke("manage_user", { ...add, phone: SECRET_PHONE }, caller(0))).toEqual({
      ok: true,
      data: { outcome: "denied" },
    });
    expect(await registry.invoke("manage_user", { action: "delete", phone: SECRET_PHONE }, caller(1))).toEqual({
      ok: true,
      data: { outcome: "not_found" },
    });
    expect(await registry.invoke("manage_user", { action: "delete", phone: "0541234567" }, caller(1))).toEqual({
      ok: true,
      data: { outcome: "denied" },
    });
  });
});

describe("live operations wiring", () => {
  const LIVE_USER = "11111111-1111-4111-8111-111111111111";
  const LIVE_ESCALATION = "44444444-4444-4444-8444-444444444444";
  const REQUESTER_PHONE = "972509999999";
  const RESPONDER_PHONES = ["972500000001", "972500000002"];
  const VERBATIM = "עושים לי חרם בעבודה, המספר שלי 0509999999";
  const REDACTED = "עושים לי חרם בעבודה, המספר שלי [PHONE_REDACTED]";
  const SUMMARY = "הפונה מתאר חרם בעבודה. אין סימן לסכנה מיידית.";

  type Handler = (text: string, params: unknown[]) => unknown[] | undefined;

  interface LiveTx {
    userId?: string;
    level: number;
    sql: string[];
    params: unknown[][];
  }

  /** Routes the live transaction helpers to an in-memory handler and records each boundary. */
  function routeTransactions(handler: Handler) {
    const opened: LiveTx[] = [];
    const client = (tx: LiveTx) => ({
      async query(text: string, params: unknown[] = []) {
        tx.sql.push(text);
        tx.params.push(params);
        const rows = handler(text, params) ?? [];
        return { rows, rowCount: rows.length };
      },
    });
    jest.mocked(withUserTransaction).mockImplementation(async (userId, level, fn) => {
      const tx: LiveTx = { userId, level, sql: [], params: [] };
      opened.push(tx);
      return fn(client(tx) as never);
    });
    jest.mocked(withRlsTransaction).mockImplementation(async (level, fn) => {
      const tx: LiveTx = { level, sql: [], params: [] };
      opened.push(tx);
      return fn(client(tx) as never);
    });
    return opened;
  }

  const insertsReceipt: Handler = (text) =>
    text.includes("INSERT INTO crisis_escalations") ? [{ escalation_id: LIVE_ESCALATION, status: "open" }] : [];

  function distress(level: 0 | 1 | 2 | 3, messageId: string | null = "wamid-1") {
    return {
      userId: LIVE_USER,
      permissionLevel: level,
      messageId,
      phone: REQUESTER_PHONE,
      displayName: "יעל לוינסקי",
      verbatimText: VERBATIM,
      redactedText: REDACTED,
    };
  }

  function liveCaller(level: 0 | 1 | 2 | 3, requestId = "req-live") {
    return { userId: LIVE_USER, permissionLevel: level, requestId };
  }

  let generateText: jest.Mock;
  let errorSpy: jest.SpyInstance;

  function errorLines(): Array<{ event: string; message: string; meta?: Record<string, unknown> }> {
    return errorSpy.mock.calls.map((call) => JSON.parse(String(call[0])));
  }

  beforeEach(() => {
    jest.mocked(withUserTransaction).mockReset();
    jest.mocked(withRlsTransaction).mockReset();
    jest.mocked(listResponderPhones).mockReset().mockResolvedValue([...RESPONDER_PHONES]);
    jest.mocked(sendWhatsAppTextMessage).mockReset().mockResolvedValue(undefined);
    jest.mocked(retrieveSimilarDocuments).mockReset().mockResolvedValue([]);
    jest.mocked(retrieveSimilarDocumentsBypassRls).mockReset();
    jest.mocked(enqueueHttpUploadJob).mockReset().mockResolvedValue("job");
    jest.mocked(findUsersByDisplayName).mockReset();
    jest.mocked(fetchTodayChatHistoryForPhone).mockReset();
    generateText = jest.fn().mockResolvedValue(SUMMARY);
    jest.mocked(getLlmAdapter).mockReset().mockReturnValue({ generateText } as never);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("keeps a safe message id, hashes an unsafe one, and gives a missing id a fresh UUID", () => {
    expect(operationalRequestId("wamid_ABC-123")).toBe("wamid_ABC-123");
    for (const unsafe of [`+${REQUESTER_PHONE}`, "a".repeat(65), "x y"]) {
      const id = operationalRequestId(unsafe);
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).not.toContain(REQUESTER_PHONE);
    }
    expect(operationalRequestId("x y")).toBe(operationalRequestId("x y"));
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    for (const missing of [null, undefined, ""]) expect(operationalRequestId(missing)).toMatch(uuid);
    expect(operationalRequestId(null)).not.toBe(operationalRequestId(null));
  });

  it("does not record or alert for an L0 or L1 requester", async () => {
    const opened = routeTransactions(insertsReceipt);
    for (const level of [0, 1] as const) {
      expect(await escalateDistress(distress(level))).toBe("not_escalated");
    }
    expect(opened).toEqual([]);
    expect(listResponderPhones).not.toHaveBeenCalled();
    expect(sendWhatsAppTextMessage).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
  });

  it("records one receipt as the requester and alerts every L0 and L1 once with name, phone, summary, and text", async () => {
    const opened = routeTransactions(insertsReceipt);
    expect(await escalateDistress(distress(3))).toBe("alerted");

    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ userId: LIVE_USER, level: 3 });
    expect(opened[0].params[0]).toEqual([LIVE_USER, 3, "wamid-1"]);
    expect(JSON.stringify(opened.map((tx) => tx.params))).not.toContain(REQUESTER_PHONE);

    expect(generateText).toHaveBeenCalledTimes(1);
    const prompt = JSON.stringify(generateText.mock.calls[0][0].messages);
    expect(prompt).toContain("[PHONE_REDACTED]");
    expect(prompt).not.toContain("0509999999");

    const sends = jest.mocked(sendWhatsAppTextMessage).mock.calls.map((call) => call[0]);
    expect(sends.map((send) => send.to).sort()).toEqual(RESPONDER_PHONES);
    const body = sends[0].body;
    expect(body).toContain("יעל לוינסקי");
    expect(body).toContain(REQUESTER_PHONE);
    expect(body).toContain(SUMMARY);
    expect(body).toContain(VERBATIM);
    expect(sends.every((send) => send.body === body)).toBe(true);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("0509999999");
  });

  it("sends every alert in parallel rather than one after another", async () => {
    routeTransactions(insertsReceipt);
    const releases: Array<() => void> = [];
    jest.mocked(sendWhatsAppTextMessage).mockImplementation(
      () => new Promise<void>((resolve) => releases.push(resolve))
    );
    const pending = escalateDistress(distress(2));
    for (let attempt = 0; attempt < 20 && releases.length < 2; attempt += 1) await Promise.resolve();
    expect(releases).toHaveLength(2);
    releases.forEach((release) => release());
    expect(await pending).toBe("alerted");
  });

  it("does not alert twice for a retried message", async () => {
    routeTransactions((text) =>
      text.includes("WHERE request_id = $1") ? [{ escalation_id: LIVE_ESCALATION, status: "open" }] : []
    );
    expect(await escalateDistress(distress(3))).toBe("duplicate");
    expect(sendWhatsAppTextMessage).not.toHaveBeenCalled();
  });

  it("still alerts when the receipt cannot be stored, and logs crisis_store_failed", async () => {
    jest.mocked(withUserTransaction).mockRejectedValue(new Error("db down"));
    expect(await escalateDistress(distress(2, null))).toBe("alerted");
    expect(sendWhatsAppTextMessage).toHaveBeenCalledTimes(2);
    expect(errorLines().map((line) => line.event)).toContain("crisis_store_failed");
    const result = await getLiveToolRegistry().invoke("escalate_crisis", { reason: "distress" }, liveCaller(2));
    expect(result).toEqual({ ok: true, data: { handedOff: true, fault: "store_fault" } });
  });

  it("logs crisis_no_responders and sends nothing when no L0 or L1 phone exists", async () => {
    routeTransactions(insertsReceipt);
    jest.mocked(listResponderPhones).mockResolvedValue([]);
    expect(await escalateDistress(distress(3))).toBe("no_responders");
    expect(errorLines().map((line) => line.event)).toEqual(["crisis_no_responders"]);
    expect(sendWhatsAppTextMessage).not.toHaveBeenCalled();
  });

  it("reports alert_failed when every send fails, without logging a raw phone", async () => {
    routeTransactions(insertsReceipt);
    jest.mocked(sendWhatsAppTextMessage).mockRejectedValue(new Error("send failed"));
    expect(await escalateDistress(distress(3))).toBe("alert_failed");
    const events = errorLines().map((line) => line.event);
    expect(events.filter((event) => event === "crisis_alert_send_failed")).toHaveLength(2);
    expect(events).toContain("crisis_alert_failed");
    const logged = JSON.stringify(errorSpy.mock.calls);
    for (const phone of RESPONDER_PHONES) expect(logged).not.toContain(phone);
  });

  it("counts a partial delivery as alerted", async () => {
    routeTransactions(insertsReceipt);
    jest
      .mocked(sendWhatsAppTextMessage)
      .mockImplementation(async ({ to }) => (to === RESPONDER_PHONES[0] ? undefined : Promise.reject(new Error("x"))));
    expect(await escalateDistress(distress(3))).toBe("alerted");
    expect(errorLines().map((line) => line.event)).toEqual(["crisis_alert_send_failed"]);
  });

  it("falls back to a fixed summary when the model fails, and still alerts", async () => {
    routeTransactions(insertsReceipt);
    generateText.mockRejectedValue(new Error("model down"));
    expect(await escalateDistress(distress(3))).toBe("alerted");
    const body = jest.mocked(sendWhatsAppTextMessage).mock.calls[0][0].body;
    expect(body).toContain("לא ניתן היה להפיק סיכום אוטומטי");
    expect(body).toContain(VERBATIM);
    expect(errorLines().map((line) => line.event)).toContain("crisis_summary_failed");
  });

  it("counts search hits through RLS retrieval at the caller's tier and never the bypass path", async () => {
    jest.mocked(retrieveSimilarDocuments).mockResolvedValue([{}, {}] as never);
    const result = await getLiveToolRegistry().invoke("search_knowledge", { query: "hello" }, liveCaller(2));
    expect(result).toEqual({ ok: true, data: { matchCount: 2 } });
    expect(retrieveSimilarDocuments).toHaveBeenCalledWith("hello", 2);
    expect(retrieveSimilarDocumentsBypassRls).not.toHaveBeenCalled();
  });

  it("loads the staff summary in one RLS transaction at the caller's tier, user turns from midnight", async () => {
    const midnight = Date.now() - 60_000;
    const opened = routeTransactions((text) => {
      if (text.includes("AS window_start")) return [{ window_start: String(midnight) }];
      if (text.includes("FROM chat_history")) {
        return [
          {
            user_id: "u-2",
            phone_number: "972500000002",
            display_name: "Dana",
            permission_level: 2,
            role: "user",
            content: "need help with the schedule",
            occurred_at: new Date(midnight + 1_000),
          },
        ];
      }
      return [];
    });
    const result = await getLiveToolRegistry().invoke("get_staff_summary", { date: "today" }, liveCaller(1));
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ level: 1 });
    expect(withUserTransaction).not.toHaveBeenCalled();
    const rowsSql = opened[0].sql.find((text) => text.includes("FROM chat_history")) ?? "";
    expect(rowsSql).toContain("ch.role = 'user'");
    expect(opened[0].params[1]?.[0]).toEqual([2, 3]);
    expect(result).toMatchObject({
      ok: true,
      data: { scope: "staff", turnCount: 1, activeUsersCount: 1, windowStart: midnight },
    });
    expect(result.ok && (result.data as { transcript: string }).transcript).toContain("need help with the schedule");
  });

  it("returns user-history status and transcript from one lookup", async () => {
    const registry = getLiveToolRegistry();
    jest.mocked(findUsersByDisplayName).mockResolvedValueOnce([]);
    expect(await registry.invoke("get_user_history", { displayName: "Ghost" }, liveCaller(0))).toEqual({
      ok: true,
      data: { userFound: false, messageCount: 0 },
    });
    expect(fetchTodayChatHistoryForPhone).not.toHaveBeenCalled();

    const user = { userId: "u-9", phoneNumber: "972500000009", displayName: "Dana", permissionLevel: 2 as const };
    jest.mocked(findUsersByDisplayName).mockResolvedValue([user]);
    jest.mocked(fetchTodayChatHistoryForPhone).mockResolvedValueOnce([]);
    expect(await registry.invoke("get_user_history", { displayName: "Dana" }, liveCaller(0))).toEqual({
      ok: true,
      data: { userFound: true, messageCount: 0 },
    });

    jest.mocked(fetchTodayChatHistoryForPhone).mockResolvedValueOnce([
      {
        phoneNumber: user.phoneNumber,
        displayName: "Dana",
        permissionLevel: 2,
        role: "user",
        content: "hello",
        occurredAt: new Date().toISOString(),
      },
    ]);
    const found = await registry.invoke("get_user_history", { displayName: "Dana" }, liveCaller(0));
    expect(found).toMatchObject({ ok: true, data: { userFound: true, messageCount: 1 } });
    expect(found.ok && (found.data as { transcript: string }).transcript).toContain("hello");
  });

  it("checks an upload job inside the caller's user transaction before it enqueues", async () => {
    let row: unknown[] = [{ classification_level: 2, status: "queued" }];
    const opened = routeTransactions((text) => (text.includes("FROM upload_jobs") ? row : []));
    const registry = getLiveToolRegistry();

    const mismatch = await registry.invoke("ingest_document", { uploadJobId: "job-1", classificationLevel: 1 }, liveCaller(1));
    expect(mismatch).toMatchObject({ ok: false, code: "HANDLER_FAILED" });
    expect(enqueueHttpUploadJob).not.toHaveBeenCalled();

    row = [{ classification_level: 1, status: "done" }];
    expect(
      await registry.invoke("ingest_document", { uploadJobId: "job-1", classificationLevel: 1 }, liveCaller(1))
    ).toMatchObject({ ok: false, code: "HANDLER_FAILED" });

    row = [{ classification_level: 1, status: "queued" }];
    expect(
      await registry.invoke("ingest_document", { uploadJobId: "job-1", classificationLevel: 1 }, liveCaller(1))
    ).toEqual({ ok: true, data: { accepted: true } });
    expect(enqueueHttpUploadJob).toHaveBeenCalledWith("job-1");
    expect(opened.every((tx) => tx.userId === LIVE_USER && tx.level === 1)).toBe(true);
  });
});
