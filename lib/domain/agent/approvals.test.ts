// Tests for approvals.ts: canonical hashing, actionNeedsApproval, the memory and
// Postgres stores, decideApproval, and the registry's approval gate.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import {
  APPROVAL_TTL_MS,
  approvalConsumeSql,
  approvalInsertSql,
  type ApprovalRecord,
  type ApprovalStore,
  type ApprovalTransaction,
  canonicalInputHash,
  createPgApprovalStore,
  decideApproval,
  MemoryApprovalStore,
} from "@/lib/domain/agent/approvals";
import {
  createOrganizationalRegistry,
  createToolRegistry,
  escalateCrisisTool,
  ingestDocumentTool,
  manageUserTool,
  searchKnowledgeTool,
  type ToolContext,
} from "@/lib/domain/agent/tools";
import { routeWorkflow } from "@/lib/domain/agent/workflows/router";

describe("human approval gate", () => {
  const USER_ID = "user-DO-NOT-LOG";
  const OTHER_USER = "other-user";
  const APPROVER_ID = "approver-l0";
  const REQUEST_ID = "req-1";
  const SECRET_QUERY = "OMEGA-7741 secret query";
  const SECRET_PHONE = "035550199";
  const SECRET_NAME = "יעל לוינסקי";
  const OTHER_PHONE = "035550200";

  const DELETE_INPUT = { action: "delete" as const, phone: SECRET_PHONE };
  const ADD_INPUT = {
    action: "add" as const,
    displayName: SECRET_NAME,
    phone: SECRET_PHONE,
    targetLevel: 2 as const,
  };
  const INGEST_L0 = { uploadJobId: "job-1", classificationLevel: 0 as const };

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

  function caller(level: AccessLevel, userId = USER_ID): ToolContext {
    return { userId, permissionLevel: level, requestId: REQUEST_ID };
  }

  const APPROVER = caller(0, APPROVER_ID);

  function failureOf<T extends { ok: boolean }>(result: T): Extract<T, { ok: false }> {
    if (result.ok) throw new Error("expected a failure");
    return result as Extract<T, { ok: false }>;
  }

  function recordWithoutHash(record: ApprovalRecord): string {
    const { inputHash: _hash, ...rest } = record;
    return JSON.stringify(rest);
  }

  let logSpy: jest.SpyInstance;
  let now = 1_000_000;

  beforeEach(() => {
    now = 1_000_000;
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  function logText(): string {
    return logSpy.mock.calls.map((call) => String(call[0])).join("\n");
  }

  function storeAt(ttlMs = 1_000): MemoryApprovalStore {
    return new MemoryApprovalStore({ ttlMs, now: () => now });
  }

  function registryFor(store: ApprovalStore | undefined, execute?: () => Promise<{ outcome: "accepted" }>) {
    let executed = 0;
    const registry = createToolRegistry(store ? { approvals: store } : undefined);
    registry.register({
      ...manageUserTool,
      execute: async () => {
        executed += 1;
        if (execute) return execute();
        return { outcome: "accepted" as const };
      },
    });
    registry.register(ingestDocumentTool);
    registry.register(searchKnowledgeTool);
    registry.register({ ...escalateCrisisTool, requiresApproval: true });
    return {
      registry,
      executed: () => executed,
    };
  }

  async function holdDelete(store: MemoryApprovalStore, level: AccessLevel = 0) {
    const { registry, executed } = registryFor(store);
    const held = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(level)));
    return { registry, executed, held };
  }

  it("hashes Zod-shaped objects by key, not by insertion order", () => {
    const parsed = { action: "add", displayName: "Ada", phone: SECRET_PHONE, targetLevel: 2 };
    const reversed = { targetLevel: 2, phone: SECRET_PHONE, displayName: "Ada", action: "add" };
    expect(canonicalInputHash(parsed)).toBe(canonicalInputHash(reversed));
    expect(canonicalInputHash(parsed)).not.toBe(canonicalInputHash({ ...parsed, phone: OTHER_PHONE }));
    expect(canonicalInputHash(parsed)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("uses the default fifteen-minute TTL from a single clock read", () => {
    const store = new MemoryApprovalStore({ now: () => 10 });
    const row = store.createPending({
      toolName: "manage_user",
      inputHash: "abc",
      requesterUserId: USER_ID,
      requesterPermissionLevel: 1,
    });
    expect(row.expiresAt - row.createdAt).toBe(APPROVAL_TTL_MS);
    expect(APPROVAL_TTL_MS).toBe(15 * 60 * 1000);
  });

  it("holds add, delete, and classification 0, and runs every other action", async () => {
    const store = storeAt();
    const registry = createOrganizationalRegistry({ approvals: store });

    expect((await registry.invoke("search_knowledge", { query: SECRET_QUERY }, caller(3))).ok).toBe(true);
    expect((await registry.invoke("manage_user", { action: "list" }, caller(1))).ok).toBe(true);
    expect(
      (
        await registry.invoke(
          "ingest_document",
          { uploadJobId: "job-1", classificationLevel: 1 },
          caller(1)
        )
      ).ok
    ).toBe(true);
    expect(await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3), SECRET_PHONE)).toEqual({
      ok: true,
      data: { handedOff: true },
    });
    expect(store.size).toBe(0);

    const crisis = createToolRegistry({
      approvals: {
        now: () => now,
        createPending() {
          throw new Error(`crisis touched the store ${SECRET_PHONE}`);
        },
        decide() {
          throw new Error("crisis touched decide");
        },
        consume() {
          throw new Error("crisis touched consume");
        },
      },
    });
    crisis.register({ ...escalateCrisisTool, requiresApproval: true });
    expect(await crisis.invoke("escalate_crisis", { reason: "distress" }, caller(3), SECRET_PHONE)).toEqual({
      ok: true,
      data: { handedOff: true },
    });

    const removed = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(1)));
    const added = failureOf(await registry.invoke("manage_user", ADD_INPUT, caller(1)));
    const ingested = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0)));
    expect(removed.code).toBe("APPROVAL_REQUIRED");
    expect(added.code).toBe("APPROVAL_REQUIRED");
    expect(ingested.code).toBe("APPROVAL_REQUIRED");
    expect(store.size).toBe(3);
    expect(logText()).not.toContain(removed.approvalId ?? "");
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(USER_ID);
  });

  it("creates one pending row and does not execute until a different L0 approves", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdDelete(store, 1);
    expect(held).toMatchObject({
      ok: false,
      code: "APPROVAL_REQUIRED",
      policyId: "manage_user.delete",
      reasonCode: "approval_required",
    });
    expect(held.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(executed()).toBe(0);
    const row = store.read(held.approvalId ?? "");
    expect(row?.status).toBe("pending");
    expect(row?.toolName).toBe("manage_user");
    expect(row?.requesterUserId).toBe(USER_ID);
    expect(row?.requesterPermissionLevel).toBe(1);
    expect(row && recordWithoutHash(row)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(row)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(held.approvalId ?? "");

    const again = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(1), held.approvalId));
    expect(again).toMatchObject({ code: "APPROVAL_REQUIRED", approvalId: held.approvalId });
    expect(store.size).toBe(1);
    expect(executed()).toBe(0);

    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { meta: Record<string, unknown> };
    expect(Object.keys(line.meta).sort()).toEqual(TOOL_LOG_KEYS);
    expect(line.meta.outcome).toBe("APPROVAL_REQUIRED");
    expect(JSON.stringify(line.meta)).not.toContain(held.approvalId ?? "");
  });

  it("executes once after approval and then reports the approval consumed", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdDelete(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    const expiresAt = store.read(id)?.expiresAt;
    expect(store.read(id)?.status).toBe("approved");
    expect(store.read(id)?.expiresAt).toBe(expiresAt);

    const ran = await registry.invoke("manage_user", DELETE_INPUT, caller(0), id);
    expect(ran).toEqual({ ok: true, data: { outcome: "accepted" } });
    expect(executed()).toBe(1);
    expect(store.read(id)?.status).toBe("consumed");

    const second = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0), id));
    expect(second.code).toBe("APPROVAL_ALREADY_CONSUMED");
    expect(second.approvalId).toBeUndefined();
    expect(executed()).toBe(1);
  });

  it("does not consume an approval when the payload, tool, or caller level differs", async () => {
    const store = storeAt();
    let ingestRuns = 0;
    const registry = createToolRegistry({ approvals: store });
    let deletes = 0;
    registry.register({
      ...manageUserTool,
      execute: async () => {
        deletes += 1;
        return { outcome: "accepted" as const };
      },
    });
    registry.register({
      ...ingestDocumentTool,
      execute: async () => {
        ingestRuns += 1;
        return { accepted: true as const };
      },
    });

    const held = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0)));
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });

    const changed = failureOf(
      await registry.invoke("manage_user", { action: "delete", phone: OTHER_PHONE }, caller(0), id)
    );
    expect(changed.code).toBe("APPROVAL_MISMATCH");
    expect(changed.approvalId).toBeUndefined();
    expect(store.read(id)?.status).toBe("approved");

    const otherTool = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), id));
    expect(otherTool.code).toBe("APPROVAL_MISMATCH");
    expect(ingestRuns).toBe(0);

    const otherLevel = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(1), id));
    expect(otherLevel.code).toBe("APPROVAL_MISMATCH");
    expect(deletes).toBe(0);
    expect(store.read(id)?.status).toBe("approved");

    expect(await registry.invoke("manage_user", DELETE_INPUT, caller(0), id)).toEqual({
      ok: true,
      data: { outcome: "accepted" },
    });
    expect(deletes).toBe(1);
  });

  it("returns the same not-found result for a forged id and for another user's approval", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdDelete(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });

    const forged = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0), SECRET_PHONE));
    const crossUser = failureOf(
      await registry.invoke("manage_user", DELETE_INPUT, caller(0, OTHER_USER), id)
    );
    const missing = failureOf(
      await registry.invoke("manage_user", DELETE_INPUT, caller(0), "00000000-0000-4000-8000-000000000000")
    );
    expect(forged).toEqual({
      ok: false,
      code: "APPROVAL_NOT_FOUND",
      policyId: "manage_user.delete",
      reasonCode: "delete_caller_only",
    });
    expect(crossUser).toEqual(forged);
    expect(missing).toEqual(forged);
    expect(store.read(id)?.status).toBe("approved");
    expect(executed()).toBe(0);
    expect(logText()).not.toContain(id);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(OTHER_USER);

    expect(await registry.invoke("manage_user", DELETE_INPUT, caller(0), id)).toEqual({
      ok: true,
      data: { outcome: "accepted" },
    });
    expect(executed()).toBe(1);
  });

  it("expires a pending decision and an approved consume when the clock reaches the deadline", async () => {
    const pendingStore = storeAt(1_000);
    const pendingGate = await holdDelete(pendingStore);
    const pendingId = pendingGate.held.approvalId ?? "";
    now = 1_001_000;
    expect(await decideApproval(pendingStore, pendingId, "approved", APPROVER)).toEqual({
      ok: false,
      code: "APPROVAL_EXPIRED",
    });
    expect(pendingStore.read(pendingId)?.status).toBe("expired");
    expect(pendingGate.executed()).toBe(0);

    now = 1_000_000;
    const store = storeAt(1_000);
    const { registry, executed, held } = await holdDelete(store);
    const id = held.approvalId ?? "";
    now = 1_000_500;
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    expect(store.read(id)?.expiresAt).toBe(1_001_000);
    now = 1_001_000;
    const expired = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0), id));
    expect(expired.code).toBe("APPROVAL_EXPIRED");
    expect(store.read(id)?.status).toBe("expired");
    expect(executed()).toBe(0);
  });

  it("does not execute a denied approval", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdDelete(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "denied", APPROVER)).toEqual({ ok: true, status: "denied" });
    const denied = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0), id));
    expect(denied.code).toBe("APPROVAL_DENIED");
    expect(store.read(id)?.status).toBe("denied");
    expect(executed()).toBe(0);
  });

  it("rejects L1–L3 approvers and self-approval without leaving pending", async () => {
    const store = storeAt();
    const { held } = await holdDelete(store, 0);
    const id = held.approvalId ?? "";
    for (const level of [1, 2, 3] as const) {
      expect(await decideApproval(store, id, "approved", caller(level, `tier-${level}`))).toEqual({
        ok: false,
        code: "APPROVER_FORBIDDEN",
      });
    }
    expect(await decideApproval(store, id, "denied", caller(0))).toEqual({ ok: false, code: "APPROVER_FORBIDDEN" });
    expect(
      await decideApproval(store, "00000000-0000-4000-8000-000000000099", "approved", caller(2, "tier-2"))
    ).toEqual({ ok: false, code: "APPROVER_FORBIDDEN" });
    expect(await decideApproval(store, id, "approved", { userId: APPROVER_ID, permissionLevel: -1 })).toEqual({
      ok: false,
      code: "INVALID_CONTEXT",
    });
    expect(store.read(id)?.status).toBe("pending");
  });

  it("lets a policy deny win and never asks the store", async () => {
    let creates = 0;
    let consumes = 0;
    const memory = storeAt();
    const store: ApprovalStore = {
      now: () => memory.now(),
      createPending(binding) {
        creates += 1;
        return memory.createPending(binding);
      },
      decide(id, approver, decision) {
        return memory.decide(id, approver, decision);
      },
      consume(id, binding) {
        consumes += 1;
        return memory.consume(id, binding);
      },
    };
    let executed = 0;
    const registry = createToolRegistry({ approvals: store });
    registry.register({
      ...manageUserTool,
      execute: async () => {
        executed += 1;
        return { outcome: "accepted" as const };
      },
    });
    registry.register({
      ...ingestDocumentTool,
      execute: async () => {
        executed += 1;
        return { accepted: true as const };
      },
    });

    const peer = failureOf(
      await registry.invoke(
        "manage_user",
        { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 1 },
        caller(1),
        "00000000-0000-4000-8000-000000000001"
      )
    );
    expect(peer).toMatchObject({
      code: "POLICY_DENIED",
      policyId: "manage_user.add",
      reasonCode: "target_not_outranked",
    });
    const classified = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(1)));
    expect(classified).toMatchObject({
      code: "POLICY_DENIED",
      policyId: "ingest_document.classification",
      reasonCode: "classification_above_caller",
    });
    expect(creates).toBe(0);
    expect(consumes).toBe(0);
    expect(executed).toBe(0);
    expect(memory.size).toBe(0);
    expect(JSON.stringify(peer)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(classified)).not.toContain(SECRET_NAME);
  });

  it("returns APPROVAL_ERROR when the store throws and does not execute", async () => {
    let executed = 0;
    const exploding = createToolRegistry({
      approvals: {
        now: () => now,
        createPending() {
          throw new Error(`store exploded ${SECRET_PHONE} ${SECRET_NAME}`);
        },
        decide() {
          throw new Error("unused");
        },
        consume() {
          throw new Error(`consume exploded ${SECRET_PHONE}`);
        },
      },
    });
    exploding.register({
      ...manageUserTool,
      execute: async () => {
        executed += 1;
        return { outcome: "accepted" as const };
      },
    });
    const created = failureOf(await exploding.invoke("manage_user", DELETE_INPUT, caller(0)));
    expect(created.code).toBe("APPROVAL_ERROR");
    expect(created.approvalId).toBeUndefined();
    expect(executed).toBe(0);
    expect(JSON.stringify(created)).not.toContain("store exploded");
    expect(logText()).not.toContain("store exploded");
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);

    const memory = storeAt();
    const shaky: ApprovalStore = {
      now: () => memory.now(),
      createPending: (binding) => memory.createPending(binding),
      decide() {
        throw new Error(`decide exploded ${SECRET_NAME}`);
      },
      consume: (id, binding) => memory.consume(id, binding),
    };
    const pending = await shaky.createPending({
      toolName: "manage_user",
      inputHash: "abc",
      requesterUserId: USER_ID,
      requesterPermissionLevel: 0,
    });
    const decision = await decideApproval(shaky, pending.approvalId, "approved", APPROVER);
    expect(decision).toEqual({ ok: false, code: "APPROVAL_ERROR" });
    expect(JSON.stringify(decision)).not.toContain("decide exploded");
    expect(JSON.stringify(decision)).not.toContain(SECRET_NAME);
    expect(memory.read(pending.approvalId)?.status).toBe("pending");
  });

  it("keeps the row approved when consume throws, and a handler failure stays consumed", async () => {
    const memory = storeAt();
    const flaky: ApprovalStore = {
      now: () => memory.now(),
      createPending: (binding) => memory.createPending(binding),
      decide: (id, approver, decision) => memory.decide(id, approver, decision),
      consume() {
        throw new Error(`consume exploded ${SECRET_PHONE}`);
      },
    };
    let executed = 0;
    const registry = createToolRegistry({ approvals: flaky });
    registry.register({
      ...manageUserTool,
      execute: async () => {
        executed += 1;
        return { outcome: "accepted" as const };
      },
    });
    const held = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0)));
    const id = held.approvalId ?? "";
    expect(await decideApproval(memory, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    const failed = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0), id));
    expect(failed.code).toBe("APPROVAL_ERROR");
    expect(memory.read(id)?.status).toBe("approved");
    expect(executed).toBe(0);
    expect(JSON.stringify(failed)).not.toContain("consume exploded");
    expect(logText()).not.toContain("consume exploded");
    expect(logText()).not.toContain(SECRET_PHONE);

    let handlerRuns = 0;
    const live = createToolRegistry({ approvals: memory });
    live.register({
      ...manageUserTool,
      execute() {
        handlerRuns += 1;
        throw new Error(`handler exploded ${SECRET_PHONE}`);
      },
    });
    const crashed = failureOf(await live.invoke("manage_user", DELETE_INPUT, caller(0), id));
    expect(crashed.code).toBe("HANDLER_FAILED");
    expect(memory.read(id)?.status).toBe("consumed");
    const replay = failureOf(await live.invoke("manage_user", DELETE_INPUT, caller(0), id));
    expect(replay.code).toBe("APPROVAL_ALREADY_CONSUMED");
    expect(handlerRuns).toBe(1);
    expect(logText()).not.toContain("handler exploded");
  });

  it("lets only one of two overlapping consumes execute", async () => {
    const store = storeAt();
    let started = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const registry = createToolRegistry({ approvals: store });
    registry.register({
      ...manageUserTool,
      execute: () => {
        started += 1;
        return gate.then(() => ({ outcome: "accepted" as const }));
      },
    });
    const held = failureOf(await registry.invoke("manage_user", DELETE_INPUT, caller(0)));
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });

    const both = Promise.all([
      registry.invoke("manage_user", DELETE_INPUT, caller(0), id),
      registry.invoke("manage_user", DELETE_INPUT, caller(0), id),
    ]);
    expect(started).toBe(1);
    release();
    const [first, second] = await both;
    const codes = [first, second].map((result) => (result.ok ? "ok" : result.code)).sort();
    expect(codes).toEqual(["APPROVAL_ALREADY_CONSUMED", "ok"]);
    expect(store.read(id)?.status).toBe("consumed");
  });

  it("hashes the parsed input and ignores an unknown field", async () => {
    const store = storeAt();
    const registry = createToolRegistry({ approvals: store });
    registry.register(manageUserTool);
    const padded = { action: "add" as const, displayName: "  Ada  ", phone: SECRET_PHONE, targetLevel: 2 as const };
    const held = failureOf(await registry.invoke("manage_user", padded, caller(1)));
    const row = store.read(held.approvalId ?? "");
    expect(row?.inputHash).toBe(
      canonicalInputHash({ action: "add", displayName: "Ada", phone: SECRET_PHONE, targetLevel: 2 })
    );
    expect(row?.inputHash).not.toBe(canonicalInputHash(padded));

    const extra = failureOf(
      await registry.invoke("manage_user", { ...DELETE_INPUT, [SECRET_NAME]: true }, caller(0))
    );
    expect(extra.code).toBe("INVALID_INPUT");
    expect(store.size).toBe(1);
    expect(JSON.stringify(extra)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("still executes a sensitive action when no approval store is configured", async () => {
    const registry = createOrganizationalRegistry();
    expect(await registry.invoke("manage_user", DELETE_INPUT, caller(0))).toEqual({
      ok: true,
      data: { outcome: "accepted" },
    });
    expect(await registry.invoke("ingest_document", INGEST_L0, caller(0))).toEqual({
      ok: true,
      data: { accepted: true },
    });
  });

  it("forwards an approval through the workflow router without logging the id", async () => {
    const store = storeAt();
    const registry = createOrganizationalRegistry({ approvals: store });
    const held = failureOf(
      await routeWorkflow("administrative_assistant", DELETE_INPUT, caller(1), registry)
    );
    expect(held).toMatchObject({
      ok: false,
      workflow: "administrative_assistant",
      tool: "manage_user",
      code: "APPROVAL_REQUIRED",
    });
    const id = held.approvalId ?? "";
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const workflowLine = logSpy.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { event?: string; meta?: Record<string, unknown> })
      .filter((line) => line.event === "workflow_run")
      .at(-1);
    expect(Object.keys(workflowLine?.meta ?? {}).sort()).toEqual(WORKFLOW_LOG_KEYS);
    expect(workflowLine?.meta?.outcome).toBe("APPROVAL_REQUIRED");
    expect(logText()).not.toContain(id);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(USER_ID);

    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    const ran = await routeWorkflow("administrative_assistant", DELETE_INPUT, caller(1), registry, {
      approvalId: id,
    });
    expect(ran).toEqual({
      ok: true,
      workflow: "administrative_assistant",
      tool: "manage_user",
      data: { outcome: "accepted" },
    });
    const again = failureOf(
      await routeWorkflow("administrative_assistant", DELETE_INPUT, caller(1), registry, { approvalId: id })
    );
    expect(again.code).toBe("APPROVAL_ALREADY_CONSUMED");
    expect(logText()).not.toContain(id);

    const listed = await routeWorkflow("administrative_assistant", { action: "list" }, caller(1), registry);
    expect(listed).toEqual({
      ok: true,
      workflow: "administrative_assistant",
      tool: "manage_user",
      data: { outcome: "accepted" },
    });
    const searched = await routeWorkflow("knowledge_assistant", { query: "q" }, caller(2), registry);
    expect(searched.ok).toBe(true);
  });
});

