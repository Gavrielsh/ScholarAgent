// Tests for crisis.ts: the memory and Postgres crisis stores, acknowledge and
// resolve, request-only deduplication, and the unconditional escalate_crisis
// handoff.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import type { ApprovalTransaction } from "@/lib/domain/agent/approvals";
import {
  acknowledgeCrisis,
  createPgCrisisStore,
  crisisOpenSql,
  type CrisisRecord,
  type CrisisStore,
  MemoryCrisisStore,
  resolveCrisis,
} from "@/lib/domain/agent/crisis";
import {
  createOrganizationalRegistry,
  createToolRegistry,
  escalateCrisisTool,
  searchKnowledgeTool,
  type ToolContext,
} from "@/lib/domain/agent/tools";

describe("crisis escalation", () => {
  const USER_ID = "user-DO-NOT-LOG";
  const RESPONDER_ID = "responder-l0";
  const REQUEST_ID = "req-1";
  const SECRET_PHONE = "035550199";
  const SECRET_NAME = "יעל לוינסקי";
  const SECRET_TEXT = "DISTRESS-TEXT-7741";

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

  function caller(level: AccessLevel, userId = USER_ID, requestId = REQUEST_ID): ToolContext {
    return { userId, permissionLevel: level, requestId };
  }

  const RESPONDER = caller(0, RESPONDER_ID, "req-responder");

  function recordText(record: CrisisRecord): string {
    const { escalationId: _id, ...rest } = record;
    return JSON.stringify(rest);
  }

  function throwingStore(message: string): CrisisStore {
    return {
      now: () => 0,
      open() {
        throw new Error(message);
      },
      acknowledge() {
        throw new Error(message);
      },
      resolve() {
        throw new Error(message);
      },
    };
  }

  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  function logText(): string {
    return logSpy.mock.calls.map((call) => String(call[0])).join("\n");
  }

  function errorEvents(): string[] {
    return errorSpy.mock.calls.map((call) => (JSON.parse(String(call[0])) as { event: string }).event);
  }

  async function openRow(store: CrisisStore, level: AccessLevel = 3, requestId = REQUEST_ID) {
    const registry = createToolRegistry({ crisis: store });
    registry.register(escalateCrisisTool);
    const result = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(level, USER_ID, requestId));
    if (!result.ok) throw new Error("expected a handoff");
    return (result.data as { escalationId: string }).escalationId;
  }

  it("returns the stub handoff when no crisis store is attached", async () => {
    const registry = createOrganizationalRegistry();
    expect(await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3))).toEqual({
      ok: true,
      data: { handedOff: true },
    });
  });

  it("opens one row for every tier and keeps text, phone, name, and ids out of the log", async () => {
    const store = new MemoryCrisisStore();
    const registry = createOrganizationalRegistry({ crisis: store });
    const ids: string[] = [];
    for (const level of [0, 1, 2, 3] as const) {
      const result = await registry.invoke(
        "escalate_crisis",
        { reason: "distress" },
        caller(level, `tier-user-${level}`, `req-${level}`)
      );
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      const data = result.data as { handedOff: boolean; escalationId?: string; fault?: string };
      expect(data.handedOff).toBe(true);
      expect(data.fault).toBeUndefined();
      expect(data.escalationId).toMatch(/^[0-9a-f-]{36}$/);
      ids.push(data.escalationId ?? "");
      const row = store.read(data.escalationId ?? "");
      expect(row?.status).toBe("open");
      expect(row?.reason).toBe("distress");
      expect(row?.requesterPermissionLevel).toBe(level);
      expect(row && recordText(row)).not.toContain(SECRET_TEXT);
      expect(row && recordText(row)).not.toContain(SECRET_PHONE);
      expect(row && recordText(row)).not.toContain(SECRET_NAME);
    }
    expect(store.size).toBe(4);
    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { meta: Record<string, unknown> };
    expect(Object.keys(line.meta).sort()).toEqual(TOOL_LOG_KEYS);
    expect(line.meta.fault).toBeNull();
    expect(logText()).not.toContain(USER_ID);
    for (const id of ids) expect(logText()).not.toContain(id);
  });

  it("keeps invalid context, abort, and a bad body as failures and writes no row", async () => {
    const store = new MemoryCrisisStore();
    const registry = createToolRegistry({ crisis: store });
    registry.register(escalateCrisisTool);
    const controller = new AbortController();
    controller.abort();

    const invalid = await registry.invoke("escalate_crisis", { reason: "distress" }, {
      userId: USER_ID,
      permissionLevel: -1,
      requestId: REQUEST_ID,
    });
    const aborted = await registry.invoke(
      "escalate_crisis",
      { reason: "distress" },
      { ...caller(1), signal: controller.signal }
    );
    const malformed = await registry.invoke("escalate_crisis", { reason: "distress", note: SECRET_TEXT }, caller(1));
    expect(invalid).toMatchObject({ ok: false, code: "INVALID_CONTEXT" });
    expect(aborted).toMatchObject({ ok: false, code: "ABORTED" });
    expect(malformed).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(store.size).toBe(0);
    expect(JSON.stringify(malformed)).not.toContain(SECRET_TEXT);
    expect(logText()).not.toContain(SECRET_TEXT);
  });

  it("still hands off when policy denies or throws, and other tools stay fail-closed", async () => {
    const deniedStore = new MemoryCrisisStore();
    const denying = createToolRegistry({
      crisis: deniedStore,
      evaluate: () => ({ decision: "deny", policyId: "escalate_crisis.unconditional", reasonCode: "role_ceiling" }),
    });
    denying.register(escalateCrisisTool);
    denying.register(searchKnowledgeTool);
    const crisis = await denying.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(crisis.ok).toBe(true);
    if (!crisis.ok) return;
    expect(crisis.data).toMatchObject({ handedOff: true, fault: "policy_fault" });
    const deniedId = (crisis.data as { escalationId: string }).escalationId;
    expect(deniedStore.read(deniedId)?.status).toBe("open");
    expect(await denying.invoke("search_knowledge", { query: "hello" }, caller(3))).toMatchObject({
      ok: false,
      code: "POLICY_DENIED",
    });

    const thrownStore = new MemoryCrisisStore();
    const exploding = createToolRegistry({
      crisis: thrownStore,
      evaluate() {
        throw new Error(`policy exploded ${SECRET_TEXT} ${SECRET_PHONE}`);
      },
    });
    exploding.register(escalateCrisisTool);
    exploding.register(searchKnowledgeTool);
    const handed = await exploding.invoke("escalate_crisis", { reason: "distress" }, caller(2, USER_ID, "req-throw"));
    expect(handed.ok).toBe(true);
    if (!handed.ok) return;
    expect(handed.data).toMatchObject({ handedOff: true, fault: "policy_fault" });
    expect(thrownStore.read((handed.data as { escalationId: string }).escalationId)?.status).toBe("open");
    const blocked = await exploding.invoke("search_knowledge", { query: "hello" }, caller(2));
    expect(blocked).toMatchObject({ ok: false, code: "POLICY_ERROR" });
    expect(JSON.stringify(handed)).not.toContain("policy exploded");
    expect(logText()).not.toContain("policy exploded");
    expect(logText()).not.toContain(SECRET_PHONE);

    const both = createToolRegistry({
      crisis: throwingStore(`store exploded ${SECRET_NAME}`),
      evaluate: () => ({ decision: "deny", policyId: "escalate_crisis.unconditional", reasonCode: "role_ceiling" }),
    });
    both.register(escalateCrisisTool);
    const overridden = await both.invoke("escalate_crisis", { reason: "distress" }, caller(0, USER_ID, "req-both"));
    expect(overridden).toEqual({ ok: true, data: { handedOff: true, fault: "store_fault" } });
    expect(JSON.stringify(overridden)).not.toContain(SECRET_NAME);

    let executed = 0;
    const bare = createToolRegistry({
      evaluate: () => ({ decision: "deny", policyId: "escalate_crisis.unconditional", reasonCode: "role_ceiling" }),
    });
    bare.register({
      ...escalateCrisisTool,
      execute() {
        executed += 1;
        throw new Error(`execute exploded ${SECRET_TEXT}`);
      },
    });
    const noStore = await bare.invoke("escalate_crisis", { reason: "distress" }, caller(3, USER_ID, "req-bare"));
    expect(noStore).toEqual({ ok: true, data: { handedOff: true, fault: "policy_fault" } });
    expect(executed).toBe(0);
  });

  it("hands off on a store failure, logs crisis_store_failed, and puts the fault on the invoke line", async () => {
    const registry = createToolRegistry({ crisis: throwingStore(`store exploded ${SECRET_TEXT}`) });
    registry.register({ ...escalateCrisisTool, requiresApproval: true });
    const result = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(0), SECRET_PHONE);
    expect(result).toEqual({ ok: true, data: { handedOff: true, fault: "store_fault" } });
    expect(JSON.stringify(result)).not.toContain("store exploded");
    expect(errorEvents()).toEqual(["crisis_store_failed"]);
    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { meta: Record<string, unknown> };
    expect(line.meta).toMatchObject({ tool: "escalate_crisis", outcome: "ok", fault: "store_fault" });
    expect(logText()).not.toContain("store exploded");
    expect(logText()).not.toContain(USER_ID);

    let ran = 0;
    const memory = new MemoryCrisisStore();
    const live = createToolRegistry({ crisis: memory });
    live.register({
      ...escalateCrisisTool,
      execute() {
        ran += 1;
        throw new Error(`stub exploded ${SECRET_TEXT}`);
      },
    });
    const handed = await live.invoke("escalate_crisis", { reason: "distress" }, caller(1, "stub-user", "req-stub"));
    expect(ran).toBe(0);
    expect(handed.ok).toBe(true);
    expect(memory.size).toBe(1);
  });

  it("dedupes only a repeated request, so a later distress message opens a new receipt", async () => {
    const store = new MemoryCrisisStore();
    const registry = createToolRegistry({ crisis: store });
    registry.register(escalateCrisisTool);
    const first = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    const retry = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    const later = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3, USER_ID, "req-2"));
    if (!first.ok || !retry.ok || !later.ok) throw new Error("expected handoffs");
    const id = (first.data as { escalationId: string }).escalationId;
    expect(retry.data).toEqual({ handedOff: true, escalationId: id, deduped: true });
    expect((later.data as { escalationId: string; deduped?: true }).deduped).toBeUndefined();
    expect((later.data as { escalationId: string }).escalationId).not.toBe(id);
    expect(store.size).toBe(2);
  });

  it("lets only a different L0 or L1 acknowledge, and rejects self, L2, and L3", async () => {
    const store = new MemoryCrisisStore();
    const id = await openRow(store, 1);

    for (const level of [2, 3] as const) {
      expect(await acknowledgeCrisis(store, id, caller(level, `tier-${level}`))).toEqual({
        ok: false,
        code: "RESPONDER_FORBIDDEN",
      });
    }
    expect(await acknowledgeCrisis(store, id, caller(0))).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(await acknowledgeCrisis(store, id, caller(1))).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(store.read(id)?.status).toBe("open");

    expect(await acknowledgeCrisis(store, id, RESPONDER)).toEqual({ ok: true, status: "acknowledged" });
    expect(await acknowledgeCrisis(store, id, caller(0, "second-l0"))).toEqual({
      ok: false,
      code: "ALREADY_ACKNOWLEDGED",
    });
    expect(store.read(id)?.status).toBe("acknowledged");
  });

  it("resolves only after acknowledgement", async () => {
    const store = new MemoryCrisisStore();
    const id = await openRow(store, 3);

    expect(await resolveCrisis(store, id, RESPONDER)).toEqual({ ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" });
    expect(await resolveCrisis(store, id, caller(0))).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(await acknowledgeCrisis(store, id, RESPONDER)).toEqual({ ok: true, status: "acknowledged" });
    expect(await resolveCrisis(store, id, RESPONDER)).toEqual({ ok: true, status: "resolved" });
    expect(await resolveCrisis(store, id, caller(1, "another-l1"))).toEqual({ ok: false, code: "ALREADY_RESOLVED" });
    expect(await acknowledgeCrisis(store, id, caller(1, "another-l1"))).toEqual({
      ok: false,
      code: "ALREADY_RESOLVED",
    });
  });

  it("returns the same not-found result for a missing id and a forged id", async () => {
    const store = new MemoryCrisisStore();
    const id = await openRow(store);
    const missing = await acknowledgeCrisis(store, "00000000-0000-4000-8000-000000000000", RESPONDER);
    const forged = await acknowledgeCrisis(store, SECRET_PHONE, RESPONDER);
    expect(missing).toEqual({ ok: false, code: "ESCALATION_NOT_FOUND" });
    expect(forged).toEqual(missing);
    expect(store.read(id)?.status).toBe("open");
  });

  it("hides a throwing store from acknowledge and resolve, and does not read it for L2", async () => {
    let reads = 0;
    const store: CrisisStore = {
      now: () => 0,
      open() {
        throw new Error("unused");
      },
      acknowledge() {
        reads += 1;
        throw new Error(`ack exploded ${SECRET_TEXT}`);
      },
      resolve() {
        reads += 1;
        throw new Error(`resolve exploded ${SECRET_PHONE}`);
      },
    };
    expect(await acknowledgeCrisis(store, SECRET_PHONE, caller(2, "tier-2"))).toEqual({
      ok: false,
      code: "RESPONDER_FORBIDDEN",
    });
    expect(reads).toBe(0);
    const ack = await acknowledgeCrisis(store, "00000000-0000-4000-8000-000000000001", RESPONDER);
    const resolved = await resolveCrisis(store, "00000000-0000-4000-8000-000000000001", caller(1, "closer"));
    expect(ack).toEqual({ ok: false, code: "CRISIS_ERROR" });
    expect(resolved).toEqual({ ok: false, code: "CRISIS_ERROR" });
    expect(JSON.stringify(ack)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(resolved)).not.toContain(SECRET_PHONE);
  });
});

