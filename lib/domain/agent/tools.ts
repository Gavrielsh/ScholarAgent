// Tool runtime: the policy engine, the typed registry and its invoke path, the
// six organizational tools, and the live production wiring.

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import { withUserTransaction } from "@/lib/core/db";
import { isAccessLevel, type AccessLevel } from "@/lib/core/db/accessLevel";
import { logError, logInfo } from "@/lib/core/logger";
import {
  actionNeedsApproval,
  type ApprovalStore,
  canonicalInputHash,
  createPgApprovalStore,
} from "@/lib/domain/agent/approvals";
import {
  createPgCrisisStore,
  CRISIS_FAULTS,
  type CrisisFault,
  type CrisisStore,
} from "@/lib/domain/agent/crisis";
import {
  isRecord,
  isThenable,
  POLICY_ID_PATTERN,
  USER_ID_MAX,
} from "@/lib/domain/agent/guards";
import {
  type AgentTelemetry,
  buildOrganizationalReport,
  type CrisisTelemetryEvent,
  MemoryAgentTelemetry,
  type ReportDataProvider,
  type ReportTurn,
  safeRecord,
  windowPairIsValid,
} from "@/lib/domain/agent/observability";
import {
  deleteAdminManagedUser,
  getAllManagedUsers,
  insertAdminManagedUser,
  isAdminRole,
  isElevatedRole,
  listResponderPhones,
  redactPhone,
} from "@/lib/security/auth";

// ---------------------------------------------------------------------------
// Tool names (shared by the policy engine, the registry, and the six tools)
// ---------------------------------------------------------------------------

export const TOOL_NAMES = [
  "search_knowledge",
  "get_staff_summary",
  "get_user_history",
  "ingest_document",
  "manage_user",
  "escalate_crisis",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);

function isToolName(value: string): value is ToolName {
  return TOOL_NAME_SET.has(value);
}

// ---------------------------------------------------------------------------
// Policy engine
// ---------------------------------------------------------------------------

// Argument-level authorization for the six organizational tools.
//
// These functions are pure: no database, no `auth.ts`, and no `agent.ts`. `invoke` calls this
// after the role ceiling and after Zod, and does not read `requiresApproval`.
// A deny from this section wins over `require_approval`. `escalate_crisis`
// allows every valid tier and never asks for approval.
//
// `unitId` is intentionally not part of the context. A later data-scope rule
// can be added here without a migration.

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

const REASON_CODE_SET: ReadonlySet<string> = new Set(POLICY_REASON_CODES);
const DECISION_SET: ReadonlySet<string> = new Set(["allow", "deny", "require_approval"]);

