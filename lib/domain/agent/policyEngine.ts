// Argument-level authorization for the six organizational tools.
//
// Pure: no database, no `auth.ts`, and no `agent.ts`. `invoke` calls this
// after the role ceiling and after Zod, and does not read `requiresApproval`.
// A deny from this module wins over `require_approval`. `escalate_crisis`
// allows every valid tier and never asks for approval.
//
// `unitId` is intentionally not part of the context. A later data-scope rule
// can be added here without a migration.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { windowPairIsValid } from "@/lib/domain/agent/organizationalReports";

export const POLICY_TOOL_NAMES = [
  "search_knowledge",
  "get_staff_summary",
  "get_user_history",
  "ingest_document",
  "manage_user",
  "escalate_crisis",
] as const;

export type PolicyToolName = (typeof POLICY_TOOL_NAMES)[number];

export type PolicyDecisionKind = "allow" | "deny" | "require_approval";

export const POLICY_REASON_CODES = [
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
] as const;

export type PolicyReasonCode = (typeof POLICY_REASON_CODES)[number];

export interface PolicyDecision {
  decision: PolicyDecisionKind;
  policyId: string;
  reasonCode: PolicyReasonCode;
}

const TOOL_NAME_SET: ReadonlySet<string> = new Set(POLICY_TOOL_NAMES);
const REASON_CODE_SET: ReadonlySet<string> = new Set(POLICY_REASON_CODES);
const DECISION_SET: ReadonlySet<string> = new Set(["allow", "deny", "require_approval"]);
const POLICY_ID_PATTERN = /^[a-z0-9_.]+$/;

const RULES = new Map<PolicyToolName, (input: unknown, caller: AccessLevel) => PolicyDecision>([
  ["search_knowledge", evaluateSearch],
  ["get_staff_summary", evaluateStaffSummary],
  ["get_user_history", evaluateUserHistory],
  ["ingest_document", evaluateIngest],
  ["manage_user", evaluateManageUser],
  ["escalate_crisis", evaluateCrisis],
]);

/**
 * Same comparison as `canClassifyAtLevel`: a caller may publish only at their
 * own tier or a less privileged one. A smaller classification number is a
 * higher privilege, so L1 cannot classify a document as L0.
 */
export function classificationCoversCaller(
  classificationLevel: AccessLevel,
  caller: AccessLevel
): boolean {
  return classificationLevel >= caller;
}

/**
 * Same comparison as `canManagePermissionLevel`. L0 manages L1–L3. Every
 * other tier manages only a strictly less privileged level.
 */
export function outranksManagedLevel(caller: AccessLevel, targetLevel: AccessLevel): boolean {
  return caller === 0 ? targetLevel >= 1 : caller < targetLevel;
}

export function applyPrecedence(policy: PolicyDecision, requiresApproval: boolean): PolicyDecision {
  if (policy.decision === "deny") return policy;
  if (policy.decision === "require_approval" || requiresApproval) {
    return decide(
      "require_approval",
      policy.policyId,
      policy.decision === "require_approval" ? policy.reasonCode : "approval_required"
    );
  }
  return policy;
}

export function evaluatePolicy(
  name: string,
  toolMeta: unknown,
  parsedInput: unknown,
  ctx: unknown
): PolicyDecision {
  const caller = readCaller(ctx);
  if (caller === null) return decide("deny", "default.invalid_context", "invalid_context");

  if (!isRecord(toolMeta) || typeof toolMeta.name !== "string" || !TOOL_NAME_SET.has(toolMeta.name)) {
    return decide("deny", "default.unknown_tool", "unknown_tool");
  }
  if (name !== toolMeta.name) return decide("deny", "default.metadata_mismatch", "metadata_mismatch");

  const rule = RULES.get(toolMeta.name as PolicyToolName);
  if (!rule) return decide("deny", "default.unknown_tool", "unknown_tool");
  return rule(parsedInput, caller);
}

/** Accepts only a closed decision. Anything else is a fault, not an allow. */
export function readPolicyDecision(value: unknown): PolicyDecision {
  if (!isRecord(value)) throw new Error("policy decision rejected");
  if (typeof value.decision !== "string" || !DECISION_SET.has(value.decision)) {
    throw new Error("policy decision rejected");
  }
  if (typeof value.policyId !== "string" || !POLICY_ID_PATTERN.test(value.policyId)) {
    throw new Error("policy decision rejected");
  }
  if (typeof value.reasonCode !== "string" || !REASON_CODE_SET.has(value.reasonCode)) {
    throw new Error("policy decision rejected");
  }
  return decide(value.decision as PolicyDecisionKind, value.policyId, value.reasonCode as PolicyReasonCode);
}

