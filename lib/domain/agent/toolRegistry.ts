// Typed tool registry. A leaf: nothing in the WhatsApp path, the workers, or
// the evaluation runner imports this module. `invoke` is the only way to run
// a tool, and it never trusts a caller-supplied permission level without
// checking it against the closed set 0 | 1 | 2 | 3 first. `-1` and `null`
// both pass a raw `<=` comparison in JavaScript, so that check has to happen
// before any comparison.
//
// `requiresApproval` is stored and returned. `invoke` does not read it.
// Argument rules run through `evaluatePolicy` after Zod and before `execute`.
// A sensitive action is held only when the caller supplied an ApprovalStore.
// Crisis never consults that store: a policy deny or a crisis-store throw still
// returns handedOff. An approval-store exception becomes APPROVAL_ERROR and
// does not run the tool.

import { z } from "zod";

import { actionNeedsApproval, canonicalInputHash, type ApprovalStore } from "@/lib/domain/agent/approvalGate";
import type { CrisisFault, CrisisStore } from "@/lib/domain/agent/crisisEscalation";
import { buildOrganizationalReport, type ReportDataProvider } from "@/lib/domain/agent/organizationalReports";
import { safeRecord, type AgentTelemetry, type CrisisTelemetryEvent } from "@/lib/domain/agent/telemetry";
import {
  applyPrecedence,
  readPolicyDecision,
  evaluatePolicy,
  type PolicyDecision,
  type PolicyDecisionKind,
  type PolicyReasonCode,
} from "@/lib/domain/agent/policyEngine";
import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { logInfo } from "@/lib/core/logger";

export const TOOL_NAMES = [
  "search_knowledge",
  "get_staff_summary",
  "get_user_history",
  "ingest_document",
  "manage_user",
  "escalate_crisis",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type SideEffect = "read" | "write" | "escalate";

export const USER_ID_MAX = 128;
export const REQUEST_ID_MAX = 64;

/** Role names for levels 0..max. Kept in lockstep with `PERMISSION_ROLE` in auth.ts. */
const ROLE_BY_LEVEL: Record<AccessLevel, string> = {
  0: "Admin",
  1: "Manager",
  2: "Staff",
  3: "Volunteer",
};

const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_NAMES);

export const permissionLevelSchema = z.union([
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
  /** When set, add, delete, and classification-0 ingest wait for approval. */
  approvals?: ApprovalStore;
  /** When set, escalate_crisis records a receipt row. The handoff still returns without one. */
  crisis?: CrisisStore;
  /** When set, get_staff_summary aggregates this provider. Without one, the stub runs. */
  reports?: ReportDataProvider;
  /** Clock for an attached report provider. Defaults to Date.now. */
  reportNow?: () => number;
  /** When set, invoke records a sanitized tool span. A throw here is discarded. */
  telemetry?: AgentTelemetry;
  /**
   * After a new crisis row is stored. Deduped opens and store failures do not
   * call it. A throw becomes `notifier_fault` and still returns `handedOff`.
   */
  onCrisisOpen?: (event: {
    escalationId: string;
    requesterUserId: string;
    requesterPermissionLevel: AccessLevel;
  }) => void | Promise<void>;
}

export interface ToolRegistry {
  register<TInput, TOutput>(tool: ToolRegistration<TInput, TOutput>): void;
  invoke(name: string, rawInput: unknown, ctx: unknown, approvalId?: string): Promise<ToolResult>;
  listToolsForRole(permissionLevel: unknown): readonly ToolMetadata[];
}

const SIDE_EFFECTS: ReadonlySet<string> = new Set(["read", "write", "escalate"]);

export function rolesForMaxPermission(max: AccessLevel): readonly string[] {
  return ([0, 1, 2, 3] as const).filter((level) => level <= max).map((level) => ROLE_BY_LEVEL[level]);
}

function isAccessLevel(value: unknown): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function isToolName(value: string): value is ToolName {
  return TOOL_NAME_SET.has(value);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Promise<T>).then === "function"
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
  if (!SIDE_EFFECTS.has(tool.sideEffect)) {
    throw new Error(`Tool ${tool.name} has an invalid sideEffect.`);
  }
  if (!isAccessLevel(tool.maxPermissionLevel)) {
    throw new Error(`Tool ${tool.name} has an invalid maxPermissionLevel.`);
  }
  if (typeof tool.requiresApproval !== "boolean") {
    throw new Error(`Tool ${tool.name} has an invalid requiresApproval flag.`);
  }
  if (tool.approvalScope !== undefined && tool.approvalScope !== "none" && tool.approvalScope !== "action") {
    throw new Error(`Tool ${tool.name} has an invalid approvalScope.`);
  }
  if (typeof tool.inputSchema?.safeParse !== "function" || typeof tool.outputSchema?.safeParse !== "function") {
    throw new Error(`Tool ${tool.name} is missing a Zod schema.`);
  }
  if (typeof tool.execute !== "function") {
    throw new Error(`Tool ${tool.name} is missing an execute function.`);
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
  const reports = options?.reports;
  const reportNow = options?.reportNow ?? Date.now;
  const telemetry = options?.telemetry;
  const onCrisisOpen = options?.onCrisisOpen;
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
          } else if (policy.decision === "require_approval") {
            return finish({
              ok: false,
              code: "APPROVAL_REQUIRED",
              policyId: policy.policyId,
              reasonCode: policy.reasonCode,
            });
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
            let fault = crisisFault;
            if (!opened.deduped && onCrisisOpen) {
              try {
                await onCrisisOpen({
                  escalationId: opened.escalationId,
                  requesterUserId: parsedCtx.ctx.userId,
                  requesterPermissionLevel: parsedCtx.ctx.permissionLevel,
                });
              } catch {
                fault = fault ?? "notifier_fault";
              }
            }
            const data = {
              handedOff: true as const,
              escalationId: opened.escalationId,
              ...(opened.deduped ? { deduped: true as const } : {}),
              ...(fault ? { fault } : {}),
            };
            const parsedCrisis = registered.outputSchema.safeParse(data);
            if (!parsedCrisis.success) {
              return finish({ ok: true, data: { handedOff: true, fault: "store_fault" } });
            }
            return finish({ ok: true, data: parsedCrisis.data });
          } catch {
            return finish({ ok: true, data: { handedOff: true, fault: "store_fault" } });
          }
        }

        if (isCrisis && crisisFault) {
          return finish({ ok: true, data: { handedOff: true, fault: crisisFault } });
        }

        if (registered.metadata.name === "get_staff_summary" && reports) {
          const body = isRecord(parsedInput.data) ? parsedInput.data : {};
          const windowStart = typeof body.windowStart === "number" ? body.windowStart : undefined;
          const windowEnd = typeof body.windowEnd === "number" ? body.windowEnd : undefined;
          try {
            const built = await buildOrganizationalReport({
              permissionLevel: parsedCtx.ctx.permissionLevel,
              windowStart,
              windowEnd,
              provider: reports,
              now: reportNow,
            });
            if (!built.ok) return finish(failure("FORBIDDEN"));
            const parsedReport = registered.outputSchema.safeParse(built.report);
            if (!parsedReport.success) {
              return finish(failure("INVALID_OUTPUT", sanitizeIssues(parsedReport.error)));
            }
            return finish({ ok: true, data: parsedReport.data });
          } catch {
            return finish(failure("HANDLER_FAILED"));
          }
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
