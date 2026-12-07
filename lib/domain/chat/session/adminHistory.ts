import { withRlsTransaction } from "@/lib/core/db";
import { isAdminRole, redactPhone, type PermissionLevel } from "@/lib/security/auth";
import { logError } from "@/lib/core/logger";

export interface StaffChatRow {
  phoneNumber: string;
  displayName: string | null;
  permissionLevel: PermissionLevel;
  role: "user" | "assistant" | "system";
  content: string;
  occurredAt: string;
}

export interface UserDirectoryEntry {
  userId: string;
  phoneNumber: string;
  displayName: string | null;
  permissionLevel: PermissionLevel;
}

/** Thrown when an admin-only capability (specific-user lookup) is reached by a
 * non-admin requesterPermissionLevel. Defense-in-depth: the orchestrator already
 * gates these flows to L0, but this repository layer re-validates independently so
 * a future refactor bug elsewhere can never leak another user's chat history. */
export class ForbiddenAdminActionError extends Error {
  constructor(action: string, requesterPermissionLevel: PermissionLevel) {
    super(`Admin-only action "${action}" attempted by permission level ${requesterPermissionLevel}`);
    this.name = "ForbiddenAdminActionError";
  }
}

/** Empty staff report for an L1 requester, who sees L2 and L3 only. */
export const NO_L2_L3_MESSAGES_TODAY_MESSAGE = "אין הודעות היום ממשתמשי L2 או L3.";

const REPORT_TIMEZONE = process.env.CHAT_REPORT_TIMEZONE ?? "Asia/Jerusalem";

/**
 * "Start of today" in the report timezone ($2), as a timestamptz.
 *
 * `now() AT TIME ZONE $2` yields the wall-clock time there (a plain timestamp),
 * `date_trunc` floors it to local midnight, and the second `AT TIME ZONE $2`
 * turns that wall-clock midnight back into the exact instant. The older
 * `date_trunc('day', timezone($2, now()))` stopped one step short: it returned a
 * timestamp WITHOUT a zone, which Postgres then compared to `occurred_at` by
 * silently assuming the *session* zone (UTC on managed Postgres). Local midnight
 * became 00:00 UTC — 02:00 or 03:00 in Jerusalem — so a report run overnight
 * dropped everything said before then.
 */
function localMidnightSql(timezoneParam: string): string {
  return `(date_trunc('day', now() AT TIME ZONE ${timezoneParam}) AT TIME ZONE ${timezoneParam})`;
}

const LOCAL_MIDNIGHT_SQL = localMidnightSql("$2");

/**
 * Row shape of the two chat-history reports below. They select the same columns
 * — one scoped by permission level, one by a single sender — so the projection
 * and its mapping are declared once.
 */
interface StaffChatQueryRow {
  phone_number: string;
  display_name: string | null;
  permission_level: PermissionLevel;
  role: "user" | "assistant" | "system";
  content: string;
  occurred_at: Date;
}

function toStaffChatRow(row: StaffChatQueryRow): StaffChatRow {
  return {
    phoneNumber: row.phone_number,
    displayName: row.display_name,
    permissionLevel: row.permission_level,
    role: row.role,
    content: row.content,
    occurredAt: row.occurred_at.toISOString(),
  };
}

/**
 * Report scope is derived exclusively from the trusted, DB-resolved requester
 * permission level — never from an externally-supplied level list. L0 (Admin) gets
 * a full bypass across every tier; everyone else keeps the historical L2/L3 scope.
 */
export function resolveReportLevels(requesterPermissionLevel: PermissionLevel): PermissionLevel[] {
  return isAdminRole(requesterPermissionLevel) ? [0, 1, 2, 3] : [2, 3];
}

/**
 * All chat_history rows in scope for the requester since local midnight (report
 * timezone). Scope is computed server-side from requesterPermissionLevel; the SQL
 * `WHERE u.permission_level = ANY($1)` clause is an app-level guarantee on top of
 * the `rls_chat_history_select` RLS policy (set via withRlsTransaction below), so
 * unauthorized rows are excluded even if one of the two layers is misconfigured.
 * That policy allows L0 every row, L1 only L2/L3 senders, and L2/L3 only their
 * own `sender_id`.
 */