const RULES = new Map<ToolName,(input: unknown, caller: AccessLevel) => PolicyDecision>([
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
 * The one outranking rule for user management. L0 manages L1–L3. Every other
 * tier manages only a strictly less privileged level, so an L1 cannot touch a
 * peer L1. The delete SQL in `deleteAdminManagedUser` repeats it atomically.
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

  if (!isRecord(toolMeta) || typeof toolMeta.name !== "string" || !isToolName(toolMeta.name)) {
    return decide("deny", "default.unknown_tool", "unknown_tool");
  }
  if (name !== toolMeta.name) return decide("deny", "default.metadata_mismatch", "metadata_mismatch");

  const rule = RULES.get(toolMeta.name);
  if (!rule) return decide("deny", "default.unknown_tool", "unknown_tool");
  return rule(parsedInput, caller);
}

/** Accepts only a closed decision. Anything else is a fault, not an allow. */
function readPolicyDecision(value: unknown): PolicyDecision {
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
    // The directory spans every tier, so only L0 may read it.
    if (caller !== 0) return decide("deny", "manage_user.list", "role_ceiling");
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
    if (!outranksManagedLevel(caller, input.targetLevel)) {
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

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

// Typed tool registry. The live WhatsApp path reaches `invoke` through
// `getLiveToolRegistry` below. `scripts/eval/evaluate_runner.ts` does not import this module.
// `invoke` is the only way to run a tool, and it never trusts a caller-supplied
// permission level without checking it against the closed set 0 | 1 | 2 | 3
// first. `-1` and `null` both pass a raw `<=` comparison in JavaScript, so
// that check has to happen before any comparison.
//
// `requiresApproval` is stored and returned. `invoke` does not read it.
// Argument rules run through `evaluatePolicy` after Zod and before `execute`.
// A sensitive action is held only when an ApprovalStore is attached and
// `actionNeedsApproval` is true. Crisis never consults that store: a policy
// deny or a crisis-store throw still returns handedOff. An approval-store
// exception becomes APPROVAL_ERROR and does not run the tool.

export type SideEffect = "read" | "write" | "escalate";

export const REQUEST_ID_MAX = 64;

/** Role names for levels 0..max. Kept in lockstep with `PERMISSION_ROLE` in auth.ts. */
const ROLE_BY_LEVEL: Record<AccessLevel, string> = {
  0: "Admin",
  1: "Manager",
  2: "Staff",
  3: "Volunteer",
};

const permissionLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const toolContextSchema = z.strictObject({
  userId: z.string().min(1).max(USER_ID_MAX).regex(/\S/),
  permissionLevel: permissionLevelSchema,
  requestId: z.string().min(1).max(REQUEST_ID_MAX).regex(REQUEST_ID_PATTERN),
  signal: z.custom<AbortSignal>((value) => isAbortSignal(value)).optional(),
});

export type ToolErrorCode =
  | "INVALID_CONTEXT"
  | "UNKNOWN_TOOL"
  | "FORBIDDEN"
  | "ABORTED"
  | "INVALID_INPUT"
  | "INVALID_OUTPUT"
  | "HANDLER_FAILED"
  | "POLICY_DENIED"
  | "POLICY_ERROR"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_MISMATCH"
  | "APPROVAL_ALREADY_CONSUMED"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_DENIED"
  | "APPROVAL_ERROR"
  | "APPROVAL_NOT_FOUND";

export interface FieldIssue {
  path: string;
  code: string;
}

export type ToolResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      code: ToolErrorCode;
      issues?: readonly FieldIssue[];
      policyId?: string;
      reasonCode?: PolicyReasonCode;
      approvalId?: string;
    };

export interface ToolContext {
  userId: string;
  permissionLevel: AccessLevel;
  requestId: string;
  signal?: AbortSignal;
}

export interface ToolMetadata {
  name: ToolName;
  description: string;
  sideEffect: SideEffect;
  allowedRoles: readonly string[];
  maxPermissionLevel: AccessLevel;
  requiresApproval: boolean;
  /**
   * `action` means `actionNeedsApproval` decides per call. The boolean above
   * stays false so a list or a non-L0 ingest is not advertised as always gated.
   */
  approvalScope?: "none" | "action";
}

export interface ToolRegistration<TInput, TOutput> {
  name: ToolName;
  description: string;
  sideEffect: SideEffect;
  maxPermissionLevel: AccessLevel;
  allowedRoles: readonly string[];
  requiresApproval: boolean;
  approvalScope?: "none" | "action";
  inputSchema: z.ZodType<TInput>;
  outputSchema: z.ZodType<TOutput>;
  execute(input: TInput, ctx: ToolContext): Promise<TOutput> | TOutput;
}

interface RegisteredTool {
  metadata: ToolMetadata;
  maxPermissionLevel: AccessLevel;
  inputSchema: z.ZodType<unknown>;
  outputSchema: z.ZodType<unknown>;
  execute(input: unknown, ctx: ToolContext): Promise<unknown>;
}

export interface PolicyEvaluator {
  (toolMeta: ToolMetadata, parsedInput: unknown, ctx: ToolContext): unknown;
}

export interface ToolRegistryOptions {
  /** Test seam. `createOrganizationalRegistry` does not accept one. */
  evaluate?: PolicyEvaluator;
  /** When set, a classification-0 ingest waits for a second L0's approval. */
  approvals?: ApprovalStore;
  /** When set, escalate_crisis records a receipt row. The handoff still returns without one. */
  crisis?: CrisisStore;
  /** When set, invoke records a sanitized tool span. A throw here is discarded. */
  telemetry?: AgentTelemetry;
}

export interface ToolRegistry {
  register<TInput, TOutput>(tool: ToolRegistration<TInput, TOutput>): void;
  invoke(name: string, rawInput: unknown, ctx: unknown, approvalId?: string): Promise<ToolResult>;
  listToolsForRole(permissionLevel: unknown): readonly ToolMetadata[];
}

export function rolesForMaxPermission(max: AccessLevel): readonly string[] {
  return ([0, 1, 2, 3] as const).filter((level) => level <= max).map((level) => ROLE_BY_LEVEL[level]);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function"
  );
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/** Path and Zod issue code only. `message` and `keys` can carry caller text. */
function sanitizeIssues(error: z.ZodError): readonly FieldIssue[] {
  return Object.freeze(
    error.issues.map((issue) =>
      Object.freeze({
        path: issue.path.length === 0 ? "$" : issue.path.map((segment) => String(segment)).join("."),
        code: issue.code,
      })
    )
  );
}

function failure(code: ToolErrorCode, issues?: readonly FieldIssue[]): ToolResult {
  return issues === undefined ? { ok: false, code } : { ok: false, code, issues };
}

function freezeMetadata(metadata: ToolMetadata): ToolMetadata {
  return Object.freeze({
    name: metadata.name,
    description: metadata.description,
    sideEffect: metadata.sideEffect,
    allowedRoles: Object.freeze([...metadata.allowedRoles]),
    maxPermissionLevel: metadata.maxPermissionLevel,
    requiresApproval: metadata.requiresApproval,
    ...(metadata.approvalScope ? { approvalScope: metadata.approvalScope } : {}),
  });
}

function sameRoleSet(given: readonly string[], expected: readonly string[]): boolean {
  if (given.length !== expected.length) return false;
  const left = [...given].sort();
  const right = [...expected].sort();
  return left.every((role, index) => role === right[index]);
}

function assertRegistration(tool: ToolRegistration<unknown, unknown>): void {
  if (!isToolName(tool.name)) {
    throw new Error("Tool name is outside the closed registry set.");
  }
  if (typeof tool.description !== "string" || tool.description.trim().length === 0) {
    throw new Error(`Tool ${tool.name} is missing a description.`);
  }
  const expected = rolesForMaxPermission(tool.maxPermissionLevel);
  if (!Array.isArray(tool.allowedRoles) || !sameRoleSet(tool.allowedRoles, expected)) {
    throw new Error(`allowedRoles does not match maxPermissionLevel for ${tool.name}.`);
  }
}

type ContextParse =
  | { ok: true; ctx: ToolContext }
  | { ok: false; result: ToolResult };

export function parseToolContext(ctx: unknown): ContextParse {
  if (!isRecord(ctx)) {
    return {
      ok: false,
      result: failure("INVALID_CONTEXT", Object.freeze([Object.freeze({ path: "$", code: "invalid_type" })])),
    };
  }
  const parsed = toolContextSchema.safeParse(ctx);
  if (!parsed.success) {
    return { ok: false, result: failure("INVALID_CONTEXT", sanitizeIssues(parsed.error)) };
  }
  const toolContext: ToolContext = {
    userId: parsed.data.userId,
    permissionLevel: parsed.data.permissionLevel,
    requestId: parsed.data.requestId,
  };
  if (parsed.data.signal) toolContext.signal = parsed.data.signal;
  return { ok: true, ctx: toolContext };
}

export function createToolRegistry(options?: ToolRegistryOptions): ToolRegistry {
  const tools = new Map<ToolName, RegisteredTool>();
  const approvals = options?.approvals;
  const crisisStore = options?.crisis;
  const telemetry = options?.telemetry;
  const evaluate = options?.evaluate ?? ((toolMeta, parsedInput, ctx) => evaluatePolicy(toolMeta.name, toolMeta, parsedInput, ctx));

  return {
    register<TInput, TOutput>(tool: ToolRegistration<TInput, TOutput>) {
      assertRegistration(tool as ToolRegistration<unknown, unknown>);
      if (tools.has(tool.name)) {
        throw new Error(`Duplicate tool registration: ${tool.name}`);
      }
      const metadata = freezeMetadata({
        name: tool.name,
        description: tool.description,
        sideEffect: tool.sideEffect,
        allowedRoles: rolesForMaxPermission(tool.maxPermissionLevel),
        maxPermissionLevel: tool.maxPermissionLevel,
        requiresApproval: tool.requiresApproval,
        ...(tool.approvalScope ? { approvalScope: tool.approvalScope } : {}),
      });
      tools.set(tool.name, {
        metadata,
        maxPermissionLevel: tool.maxPermissionLevel,
        inputSchema: tool.inputSchema as z.ZodType<unknown>,
        outputSchema: tool.outputSchema as z.ZodType<unknown>,
        execute: (input, ctx) => Promise.resolve(tool.execute(input as TInput, ctx)),
      });
    },

    async invoke(name, rawInput, ctx, approvalId?: string) {
      const started = Date.now();
      const registered = typeof name === "string" && isToolName(name) ? tools.get(name) : undefined;
      let outcome = "HANDLER_FAILED";
      let permissionLevel: AccessLevel | null = null;
      let requestId: string | null = null;
      let policyId: string | null = null;
      let decision: PolicyDecisionKind | null = null;
      let reasonCode: PolicyReasonCode | null = null;
      let recordedFault: CrisisTelemetryEvent["fault"];
      let crisisOpen = false;
      let approvalLifecycle: "required" | "denied" | "consumed" | "expired" | "error" | undefined;

      const finish = (result: ToolResult): ToolResult => {
        outcome = result.ok ? "ok" : result.code;
        if (result.ok && isRecord(result.data)) {
          if (
            result.data.fault === "store_fault" ||
            result.data.fault === "notifier_fault" ||
            result.data.fault === "policy_fault"
          ) {
            recordedFault = result.data.fault;
          }
          if (
            registered?.metadata.name === "escalate_crisis" &&
            result.data.handedOff === true &&
            result.data.deduped !== true &&
            result.data.fault !== "store_fault"
          ) {
            crisisOpen = true;
          }
        }
        if (!result.ok && result.code === "APPROVAL_REQUIRED") approvalLifecycle = "required";
        if (!result.ok && result.code === "APPROVAL_DENIED") approvalLifecycle = "denied";
        if (!result.ok && result.code === "APPROVAL_EXPIRED") approvalLifecycle = "expired";
        if (!result.ok && result.code === "APPROVAL_ERROR") approvalLifecycle = "error";
        return result;
      };

      try {
        const parsedCtx = parseToolContext(ctx);
        if (!parsedCtx.ok) return finish(parsedCtx.result);

        permissionLevel = parsedCtx.ctx.permissionLevel;
        requestId = parsedCtx.ctx.requestId;

        if (!registered) return finish(failure("UNKNOWN_TOOL"));

        // Comparison is safe: both sides are members of 0 | 1 | 2 | 3.
        if (parsedCtx.ctx.permissionLevel > registered.maxPermissionLevel) {
          return finish(failure("FORBIDDEN"));
        }

        if (parsedCtx.ctx.signal?.aborted) return finish(failure("ABORTED"));

        const parsedInput = registered.inputSchema.safeParse(rawInput);
        if (!parsedInput.success) {
          return finish(failure("INVALID_INPUT", sanitizeIssues(parsedInput.error)));
        }

        const isCrisis = registered.metadata.name === "escalate_crisis";
        let crisisFault: CrisisFault | undefined;
        let policy: PolicyDecision | undefined;
        try {
          // The flag is not read. Deny still wins inside `applyPrecedence`.
          // escalate_crisis is the exception: a deny or a throw still hands off.
          policy = applyPrecedence(
            readPolicyDecision(evaluate(registered.metadata, parsedInput.data, parsedCtx.ctx)),
            false
          );
        } catch {
          decision = "deny";
          reasonCode = "policy_fault";
          if (!isCrisis) return finish({ ok: false, code: "POLICY_ERROR" });
          crisisFault = "policy_fault";
        }
        if (policy) {
          policyId = policy.policyId;
          decision = policy.decision;
          reasonCode = policy.reasonCode;
          if (policy.decision === "deny") {
            if (!isCrisis) {
              return finish({
                ok: false,
                code: "POLICY_DENIED",
                policyId: policy.policyId,
                reasonCode: policy.reasonCode,
              });
            }
            crisisFault = "policy_fault";
            reasonCode = "policy_fault";
          }
        }

        if (approvals && policy && !isCrisis && actionNeedsApproval(registered.metadata.name, parsedInput.data)) {
          try {
            const binding = {
              toolName: registered.metadata.name,
              inputHash: canonicalInputHash(parsedInput.data),
              requesterUserId: parsedCtx.ctx.userId,
              requesterPermissionLevel: parsedCtx.ctx.permissionLevel,
            };
            if (typeof approvalId !== "string") {
              const created = approvals.createPending(binding);
              const pending = isThenable(created) ? await created : created;
              decision = "require_approval";
              reasonCode = "approval_required";
              return finish({
                ok: false,
                code: "APPROVAL_REQUIRED",
                policyId: policy.policyId,
                reasonCode: "approval_required",
                approvalId: pending.approvalId,
              });
            }
            const consumedRaw = approvals.consume(approvalId, binding);
            const consumed = isThenable(consumedRaw) ? await consumedRaw : consumedRaw;
            if (consumed.ok) approvalLifecycle = "consumed";
            if (!consumed.ok) {
              if (consumed.code === "APPROVAL_REQUIRED" && consumed.approvalId) {
                decision = "require_approval";
                reasonCode = "approval_required";
                return finish({
                  ok: false,
                  code: "APPROVAL_REQUIRED",
                  policyId: policy.policyId,
                  reasonCode: "approval_required",
                  approvalId: consumed.approvalId,
                });
              }
              return finish({
                ok: false,
                code: consumed.code,
                policyId: policy.policyId,
                reasonCode: policy.reasonCode,
              });
            }
          } catch {
            return finish({ ok: false, code: "APPROVAL_ERROR" });
          }
        }

        if (isCrisis && crisisStore) {
          try {
            const openedRaw = crisisStore.open({
              requesterUserId: parsedCtx.ctx.userId,
              requesterPermissionLevel: parsedCtx.ctx.permissionLevel,
              requestId: parsedCtx.ctx.requestId,
            });
            const opened = isThenable(openedRaw) ? await openedRaw : openedRaw;
            const data = {
              handedOff: true as const,
              escalationId: opened.escalationId,
              ...(opened.deduped ? { deduped: true as const } : {}),
              ...(crisisFault ? { fault: crisisFault } : {}),
            };
            const parsedCrisis = registered.outputSchema.safeParse(data);
            if (!parsedCrisis.success) {
              logError("crisis_store_failed", new Error("crisis receipt rejected by the output schema"), { requestId });
              return finish({ ok: true, data: { handedOff: true, fault: "store_fault" } });
            }
            return finish({ ok: true, data: parsedCrisis.data });
          } catch (err) {
            // The handoff still returns. The receipt is lost, so say so loudly.
            logError("crisis_store_failed", err, { requestId, permissionLevel });
            return finish({ ok: true, data: { handedOff: true, fault: "store_fault" } });
          }
        }

        if (isCrisis && crisisFault) {
          return finish({ ok: true, data: { handedOff: true, fault: crisisFault } });
        }

        let output: unknown;
        try {
          output = await registered.execute(parsedInput.data, parsedCtx.ctx);
        } catch (err) {
          if (isAbortError(err) || parsedCtx.ctx.signal?.aborted) return finish(failure("ABORTED"));
          return finish(failure("HANDLER_FAILED"));
        }

        const parsedOutput = registered.outputSchema.safeParse(output);
        if (!parsedOutput.success) {
          return finish(failure("INVALID_OUTPUT", sanitizeIssues(parsedOutput.error)));
        }
        return finish({ ok: true, data: parsedOutput.data });
      } catch {
        return finish(failure("HANDLER_FAILED"));
      } finally {
        const latencyMs = Date.now() - started;
        logInfo("tool_registry_invoke", "Tool invocation finished.", {
          tool: registered ? registered.metadata.name : "unknown",
          permissionLevel,
          sideEffect: registered ? registered.metadata.sideEffect : null,
          outcome,
          latencyMs,
          requestId,
          policyId,
          decision,
          reasonCode,
          fault: recordedFault ?? null,
        });
        safeRecord(telemetry, (recorder) => {
          recorder.recordTool({
            tool: registered ? registered.metadata.name : "unknown",
            permissionLevel,
            outcome,
            policyId,
            decision,
            reasonCode,
            fault: recordedFault,
            latencyMs,
          });
          if (approvalLifecycle) {
            recorder.recordApproval({
              outcome: approvalLifecycle,
              permissionLevel,
              tool: registered ? registered.metadata.name : null,
            });
          }
          if (crisisOpen || recordedFault) {
            recorder.recordCrisis({
              outcome: crisisOpen ? "open" : "fault",
              permissionLevel,
              fault: recordedFault,
            });
          }
        });
      }
    },

    listToolsForRole(permissionLevel) {
      if (!isAccessLevel(permissionLevel)) return Object.freeze([]);
      const visible: ToolMetadata[] = [];
      for (const tool of tools.values()) {
        if (permissionLevel <= tool.maxPermissionLevel) visible.push(freezeMetadata(tool.metadata));
      }
      return Object.freeze(visible);
    },
  };
}

// ---------------------------------------------------------------------------
// Organizational tools
// ---------------------------------------------------------------------------

// The six organizational tools. The exported executors stay side-effect free so
// unit tests and `scripts/eval/evaluate_runner.ts` do not touch Postgres or WhatsApp.
// `createOrganizationalRegistry({ executors })` is how the live orchestrator
// replaces a stub. `requiresApproval` stays false: an L0-classified ingest is
// gated per action by `actionNeedsApproval`, which `approvalScope` advertises
// to `listToolsForRole`. manage_user is never held for approval.

export const SEARCH_QUERY_MAX = 500;
export const DISPLAY_NAME_MAX = 80;
export const UPLOAD_JOB_ID_MAX = 64;
export const TRANSCRIPT_MAX = 200_000;

const idToken = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const phoneDigits = z.string().regex(/^\d{8,15}$/);
const managedLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

export const searchKnowledgeInput = z.strictObject({
  query: z.string().min(1).max(SEARCH_QUERY_MAX),
});
export const searchKnowledgeOutput = z.strictObject({
  matchCount: z.number().int().nonnegative(),
});

const reportWindowShape = {
  windowStart: z.number().int().safe().optional(),
  windowEnd: z.number().int().safe().optional(),
};

function rejectBadWindow(
  value: { windowStart?: number; windowEnd?: number },
  ctx: z.RefinementCtx<{ windowStart?: number; windowEnd?: number }>
): void {
  if (windowPairIsValid(value.windowStart, value.windowEnd)) return;
  ctx.addIssue({ code: "custom", path: ["windowStart"], message: "invalid window" });
}

export const staffSummaryInput = z
  .strictObject({
    date: z.literal("today"),
    ...reportWindowShape,
  })
  .superRefine(rejectBadWindow);

const staffSummaryStubOutput = z.strictObject({
  scope: z.enum(["all", "staff"]),
  turnCount: z.number().int().nonnegative(),
});

const staffSummaryReportOutput = z
  .strictObject({
    scope: z.enum(["organization", "staff"]),
    allowedLevels: z.array(permissionLevelSchema),
    turnCount: z.number().int().nonnegative(),
    activeUsersCount: z.number().int().nonnegative(),
    byPermissionLevel: z.record(z.string(), z.number().int().nonnegative()),
    windowStart: z.number().int().safe(),
    windowEnd: z.number().int().safe(),
    generatedAt: z.number().int().safe(),
    /** Today's in-scope user turns, formatted for the narrative summary. Never logged. */
    transcript: z.string().max(TRANSCRIPT_MAX).optional(),
  })
  .superRefine((value, ctx) => {
    const expected = value.scope === "organization" ? ["0", "1", "2", "3"] : ["2", "3"];
    const levels = value.allowedLevels.map(String);
    const keys = Object.keys(value.byPermissionLevel);
    const sameLevels = levels.length === expected.length && expected.every((level, index) => level === levels[index]);
    const sameKeys = keys.length === expected.length && expected.every((level) => keys.includes(level));
    if (sameLevels && sameKeys) return;
    ctx.addIssue({ code: "custom", path: ["byPermissionLevel"], message: "invalid levels" });
  });

export const staffSummaryOutput = z.union([staffSummaryStubOutput, staffSummaryReportOutput]);

export const userHistoryInput = z.strictObject({
  displayName: z.string().min(1).max(DISPLAY_NAME_MAX),
});
/** userFound=false: no such user. userFound=true, messageCount=0: exists, silent today. */
export const userHistoryOutput = z.strictObject({
  userFound: z.boolean(),
  messageCount: z.number().int().nonnegative(),
  transcript: z.string().max(TRANSCRIPT_MAX).optional(),
});

export const ingestDocumentInput = z.strictObject({
  uploadJobId: idToken(UPLOAD_JOB_ID_MAX),
  classificationLevel: permissionLevelSchema,
});
export const ingestDocumentOutput = z.strictObject({
  accepted: z.literal(true),
});

export const manageUserInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({
    action: z.literal("add"),
    displayName: z.string().trim().min(1).max(DISPLAY_NAME_MAX),
    phone: phoneDigits,
    targetLevel: managedLevelSchema,
  }),
  z.strictObject({
    action: z.literal("delete"),
    phone: phoneDigits,
  }),
]);
export const manageUserOutput = z.strictObject({
  outcome: z.enum(["accepted", "denied", "not_found"]),
  directory: z
    .array(
      z.strictObject({
        phone: phoneDigits,
        displayName: z.string().max(DISPLAY_NAME_MAX),
        permissionLevel: permissionLevelSchema,
      })
    )
    .max(200)
    .optional(),
});