describe("postgres approval store", () => {
  const REQUESTER = "11111111-1111-4111-8111-111111111111";
  const APPROVER = "22222222-2222-4222-8222-222222222222";
  const PENDING_ID = "33333333-3333-4333-8333-333333333333";
  const SECRET_PHONE = "035550199";
  const HASH = "a".repeat(64);
  const T0 = 1_700_000_000_000;

  interface Row {
    [key: string]: unknown;
  }

  interface TxCall {
    userId: string;
    level: number;
  }

  /**
   * In-memory stand-in for approval_records. Every UPDATE applies its full
   * WHERE predicate, so a test exercises the same single-statement guard the
   * real SQL relies on.
   */
  function approvalDb(options: { expiresAt?: number } = {}) {
    const rows: Row[] = [];
    const sql: string[] = [];
    const calls: TxCall[] = [];
    const ok = (found: Row[], command: string) => ({ rows: found, rowCount: found.length, command, oid: 0, fields: [] });
    const transaction = async (
      userId: string,
      level: number,
      fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>
    ) => {
      calls.push({ userId, level });
      return fn({
        async query(text: string, params: unknown[] = []) {
          sql.push(text);
          expect(JSON.stringify(params)).not.toContain(SECRET_PHONE);
          if (text.includes("INSERT INTO approval_records")) {
            const row: Row = {
              approval_id: PENDING_ID,
              status: "pending",
              tool_name: params[0],
              input_hash: params[1],
              requester_user_id: params[2],
              requester_permission_level: params[3],
              created_at: new Date(T0),
              expires_at: new Date(options.expiresAt ?? Date.now() + 15 * 60 * 1000),
            };
            rows.push(row);
            return ok([row], "INSERT");
          }
          if (text.includes("SET status = 'consumed'")) {
            const row = rows.find(
              (item) =>
                item.approval_id === params[0] &&
                item.status === "approved" &&
                item.tool_name === params[1] &&
                item.input_hash === params[2] &&
                item.requester_user_id === params[3] &&
                item.requester_permission_level === params[4]
            );
            if (!row) return ok([], "UPDATE");
            row.status = "consumed";
            return ok([{ approval_id: row.approval_id }], "UPDATE");
          }
          if (text.includes("SET status = $2")) {
            const row = rows.find(
              (item) =>
                item.approval_id === params[0] &&
                item.status === "pending" &&
                item.requester_user_id !== params[2] &&
                new Date(item.expires_at as Date).getTime() > Date.now()
            );
            if (!row) return ok([], "UPDATE");
            row.status = params[1];
            return ok([{ approval_id: row.approval_id, status: row.status }], "UPDATE");
          }
          const row = rows.find((item) => item.approval_id === params[0]);
          return ok(row ? [row] : [], "SELECT");
        },
      });
    };
    return { rows, sql, calls, transaction: transaction as unknown as ApprovalTransaction };
  }

  const BINDING = {
    toolName: "manage_user",
    inputHash: HASH,
    requesterUserId: REQUESTER,
    requesterPermissionLevel: 1 as const,
  };

  it("keeps phones and text out of the SQL and consumes with one guarded UPDATE", () => {
    expect(approvalInsertSql).not.toMatch(/phone|display_name|content|query/i);
    expect(approvalConsumeSql).not.toMatch(/phone|display_name|content/i);
    expect(approvalConsumeSql).toMatch(/^\s*UPDATE approval_records/);
    for (const predicate of [
      "status = 'approved'",
      "tool_name = $2",
      "input_hash = $3",
      "requester_user_id = $4::uuid",
      "requester_permission_level = $5",
      "expires_at > now()",
    ]) {
      expect(approvalConsumeSql).toContain(predicate);
    }
    expect(approvalConsumeSql).toContain("RETURNING");
  });

  it("runs every call inside the acting user's transaction", async () => {
    const db = approvalDb();
    const store = createPgApprovalStore({ transaction: db.transaction });
    const pending = await store.createPending(BINDING);
    await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "approved");
    await store.consume(pending.approvalId, BINDING);
    expect(db.calls).toEqual([
      { userId: REQUESTER, level: 1 },
      { userId: APPROVER, level: 0 },
      { userId: REQUESTER, level: 1 },
    ]);
  });

  it("consumes an approval once and reports the second consume", async () => {
    const db = approvalDb();
    const store = createPgApprovalStore({ transaction: db.transaction });
    const pending = await store.createPending(BINDING);
    expect(pending).toMatchObject({ status: "pending", requesterUserId: REQUESTER, requesterPermissionLevel: 1 });
    expect(await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "approved")).toEqual({
      ok: true,
      status: "approved",
    });
    const [first, second] = await Promise.all([
      store.consume(pending.approvalId, BINDING),
      store.consume(pending.approvalId, BINDING),
    ]);
    expect([first, second].filter((result) => result.ok)).toHaveLength(1);
    expect(await store.consume(pending.approvalId, BINDING)).toEqual({
      ok: false,
      code: "APPROVAL_ALREADY_CONSUMED",
    });
    expect(JSON.stringify(db.rows)).not.toContain(SECRET_PHONE);
  });

  it("classifies a failed decide without a second write", async () => {
    const db = approvalDb();
    const store = createPgApprovalStore({ transaction: db.transaction });
    const pending = await store.createPending(BINDING);

    expect(await store.decide(pending.approvalId, { userId: REQUESTER, permissionLevel: 0 }, "approved")).toEqual({
      ok: false,
      code: "APPROVER_FORBIDDEN",
    });
    expect(
      await store.decide("44444444-4444-4444-8444-444444444444", { userId: APPROVER, permissionLevel: 0 }, "approved")
    ).toEqual({ ok: false, code: "APPROVAL_NOT_FOUND" });

    await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "denied");
    expect(await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "approved")).toEqual({
      ok: false,
      code: "APPROVAL_DENIED",
    });
    expect(await store.consume(pending.approvalId, BINDING)).toEqual({ ok: false, code: "APPROVAL_DENIED" });
  });

  it("expires a row whose deadline passed, for decide and for consume", async () => {
    const db = approvalDb({ expiresAt: Date.now() - 1 });
    const store = createPgApprovalStore({ transaction: db.transaction });
    const pending = await store.createPending(BINDING);
    expect(await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "approved")).toEqual({
      ok: false,
      code: "APPROVAL_EXPIRED",
    });
    expect(await store.consume(pending.approvalId, BINDING)).toEqual({ ok: false, code: "APPROVAL_EXPIRED" });
  });

  it("holds a pending row and rejects a mismatched or foreign binding", async () => {
    const db = approvalDb();
    const store = createPgApprovalStore({ transaction: db.transaction });
    const pending = await store.createPending(BINDING);
    expect(await store.consume(pending.approvalId, BINDING)).toEqual({
      ok: false,
      code: "APPROVAL_REQUIRED",
      approvalId: PENDING_ID,
    });
    await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "approved");
    expect(await store.consume(pending.approvalId, { ...BINDING, inputHash: "b".repeat(64) })).toEqual({
      ok: false,
      code: "APPROVAL_MISMATCH",
    });
    expect(await store.consume(pending.approvalId, { ...BINDING, requesterPermissionLevel: 2 })).toEqual({
      ok: false,
      code: "APPROVAL_MISMATCH",
    });
    expect(await store.consume(pending.approvalId, { ...BINDING, requesterUserId: APPROVER })).toEqual({
      ok: false,
      code: "APPROVAL_NOT_FOUND",
    });
    expect(await store.consume(pending.approvalId, BINDING)).toEqual({ ok: true });
  });

  it("reads an out-of-range stored level back as L3, never as a wider tier", async () => {
    const db = approvalDb();
    const store = createPgApprovalStore({ transaction: db.transaction });
    const created = await store.createPending({ ...BINDING, requesterPermissionLevel: -1 as unknown as 0 });
    expect(created.requesterPermissionLevel).toBe(3);
  });

  it("does not open a transaction for L1–L3 or a malformed approver", async () => {
    const db = approvalDb();
    const store = createPgApprovalStore({ transaction: db.transaction });
    for (const approver of [
      { userId: APPROVER, permissionLevel: 1 },
      { userId: APPROVER, permissionLevel: -1 },
      { userId: APPROVER, permissionLevel: null },
      { userId: "   ", permissionLevel: 0 },
    ]) {
      const result = await decideApproval(store, PENDING_ID, "approved", approver);
      expect(result.ok).toBe(false);
    }
    expect(db.calls).toEqual([]);
  });
});