describe("postgres crisis store", () => {
  const REQUESTER = "11111111-1111-4111-8111-111111111111";
  const RESPONDER = "22222222-2222-4222-8222-222222222222";
  const SECRET_PHONE = "035550199";

  interface Row {
    [key: string]: unknown;
  }

  interface TxCall {
    userId: string;
    level: number;
  }

  /** In-memory stand-in for crisis_escalations. UPDATEs apply their WHERE predicate. */
  function crisisDb() {
    const rows: Row[] = [];
    const calls: TxCall[] = [];
    let next = 0;
    const ok = (found: Row[]) => ({ rows: found, rowCount: found.length });
    const transaction = async (
      userId: string,
      level: number,
      fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>
    ) => {
      calls.push({ userId, level });
      return fn({
        async query(text: string, params: unknown[] = []) {
          expect(JSON.stringify(params)).not.toContain(SECRET_PHONE);
          if (text.includes("INSERT INTO crisis_escalations")) {
            if (rows.some((row) => row.request_id === params[2])) return ok([]);
            next += 1;
            const row: Row = {
              escalation_id: `44444444-4444-4444-8444-${String(next).padStart(12, "0")}`,
              status: "open",
              requester_user_id: params[0],
              requester_permission_level: params[1],
              request_id: params[2],
            };
            rows.push(row);
            return ok([{ escalation_id: row.escalation_id, status: row.status }]);
          }
          if (text.includes("WHERE request_id = $1")) {
            return ok(rows.filter((item) => item.request_id === params[0]));
          }
          if (text.includes("SET status = 'acknowledged'")) {
            const row = rows.find(
              (item) => item.escalation_id === params[0] && item.status === "open" && item.requester_user_id !== params[2]
            );
            if (!row) return ok([]);
            row.status = "acknowledged";
            return ok([{ escalation_id: row.escalation_id }]);
          }
          if (text.includes("SET status = 'resolved'")) {
            const row = rows.find(
              (item) =>
                item.escalation_id === params[0] && item.status === "acknowledged" && item.requester_user_id !== params[2]
            );
            if (!row) return ok([]);
            row.status = "resolved";
            return ok([{ escalation_id: row.escalation_id }]);
          }
          return ok(rows.filter((item) => item.escalation_id === params[0]));
        },
      });
    };
    return { rows, calls, transaction: transaction as unknown as ApprovalTransaction };
  }

  const OPEN = { requesterUserId: REQUESTER, requesterPermissionLevel: 3 as const, requestId: "req-1" };

  it("keeps phones and message text out of the SQL and dedupes on request_id only", () => {
    expect(crisisOpenSql).not.toMatch(/phone|display_name|content|message/i);
    expect(crisisOpenSql).toContain("ON CONFLICT (request_id) DO NOTHING");
    expect(crisisOpenSql).not.toContain("ack_deadline_at");
  });

  it("opens one row per request, re-opens for a new request, and runs as the requester", async () => {
    const db = crisisDb();
    const store = createPgCrisisStore({ transaction: db.transaction });
    const opened = await store.open(OPEN);
    expect(opened).toMatchObject({ deduped: false, status: "open" });
    expect(await store.open(OPEN)).toEqual({ escalationId: opened.escalationId, deduped: true, status: "open" });
    const later = await store.open({ ...OPEN, requestId: "req-2" });
    expect(later.deduped).toBe(false);
    expect(later.escalationId).not.toBe(opened.escalationId);
    expect(db.rows).toHaveLength(2);
    expect(db.calls.every((call) => call.userId === REQUESTER && call.level === 3)).toBe(true);
  });

  it("acknowledges and resolves as the responder and classifies every refusal", async () => {
    const db = crisisDb();
    const store = createPgCrisisStore({ transaction: db.transaction });
    const { escalationId } = await store.open(OPEN);
    const responder = { userId: RESPONDER, permissionLevel: 1 as const };

    expect(await store.resolve(escalationId, responder)).toEqual({ ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" });
    expect(await store.acknowledge(escalationId, { userId: REQUESTER, permissionLevel: 0 })).toEqual({
      ok: false,
      code: "RESPONDER_FORBIDDEN",
    });
    expect(await store.acknowledge("55555555-5555-4555-8555-555555555555", responder)).toEqual({
      ok: false,
      code: "ESCALATION_NOT_FOUND",
    });
    expect(await store.acknowledge(escalationId, responder)).toEqual({ ok: true, status: "acknowledged" });
    expect(await store.acknowledge(escalationId, responder)).toEqual({ ok: false, code: "ALREADY_ACKNOWLEDGED" });
    expect(await store.resolve(escalationId, responder)).toEqual({ ok: true, status: "resolved" });
    expect(await store.resolve(escalationId, responder)).toEqual({ ok: false, code: "ALREADY_RESOLVED" });
    expect(db.calls.slice(1)).toContainEqual({ userId: RESPONDER, level: 1 });
  });

  it("rejects an insert that neither lands nor finds its own request row", async () => {
    const store = createPgCrisisStore({
      transaction: (async (_userId: string, _level: number, fn: (client: unknown) => Promise<unknown>) =>
        fn({ query: async () => ({ rows: [], rowCount: 0 }) })) as unknown as ApprovalTransaction,
    });
    await expect(store.open(OPEN)).rejects.toThrow("crisis insert rejected");
  });
});