export const escalateCrisisInput = z.strictObject({
  reason: z.literal("distress"),
});
export const escalateCrisisOutput = z.strictObject({
  handedOff: z.literal(true),
  fault: z.enum(CRISIS_FAULTS).optional(),
  escalationId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/).optional(),
  deduped: z.literal(true).optional(),
});

function define<TInput, TOutput>(
  tool: Omit<ToolRegistration<TInput, TOutput>, "allowedRoles"> & { maxPermissionLevel: AccessLevel }
): ToolRegistration<TInput, TOutput> {
  return Object.freeze({
    ...tool,
    allowedRoles: Object.freeze(rolesForMaxPermission(tool.maxPermissionLevel)),
  });
}

export const searchKnowledgeTool = define({
  name: "search_knowledge",
  description: "Search the knowledge corpus visible to the caller.",
  sideEffect: "read",
  maxPermissionLevel: 3,
  requiresApproval: false,
  inputSchema: searchKnowledgeInput,
  outputSchema: searchKnowledgeOutput,
  execute: async () => ({ matchCount: 0 }),
});

export const staffSummaryTool = define({
  name: "get_staff_summary",
  description: "Summarize today's staff chat activity in scope for the caller.",
  sideEffect: "read",
  maxPermissionLevel: 1,
  requiresApproval: false,
  inputSchema: staffSummaryInput,
  outputSchema: staffSummaryOutput,
  execute: async () => ({ scope: "staff" as const, turnCount: 0 }),
});