function decide(
  decision: PolicyDecisionKind,
  policyId: string,
  reasonCode: PolicyReasonCode
): PolicyDecision {
  return Object.freeze({ decision, policyId, reasonCode });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAccessLevel(value: unknown): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function readCaller(ctx: unknown): AccessLevel | null {
  if (!isRecord(ctx) || !isAccessLevel(ctx.permissionLevel)) return null;
  return ctx.permissionLevel;
}

function hasOnlyKeys(input: unknown, allowed: readonly string[]): boolean {
  if (!isRecord(input)) return false;
  return Object.keys(input).every((key) => allowed.includes(key));
}

function evaluateSearch(input: unknown): PolicyDecision {
  if (!hasOnlyKeys(input, ["query"])) return decide("deny", "search_knowledge.input", "unexpected_field");
  return decide("allow", "search_knowledge.allow", "allow");
}

function evaluateStaffSummary(input: unknown, caller: AccessLevel): PolicyDecision {
  if (caller > 1) return decide("deny", "get_staff_summary.role", "role_ceiling");
  if (!hasOnlyKeys(input, ["date", "windowStart", "windowEnd"])) {
    return decide("deny", "get_staff_summary.input", "unexpected_field");
  }
  if (!isRecord(input) || input.date !== "today") {
    return decide("deny", "get_staff_summary.input", "unknown_action");
  }
  if (!windowPairIsValid(input.windowStart, input.windowEnd)) {
    return decide("deny", "get_staff_summary.input", "unknown_action");
  }
  return decide("allow", "get_staff_summary.allow", "allow");
}

function evaluateUserHistory(input: unknown, caller: AccessLevel): PolicyDecision {
  if (caller !== 0) return decide("deny", "get_user_history.role", "role_ceiling");
  if (!hasOnlyKeys(input, ["displayName"])) return decide("deny", "get_user_history.input", "unexpected_field");
  return decide("allow", "get_user_history.allow", "allow");
}

function evaluateIngest(input: unknown, caller: AccessLevel): PolicyDecision {
  if (caller > 1) return decide("deny", "ingest_document.role", "role_ceiling");
  if (!hasOnlyKeys(input, ["uploadJobId", "classificationLevel"]) || !isRecord(input)) {
    return decide("deny", "ingest_document.input", "unexpected_field");
  }
  if (!isAccessLevel(input.classificationLevel)) {
    return decide("deny", "ingest_document.classification", "unknown_action");
  }
  if (!classificationCoversCaller(input.classificationLevel, caller)) {
    return decide("deny", "ingest_document.classification", "classification_above_caller");
  }
  return decide("allow", "ingest_document.classification", "allow");
}

function evaluateManageUser(input: unknown, caller: AccessLevel): PolicyDecision {
  if (caller > 1) return decide("deny", "manage_user.role", "role_ceiling");
  if (!isRecord(input) || typeof input.action !== "string") {
    return decide("deny", "manage_user.action", "unknown_action");
  }

  if (input.action === "list") {
    if (!hasOnlyKeys(input, ["action"])) return decide("deny", "manage_user.list", "unexpected_field");
    return decide("allow", "manage_user.list", "allow");
  }

  if (input.action === "delete") {
    if (!hasOnlyKeys(input, ["action", "phone"])) return decide("deny", "manage_user.delete", "unexpected_field");
    // The phone is not an authorization input. Target outranking is the
    // handler's SQL predicate (`permission_level > requester`) when wired.
    return decide("allow", "manage_user.delete", "delete_caller_only");
  }

  if (input.action === "add") {
    if (!hasOnlyKeys(input, ["action", "displayName", "phone", "targetLevel"])) {
      return decide("deny", "manage_user.add", "unexpected_field");
    }
    if (!isManagedTarget(input.targetLevel)) {
      return decide("deny", "manage_user.add", "target_level_invalid");
    }
    if (!(input.targetLevel > caller)) {
      return decide("deny", "manage_user.add", "target_not_outranked");
    }
    return decide("allow", "manage_user.add", "allow");
  }

  return decide("deny", "manage_user.action", "unknown_action");
}

function evaluateCrisis(): PolicyDecision {
  return decide("allow", "escalate_crisis.unconditional", "allow");
}

function isManagedTarget(value: unknown): value is 1 | 2 | 3 {
  return value === 1 || value === 2 || value === 3;
}
