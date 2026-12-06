import {
  createPgApprovalStore,
  approvalConsumeSql,
  approvalInsertSql,
  type ApprovalTransaction,
} from "@/lib/domain/agent/pgApprovalStore";
import { createPgCrisisStore, crisisFallbackSql, crisisOpenSql } from "@/lib/domain/agent/pgCrisisStore";

const REQUESTER = "11111111-1111-4111-8111-111111111111";
const APPROVER = "22222222-2222-4222-8222-222222222222";
const SECRET_PHONE = "035550199";
const HASH = "a".repeat(64);

interface Row {
  [key: string]: unknown;
}

function approvalDb() {
  const rows: Row[] = [];
  const sql: string[] = [];
  const transaction = async (
    _userId: string,
    _level: 0 | 1 | 2 | 3,
    fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>
  ) =>
    fn({
      async query(text: string, params: unknown[] = []) {
        sql.push(text);
        expect(JSON.stringify(params)).not.toContain(SECRET_PHONE);
        if (text.includes("INSERT INTO approval_records")) {
          const row: Row = {
            approval_id: "33333333-3333-4333-8333-333333333333",
            status: "pending",
            tool_name: params[0],
            input_hash: params[1],
            requester_user_id: params[2],
            requester_permission_level: params[3],
            created_at: new Date(1_700_000_000_000),
            expires_at: new Date(1_700_000_000_000 + 15 * 60 * 1000),
          };
          rows.push(row);
          return { rows: [row], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
        }
        if (text.includes("SET status = 'consumed'")) {
          const row = rows.find(
            (item) => item.approval_id === params[0] && item.status === "approved" && item.input_hash === params[2]
          );
          if (!row) return { rows: [], rowCount: 0, command: "UPDATE", oid: 0, fields: [] };
          row.status = "consumed";
          return { rows: [{ approval_id: row.approval_id }], rowCount: 1, command: "UPDATE", oid: 0, fields: [] };
        }
        if (text.includes("SET status = $2")) {
          const row = rows.find(
            (item) => item.approval_id === params[0] && item.status === "pending" && item.requester_user_id !== params[2]
          );
          if (!row) return { rows: [], rowCount: 0, command: "UPDATE", oid: 0, fields: [] };
          row.status = params[1];
          return {
            rows: [{ approval_id: row.approval_id, status: row.status }],
            rowCount: 1,
            command: "UPDATE",
            oid: 0,
            fields: [],
          };
        }
        const row = rows.find((item) => item.approval_id === params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0, command: "SELECT", oid: 0, fields: [] };
      },
    });
  return { rows, sql, transaction };
}

describe("postgres agent stores", () => {
  it("consumes an approval once and keeps phones out of the SQL", async () => {
    expect(approvalInsertSql).not.toMatch(/phone|display_name|content|query/i);
    expect(approvalConsumeSql).toContain("status = 'approved'");
    expect(approvalConsumeSql).toContain("RETURNING");
    expect(approvalConsumeSql).not.toMatch(/phone|display_name|content/i);

    const db = approvalDb();
    const store = createPgApprovalStore({
      transaction: db.transaction as unknown as ApprovalTransaction,
    });
    const pending = await store.createPending({
      toolName: "manage_user",
      inputHash: HASH,
      requesterUserId: REQUESTER,
      requesterPermissionLevel: 1,
    });
    expect(await store.decide(pending.approvalId, { userId: APPROVER, permissionLevel: 0 }, "approved")).toEqual({
      ok: true,
      status: "approved",
    });
    const binding = {
      toolName: "manage_user",
      inputHash: HASH,
      requesterUserId: REQUESTER,
      requesterPermissionLevel: 1 as const,
    };
    expect(await store.consume(pending.approvalId, binding)).toEqual({ ok: true });
    expect(await store.consume(pending.approvalId, binding)).toEqual({
      ok: false,
      code: "APPROVAL_ALREADY_CONSUMED",
    });
    expect(JSON.stringify(db.rows)).not.toContain(SECRET_PHONE);
  });

  it("opens one crisis row per request and marks fallback with a predicate", async () => {
    expect(crisisOpenSql).not.toMatch(/phone|display_name|content|message/i);
    expect(crisisFallbackSql).toContain("status = 'open'");
    expect(crisisFallbackSql).toContain("RETURNING");

    const rows: Row[] = [];
    const transaction = async (
      _userId: string,
      _level: 0 | 1 | 2 | 3,
      fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>
    ) =>
      fn({
        async query(text: string, params: unknown[] = []) {
          expect(JSON.stringify(params)).not.toContain(SECRET_PHONE);
          if (text.includes("INSERT INTO crisis_escalations")) {
            if (rows.some((row) => row.request_id === params[2])) {
              return { rows: [], rowCount: 0, command: "INSERT", oid: 0, fields: [] };
            }
            const row = {
              escalation_id: "44444444-4444-4444-8444-444444444444",
              status: "open",
              requester_user_id: params[0],
              requester_permission_level: params[1],
              request_id: params[2],
              fallback_notified_at: null,
            };
            rows.push(row);
            return { rows: [row], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
          }
          if (text.includes("request_id = $1")) {
            const row = rows.find((item) => item.request_id === params[0] || item.requester_user_id === params[1]);
            return { rows: row ? [row] : [], rowCount: row ? 1 : 0, command: "SELECT", oid: 0, fields: [] };
          }
          if (text.includes("SET status = 'escalated_fallback'")) {
            const row = rows.find((item) => item.escalation_id === params[0] && item.status === "open");
            if (!row) return { rows: [], rowCount: 0, command: "UPDATE", oid: 0, fields: [] };
            row.status = "escalated_fallback";
            return {
              rows: [
                {
                  escalation_id: row.escalation_id,
                  requester_user_id: row.requester_user_id,
                  requester_permission_level: row.requester_permission_level,
                },
              ],
              rowCount: 1,
              command: "UPDATE",
              oid: 0,
              fields: [],
            };
          }
          if (text.includes("fallback_notified_at IS NULL") && text.includes("SELECT")) {
            return { rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] };
          }
          const row = rows.find((item) => item.escalation_id === params[0]);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0, command: "SELECT", oid: 0, fields: [] };
        },
      });
    const store = createPgCrisisStore({ transaction: transaction as unknown as ApprovalTransaction });
    const opened = await store.open({
      requesterUserId: REQUESTER,
      requesterPermissionLevel: 3,
      requestId: "req-1",
    });
    expect(opened.deduped).toBe(false);
    const again = await store.open({
      requesterUserId: REQUESTER,
      requesterPermissionLevel: 3,
      requestId: "req-1",
    });
    expect(again).toMatchObject({ deduped: true, escalationId: opened.escalationId });
    const marked = await store.markFallback(opened.escalationId, Date.now());
    expect(marked.notify).toBe(true);
    expect(marked.notice).toEqual({
      escalationId: opened.escalationId,
      requesterUserId: REQUESTER,
      requesterPermissionLevel: 3,
    });
    expect(JSON.stringify(rows)).not.toContain(SECRET_PHONE);
  });
});