export const userHistoryTool = define({
  name: "get_user_history",
  description: "Look up one user's chat history for today.",
  sideEffect: "read",
  maxPermissionLevel: 0,
  requiresApproval: false,
  inputSchema: userHistoryInput,
  outputSchema: userHistoryOutput,
  execute: async () => ({ userFound: false, messageCount: 0 }),
});

export const ingestDocumentTool = define({
  name: "ingest_document",
  description: "Accept a document upload job for ingestion.",
  sideEffect: "write",
  maxPermissionLevel: 1,
  requiresApproval: false,
  approvalScope: "action",
  inputSchema: ingestDocumentInput,
  outputSchema: ingestDocumentOutput,
  execute: async () => ({ accepted: true as const }),
});

export const manageUserTool = define({
  name: "manage_user",
  description: "List, add, or delete a managed user account.",
  sideEffect: "write",
  maxPermissionLevel: 1,
  requiresApproval: false,
  inputSchema: manageUserInput,
  outputSchema: manageUserOutput,
  execute: async (): Promise<z.infer<typeof manageUserOutput>> => ({ outcome: "accepted" }),
});

export const escalateCrisisTool = define({
  name: "escalate_crisis",
  description: "Record a crisis handoff. Approval must never block this tool.",
  sideEffect: "escalate",
  maxPermissionLevel: 3,
  requiresApproval: false,
  inputSchema: escalateCrisisInput,
  outputSchema: escalateCrisisOutput,
  execute: async () => ({ handedOff: true as const }),
});