async function fetchTodayStaffChatHistories(
  requesterPermissionLevel: PermissionLevel
): Promise<StaffChatRow[]> {
  const levels = resolveReportLevels(requesterPermissionLevel);

  try {
    const result = await withRlsTransaction(requesterPermissionLevel, (client) =>
      client.query<StaffChatQueryRow>(
        `SELECT u.phone_number, u.display_name, u.permission_level,
                ch.role, ch.content, ch.occurred_at
           FROM chat_history ch
           INNER JOIN users u ON u.phone_number = ch.sender_id
          WHERE u.permission_level = ANY($1::int[])
            AND ch.occurred_at >= ${LOCAL_MIDNIGHT_SQL}
          ORDER BY u.display_name NULLS LAST, u.phone_number, ch.occurred_at ASC`,
        [levels, REPORT_TIMEZONE]
      )
    );

    return result.rows.map(toStaffChatRow);
  } catch (err) {
    logError("admin_history_fetch_staff_failed", err, { requesterPermissionLevel, levels });
    throw err;
  }
}

export interface StaffDayRow extends StaffChatRow {
  userId: string;
}

/**
 * The daily staff summary's single read: today's in-scope **user** turns
 * (assistant and system rows excluded) plus local midnight, in one RLS
 * transaction at the requester's own tier. Scope follows resolveReportLevels.
 */
export async function loadTodayStaffDay(
  requesterPermissionLevel: PermissionLevel
): Promise<{ windowStart: number; rows: StaffDayRow[]; formatted: string }> {
  const levels = resolveReportLevels(requesterPermissionLevel);
  try {
    const { windowStart, rows } = await withRlsTransaction(requesterPermissionLevel, async (client) => {
      const start = await client.query<{ window_start: string | number }>(
        `SELECT (extract(epoch FROM ${localMidnightSql("$1")}) * 1000)::bigint AS window_start`,
        [REPORT_TIMEZONE]
      );
      const turns = await client.query<StaffChatQueryRow & { user_id: string }>(
        `SELECT u.id::text AS user_id, u.phone_number, u.display_name, u.permission_level,
                ch.role, ch.content, ch.occurred_at
           FROM chat_history ch
           INNER JOIN users u ON u.phone_number = ch.sender_id
          WHERE u.permission_level = ANY($1::int[])
            AND ch.role = 'user'
            AND ch.occurred_at >= ${LOCAL_MIDNIGHT_SQL}
          ORDER BY u.display_name NULLS LAST, u.phone_number, ch.occurred_at ASC`,
        [levels, REPORT_TIMEZONE]
      );
      return { windowStart: Number(start.rows[0]?.window_start), rows: turns.rows };
    });
    if (!Number.isSafeInteger(windowStart)) throw new Error("local midnight unavailable");
    const mapped = rows.map((row) => ({ ...toStaffChatRow(row), userId: row.user_id }));
    return { windowStart, rows: mapped, formatted: formatStaffRowsForLlm(mapped, requesterPermissionLevel) };
  } catch (err) {
    logError("admin_history_fetch_staff_day_failed", err, { requesterPermissionLevel, levels });
    throw err;
  }
}

export async function loadTodayStaffContext(
  requesterPermissionLevel: PermissionLevel
): Promise<{ rows: StaffChatRow[]; formatted: string }> {
  const rows = await fetchTodayStaffChatHistories(requesterPermissionLevel);
  return {
    rows,
    formatted: formatStaffRowsForLlm(rows, requesterPermissionLevel),
  };
}

/**
 * Directory search used by the L0 "Specific User" report flow. Admin-only: it can
 * surface any registered user (including L0/L1), so it must never be reachable by
 * a non-admin requester.
 */
