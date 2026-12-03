import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { resolveReportLevels } from "@/lib/domain/chat/session/adminHistory";
import {
  buildOrganizationalReport,
  DEFAULT_REPORT_WINDOW_MS,
  MAX_REPORT_WINDOW_MS,
  MemoryReportDataProvider,
  resolveReportScope,
  type ReportDataProvider,
  type ReportQuery,
  type ReportTurn,
} from "@/lib/domain/agent/organizationalReports";
import { createOrganizationalRegistry, staffSummaryTool } from "@/lib/domain/agent/organizationalTools";
import { evaluatePolicy } from "@/lib/domain/agent/policyEngine";
import type { ToolContext } from "@/lib/domain/agent/toolRegistry";
import { routeWorkflow } from "@/lib/domain/agent/workflows/router";

const USER_ID = "user-DO-NOT-LOG";
const REQUEST_ID = "req-1";
const SECRET_QUERY = "OMEGA-7741 secret query";
const SECRET_PHONE = "035550199";
const SECRET_NAME = "יעל לוינסקי";
const NOW = 1_700_000_000_000;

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

function caller(level: AccessLevel, userId = USER_ID): ToolContext {
  return { userId, permissionLevel: level, requestId: REQUEST_ID };
}

function turn(level: AccessLevel, userId: string, occurredAt: number, extra: Record<string, unknown> = {}): ReportTurn {
  return { userId, permissionLevel: level, occurredAt, ...extra };
}