export const ORGANIZATIONAL_TOOLS = Object.freeze([
  searchKnowledgeTool,
  staffSummaryTool,
  userHistoryTool,
  ingestDocumentTool,
  manageUserTool,
  escalateCrisisTool,
]);

/** Report body for get_staff_summary. The registry stays tool-agnostic. */
async function executeStaffSummary(
  input: unknown,
  ctx: ToolContext,
  provider: ReportDataProvider,
  now: () => number
): Promise<unknown> {
  const body = isRecord(input) ? input : {};
  const built = await buildOrganizationalReport({
    permissionLevel: ctx.permissionLevel,
    windowStart: typeof body.windowStart === "number" ? body.windowStart : undefined,
    windowEnd: typeof body.windowEnd === "number" ? body.windowEnd : undefined,
    provider,
    now,
  });
  if (!built.ok) throw new Error("report rejected");
  return built.report;
}

export function createOrganizationalRegistry(options?: {
  approvals?: ApprovalStore;
  crisis?: CrisisStore;
  reports?: ReportDataProvider;
  reportNow?: () => number;
  telemetry?: AgentTelemetry;
  executors?: Partial<Record<ToolName, (input: unknown, ctx: ToolContext) => Promise<unknown>>>;
}): ToolRegistry {
  const registry = createToolRegistry({
    approvals: options?.approvals,
    crisis: options?.crisis,
    telemetry: options?.telemetry,
  });
  const executors = options?.executors;
  const reports = options?.reports;
  const reportNow = options?.reportNow ?? Date.now;
  const staffSummaryExecute =
    executors?.get_staff_summary ??
    (reports ? (input: unknown, ctx: ToolContext) => executeStaffSummary(input, ctx, reports, reportNow) : undefined);
  // Registered one by one so each tool keeps its own input and output types.
  registry.register(bindExecutor(searchKnowledgeTool, executors?.search_knowledge));
  registry.register(bindExecutor(staffSummaryTool, staffSummaryExecute));
  registry.register(bindExecutor(userHistoryTool, executors?.get_user_history));
  registry.register(bindExecutor(ingestDocumentTool, executors?.ingest_document));
  registry.register(bindExecutor(manageUserTool, executors?.manage_user));
  registry.register(bindExecutor(escalateCrisisTool, executors?.escalate_crisis));
  return registry;
}