export async function findUsersByDisplayName(
  name: string,
  requesterPermissionLevel: PermissionLevel
): Promise<UserDirectoryEntry[]> {
  if (!isAdminRole(requesterPermissionLevel)) {
    throw new ForbiddenAdminActionError("findUsersByDisplayName", requesterPermissionLevel);
  }

  const trimmed = name.trim();
  if (!trimmed) return [];

  try {
    const result = await withRlsTransaction(requesterPermissionLevel, (client) =>
      client.query<{
        id: string;
        phone_number: string;
        display_name: string | null;
        permission_level: PermissionLevel;
      }>(
        `SELECT id, phone_number, display_name, permission_level
           FROM users
          WHERE display_name ILIKE $1
          ORDER BY display_name ASC
          LIMIT 10`,
        [`%${trimmed}%`]
      )
    );

    return result.rows.map((row) => ({
      userId: row.id,
      phoneNumber: row.phone_number,
      displayName: row.display_name,
      permissionLevel: row.permission_level,
    }));
  } catch (err) {
    // The searched name is a person's name; log its length, not the name.
    logError("admin_history_find_user_failed", err, {
      nameLength: trimmed.length,
      requesterPermissionLevel,
    });
    throw err;
  }
}

/**
 * Full-day chat history for one arbitrary phone number. Admin-only: unlike the
 * daily summary (scoped by permission level), this can target any single user, so
 * it must never be reachable by a non-admin requester.
 */
export async function fetchTodayChatHistoryForPhone(
  phoneNumber: string,
  requesterPermissionLevel: PermissionLevel
): Promise<StaffChatRow[]> {
  if (!isAdminRole(requesterPermissionLevel)) {
    throw new ForbiddenAdminActionError("fetchTodayChatHistoryForPhone", requesterPermissionLevel);
  }

  try {
    const result = await withRlsTransaction(requesterPermissionLevel, (client) =>
      client.query<StaffChatQueryRow>(
        `SELECT u.phone_number, u.display_name, u.permission_level,
                ch.role, ch.content, ch.occurred_at
           FROM chat_history ch
           INNER JOIN users u ON u.phone_number = ch.sender_id
          WHERE ch.sender_id = $1
            AND ch.occurred_at >= ${LOCAL_MIDNIGHT_SQL}
          ORDER BY ch.occurred_at ASC`,
        [phoneNumber, REPORT_TIMEZONE]
      )
    );

    return result.rows.map(toStaffChatRow);
  } catch (err) {
    logError("admin_history_fetch_user_day_failed", err, {
      phoneNumber: redactPhone(phoneNumber),
      requesterPermissionLevel,
    });
    throw err;
  }
}

function formatStaffRowsForLlm(
  rows: StaffChatRow[],
  requesterPermissionLevel: PermissionLevel
): string {
  if (rows.length === 0) {
    // Empty result sets are formatted, human-readable Hebrew — never thrown as errors.
    return isAdminRole(requesterPermissionLevel)
      ? "אין הודעות היום מאף אחד מהמשתמשים (L0 עד L3)."
      : NO_L2_L3_MESSAGES_TODAY_MESSAGE;
  }

  const byUser = new Map<string, StaffChatRow[]>();
  for (const row of rows) {
    const key = row.displayName ?? row.phoneNumber;
    const bucket = byUser.get(key) ?? [];
    bucket.push(row);
    byUser.set(key, bucket);
  }

  const sections: string[] = [];
  for (const [userLabel, messages] of byUser.entries()) {
    const lines = messages.map(
      (m) => `[${m.role}] ${m.content} (${m.occurredAt})`
    );
    sections.push(`=== ${userLabel} (L${messages[0].permissionLevel}) ===\n${lines.join("\n")}`);
  }
  return sections.join("\n\n");
}

export function formatStaffRowsAsDirectReport(rows: StaffChatRow[], userLabel: string): string {
  if (rows.length === 0) {
    return `אין הודעות היום עבור ${userLabel}.`;
  }

  return rows
    .map((row) => {
      const time = new Date(row.occurredAt).toLocaleString("he-IL", {
        timeZone: REPORT_TIMEZONE,
        hour: "2-digit",
        minute: "2-digit",
      });
      const speaker = row.role === "user" ? "משתמש" : "בוט";
      return `[${time}] ${speaker}: ${row.content}`;
    })
    .join("\n");
}
