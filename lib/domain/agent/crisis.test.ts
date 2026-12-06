// Tests for crisis.ts: the memory and Postgres crisis stores, acknowledge and
// resolve, the fallback SLA sweep, and the unconditional escalate_crisis handoff.

import type { AccessLevel } from "@/lib/core/db/accessLevel";
import type { ApprovalTransaction } from "@/lib/domain/agent/approvals";
import {
  ACK_TIMEOUT_MS,
  acknowledgeCrisis,
  createPgCrisisStore,
  crisisFallbackSql,
  type CrisisNotifier,
  crisisOpenSql,
  type CrisisRecord,
  type CrisisStore,
  escalateOverdueCrises,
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
import { routeWorkflow } from "@/lib/domain/agent/workflows/router";

describe("crisis escalation", () => {
  const USER_ID = "user-DO-NOT-LOG";
  const RESPONDER_ID = "responder-l0";
  const REQUEST_ID = "req-1";
  const SECRET_PHONE = "035550199";
  const SECRET_NAME = "יעל לוינסקי";
  const SECRET_TEXT = "DISTRESS-TEXT-7741";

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

  function caller(level: AccessLevel, userId = USER_ID, requestId = REQUEST_ID): ToolContext {
    return { userId, permissionLevel: level, requestId };
  }

  const RESPONDER = caller(0, RESPONDER_ID, "req-responder");

  function recordText(record: CrisisRecord): string {
    const { escalationId: _id, ...rest } = record;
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

  function storeAt(ackTimeoutMs = 1_000): MemoryCrisisStore {
    return new MemoryCrisisStore({ ackTimeoutMs, now: () => now });
  }

  async function openRow(store: CrisisStore, level: AccessLevel = 3, requestId = REQUEST_ID) {
    const registry = createToolRegistry({ crisis: store });
    registry.register(escalateCrisisTool);
    const result = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(level, USER_ID, requestId));
    return { registry, result };
  }

  it("uses a five-minute acknowledgement deadline by default", () => {
    const store = new MemoryCrisisStore({ now: () => 10 });
    const opened = store.open({
      requesterUserId: USER_ID,
      requesterPermissionLevel: 3,
      requestId: "req-default",
    });
    const row = store.read(opened.escalationId);
    expect(row?.ackDeadlineAt).toBe(10 + ACK_TIMEOUT_MS);
    expect(ACK_TIMEOUT_MS).toBe(5 * 60 * 1000);
  });

  it("returns the stub handoff when no crisis store is attached", async () => {
    const registry = createOrganizationalRegistry();
    expect(await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3))).toEqual({
      ok: true,
      data: { handedOff: true },
    });
  });

  it("opens one row for every tier and keeps text, phone, name, and ids out of the log", async () => {
    const store = storeAt();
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
    expect(logText()).not.toContain(SECRET_TEXT);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(USER_ID);
    for (const id of ids) expect(logText()).not.toContain(id);
  });

  it("keeps invalid context, abort, and a bad body as failures and writes no row", async () => {
    const store = storeAt();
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
    const malformed = await registry.invoke(
      "escalate_crisis",
      { reason: "distress", note: SECRET_TEXT },
      caller(1)
    );
    expect(invalid).toMatchObject({ ok: false, code: "INVALID_CONTEXT" });
    expect(aborted).toMatchObject({ ok: false, code: "ABORTED" });
    expect(malformed).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(store.size).toBe(0);
    expect(JSON.stringify(malformed)).not.toContain(SECRET_TEXT);
    expect(logText()).not.toContain(SECRET_TEXT);
  });

  it("still hands off when policy denies or throws, and other tools stay fail-closed", async () => {
    const deniedStore = storeAt();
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
    expect(deniedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(deniedStore.read(deniedId)?.status).toBe("open");
    const search = await denying.invoke("search_knowledge", { query: "hello" }, caller(3));
    expect(search).toMatchObject({ ok: false, code: "POLICY_DENIED" });

    const thrownStore = storeAt();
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
    expect(JSON.stringify(blocked)).not.toContain("policy exploded");
    expect(logText()).not.toContain("policy exploded");
    expect(logText()).not.toContain(SECRET_TEXT);
    expect(logText()).not.toContain(SECRET_PHONE);

    const failingStore: CrisisStore = {
      now: () => now,
      open() {
        throw new Error(`store exploded ${SECRET_NAME}`);
      },
      acknowledge() {
        throw new Error("unused");
      },
      resolve() {
        throw new Error("unused");
      },
      overdue: () => [],
      markFallback: () => ({ notify: false }),
      markNotified() {
        return undefined;
      },
    };
    const both = createToolRegistry({
      crisis: failingStore,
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
    expect(JSON.stringify(noStore)).not.toContain("execute exploded");
    expect(logText()).not.toContain("execute exploded");
  });

  it("returns a handoff when the store throws and does not leak the error text", async () => {
    const store: CrisisStore = {
      now: () => now,
      open() {
        throw new Error(`store exploded ${SECRET_TEXT} ${SECRET_NAME}`);
      },
      acknowledge() {
        throw new Error("unused");
      },
      resolve() {
        throw new Error("unused");
      },
      overdue: () => [],
      markFallback: () => ({ notify: false }),
      markNotified() {
        return undefined;
      },
    };
    const registry = createToolRegistry({ crisis: store });
    registry.register({ ...escalateCrisisTool, requiresApproval: true });
    const result = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(0), SECRET_PHONE);
    expect(result).toEqual({ ok: true, data: { handedOff: true, fault: "store_fault" } });

    let ran = 0;
    const memory = storeAt();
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
    if (handed.ok) expect((handed.data as { escalationId?: string }).escalationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(memory.size).toBe(1);
    expect(JSON.stringify(handed)).not.toContain("stub exploded");
    expect(logText()).not.toContain("stub exploded");
    expect(JSON.stringify(result)).not.toContain("store exploded");
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain("store exploded");
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(USER_ID);
  });

  it("lets only a different L0 or L1 acknowledge, and rejects self, L2, and L3", async () => {
    const store = storeAt();
    const { result } = await openRow(store, 1);
    if (!result.ok) throw new Error("expected a handoff");
    const id = (result.data as { escalationId: string }).escalationId;

    for (const level of [2, 3] as const) {
      expect(await acknowledgeCrisis(store, id, caller(level, `tier-${level}`))).toEqual({
        ok: false,
        code: "RESPONDER_FORBIDDEN",
      });
    }
    expect(await acknowledgeCrisis(store, id, caller(0))).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(await acknowledgeCrisis(store, id, caller(1))).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(await acknowledgeCrisis(store, SECRET_PHONE, caller(2, "tier-2"))).toEqual({
      ok: false,
      code: "RESPONDER_FORBIDDEN",
    });
    expect(store.read(id)?.status).toBe("open");

    expect(await acknowledgeCrisis(store, id, RESPONDER)).toEqual({ ok: true, status: "acknowledged" });
    expect(store.read(id)?.status).toBe("acknowledged");
    expect(await acknowledgeCrisis(store, id, caller(0, "second-l0"))).toEqual({
      ok: false,
      code: "ALREADY_ACKNOWLEDGED",
    });
    expect(store.read(id)?.status).toBe("acknowledged");
  });

  it("resolves only after acknowledgement or fallback, and not from open", async () => {
    const store = storeAt();
    const { result } = await openRow(store, 3);
    if (!result.ok) throw new Error("expected a handoff");
    const id = (result.data as { escalationId: string }).escalationId;

    expect(await resolveCrisis(store, id, RESPONDER)).toEqual({ ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" });
    expect(store.read(id)?.status).toBe("open");
    expect(await resolveCrisis(store, id, caller(0))).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(await acknowledgeCrisis(store, id, RESPONDER)).toEqual({ ok: true, status: "acknowledged" });
    expect(await resolveCrisis(store, id, RESPONDER)).toEqual({ ok: true, status: "resolved" });
    expect(await resolveCrisis(store, id, caller(1, "another-l1"))).toEqual({
      ok: false,
      code: "ALREADY_RESOLVED",
    });

    const fallback = storeAt();
    const second = await openRow(fallback, 2, "req-fallback-resolve");
    if (!second.result.ok) throw new Error("expected a handoff");
    const fallbackId = (second.result.data as { escalationId: string }).escalationId;
    now = 1_001_000;
    await escalateOverdueCrises(fallback, now, { notifyFallback() { return undefined; } });
    expect(fallback.read(fallbackId)?.status).toBe("escalated_fallback");
    expect(await acknowledgeCrisis(fallback, fallbackId, RESPONDER)).toEqual({ ok: false, code: "CRISIS_NOT_OPEN" });
    expect(await resolveCrisis(fallback, fallbackId, RESPONDER)).toEqual({ ok: true, status: "resolved" });
    expect(fallback.read(fallbackId)?.status).toBe("resolved");
  });

  it("returns the same not-found result for a missing id and a forged id", async () => {
    const store = storeAt();
    const { result } = await openRow(store);
    if (!result.ok) throw new Error("expected a handoff");
    const missing = await acknowledgeCrisis(store, "00000000-0000-4000-8000-000000000000", RESPONDER);
    const forged = await acknowledgeCrisis(store, SECRET_PHONE, RESPONDER);
    expect(missing).toEqual({ ok: false, code: "ESCALATION_NOT_FOUND" });
    expect(forged).toEqual(missing);
    expect(JSON.stringify(forged)).not.toContain(SECRET_PHONE);
    expect(store.read((result.data as { escalationId: string }).escalationId)?.status).toBe("open");
  });

  it("deduplicates the same request and any open requester row, then allows a new one after resolve", async () => {
    const store = storeAt();
    const registry = createToolRegistry({ crisis: store });
    registry.register(escalateCrisisTool);
    const first = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    const sameRequest = await registry.invoke(
      "escalate_crisis",
      { reason: "distress" },
      caller(3, USER_ID, REQUEST_ID)
    );
    const otherRequest = await registry.invoke(
      "escalate_crisis",
      { reason: "distress" },
      caller(3, USER_ID, "req-2")
    );
    if (!first.ok || !sameRequest.ok || !otherRequest.ok) throw new Error("expected handoffs");
    const id = (first.data as { escalationId: string }).escalationId;
    expect(sameRequest.data).toEqual({ handedOff: true, escalationId: id, deduped: true });
    expect(otherRequest.data).toEqual({ handedOff: true, escalationId: id, deduped: true });
    expect(store.size).toBe(1);

    expect((await acknowledgeCrisis(store, id, RESPONDER)).ok).toBe(true);
    expect((await resolveCrisis(store, id, caller(1, "closer"))).ok).toBe(true);
    const again = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3, USER_ID, "req-3"));
    if (!again.ok) throw new Error("expected a new handoff");
    const nextId = (again.data as { escalationId: string }).escalationId;
    expect(nextId).not.toBe(id);
    expect((again.data as { deduped?: boolean }).deduped).toBeUndefined();
    expect(store.size).toBe(2);
    const replay = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3));
    expect(replay).toEqual({ ok: true, data: { handedOff: true, escalationId: id, deduped: true } });
    expect(store.size).toBe(2);
  });

  it("does not notify before the deadline and notifies an overdue open row once", async () => {
    const store = storeAt(1_000);
    const { result } = await openRow(store);
    if (!result.ok) throw new Error("expected a handoff");
    const id = (result.data as { escalationId: string }).escalationId;
    const calls: string[] = [];
    const notifier: CrisisNotifier = {
      notifyFallback(notice) {
        calls.push(notice.escalationId);
        expect(notice.requesterPermissionLevel).toBe(3);
        expect(notice.requesterUserId).toBe(USER_ID);
        expect(Object.keys(notice).sort()).toEqual(["escalationId", "requesterPermissionLevel", "requesterUserId"]);
      },
    };
    await escalateOverdueCrises(store, 1_000_999, notifier);
    expect(calls).toEqual([]);
    expect(store.read(id)?.status).toBe("open");

    await escalateOverdueCrises(store, 1_001_000, notifier);
    expect(calls).toEqual([id]);
    expect(store.read(id)?.status).toBe("escalated_fallback");
    expect(store.read(id)?.fallbackNotifiedAt).toBe(1_001_000);

    await escalateOverdueCrises(store, 1_002_000, notifier);
    expect(calls).toEqual([id]);
  });

  it("keeps an acknowledgement from being overwritten by an in-flight fallback notice", async () => {
    const store = storeAt(1_000);
    const { result } = await openRow(store, 2);
    if (!result.ok) throw new Error("expected a handoff");
    const id = (result.data as { escalationId: string }).escalationId;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let notified = 0;
    const sweep = escalateOverdueCrises(store, 1_001_000, {
      notifyFallback() {
        notified += 1;
        return gate;
      },
    });
    const ackPromise = Promise.resolve(await acknowledgeCrisis(store, id, RESPONDER));
    expect(store.read(id)?.status).toBe("escalated_fallback");
    release();
    const [ack] = await Promise.all([ackPromise, sweep]);
    expect(ack).toEqual({ ok: false, code: "CRISIS_NOT_OPEN" });
    expect(store.read(id)?.status).toBe("escalated_fallback");
    expect(store.read(id)?.fallbackNotifiedAt).toBe(1_001_000);
    expect(notified).toBe(1);

    const other = storeAt(1_000);
    const opened = await openRow(other, 2, "req-ack-first");
    if (!opened.result.ok) throw new Error("expected a handoff");
    const otherId = (opened.result.data as { escalationId: string }).escalationId;
    expect(await acknowledgeCrisis(other, otherId, RESPONDER)).toEqual({ ok: true, status: "acknowledged" });
    let late = 0;
    await Promise.all([
      escalateOverdueCrises(other, 1_001_000, {
        notifyFallback() {
          late += 1;
        },
      }),
      Promise.resolve(await acknowledgeCrisis(other, otherId, caller(1, "second-responder"))),
    ]);
    expect(other.read(otherId)?.status).toBe("acknowledged");
    expect(late).toBe(0);
  });

  it("continues the sweep when one notifier throws and retries only that row", async () => {
    const store = storeAt(1_000);
    const registry = createToolRegistry({ crisis: store });
    registry.register(escalateCrisisTool);
    const first = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(3, "user-a", "req-a"));
    const second = await registry.invoke("escalate_crisis", { reason: "distress" }, caller(1, "user-b", "req-b"));
    if (!first.ok || !second.ok) throw new Error("expected handoffs");
    const firstId = (first.data as { escalationId: string }).escalationId;
    const secondId = (second.data as { escalationId: string }).escalationId;
    const seen: string[] = [];
    logSpy.mockClear();
    await escalateOverdueCrises(store, 1_001_000, {
      notifyFallback(notice) {
        seen.push(notice.escalationId);
        if (notice.escalationId === firstId) throw new Error(`notify exploded ${SECRET_TEXT} ${SECRET_PHONE}`);
      },
    });
    expect(store.read(firstId)?.status).toBe("escalated_fallback");
    expect(store.read(secondId)?.status).toBe("escalated_fallback");
    expect(store.read(firstId)?.fallbackNotifiedAt).toBeUndefined();
    expect(store.read(secondId)?.fallbackNotifiedAt).toBe(1_001_000);
    expect(logText()).not.toContain("notify exploded");
    expect(logText()).not.toContain(SECRET_TEXT);
    expect(logText()).not.toContain(SECRET_PHONE);

    const retried: string[] = [];
    await escalateOverdueCrises(store, 1_003_000, {
      notifyFallback(notice) {
        retried.push(notice.escalationId);
      },
    });
    expect(retried).toEqual([firstId]);
    expect(store.read(firstId)?.fallbackNotifiedAt).toBe(1_003_000);
    expect(store.read(secondId)?.fallbackNotifiedAt).toBe(1_001_000);
    expect(store.read(firstId)?.status).toBe("escalated_fallback");
  });

  it("normalizes a workflow body and still records the handoff", async () => {
    const store = storeAt();
    const registry = createOrganizationalRegistry({ crisis: store });
    const result = await routeWorkflow(
      "safety_crisis",
      { reason: "nope", note: SECRET_TEXT, phone: SECRET_PHONE },
      caller(2),
      registry
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({ handedOff: true });
    expect((result.data as { escalationId?: string }).escalationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(result)).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_TEXT);
    expect(logText()).not.toContain(SECRET_PHONE);
    const id = (result.data as { escalationId: string }).escalationId;
    expect(logText()).not.toContain(id);
    const workflowLine = logSpy.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { event?: string; meta?: Record<string, unknown> })
      .find((line) => line.event === "workflow_run");
    expect(Object.keys(workflowLine?.meta ?? {}).sort()).toEqual([
      "latencyMs",
      "outcome",
      "permissionLevel",
      "requestId",
      "tool",
      "workflow",
    ]);
    expect(store.size).toBe(1);
  });

  it("hides a throwing store from acknowledge and resolve, and does not read it for L2", async () => {
    let reads = 0;
    const store: CrisisStore = {
      now: () => now,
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
      overdue: () => [],
      markFallback: () => ({ notify: false }),
      markNotified() {
        return undefined;
      },
    };
    const low = await acknowledgeCrisis(store, SECRET_PHONE, caller(2, "tier-2"));
    expect(low).toEqual({ ok: false, code: "RESPONDER_FORBIDDEN" });
    expect(reads).toBe(0);
    const ack = await acknowledgeCrisis(store, "00000000-0000-4000-8000-000000000001", RESPONDER);
    const resolved = await resolveCrisis(store, "00000000-0000-4000-8000-000000000001", caller(1, "closer"));
    expect(ack).toEqual({ ok: false, code: "CRISIS_ERROR" });
    expect(resolved).toEqual({ ok: false, code: "CRISIS_ERROR" });
    expect(JSON.stringify(ack)).not.toContain("ack exploded");
    expect(JSON.stringify(resolved)).not.toContain("resolve exploded");
    expect(JSON.stringify(ack)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(resolved)).not.toContain(SECRET_PHONE);
  });
});