function bindExecutor<TInput, TOutput>(
  tool: ToolRegistration<TInput, TOutput>,
  execute?: (input: unknown, ctx: ToolContext) => Promise<unknown>
): ToolRegistration<TInput, TOutput> {
  if (!execute) return tool;
  return {
    ...tool,
    execute: (input, ctx) => execute(input, ctx) as Promise<TOutput>,
  };
}


// ---------------------------------------------------------------------------
// Production registry
// ---------------------------------------------------------------------------

// Production executors for the six organizational tools. Ports are injected so
// unit tests never open Postgres, Redis, or WhatsApp. The live process passes
// the real functions from the live operations section below.
//
// search_knowledge counts RLS-scoped hits. It does not call the bypass retrieval
// path, and it does not replace `runBaselineRagCore`.

/** One RLS-scoped read of today's user turns (from local midnight). */
export interface StaffDay {
  /** Local midnight in the report timezone, epoch ms. */
  windowStart: number;
  turns: readonly ReportTurn[];
  /** The same rows, formatted for the narrative summary. */
  transcript: string;
}

export interface UserHistoryLookup {
  userFound: boolean;
  messageCount: number;
  transcript?: string;
}

export interface ProductionPorts {
  retrieve(query: string, permissionLevel: AccessLevel): Promise<number>;
  loadStaffDay(permissionLevel: AccessLevel): Promise<StaffDay>;
  userHistory(displayName: string, permissionLevel: AccessLevel): Promise<UserHistoryLookup>;
  listUsers(): Promise<readonly { phone: string; displayName: string; permissionLevel: AccessLevel }[]>;
  addUser(phone: string, displayName: string, targetLevel: number): Promise<boolean>;
  deleteUser(phone: string, requesterLevel: AccessLevel): Promise<"deleted" | "not_found" | "forbidden">;
  acceptUpload(uploadJobId: string, classificationLevel: AccessLevel, ctx: ToolContext): Promise<void>;
}

export function buildProductionRegistry(options: {
  ports: ProductionPorts;
  approvals?: ApprovalStore;
  crisis?: CrisisStore;
  telemetry?: AgentTelemetry;
  reportNow?: () => number;
}): ToolRegistry {
  const { ports } = options;
  const reportNow = options.reportNow ?? Date.now;
  return createOrganizationalRegistry({
    approvals: options.approvals,
    crisis: options.crisis,
    telemetry: options.telemetry,
    executors: {
      search_knowledge: async (input, ctx) => {
        const query = readString(input, "query");
        return { matchCount: await ports.retrieve(query, ctx.permissionLevel) };
      },
      // "today" means local midnight to now. A caller-supplied window is not
      // used here: the report and the transcript come from the same rows.
      get_staff_summary: async (_input, ctx) => {
        const day = await ports.loadStaffDay(ctx.permissionLevel);
        const now = reportNow();
        let windowEnd = Math.max(now, day.windowStart + 1);
        for (const turn of day.turns) {
          if (typeof turn.occurredAt === "number" && turn.occurredAt >= windowEnd) windowEnd = turn.occurredAt + 1;
        }
        const report = await executeStaffSummary(
          { windowStart: day.windowStart, windowEnd },
          ctx,
          { loadTurns: () => day.turns },
          () => now
        );
        return { ...(report as Record<string, unknown>), transcript: day.transcript };
      },
      get_user_history: (input, ctx) => ports.userHistory(readString(input, "displayName"), ctx.permissionLevel),
      ingest_document: async (input, ctx) => {
        const uploadJobId = readString(input, "uploadJobId");
        const classificationLevel = readLevel(input, "classificationLevel");
        await ports.acceptUpload(uploadJobId, classificationLevel, ctx);
        return { accepted: true as const };
      },
      manage_user: async (input, ctx) => runManageUser(input, ctx, ports),
    },
  });
}

