// Tests for approvals.ts: canonical hashing, actionNeedsApproval, the memory and
// Postgres stores, decideApproval, and the registry's approval gate.
//
// Only an L0-classified ingest is held for approval. manage_user add and
// delete run directly for L0 and L1.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import {
  actionNeedsApproval,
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

describe("human approval gate", () => {
  const USER_ID = "user-DO-NOT-LOG";
  const OTHER_USER = "other-user";
  const APPROVER_ID = "approver-l0";
  const REQUEST_ID = "req-1";
  const SECRET_QUERY = "OMEGA-7741 secret query";
  const SECRET_PHONE = "035550199";
  const SECRET_NAME = "יעל לוינסקי";

  const INGEST_L0 = { uploadJobId: "job-1", classificationLevel: 0 as const };
  const INGEST_BINDING_POLICY = "ingest_document.classification";

  const TOOL_LOG_KEYS = [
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
  ];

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

  /** A registry whose ingest executor counts runs. `execute` may replace it. */
  function registryFor(store: ApprovalStore | undefined, execute?: () => Promise<{ accepted: true }>) {
    let executed = 0;
    const registry = createToolRegistry(store ? { approvals: store } : undefined);
    registry.register({
      ...ingestDocumentTool,
      execute: async () => {
        executed += 1;
        if (execute) return execute();
        return { accepted: true as const };
      },
    });
    registry.register(manageUserTool);
    registry.register(searchKnowledgeTool);
    registry.register({ ...escalateCrisisTool, requiresApproval: true });
    return { registry, executed: () => executed };
  }

  async function holdIngest(store: ApprovalStore) {
    const { registry, executed } = registryFor(store);
    const held = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0)));
    return { registry, executed, held };
  }

  it("hashes Zod-shaped objects by key, not by insertion order", () => {
    const parsed = { uploadJobId: "job-1", classificationLevel: 0 };
    const reversed = { classificationLevel: 0, uploadJobId: "job-1" };
    expect(canonicalInputHash(parsed)).toBe(canonicalInputHash(reversed));
    expect(canonicalInputHash(parsed)).not.toBe(canonicalInputHash({ ...parsed, uploadJobId: "job-2" }));
    expect(canonicalInputHash(parsed)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("uses the default fifteen-minute TTL from a single clock read", () => {
    const store = new MemoryApprovalStore({ now: () => 10 });
    const row = store.createPending({
      toolName: "ingest_document",
      inputHash: "abc",
      requesterUserId: USER_ID,
      requesterPermissionLevel: 0,
    });
    expect(row.expiresAt - row.createdAt).toBe(APPROVAL_TTL_MS);
    expect(APPROVAL_TTL_MS).toBe(15 * 60 * 1000);
  });

  it("holds only an L0-classified ingest; add and delete never need approval", () => {
    expect(actionNeedsApproval("ingest_document", INGEST_L0)).toBe(true);
    expect(actionNeedsApproval("ingest_document", { ...INGEST_L0, classificationLevel: 1 })).toBe(false);
    for (const action of ["add", "delete", "list"]) {
      expect(actionNeedsApproval("manage_user", { action })).toBe(false);
    }
    expect(actionNeedsApproval("escalate_crisis", { reason: "distress" })).toBe(false);
    expect(actionNeedsApproval("search_knowledge", { query: "q" })).toBe(false);
  });

  it("runs add, delete, and every other action directly even with a store attached", async () => {
    const store = storeAt();
    const registry = createOrganizationalRegistry({ approvals: store });

    expect((await registry.invoke("search_knowledge", { query: SECRET_QUERY }, caller(3))).ok).toBe(true);
    expect((await registry.invoke("manage_user", { action: "list" }, caller(0))).ok).toBe(true);
    for (const level of [0, 1] as const) {
      expect(
        await registry.invoke(
          "manage_user",
          { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 2 },
          caller(level)
        )
      ).toEqual({ ok: true, data: { outcome: "accepted" } });
      expect(await registry.invoke("manage_user", { action: "delete", phone: SECRET_PHONE }, caller(level))).toEqual({
        ok: true,
        data: { outcome: "accepted" },
      });
    }
    expect(
      (await registry.invoke("ingest_document", { uploadJobId: "job-1", classificationLevel: 1 }, caller(1))).ok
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

    const ingested = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0)));
    expect(ingested.code).toBe("APPROVAL_REQUIRED");
    expect(store.size).toBe(1);
    expect(logText()).not.toContain(ingested.approvalId ?? "");
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(USER_ID);
  });

  it("creates one pending row and does not execute until a different L0 approves", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdIngest(store);
    expect(held).toMatchObject({
      ok: false,
      code: "APPROVAL_REQUIRED",
      policyId: INGEST_BINDING_POLICY,
      reasonCode: "approval_required",
    });
    expect(held.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(executed()).toBe(0);
    const row = store.read(held.approvalId ?? "");
    expect(row?.status).toBe("pending");
    expect(row?.toolName).toBe("ingest_document");
    expect(row?.requesterUserId).toBe(USER_ID);
    expect(row?.requesterPermissionLevel).toBe(0);
    expect(row && recordWithoutHash(row)).not.toContain("job-1");
    expect(logText()).not.toContain(held.approvalId ?? "");

    const again = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), held.approvalId));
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
    const { registry, executed, held } = await holdIngest(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    expect(store.read(id)?.status).toBe("approved");

    expect(await registry.invoke("ingest_document", INGEST_L0, caller(0), id)).toEqual({
      ok: true,
      data: { accepted: true },
    });
    expect(executed()).toBe(1);
    expect(store.read(id)?.status).toBe("consumed");

    const second = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), id));
    expect(second.code).toBe("APPROVAL_ALREADY_CONSUMED");
    expect(second.approvalId).toBeUndefined();
    expect(executed()).toBe(1);
  });

  it("does not consume an approval when the payload, tool, or caller level differs", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdIngest(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });

    const changed = failureOf(
      await registry.invoke("ingest_document", { ...INGEST_L0, uploadJobId: "job-2" }, caller(0), id)
    );
    expect(changed.code).toBe("APPROVAL_MISMATCH");
    expect(changed.approvalId).toBeUndefined();

    const binding = {
      toolName: "ingest_document",
      inputHash: canonicalInputHash(INGEST_L0),
      requesterUserId: USER_ID,
      requesterPermissionLevel: 0 as const,
    };
    expect(store.consume(id, { ...binding, toolName: "manage_user" })).toEqual({ ok: false, code: "APPROVAL_MISMATCH" });
    expect(store.consume(id, { ...binding, requesterPermissionLevel: 1 })).toEqual({
      ok: false,
      code: "APPROVAL_MISMATCH",
    });
    expect(store.read(id)?.status).toBe("approved");
    expect(executed()).toBe(0);

    expect(await registry.invoke("ingest_document", INGEST_L0, caller(0), id)).toEqual({
      ok: true,
      data: { accepted: true },
    });
    expect(executed()).toBe(1);
  });

  it("returns the same not-found result for a forged id and for another user's approval", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdIngest(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });

    const forged = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), SECRET_PHONE));
    const crossUser = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0, OTHER_USER), id));
    const missing = failureOf(
      await registry.invoke("ingest_document", INGEST_L0, caller(0), "00000000-0000-4000-8000-000000000000")
    );
    expect(forged).toEqual({
      ok: false,
      code: "APPROVAL_NOT_FOUND",
      policyId: INGEST_BINDING_POLICY,
      reasonCode: "allow",
    });
    expect(crossUser).toEqual(forged);
    expect(missing).toEqual(forged);
    expect(store.read(id)?.status).toBe("approved");
    expect(executed()).toBe(0);
    expect(logText()).not.toContain(id);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(OTHER_USER);
  });

  it("expires a pending decision and an approved consume when the clock reaches the deadline", async () => {
    const pendingStore = storeAt(1_000);
    const pendingGate = await holdIngest(pendingStore);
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
    const { registry, executed, held } = await holdIngest(store);
    const id = held.approvalId ?? "";
    now = 1_000_500;
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    now = 1_001_000;
    const expired = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), id));
    expect(expired.code).toBe("APPROVAL_EXPIRED");
    expect(store.read(id)?.status).toBe("expired");
    expect(executed()).toBe(0);
  });

  it("does not execute a denied approval", async () => {
    const store = storeAt();
    const { registry, executed, held } = await holdIngest(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "denied", APPROVER)).toEqual({ ok: true, status: "denied" });
    const denied = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), id));
    expect(denied.code).toBe("APPROVAL_DENIED");
    expect(executed()).toBe(0);
  });

  it("rejects L1–L3 approvers and self-approval without leaving pending", async () => {
    const store = storeAt();
    const { held } = await holdIngest(store);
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
    let calls = 0;
    const memory = storeAt();
    const store: ApprovalStore = {
      now: () => memory.now(),
      createPending(binding) {
        calls += 1;
        return memory.createPending(binding);
      },
      decide: (id, approver, decision) => memory.decide(id, approver, decision),
      consume(id, binding) {
        calls += 1;
        return memory.consume(id, binding);
      },
    };
    const { registry, executed } = registryFor(store);

    const classified = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(1)));
    expect(classified).toMatchObject({
      code: "POLICY_DENIED",
      policyId: INGEST_BINDING_POLICY,
      reasonCode: "classification_above_caller",
    });
    const peer = failureOf(
      await registry.invoke(
        "manage_user",
        { action: "add", displayName: SECRET_NAME, phone: SECRET_PHONE, targetLevel: 1 },
        caller(1)
      )
    );
    expect(peer).toMatchObject({ code: "POLICY_DENIED", reasonCode: "target_not_outranked" });
    expect(calls).toBe(0);
    expect(executed()).toBe(0);
    expect(memory.size).toBe(0);
    expect(JSON.stringify(peer)).not.toContain(SECRET_PHONE);
  });

  it("returns APPROVAL_ERROR when the store throws and does not execute", async () => {
    const { registry, executed } = registryFor({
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
    });
    const created = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0)));
    expect(created.code).toBe("APPROVAL_ERROR");
    expect(created.approvalId).toBeUndefined();
    expect(executed()).toBe(0);
    expect(JSON.stringify(created)).not.toContain("store exploded");
    expect(logText()).not.toContain("store exploded");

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
      toolName: "ingest_document",
      inputHash: "abc",
      requesterUserId: USER_ID,
      requesterPermissionLevel: 0,
    });
    const decision = await decideApproval(shaky, pending.approvalId, "approved", APPROVER);
    expect(decision).toEqual({ ok: false, code: "APPROVAL_ERROR" });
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
    const { registry, executed, held } = await holdIngest(flaky);
    const id = held.approvalId ?? "";
    expect(await decideApproval(memory, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });
    const failed = failureOf(await registry.invoke("ingest_document", INGEST_L0, caller(0), id));
    expect(failed.code).toBe("APPROVAL_ERROR");
    expect(memory.read(id)?.status).toBe("approved");
    expect(executed()).toBe(0);
    expect(logText()).not.toContain("consume exploded");

    let handlerRuns = 0;
    const live = createToolRegistry({ approvals: memory });
    live.register({
      ...ingestDocumentTool,
      execute() {
        handlerRuns += 1;
        throw new Error(`handler exploded ${SECRET_PHONE}`);
      },
    });
    const crashed = failureOf(await live.invoke("ingest_document", INGEST_L0, caller(0), id));
    expect(crashed.code).toBe("HANDLER_FAILED");
    expect(memory.read(id)?.status).toBe("consumed");
    const replay = failureOf(await live.invoke("ingest_document", INGEST_L0, caller(0), id));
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
    const { held } = await holdIngest(store);
    const id = held.approvalId ?? "";
    expect(await decideApproval(store, id, "approved", APPROVER)).toEqual({ ok: true, status: "approved" });

    const racing = createToolRegistry({ approvals: store });
    racing.register({
      ...ingestDocumentTool,
      execute: () => {
        started += 1;
        return gate.then(() => ({ accepted: true as const }));
      },
    });
    const both = Promise.all([
      racing.invoke("ingest_document", INGEST_L0, caller(0), id),
      racing.invoke("ingest_document", INGEST_L0, caller(0), id),
    ]);
    expect(started).toBe(1);
    release();
    const [first, second] = await both;
    const codes = [first, second].map((result) => (result.ok ? "ok" : result.code)).sort();
    expect(codes).toEqual(["APPROVAL_ALREADY_CONSUMED", "ok"]);
    expect(store.read(id)?.status).toBe("consumed");
  });

  it("hashes the parsed input and rejects an unknown field before touching the store", async () => {
    const store = storeAt();
    const { registry, held } = await holdIngest(store);
    expect(store.read(held.approvalId ?? "")?.inputHash).toBe(canonicalInputHash(INGEST_L0));

    const extra = failureOf(await registry.invoke("ingest_document", { ...INGEST_L0, [SECRET_NAME]: true }, caller(0)));
    expect(extra.code).toBe("INVALID_INPUT");
    expect(store.size).toBe(1);
    expect(JSON.stringify(extra)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("still executes an L0-classified ingest when no approval store is configured", async () => {
    const registry = createOrganizationalRegistry();
    expect(await registry.invoke("ingest_document", INGEST_L0, caller(0))).toEqual({
      ok: true,
      data: { accepted: true },
    });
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
          // READ_SQL computes is_expired in Postgres; the fake mirrors it.
          const read = row ? { ...row, is_expired: new Date(row.expires_at as Date).getTime() <= Date.now() } : null;
          return ok(read ? [read] : [], "SELECT");
        },
      });
    };
    return { rows, sql, calls, transaction: transaction as unknown as ApprovalTransaction };
  }

  const BINDING = {
    toolName: "ingest_document",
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