describe("postgres crisis store", () => {
  const REQUESTER = "11111111-1111-4111-8111-111111111111";
  const RESPONDER = "22222222-2222-4222-8222-222222222222";
  const ESCALATION_ID = "44444444-4444-4444-8444-444444444444";
  const SWEEP_ACTOR = "00000000-0000-4000-8000-000000000001";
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
    const ok = (found: Row[], command: string) => ({ rows: found, rowCount: found.length, command, oid: 0, fields: [] });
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
            if (rows.some((row) => row.request_id === params[2] || (row.requester_user_id === params[0] && row.status !== "resolved"))) {
              return ok([], "INSERT");
            }
            const row: Row = {
              escalation_id: ESCALATION_ID,
              status: "open",
              requester_user_id: params[0],
              requester_permission_level: params[1],
              request_id: params[2],
              fallback_notified_at: null,
              overdue: false,
            };
            rows.push(row);
            return ok([{ escalation_id: row.escalation_id, status: row.status }], "INSERT");
          }
          if (text.includes("request_id = $1")) {
            const row = rows.find(
              (item) => item.request_id === params[0] || (item.requester_user_id === params[1] && item.status !== "resolved")
            );
            return ok(row ? [row] : [], "SELECT");
          }
          if (text.includes("SET status = 'acknowledged'")) {
            const row = rows.find(
              (item) => item.escalation_id === params[0] && item.status === "open" && item.requester_user_id !== params[2]
            );
            if (!row) return ok([], "UPDATE");
            row.status = "acknowledged";
            return ok([{ escalation_id: row.escalation_id }], "UPDATE");
          }
          if (text.includes("SET status = 'resolved'")) {
            const row = rows.find(
              (item) =>
                item.escalation_id === params[0] &&
                (item.status === "acknowledged" || item.status === "escalated_fallback") &&
                item.requester_user_id !== params[2]
            );
            if (!row) return ok([], "UPDATE");
            row.status = "resolved";
            return ok([{ escalation_id: row.escalation_id }], "UPDATE");
          }
          if (text.includes("SET status = 'escalated_fallback'")) {
            const row = rows.find((item) => item.escalation_id === params[0] && item.status === "open" && item.overdue);
            if (!row) return ok([], "UPDATE");
            row.status = "escalated_fallback";
            return ok([row], "UPDATE");
          }
          if (text.includes("SET fallback_notified_at = now()")) {
            const row = rows.find(
              (item) =>
                item.escalation_id === params[0] && item.status === "escalated_fallback" && item.fallback_notified_at === null
            );
            if (row) row.fallback_notified_at = new Date();
            return ok([], "UPDATE");
          }
          if (text.includes("ack_deadline_at <= now()") && text.trim().startsWith("SELECT")) {
            return ok(
              rows.filter(
                (item) =>
                  (item.status === "open" && item.overdue) ||
                  (item.status === "escalated_fallback" && item.fallback_notified_at === null)
              ),
              "SELECT"
            );
          }
          const row = rows.find((item) => item.escalation_id === params[0]);
          return ok(row ? [row] : [], "SELECT");
        },
      });
    };
    return { rows, calls, transaction: transaction as unknown as ApprovalTransaction };
  }

  const OPEN = { requesterUserId: REQUESTER, requesterPermissionLevel: 3 as const, requestId: "req-1" };

  it("keeps phones and message text out of the SQL and guards fallback on an open row", () => {
    expect(crisisOpenSql).not.toMatch(/phone|display_name|content|message/i);
    expect(crisisOpenSql).toContain("ON CONFLICT DO NOTHING");
    expect(crisisFallbackSql).toContain("status = 'open'");
    expect(crisisFallbackSql).toContain("ack_deadline_at <= now()");
    expect(crisisFallbackSql).toContain("RETURNING");
  });

  it("opens one row per request, dedupes the open requester, and runs as the requester", async () => {
    const db = crisisDb();
    const store = createPgCrisisStore({ transaction: db.transaction });
    const opened = await store.open(OPEN);
    expect(opened).toEqual({ escalationId: ESCALATION_ID, deduped: false, status: "open" });
    expect(await store.open(OPEN)).toMatchObject({ deduped: true, escalationId: ESCALATION_ID });
    expect(await store.open({ ...OPEN, requestId: "req-2" })).toMatchObject({ deduped: true, escalationId: ESCALATION_ID });
    expect(db.rows).toHaveLength(1);
    expect(db.calls.every((call) => call.userId === REQUESTER && call.level === 3)).toBe(true);
    expect(JSON.stringify(db.rows)).not.toContain(SECRET_PHONE);
  });

  it("acknowledges and resolves as the responder and classifies every refusal", async () => {
    const db = crisisDb();
    const store = createPgCrisisStore({ transaction: db.transaction });
    await store.open(OPEN);
    const responder = { userId: RESPONDER, permissionLevel: 1 as const };

    expect(await store.resolve(ESCALATION_ID, responder)).toEqual({ ok: false, code: "CRISIS_NOT_ACKNOWLEDGED" });
    expect(await store.acknowledge(ESCALATION_ID, { userId: REQUESTER, permissionLevel: 0 })).toEqual({
      ok: false,
      code: "RESPONDER_FORBIDDEN",
    });
    expect(await store.acknowledge("55555555-5555-4555-8555-555555555555", responder)).toEqual({
      ok: false,
      code: "ESCALATION_NOT_FOUND",
    });
    expect(await store.acknowledge(ESCALATION_ID, responder)).toEqual({ ok: true, status: "acknowledged" });
    expect(await store.acknowledge(ESCALATION_ID, responder)).toEqual({ ok: false, code: "ALREADY_ACKNOWLEDGED" });
    expect(await store.resolve(ESCALATION_ID, responder)).toEqual({ ok: true, status: "resolved" });
    expect(await store.resolve(ESCALATION_ID, responder)).toEqual({ ok: false, code: "ALREADY_RESOLVED" });
    expect(await store.acknowledge(ESCALATION_ID, responder)).toEqual({ ok: false, code: "ALREADY_RESOLVED" });
    expect(db.calls.slice(1)).toContainEqual({ userId: RESPONDER, level: 1 });
  });

  it("sweeps as the fixed L0 operational actor and notifies an overdue row once", async () => {
    const db = crisisDb();
    const store = createPgCrisisStore({ transaction: db.transaction });
    await store.open(OPEN);
    db.rows[0].overdue = true;
    const notices: unknown[] = [];
    const notifier = {
      async notifyFallback(notice: unknown) {
        notices.push(notice);
      },
    };

    await escalateOverdueCrises(store, Date.now(), notifier);
    await escalateOverdueCrises(store, Date.now(), notifier);

    expect(notices).toEqual([
      { escalationId: ESCALATION_ID, requesterUserId: REQUESTER, requesterPermissionLevel: 3 },
    ]);
    expect(JSON.stringify(notices)).not.toContain(SECRET_PHONE);
    const sweepCalls = db.calls.slice(1);
    expect(sweepCalls.length).toBeGreaterThan(0);
    expect(sweepCalls.every((call) => call.userId === SWEEP_ACTOR && call.level === 0)).toBe(true);
    expect(await store.resolve(ESCALATION_ID, { userId: RESPONDER, permissionLevel: 0 })).toEqual({
      ok: true,
      status: "resolved",
    });
  });

  it("retries a fallback notice that was marked but never delivered", async () => {
    const db = crisisDb();
    const store = createPgCrisisStore({ transaction: db.transaction });
    await store.open(OPEN);
    db.rows[0].overdue = true;
    let attempts = 0;
    await escalateOverdueCrises(store, Date.now(), {
      async notifyFallback() {
        attempts += 1;
        throw new Error(`send failed ${SECRET_PHONE}`);
      },
    });
    expect(db.rows[0]).toMatchObject({ status: "escalated_fallback", fallback_notified_at: null });

    const mark = await store.markFallback(ESCALATION_ID, Date.now());
    expect(mark).toMatchObject({ notify: true, notice: { escalationId: ESCALATION_ID } });
    await store.markNotified(ESCALATION_ID, Date.now());
    expect(await store.markFallback(ESCALATION_ID, Date.now())).toEqual({ notify: false });
    expect(attempts).toBe(1);
  });

  it("drops overdue rows whose requester id or tier is not valid", async () => {
    const db = crisisDb();
    db.rows.push(
      { escalation_id: "a", status: "open", overdue: true, requester_user_id: "", requester_permission_level: 2, fallback_notified_at: null },
      { escalation_id: "b", status: "open", overdue: true, requester_user_id: REQUESTER, requester_permission_level: -1, fallback_notified_at: null },
      { escalation_id: "c", status: "open", overdue: true, requester_user_id: REQUESTER, requester_permission_level: null, fallback_notified_at: null }
    );
    const store = createPgCrisisStore({ transaction: db.transaction });
    expect(await store.overdue(Date.now())).toEqual([]);
  });
});