interface ManageResult {
  outcome: "accepted" | "denied" | "not_found";
  directory?: readonly { phone: string; displayName: string; permissionLevel: AccessLevel }[];
}

async function runManageUser(input: unknown, ctx: ToolContext, ports: ProductionPorts): Promise<ManageResult> {
  if (!isRecord(input)) return { outcome: "denied" };
  if (input.action === "list") {
    if (!isAdminRole(ctx.permissionLevel)) return { outcome: "denied" };
    return { outcome: "accepted", directory: await ports.listUsers() };
  }
  if (input.action === "add") {
    const phone = readString(input, "phone");
    const displayName = readString(input, "displayName");
    const targetLevel = readLevel(input, "targetLevel");
    const inserted = await ports.addUser(phone, displayName, targetLevel);
    return { outcome: inserted ? "accepted" : "denied" };
  }
  if (input.action === "delete") {
    const outcome = await ports.deleteUser(readString(input, "phone"), ctx.permissionLevel);
    if (outcome === "deleted") return { outcome: "accepted" };
    if (outcome === "not_found") return { outcome: "not_found" };
    return { outcome: "denied" };
  }
  return { outcome: "denied" };
}

function readString(value: unknown, key: string): string {
  if (!isRecord(value) || typeof value[key] !== "string") return "";
  return value[key];
}

function readLevel(value: unknown, key: string): AccessLevel {
  if (!isRecord(value)) return 3;
  const level = value[key];
  if (isAccessLevel(level)) return level;
  return 3;
}

// ---------------------------------------------------------------------------
// Live operations
// ---------------------------------------------------------------------------

// Live tool registry. Built on first use so importing the chat agent does not
// open Redis or the WhatsApp client. Corpus retrieval stays on
// retrieveSimilarDocuments; runBaselineRagCore is not involved.

const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CRISIS_SUMMARY_TIMEOUT_MS = 15_000;
const CRISIS_SUMMARY_MAX = 600;

const telemetry = new MemoryAgentTelemetry();
let registry: ToolRegistry | undefined;

/**
 * A request id the registry accepts. A safe message id is kept, any other id
 * is hashed, and a missing id gets a fresh UUID so two id-less calls never
 * share a crisis receipt.
 */
export function operationalRequestId(messageId: string | null | undefined): string {
  if (!messageId) return randomUUID();
  if (MESSAGE_ID_PATTERN.test(messageId)) return messageId;
  return createHash("sha256").update(messageId).digest("hex").slice(0, 32);
}

export function getLiveToolRegistry(): ToolRegistry {
  if (!registry) {
    registry = buildProductionRegistry({
      ports: livePorts,
      approvals: createPgApprovalStore(),
      crisis: createPgCrisisStore(),
      telemetry,
    });
  }
  return registry;
}

export type DistressEscalationOutcome = "not_escalated" | "duplicate" | "alerted" | "alert_failed" | "no_responders";

export interface DistressEscalationInput {
  userId: string;
  permissionLevel: AccessLevel;
  messageId: string | null;
  /** The requester's own phone, as WhatsApp delivered it. */
  phone: string;
  displayName?: string;
  /**
   * Exactly what the user sent. It goes only into the managers' WhatsApp
   * message: never logged, persisted, traced, or sent to the summary model.
   */
  verbatimText: string;
  /** PII-redacted text. The only form the summary model sees. */
  redactedText: string;
}

/**
 * The single distress escalation path. Call it after the user's emergency
 * reply has been sent. It never throws.
 *
 * L0 and L1 are not escalated: they are the responders. For L2 and L3 it
 * records one receipt per inbound message, then alerts every L0 and L1 once,
 * in parallel, with the requester's name and phone, a short model summary,
 * and the verbatim message. A store failure still alerts.
 */
export async function escalateDistress(input: DistressEscalationInput): Promise<DistressEscalationOutcome> {
  if (isElevatedRole(input.permissionLevel)) return "not_escalated";
  try {
    const recorded = await getLiveToolRegistry().invoke(
      "escalate_crisis",
      { reason: "distress" },
      {
        userId: input.userId,
        permissionLevel: input.permissionLevel,
        requestId: operationalRequestId(input.messageId),
      }
    );
    if (recorded.ok && isRecord(recorded.data) && recorded.data.deduped === true) return "duplicate";

    const outcome = await alertManagers(input);
    safeRecord(telemetry, (recorder) =>
      recorder.recordCrisis({
        outcome,
        permissionLevel: input.permissionLevel,
        ...(outcome === "alerted" ? {} : { fault: "notifier_fault" }),
      })
    );
    return outcome;
  } catch (err) {
    logError("crisis_escalation_failed", err, { permissionLevel: input.permissionLevel });
    return "alert_failed";
  }
}

