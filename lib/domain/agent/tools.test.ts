// Tests for tools.ts and guards.ts: exact tier validation, the policy engine,
// the registry and invoke path, the six tools, the production registry, and
// the live wiring (transactions, alerts, and retrieval are mocked).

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
  decideLiveApproval,
  DISPLAY_NAME_MAX,
  escalateCrisisTool,
  evaluatePolicy,
  getLiveToolRegistry,
  ingestDocumentTool,
  manageUserTool,
  operationalRequestId,
  ORGANIZATIONAL_TOOLS,
  outranksManagedLevel,
  type PolicyDecision,
  type ProductionPorts,
  recordDistressHandoff,
  REQUEST_ID_MAX,
  rolesForMaxPermission,
  SEARCH_QUERY_MAX,
  searchKnowledgeTool,
  staffSummaryTool,
  sweepCrisisFallbacks,
  TOOL_NAMES,
  type ToolContext,
  type ToolName,
  type ToolRegistration,
  type ToolResult,
  UPLOAD_JOB_ID_MAX,
  userHistoryTool,
} from "@/lib/domain/agent/tools";
import { canManagePermissionLevel } from "@/lib/domain/chat/agent";
import {
  retrieveSimilarDocuments,
  retrieveSimilarDocumentsBypassRls,
} from "@/lib/domain/ingestion/retrieval";
import { enqueueHttpUploadJob } from "@/lib/domain/ingestion/worker";
import { sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import { canClassifyAtLevel, listResponderPhones, lookupPhoneByUserId } from "@/lib/security/auth";

jest.mock("@/lib/core/db", () => ({
  ...jest.requireActual("@/lib/core/db"),
  withUserTransaction: jest.fn(),
  withRlsTransaction: jest.fn(),
}));
jest.mock("@/lib/security/auth", () => ({
  ...jest.requireActual("@/lib/security/auth"),
  listResponderPhones: jest.fn(),
  lookupPhoneByUserId: jest.fn(),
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

describe("agent guards", () => {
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

  it("uses the same comparisons as the live classification and management helpers", () => {
    for (const caller of LEVELS) {
      for (const target of LEVELS) {
        expect(classificationCoversCaller(target, caller)).toBe(
          canClassifyAtLevel({ userId: "u", permissionLevel: caller, roleName: "r" }, target)
        );
        expect(outranksManagedLevel(caller, target)).toBe(canManagePermissionLevel(caller, target));
        if (target === 1 || target === 2 || target === 3) {
          expect(target > caller).toBe(canManagePermissionLevel(caller, target));
        }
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
    expect(evaluatePolicy("manage_user", manageUserTool, { action: "list" }, ctx(1)).decision).toBe("allow");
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
  const SECRET_TEXT = "OMEGA-7741 secret query";

  function caller(level: 0 | 1 | 2 | 3): ToolContext {
    return { userId: USER_ID, permissionLevel: level, requestId: "req-1" };
  }

  function ports(overrides: Partial<ProductionPorts> = {}): ProductionPorts {
    return {
      retrieve: async () => 2,
      loadTurns: async () => [
        { userId: USER_ID, permissionLevel: 2, occurredAt: 1_700_000_000_000, content: SECRET_TEXT },
      ],
      historyCount: async () => 4,
      listUsers: async () => [{ phone: SECRET_PHONE, displayName: "יעל", permissionLevel: 2 }],
      addUser: async () => true,
      deleteUser: async () => "deleted",
      acceptUpload: async () => undefined,
      alertCrisis: async () => undefined,
      ...overrides,
    };
  }

  it("advertises action-level approval without marking every call as required", () => {
    expect(manageUserTool.requiresApproval).toBe(false);
    expect(ingestDocumentTool.requiresApproval).toBe(false);
    expect(manageUserTool.approvalScope).toBe("action");
    expect(ingestDocumentTool.approvalScope).toBe("action");
    const listed = createOrganizationalRegistry().listToolsForRole(0);
    expect(listed.find((tool) => tool.name === "manage_user")?.approvalScope).toBe("action");
    expect(listed.find((tool) => tool.name === "search_knowledge")?.approvalScope).toBeUndefined();
  });

  it("counts only RLS-scoped retrieval and drops message text from the report", async () => {
    const source = readFileSync(join(process.cwd(), "lib/domain/agent/tools.ts"), "utf8");
    expect(source).not.toContain("Bypass");
    expect(source).not.toContain("querySimilarDocumentsBypassRls");
    let seenLevel = -1;
    const registry = buildProductionRegistry({
      ports: ports({
        retrieve: async (_query, level) => {
          seenLevel = level;
          return 3;
        },
      }),
      reportNow: () => 1_700_000_100_000,
    });
    const search = await registry.invoke("search_knowledge", { query: "hello" }, caller(2));
    expect(search).toEqual({ ok: true, data: { matchCount: 3 } });
    expect(seenLevel).toBe(2);
    const summary = await registry.invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(summary.ok).toBe(true);
    expect(JSON.stringify(summary)).not.toContain(SECRET_TEXT);
    const history = await registry.invoke("get_user_history", { displayName: "יעל" }, caller(0));
    expect(history).toEqual({ ok: true, data: { matchCount: 4 } });
    expect(JSON.stringify(history)).not.toContain(SECRET_PHONE);
  });

  it("keeps a crisis handoff when the responder alert throws", async () => {
    const registry = createOrganizationalRegistry({
      crisis: new MemoryCrisisStore({ now: () => 1_700_000_000_000 }),
      onCrisisOpen() {
        throw new Error(`notify exploded ${SECRET_TEXT} ${SECRET_PHONE}`);
      },
    });
    const opened = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(opened).toMatchObject({ ok: true, data: { handedOff: true, fault: "notifier_fault" } });
    expect(JSON.stringify(opened)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(opened)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(opened)).not.toContain("notify exploded");
  });
});

describe("live operations wiring", () => {
  const LIVE_USER = "11111111-1111-4111-8111-111111111111";
  const LIVE_APPROVER = "22222222-2222-4222-8222-222222222222";
  const LIVE_ESCALATION = "44444444-4444-4444-8444-444444444444";
  const LIVE_SWEEP_ACTOR = "00000000-0000-4000-8000-000000000001";
  const REQUESTER_PHONE = "972509999999";
  const RESPONDER_PHONE = "972500000001";
  const FALLBACK_BODY = "פניית מצוקה לא אושרה בתוך חמש דקות.";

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

  function liveCaller(level: 0 | 1 | 2 | 3, requestId = "req-live") {
    return { userId: LIVE_USER, permissionLevel: level, requestId };
  }

  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.mocked(withUserTransaction).mockReset();
    jest.mocked(withRlsTransaction).mockReset();
    jest.mocked(listResponderPhones).mockReset().mockResolvedValue([RESPONDER_PHONE]);
    jest.mocked(lookupPhoneByUserId).mockReset().mockResolvedValue(REQUESTER_PHONE);
    jest.mocked(sendWhatsAppTextMessage).mockReset().mockResolvedValue(undefined);
    jest.mocked(retrieveSimilarDocuments).mockReset().mockResolvedValue([]);
    jest.mocked(retrieveSimilarDocumentsBypassRls).mockReset();
    jest.mocked(enqueueHttpUploadJob).mockReset().mockResolvedValue("job");
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("passes a safe message id through and hashes anything else to an opaque id", () => {
    expect(operationalRequestId("wamid_ABC-123")).toBe("wamid_ABC-123");
    for (const unsafe of [`+${REQUESTER_PHONE}`, "a".repeat(65), "x y", "", null, undefined]) {
      const id = operationalRequestId(unsafe);
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).not.toContain(REQUESTER_PHONE);
    }
    expect(operationalRequestId("x y")).toBe(operationalRequestId("x y"));
    expect(operationalRequestId(null)).toBe(operationalRequestId(undefined));
  });

  it("opens the distress receipt inside the requester's user transaction with an opaque id", async () => {
    const opened = routeTransactions((text) =>
      text.includes("INSERT INTO crisis_escalations") ? [{ escalation_id: LIVE_ESCALATION, status: "open" }] : []
    );
    await recordDistressHandoff({ userId: LIVE_USER, permissionLevel: 3, messageId: "wamid-1" });

    expect(opened[0]).toMatchObject({ userId: LIVE_USER, level: 3 });
    expect(opened[0].params[0]).toEqual([LIVE_USER, 3, "wamid-1", 300]);
    expect(JSON.stringify(opened.map((tx) => tx.params))).not.toContain(REQUESTER_PHONE);
    expect(sendWhatsAppTextMessage).toHaveBeenCalledTimes(1);
    expect(jest.mocked(sendWhatsAppTextMessage).mock.calls[0][0].to).toBe(RESPONDER_PHONE);
  });

  it("never throws from the distress path, and still hands off when the store fails", async () => {
    jest.mocked(withUserTransaction).mockRejectedValue(new Error(`db down ${REQUESTER_PHONE}`));
    await expect(
      recordDistressHandoff({ userId: LIVE_USER, permissionLevel: 2, messageId: null })
    ).resolves.toBeUndefined();
    const result = await getLiveToolRegistry().invoke("escalate_crisis", { reason: "distress" }, liveCaller(2));
    expect(result).toEqual({ ok: true, data: { handedOff: true, fault: "store_fault" } });
    expect(sendWhatsAppTextMessage).not.toHaveBeenCalled();
  });

  it("hands off with notifier_fault when every responder send fails, and logs no raw phone", async () => {
    routeTransactions((text) =>
      text.includes("INSERT INTO crisis_escalations") ? [{ escalation_id: LIVE_ESCALATION, status: "open" }] : []
    );
    jest.mocked(sendWhatsAppTextMessage).mockRejectedValue(new Error("send failed"));
    const result = await getLiveToolRegistry().invoke("escalate_crisis", { reason: "distress" }, liveCaller(3, "req-n"));
    expect(result).toEqual({
      ok: true,
      data: { handedOff: true, escalationId: LIVE_ESCALATION, fault: "notifier_fault" },
    });
    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("crisis_alert_send_failed");
    expect(logged).not.toContain(RESPONDER_PHONE);
  });

  it("sweeps as the fixed L0 actor and sends a fallback alert without the requester's phone", async () => {
    const overdue = { escalation_id: LIVE_ESCALATION, requester_user_id: LIVE_USER, requester_permission_level: 2 };
    const opened = routeTransactions((text) => {
      if (text.includes("SET status = 'escalated_fallback'")) return [overdue];
      if (text.trim().startsWith("SELECT") && text.includes("ack_deadline_at <= now()")) return [overdue];
      return [];
    });
    await sweepCrisisFallbacks();

    expect(opened.length).toBeGreaterThanOrEqual(3);
    expect(opened.every((tx) => tx.userId === LIVE_SWEEP_ACTOR && tx.level === 0)).toBe(true);
    expect(opened.some((tx) => tx.sql.some((text) => text.includes("SET fallback_notified_at = now()")))).toBe(true);
    expect(sendWhatsAppTextMessage).toHaveBeenCalledWith({ to: RESPONDER_PHONE, body: FALLBACK_BODY });
    expect(lookupPhoneByUserId).not.toHaveBeenCalled();
  });

  it("leaves a fallback unnotified when the alert fails so the next sweep retries it", async () => {
    const overdue = { escalation_id: LIVE_ESCALATION, requester_user_id: LIVE_USER, requester_permission_level: 2 };
    const opened = routeTransactions((text) => {
      if (text.includes("SET status = 'escalated_fallback'")) return [overdue];
      if (text.trim().startsWith("SELECT") && text.includes("ack_deadline_at <= now()")) return [overdue];
      return [];
    });
    jest.mocked(sendWhatsAppTextMessage).mockRejectedValue(new Error("send failed"));
    await expect(sweepCrisisFallbacks()).resolves.toBeUndefined();
    expect(opened.some((tx) => tx.sql.some((text) => text.includes("SET fallback_notified_at = now()")))).toBe(false);
  });

  it("rejects an L1 approver before opening a transaction and decides as the L0 approver", async () => {
    const opened = routeTransactions((text) =>
      text.includes("SET status = $2") ? [{ approval_id: "a", status: "approved" }] : []
    );
    expect(
      await decideLiveApproval("33333333-3333-4333-8333-333333333333", "approved", {
        userId: LIVE_APPROVER,
        permissionLevel: 1,
      })
    ).toEqual({ ok: false, code: "APPROVER_FORBIDDEN" });
    expect(opened).toEqual([]);

    expect(
      await decideLiveApproval("33333333-3333-4333-8333-333333333333", "approved", {
        userId: LIVE_APPROVER,
        permissionLevel: 0,
      })
    ).toEqual({ ok: true, status: "approved" });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ userId: LIVE_APPROVER, level: 0 });
  });

  it("counts search hits through RLS retrieval at the caller's tier and never the bypass path", async () => {
    jest.mocked(retrieveSimilarDocuments).mockResolvedValue([{}, {}] as never);
    const result = await getLiveToolRegistry().invoke("search_knowledge", { query: "hello" }, liveCaller(2));
    expect(result).toEqual({ ok: true, data: { matchCount: 2 } });
    expect(retrieveSimilarDocuments).toHaveBeenCalledWith("hello", 2);
    expect(retrieveSimilarDocumentsBypassRls).not.toHaveBeenCalled();
  });

  it("loads staff-summary turns inside an RLS transaction at the caller's own tier", async () => {
    const opened = routeTransactions((text) =>
      text.includes("FROM chat_history")
        ? [
            { user_id: "u-2", permission_level: 2, occurred_ms: String(Date.now() - 1000) },
            { user_id: "u-3", permission_level: 3, occurred_ms: "not-a-number" },
          ]
        : []
    );
    const result = await getLiveToolRegistry().invoke("get_staff_summary", { date: "today" }, liveCaller(1));
    expect(opened).toHaveLength(1);
    expect(withRlsTransaction).toHaveBeenCalledWith(1, expect.any(Function));
    expect(withUserTransaction).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, data: { scope: "staff", turnCount: 1, activeUsersCount: 1 } });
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
