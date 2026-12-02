import { canManagePermissionLevel } from "@/lib/domain/chat/agent";
import {
  escalateCrisisTool,
  ingestDocumentTool,
  manageUserTool,
  searchKnowledgeTool,
  staffSummaryTool,
  userHistoryTool,
} from "@/lib/domain/agent/organizationalTools";
import {
  applyPrecedence,
  classificationCoversCaller,
  evaluatePolicy,
  outranksManagedLevel,
  POLICY_TOOL_NAMES,
  type PolicyDecision,
} from "@/lib/domain/agent/policyEngine";
import { TOOL_NAMES } from "@/lib/domain/agent/toolRegistry";
import { canClassifyAtLevel } from "@/lib/security/auth";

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

describe("policy engine", () => {
  it("uses the same comparisons as the live classification and management helpers", () => {
    expect([...POLICY_TOOL_NAMES]).toEqual([...TOOL_NAMES]);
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