describe("organizational reports", () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  function logText(): string {
    return [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
      .map((call) => String(call[0]))
      .join("\n");
  }

  function registry(provider: ReportDataProvider, now: () => number = () => NOW) {
    return createOrganizationalRegistry({ reports: provider, reportNow: now });
  }

  it("locks L0 and L1 scope to the live report levels and forbids L2 and L3", () => {
    expect(resolveReportScope(0)).toEqual({
      ok: true,
      scope: "organization",
      allowedLevels: resolveReportLevels(0),
    });
    expect(resolveReportScope(1)).toEqual({
      ok: true,
      scope: "staff",
      allowedLevels: resolveReportLevels(1),
    });
    expect(resolveReportLevels(0)).toEqual([0, 1, 2, 3]);
    expect(resolveReportLevels(1)).toEqual([2, 3]);
    expect(resolveReportScope(2)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(resolveReportScope(3)).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("keeps the stub summary and the history stub when no report provider is attached", async () => {
    const tools = createOrganizationalRegistry();
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(0))).toEqual({
      ok: true,
      data: { scope: "staff", turnCount: 0 },
    });
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(1))).toEqual({
      ok: true,
      data: { scope: "staff", turnCount: 0 },
    });
    expect(await tools.invoke("get_user_history", { displayName: "Ada" }, caller(0))).toEqual({
      ok: true,
      data: { matchCount: 0 },
    });
    expect(await tools.invoke("get_user_history", { displayName: "Ada" }, caller(1))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
  });

  it("counts every tier for L0 and only L2 and L3 for L1", async () => {
    const rows = [
      turn(0, "user-l0", NOW - 10),
      turn(1, "user-l1", NOW - 20),
      turn(2, USER_ID, NOW - 30, { content: SECRET_QUERY, phone: SECRET_PHONE, displayName: SECRET_NAME }),
      turn(2, USER_ID, NOW - DEFAULT_REPORT_WINDOW_MS),
      turn(3, "user-l3", NOW - 40),
      turn(3, "   ", NOW - 40),
      turn(2, "", NOW - 40),
    ];
    rows.push({ userId: "bad-level", permissionLevel: -1, occurredAt: NOW - 5, content: SECRET_QUERY });
    const seen: ReportQuery[] = [];
    const provider: ReportDataProvider = {
      loadTurns(query) {
        seen.push(query);
        return rows;
      },
    };
    const tools = registry(provider);

    const admin = await tools.invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(admin).toEqual({
      ok: true,
      data: {
        scope: "organization",
        allowedLevels: [0, 1, 2, 3],
        turnCount: 5,
        activeUsersCount: 4,
        byPermissionLevel: { "0": 1, "1": 1, "2": 2, "3": 1 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });

    const manager = await tools.invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(manager).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 3,
        activeUsersCount: 2,
        byPermissionLevel: { "2": 2, "3": 1 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });
    expect(seen.map((query) => query.allowedLevels)).toEqual([
      [0, 1, 2, 3],
      [2, 3],
    ]);
    expect(JSON.stringify(manager)).not.toContain(USER_ID);
    expect(JSON.stringify(manager)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(manager)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(manager)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(admin)).not.toContain(USER_ID);
    expect(JSON.stringify(admin)).not.toContain(SECRET_QUERY);
    const line = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])) as { meta: Record<string, unknown> };
    expect(Object.keys(line.meta).sort()).toEqual(TOOL_LOG_KEYS);
    expect(logText()).not.toContain(USER_ID);
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("drops out-of-scope rows even when the provider returns them to an L1 caller", async () => {
    const leaked = turn(0, SECRET_PHONE, NOW - 5, { displayName: SECRET_NAME, content: SECRET_QUERY });
    const peer = turn(1, "manager-id", NOW - 5);
    const kept = turn(2, USER_ID, NOW - 5);
    const atEnd = turn(2, "boundary-user", NOW);
    const provider: ReportDataProvider = {
      loadTurns() {
        return [leaked, peer, kept, atEnd];
      },
    };
    const result = await registry(provider).invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(result).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 1,
        activeUsersCount: 1,
        byPermissionLevel: { "2": 1, "3": 0 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(result)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(result)).not.toContain(USER_ID);
    expect(JSON.stringify(result)).not.toContain("manager-id");
  });

  it("does not call the provider for L2 or L3", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        throw new Error(`provider touched ${SECRET_QUERY}`);
      },
    };
    const tools = registry(provider);
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(2))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await tools.invoke("get_staff_summary", { date: "today" }, caller(3))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(
      await buildOrganizationalReport({
        permissionLevel: 2,
        provider,
        now: () => NOW,
      })
    ).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(calls).toBe(0);
    expect(logText()).not.toContain(SECRET_QUERY);
  });

  it("rejects a caller-supplied scope before the provider runs", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        return [];
      },
    };
    const tools = registry(provider);
    const injected = await tools.invoke(
      "get_staff_summary",
      { date: "today", scope: "organization", allowedLevels: [0, 1, 2, 3] },
      caller(1)
    );
    expect(injected).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(JSON.stringify(injected)).not.toContain("organization");
    const workflow = await routeWorkflow(
      "organizational_intelligence",
      { report: "staff_summary", date: "today", scope: "organization" },
      caller(1),
      tools
    );
    expect(workflow).toMatchObject({ ok: false, code: "INVALID_WORKFLOW_INPUT", tool: null });
    expect(calls).toBe(0);
  });

  it("rejects an inverted, partial, or oversized window", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        return [];
      },
    };
    const tools = registry(provider);
    const oversizedEnd = MAX_REPORT_WINDOW_MS + 1;
    const cases = [
      { windowStart: 20, windowEnd: 10 },
      { windowStart: 10, windowEnd: 10 },
      { windowStart: 10 },
      { windowEnd: 10 },
      { windowStart: 1.5, windowEnd: 10 },
      { windowStart: 0, windowEnd: oversizedEnd },
    ];
    for (const window of cases) {
      const result = await tools.invoke("get_staff_summary", { date: "today", ...window }, caller(0));
      expect(result).toMatchObject({ ok: false, code: "INVALID_INPUT" });
      expect(JSON.stringify(result)).not.toContain(String(oversizedEnd));
      const decision = evaluatePolicy("get_staff_summary", staffSummaryTool, { date: "today", ...window }, caller(0));
      expect(decision).toEqual({
        decision: "deny",
        policyId: "get_staff_summary.input",
        reasonCode: "unknown_action",
      });
      expect(JSON.stringify(decision)).not.toContain(String(oversizedEnd));
    }
    const workflow = await routeWorkflow(
      "organizational_intelligence",
      { report: "staff_summary", date: "today", windowStart: 20, windowEnd: 10 },
      caller(0),
      tools
    );
    expect(workflow).toMatchObject({ ok: false, code: "INVALID_WORKFLOW_INPUT", tool: null });
    expect(calls).toBe(0);

    const exact = await tools.invoke(
      "get_staff_summary",
      { date: "today", windowStart: 0, windowEnd: MAX_REPORT_WINDOW_MS },
      caller(1)
    );
    expect(exact).toMatchObject({
      ok: true,
      data: { scope: "staff", windowStart: 0, windowEnd: MAX_REPORT_WINDOW_MS, generatedAt: NOW },
    });
  });

  it("returns a zeroed report when the window has no rows", async () => {
    const memory = new MemoryReportDataProvider([
      turn(0, "admin-user", NOW - 5),
      turn(2, "staff-user", NOW - DEFAULT_REPORT_WINDOW_MS - 1),
    ]);
    expect(
      memory
        .loadTurns({
          allowedLevels: [2, 3],
          windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
          windowEnd: NOW,
        })
        .map((row) => row.userId)
    ).toEqual([]);
    const provider: ReportDataProvider = {
      loadTurns: () => [],
    };
    const result = await registry(provider).invoke("get_staff_summary", { date: "today" }, caller(1));
    expect(result).toEqual({
      ok: true,
      data: {
        scope: "staff",
        allowedLevels: [2, 3],
        turnCount: 0,
        activeUsersCount: 0,
        byPermissionLevel: { "2": 0, "3": 0 },
        windowStart: NOW - DEFAULT_REPORT_WINDOW_MS,
        windowEnd: NOW,
        generatedAt: NOW,
      },
    });
    expect(JSON.stringify(result)).not.toContain("NaN");
  });

  it("fails closed when the provider throws and does not leak the error text", async () => {
    const provider: ReportDataProvider = {
      loadTurns() {
        throw new Error(`report exploded ${SECRET_QUERY} ${SECRET_PHONE} ${SECRET_NAME}`);
      },
    };
    const result = await registry(provider).invoke("get_staff_summary", { date: "today" }, caller(0));
    expect(result).toEqual({ ok: false, code: "HANDLER_FAILED" });
    expect(JSON.stringify(result)).not.toContain("report exploded");
    expect(JSON.stringify(result)).not.toContain(SECRET_QUERY);
    expect(JSON.stringify(result)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(result)).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain("report exploded");
    expect(logText()).not.toContain(SECRET_QUERY);
    expect(logText()).not.toContain(SECRET_PHONE);
    expect(logText()).not.toContain(SECRET_NAME);
  });

  it("does not mutate provider rows or the caller context, and repeats the same report", async () => {
    const rows = [
      turn(2, USER_ID, NOW - 50, { content: SECRET_QUERY, phone: SECRET_PHONE, displayName: SECRET_NAME }),
      turn(0, SECRET_PHONE, NOW - 10, { displayName: SECRET_NAME }),
    ];
    const snapshot = JSON.stringify(rows);
    const ctx = caller(1);
    const ctxSnapshot = { ...ctx };
    const provider: ReportDataProvider = {
      loadTurns() {
        return rows;
      },
    };
    const first = await buildOrganizationalReport({
      permissionLevel: 1,
      provider,
      now: () => NOW,
    });
    const second = await buildOrganizationalReport({
      permissionLevel: 1,
      provider,
      now: () => NOW,
    });
    expect(first).toEqual(second);
    expect(JSON.stringify(rows)).toBe(snapshot);
    expect(ctx).toEqual(ctxSnapshot);
    expect(JSON.stringify(first)).not.toContain(USER_ID);
    expect(JSON.stringify(first)).not.toContain(SECRET_PHONE);
    expect(JSON.stringify(first)).not.toContain(SECRET_NAME);
    expect(JSON.stringify(first)).not.toContain(SECRET_QUERY);
    await registry(provider).invoke("get_staff_summary", { date: "today" }, ctx);
    expect(ctx).toEqual(ctxSnapshot);

    const forwarded = await routeWorkflow(
      "organizational_intelligence",
      { report: "staff_summary", date: "today", windowStart: NOW - 1_000, windowEnd: NOW },
      caller(0),
      registry(provider)
    );
    expect(forwarded).toMatchObject({
      ok: true,
      tool: "get_staff_summary",
      data: { scope: "organization", windowStart: NOW - 1_000, windowEnd: NOW, generatedAt: NOW },
    });
  });

  it("leaves per-user history as a stub even when a report provider is attached", async () => {
    let calls = 0;
    const provider: ReportDataProvider = {
      loadTurns() {
        calls += 1;
        return [turn(3, USER_ID, NOW - 5, { content: SECRET_QUERY })];
      },
    };
    const tools = registry(provider);
    expect(await tools.invoke("get_user_history", { displayName: SECRET_NAME }, caller(0))).toEqual({
      ok: true,
      data: { matchCount: 0 },
    });
    expect(await tools.invoke("get_user_history", { displayName: "Ada" }, caller(1))).toEqual({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(calls).toBe(0);
    expect(logText()).not.toContain(SECRET_NAME);
    expect(logText()).not.toContain(SECRET_QUERY);
  });
});