async function alertManagers(
  input: DistressEscalationInput
): Promise<"alerted" | "alert_failed" | "no_responders"> {
  let responders: string[];
  try {
    responders = await listResponderPhones();
  } catch (err) {
    logError("crisis_responders_lookup_failed", err);
    return "alert_failed";
  }
  if (responders.length === 0) {
    logError(
      "crisis_no_responders",
      new Error("No L0 or L1 phone number is registered, so no manager received the distress alert."),
      { permissionLevel: input.permissionLevel }
    );
    return "no_responders";
  }

  const summary = await summarizeDistress(input.redactedText);
  const body = formatManagerAlert(input, summary);
  const { sendWhatsAppTextMessage } = await import("@/lib/domain/whatsapp/client");
  const sent = await Promise.allSettled(responders.map((to) => sendWhatsAppTextMessage({ to, body })));

  let delivered = 0;
  sent.forEach((result, index) => {
    if (result.status === "fulfilled") {
      delivered += 1;
      return;
    }
    logError("crisis_alert_send_failed", result.reason, { phone: redactPhone(responders[index] ?? "") });
  });
  if (delivered === 0) {
    logError("crisis_alert_failed", new Error("No manager received the distress alert."), {
      responders: responders.length,
    });
    return "alert_failed";
  }
  return "alerted";
}

const CRISIS_SUMMARY_PROMPT =
  "אתה מסכם פנייה רגישה עבור מנהלים בארגון חינוכי. כתוב בעברית שניים עד שלושה משפטים קצרים: " +
  "מה הפונה מתאר, האם יש סימן לסכנה מיידית לחיים או לפגיעה גופנית, ועד כמה הפנייה דחופה. " +
  "אל תמציא פרטים, אל תאבחן, ואל תוסיף המלצות טיפוליות.";

const CRISIS_SUMMARY_UNAVAILABLE = "לא ניתן היה להפיק סיכום אוטומטי. יש לקרוא את ההודעה המקורית שלמטה.";

async function summarizeDistress(redactedText: string): Promise<string> {
  try {
    const { getLlmAdapter, resolveFastModel } = await import("@/lib/domain/chat/llm");
    const answer = await getLlmAdapter().generateText({
      model: resolveFastModel(),
      temperature: 0,
      signal: AbortSignal.timeout(CRISIS_SUMMARY_TIMEOUT_MS),
      messages: [
        { role: "system", content: CRISIS_SUMMARY_PROMPT },
        { role: "user", content: redactedText },
      ],
    });
    const trimmed = answer.trim();
    if (trimmed) return trimmed.slice(0, CRISIS_SUMMARY_MAX);
  } catch (err) {
    logError("crisis_summary_failed", err);
  }
  return CRISIS_SUMMARY_UNAVAILABLE;
}

function formatManagerAlert(input: DistressEscalationInput, summary: string): string {
  const name = input.displayName?.trim() || "שם לא רשום";
  return [
    "התראת מצוקה: נדרשת פנייה אנושית",
    `פונה: ${name} | טלפון: ${input.phone} | רמת הרשאה: L${input.permissionLevel}`,
    "",
    `סיכום: ${summary}`,
    "",
    "ההודעה המקורית:",
    input.verbatimText,
    "",
    "המשתמש קיבל הפניה לקווי החירום. נא ליצור איתו קשר בהקדם.",
  ].join("\n");
}

const livePorts: ProductionPorts = {
  async retrieve(query, permissionLevel) {
    const { retrieveSimilarDocuments } = await import("@/lib/domain/retrieval/retrieval");
    const documents = await retrieveSimilarDocuments(query, permissionLevel);
    return documents.length;
  },

  async loadStaffDay(permissionLevel) {
    const { loadTodayStaffDay } = await import("@/lib/domain/chat/session/adminHistory");
    const day = await loadTodayStaffDay(permissionLevel);
    const turns: ReportTurn[] = [];
    for (const row of day.rows) {
      const occurredAt = Date.parse(row.occurredAt);
      if (!Number.isFinite(occurredAt)) continue;
      turns.push({ userId: row.userId, permissionLevel: row.permissionLevel, occurredAt });
    }
    return { windowStart: day.windowStart, turns, transcript: day.formatted };
  },

  async userHistory(displayName, permissionLevel) {
    const { fetchTodayChatHistoryForPhone, findUsersByDisplayName, formatStaffRowsAsDirectReport } = await import(
      "@/lib/domain/chat/session/adminHistory"
    );
    const user = (await findUsersByDisplayName(displayName, permissionLevel))[0];
    if (!user) return { userFound: false, messageCount: 0 };
    const rows = await fetchTodayChatHistoryForPhone(user.phoneNumber, permissionLevel);
    if (rows.length === 0) return { userFound: true, messageCount: 0 };
    return {
      userFound: true,
      messageCount: rows.length,
      transcript: formatStaffRowsAsDirectReport(rows, user.displayName ?? user.phoneNumber),
    };
  },

  async listUsers() {
    const users = await getAllManagedUsers();
    return users.map((user) => ({
      phone: user.phone_number,
      displayName: user.display_name,
      permissionLevel: user.permission_level,
    }));
  },

  addUser(phone, displayName, targetLevel) {
    return insertAdminManagedUser(phone, displayName, targetLevel);
  },

  deleteUser(phone, requesterLevel) {
    return deleteAdminManagedUser(phone, requesterLevel);
  },

  async acceptUpload(uploadJobId, classificationLevel, ctx) {
    const found = await withUserTransaction(ctx.userId, ctx.permissionLevel, (client) =>
      client.query<{ classification_level: number; status: string }>(
        `SELECT classification_level, status
           FROM upload_jobs
          WHERE id = $1::uuid`,
        [uploadJobId]
      )
    );
    const row = found.rows[0];
    if (!row || row.classification_level !== classificationLevel) {
      throw new Error("ingest rejected");
    }
    if (row.status !== "queued" && row.status !== "processing") {
      throw new Error("ingest rejected");
    }
    const { enqueueHttpUploadJob } = await import("@/lib/domain/ingestion/worker");
    await enqueueHttpUploadJob(uploadJobId);
  },
};
