// L0/L1 user management over WhatsApp: the menu, the add/delete/list flows,
// their deterministic parsers, and the replies the manager sees.
//
// Extracted from lib/domain/chat/agent.ts, which still decides *when* this
// flow runs (processBaselineQuery). The admin-menu primitives that the L0
// history and analytics handlers also use (the cancel/exit matcher, MenuOption,
// matchMenuOption, isRecord, operationalContext) live here so agent.ts can
// import them one way, without an agent <-> userManagement cycle.

import {
  isAdminRole,
  isElevatedRole,
  normalizePhoneNumber,
  redactPhone,
  type PermissionLevel,
} from "@/lib/security/auth";
import { logError, logInfo } from "@/lib/core/logger";
import {
  clearAdminSession,
  getAdminSession,
  isUserManagementSessionMode,
  MAX_INVALID_ATTEMPTS,
  recordInvalidAttempt,
  SESSION_ABANDONED_MESSAGE,
  setAdminSession,
  type AdminSession,
} from "@/lib/domain/chat/session/adminSession";
import { deliverInteractiveMenu } from "@/lib/domain/whatsapp/dispatch";
import {
  ADMIN_ACTION_ADD_USER,
  ADMIN_ACTION_DELETE_USER,
  ADMIN_ACTION_LIST_USERS,
} from "@/lib/domain/whatsapp/interactiveMenus";
import type { DeliveryResult } from "@/lib/domain/whatsapp/outbox";
import {
  getLiveToolRegistry,
  operationalRequestId,
  outranksManagedLevel,
  type ToolResult,
} from "@/lib/domain/agent/tools";

// -------------------------------------------------------------------------
// Lexical probes and admin-menu primitives
// -------------------------------------------------------------------------

const USER_MANAGEMENT_HEURISTICS: RegExp[] = [
  /להוסיף\s+(תלמיד|תלמידה|מנהל|מנהלת|מישהו|מישהי)/i,
  /הוספת\s+(תלמיד|תלמידה|מנהל|מנהלת)/i,
  /למחוק\s+(תלמיד|תלמידה|מנהל|מנהלת|מישהו|מישהי)/i,
  /מחיקת\s+(תלמיד|תלמידה|מנהל|מנהלת)/i,
  /ניהול\s+משתמשים/i,
];

/**
 * Synchronous lexical probe for L0/L1 user-management requests.
 * Consumed by the orchestrator before chat-history / RAG routing.
 */
export function matchesUserManagementHeuristic(query: string): boolean {
  return USER_MANAGEMENT_HEURISTICS.some((pattern) => pattern.test(query));
}

// Deliberately whole-message matches (anchored ^...$): an admin's analytics
// follow-up question might legitimately contain the word "exit"/"יציאה" mid-sentence
// (e.g. "מי יצא מהיסטוריית השיחה?"), so only a bare exit command should short-circuit.
const ANALYTICS_EXIT_HEURISTICS: RegExp[] = [
  /^\s*(cancel|exit|בטל|ביטול|יציאה|צא|חזור)\s*$/i,
];

/**
 * Cheap lexical check for an explicit exit from ADMIN_ANALYTICS_MODE, tried before
 * any LLM classification step so "cancel"/"exit" always resolves deterministically.
 */
export function matchesAdminAnalyticsExitCommand(query: string): boolean {
  return ANALYTICS_EXIT_HEURISTICS.some((pattern) => pattern.test(query.trim()));
}

/**
 * One selectable menu entry: the button that produces it and the typed forms
 * that stand in for a tap.
 */
export interface MenuOption<TChoice> {
  choice: TChoice;
  buttonId: string;
  /** Matched against the trimmed message text. */
  patterns: RegExp[];
}

/** Returns the option whose button id or typed form matches, or null. */
export function matchMenuOption<TChoice>(
  options: ReadonlyArray<MenuOption<TChoice>>,
  text: string
): MenuOption<TChoice> | null {
  return (
    options.find(
      (option) =>
        text === option.buttonId || option.patterns.some((pattern) => pattern.test(text))
    ) ?? null
  );
}

// -------------------------------------------------------------------------
// User management handlers
// -------------------------------------------------------------------------

export const ADD_USER_PROMPT =
  "אנא כתוב את המשתמש בפורמט הבא:\nשם משתמש, מספר טלפון, רמת הרשאה";
export const DELETE_USER_PROMPT =
  "אנא כתוב את המשתמש בפורמט הבא:\nשם משתמש מספר טלפון";
export const HIERARCHY_DENIED_MESSAGE =
  "אין לך את ההרשאה להוסיף או למחוק רמת הרשאה מעלייך";
export const SELF_DELETE_DENIED_MESSAGE = "אינך יכול למחוק את עצמך";

export function userAddedMessage(name: string, phone: string, level: PermissionLevel): string {
  return `המשתמש ${name} (${phone}) נוסף בהצלחה ברמת הרשאה L${level}.`;
}

export function userDeletedMessage(phone: string): string {
  return `המשתמש עם המספר ${phone} הוסר מהמערכת בהצלחה.`;
}

export function userExistsMessage(phone: string): string {
  return `המספר ${phone} כבר רשום במערכת, ולכן לא נוסף משתמש חדש.`;
}

export function userNotFoundMessage(phone: string): string {
  return `לא נמצא משתמש עם המספר ${phone}, ולכן לא בוצעה מחיקה.`;
}

/** The exact reason a manage_user call failed, in the manager's words. */
export function userActionFailedMessage(action: "add" | "delete", result: ToolResult): string {
  const verb = action === "add" ? "נוסף" : "הוסר";
  if (result.ok) return `המשתמש לא ${verb}.`;
  if (result.code === "FORBIDDEN" || (result.code === "POLICY_DENIED" && result.reasonCode === "role_ceiling")) {
    return `אין לך הרשאה לנהל משתמשים, ולכן המשתמש לא ${verb}.`;
  }
  if (result.code === "POLICY_DENIED") return HIERARCHY_DENIED_MESSAGE;
  if (result.code === "INVALID_INPUT") {
    return `הפרטים שהוזנו אינם תקינים (שם, מספר טלפון בן 8 עד 15 ספרות, ורמת הרשאה 1 עד 3), ולכן המשתמש לא ${verb}.`;
  }
  return `אירעה שגיאה בשמירת השינוי במערכת, ולכן המשתמש לא ${verb}. נסה שוב בעוד מספר דקות.`;
}

export const ADD_FORMAT_RETRY =
  "פורמט לא תקין. אנא נסה שוב לפי הפורמט:\nשם משתמש מספר טלפון רמת הרשאה";
export const ADD_INPUT_EXAMPLE = "ישראל ישראלי, 0541234567, 2";
export const ADD_NOT_ENOUGH_ARGS_MESSAGE =
  `חסרים פרטים. אנא הזן שם, מספר טלפון ורמת הרשאה.\nדוגמה לקלט תקין: ${ADD_INPUT_EXAMPLE}`;
export const ADD_INVALID_LEVEL_MESSAGE =
  `רמת ההרשאה לא זוהתה. יש להזין ספרה בין 0 ל-3.\nדוגמה לקלט תקין: ${ADD_INPUT_EXAMPLE}`;
export const ADD_MISSING_PHONE_MESSAGE =
  `לא זוהה מספר טלפון תקין.\nדוגמה לקלט תקין: ${ADD_INPUT_EXAMPLE}`;
export const ADD_MISSING_NAME_MESSAGE =
  `לא זוהה שם משתמש.\nדוגמה לקלט תקין: ${ADD_INPUT_EXAMPLE}`;
const DELETE_FORMAT_RETRY =
  "פורמט לא תקין. אנא נסה שוב לפי הפורמט:\nשם משתמש מספר טלפון";
const LIST_USERS_DENIED_MESSAGE = "פעולה זו זמינה למנהלי מערכת בלבד";
const EMPTY_USER_TABLE_MESSAGE = "לא נמצאו משתמשים במערכת.";
const USER_TABLE_HEADER = "רמת הרשאה | שם משתמש | מספר טלפון";
const UNKNOWN_BUTTON_MESSAGE =
  "בחירה לא מזוהה. שלח 'ניהול משתמשים' כדי לפתוח את התפריט מחדש.";
const USER_MANAGEMENT_MENU_RETRY =
  "בחירה לא מזוהה. הקלד/י 1 להוספה, 2 למחיקה, 3 לטבלת משתמשים, או ביטול ליציאה.";

export const USER_MANAGEMENT_CANCELLED_MESSAGE = "הפעולה בוטלה.";

export type UserManagementMenuChoice = "add" | "delete" | "list" | "cancel";

export type UserManagementFlowResult =
  | { type: "text"; answer: string }
  | { type: "interactive_sent"; delivery: DeliveryResult }
  | { type: "prompt_sent"; promptText: string };

export interface ParsedAddUserInput {
  name: string;
  phone: string;
  level: PermissionLevel;
}

export type ParseAddUserFailureReason =
  | "NOT_ENOUGH_ARGS"
  | "INVALID_LEVEL"
  | "MISSING_PHONE"
  | "MISSING_NAME";

export type ParseAddUserResult =
  | { success: true; data: ParsedAddUserInput }
  | { success: false; reason: ParseAddUserFailureReason };

export interface ParsedDeleteUserInput {
  name: string;
  phone: string;
}

// Every add-user parse failure leads with the generic ADD_FORMAT_RETRY
// reminder of the three-field shape, then the field-specific detail — the
// same header-plus-detail pattern DELETE_FORMAT_RETRY uses alone (delete has
// only one failure mode). Before parseAddUserInput grew its four granular
// reasons, ADD_FORMAT_RETRY *was* the whole message; folding it back in here
// keeps it live instead of leaving it as an orphaned constant nothing sends.
export const ADD_PARSE_ERROR_MESSAGES: Record<ParseAddUserFailureReason, string> = {
  NOT_ENOUGH_ARGS: `${ADD_FORMAT_RETRY}\n${ADD_NOT_ENOUGH_ARGS_MESSAGE}`,
  INVALID_LEVEL: `${ADD_FORMAT_RETRY}\n${ADD_INVALID_LEVEL_MESSAGE}`,
  MISSING_PHONE: `${ADD_FORMAT_RETRY}\n${ADD_MISSING_PHONE_MESSAGE}`,
  MISSING_NAME: `${ADD_FORMAT_RETRY}\n${ADD_MISSING_NAME_MESSAGE}`,
};

/** WhatsApp injects these into RTL number runs; they make /^[0-3]$/ fail. */
const BIDI_CONTROL_CHARS = /[\u200E\u200F\u202A-\u202E]/g;

function stripBidiControls(value: string): string {
  return value.replace(BIDI_CONTROL_CHARS, "");
}

/**
 * Opt-in forensic logging for the add/delete parsers, off unless
 * USER_MGMT_DEBUG=1.
 *
 * Exists because this flow is the one place where the pipeline hands the
 * handlers a string that differs from what the admin typed: everything upstream
 * of the orchestrator runs on PII-redacted text (see `redactPii` in
 * lib/security/guardrails.ts), so a parse failure here is far more often a
 * mismatch between the two strings than a genuinely malformed input. The trace
 * prints both, with code points, so that is visible in one log line instead of
 * being re-derived from a unit test that never sees the redacted form.
 *
 * Logs raw admin input verbatim — keep it off outside of an active
 * investigation.
 */
const USER_MGMT_DEBUG = process.env.USER_MGMT_DEBUG === "1";

function describeRaw(label: string, value: string): Record<string, unknown> {
  return {
    [`${label}_json`]: JSON.stringify(value),
    [`${label}_len`]: value.length,
    [`${label}_codepoints`]: Array.from(value).map(
      (char) => `${char}:U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`
    ),
  };
}

export function isUserManagementButtonId(buttonId: string | undefined): boolean {
  return (
    buttonId === ADMIN_ACTION_ADD_USER ||
    buttonId === ADMIN_ACTION_DELETE_USER ||
    buttonId === ADMIN_ACTION_LIST_USERS
  );
}

function isPermissionLevel(value: number): value is PermissionLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function tokenize(raw: string): string[] {
  return stripBidiControls(raw)
    .trim()
    .split(/[\s,]+/)
    .map(stripBidiControls)
    .filter((token) => token.length > 0);
}

/**
 * First token that normalises to a phone number.
 *
 * `normalizePhoneNumber` strips every non-digit, so this is the one test that
 * cannot be fooled by a Hebrew name or an L-prefixed level, and it is immune to
 * the bidi marks WhatsApp injects around number runs. Shared by both the add-
 * and delete-user parsers, which identify the phone field the same way.
 */
function findPhoneToken(tokens: string[]): { index: number; phone: string } | null {
  for (let i = 0; i < tokens.length; i++) {
    const phone = normalizePhoneNumber(tokens[i]);
    if (phone) return { index: i, phone };
  }
  return null;
}

const USER_MANAGEMENT_MENU_OPTIONS: ReadonlyArray<MenuOption<UserManagementMenuChoice>> = [
  {
    choice: "add",
    buttonId: ADMIN_ACTION_ADD_USER,
    patterns: [/^\s*1[\.)]?\s*$/, /^\s*(?:הוסף\s*משתמש|add\s*user)\s*$/i],
  },
  {
    choice: "delete",
    buttonId: ADMIN_ACTION_DELETE_USER,
    patterns: [/^\s*2[\.)]?\s*$/, /^\s*(?:מחק\s*משתמש|delete\s*user)\s*$/i],
  },
  {
    choice: "list",
    buttonId: ADMIN_ACTION_LIST_USERS,
    patterns: [/^\s*3[\.)]?\s*$/, /^\s*(?:טבלת\s*משתמשים|list\s*users)\s*$/i],
  },
];

export function parseUserManagementMenuChoice(
  query: string,
  buttonId?: string
): UserManagementMenuChoice | null {
  const tapped = USER_MANAGEMENT_MENU_OPTIONS.find((option) => option.buttonId === buttonId);
  if (tapped) return tapped.choice;

  const text = stripBidiControls(query).trim();
  if (!text) return null;
  if (matchesAdminAnalyticsExitCommand(text)) return "cancel";

  return matchMenuOption(USER_MANAGEMENT_MENU_OPTIONS, text)?.choice ?? null;
}

/** `0`, `3`, `L1`, `l0` — the level as admins actually type it. */
const LEVEL_TOKEN = /^L?([0-3])$/i;

/**
 * Parses "name, phone, level" from one free-text WhatsApp line.
 *
 * Tolerant of both separators on purpose: ADD_USER_PROMPT shows commas,
 * ADD_FORMAT_RETRY shows spaces, and `tokenize` splits on either, so an admin
 * who mixes them still gets through. Field *order* is not fixed either — the
 * phone is identified by being the only token that normalises to a phone
 * number, and the level by matching LEVEL_TOKEN, so whatever is left is the
 * name. That is what lets "אח שלי 1 0543118077" and "L2 אח שלי 0543118077"
 * both resolve.
 *
 * The checks run phone → level → name so the returned reason names the field
 * the admin actually has to fix.
 */
export function parseAddUserInput(raw: string): ParseAddUserResult {
  const tokens = tokenize(raw);

  const trace = (
    result: ParseAddUserResult,
    meta: Record<string, unknown>
  ): ParseAddUserResult => {
    if (USER_MGMT_DEBUG) {
      logInfo("add_user_parse_trace", "parseAddUserInput result.", {
        ...describeRaw("raw", raw),
        tokens,
        phoneCandidate: null,
        normalizedPhone: null,
        levelCandidate: null,
        ...meta,
        outcome: result.success ? "SUCCESS" : result.reason,
      });
    }
    return result;
  };

  if (tokens.length < 3) {
    return trace({ success: false, reason: "NOT_ENOUGH_ARGS" }, {});
  }

  // Phone first — see findPhoneToken for why it is the most reliable field.
  const found = findPhoneToken(tokens);
  if (!found) {
    return trace({ success: false, reason: "MISSING_PHONE" }, {});
  }

  const { index: phoneIndex, phone } = found;
  const phoneMeta = { phoneCandidate: tokens[phoneIndex], normalizedPhone: phone };

  // Scanned from the end: the canonical format puts the level last, so a bare
  // 0–3 sitting inside the name cannot steal it.
  let levelIndex = -1;
  let level: PermissionLevel | null = null;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (i === phoneIndex) continue;
    const match = LEVEL_TOKEN.exec(stripBidiControls(tokens[i]));
    if (!match) continue;
    const parsed = Number.parseInt(match[1], 10);
    if (!isPermissionLevel(parsed)) continue;
    levelIndex = i;
    level = parsed;
    break;
  }

  if (levelIndex === -1 || level === null) {
    return trace({ success: false, reason: "INVALID_LEVEL" }, phoneMeta);
  }

  const name = tokens
    .filter((_, index) => index !== phoneIndex && index !== levelIndex)
    .join(" ")
    .trim();

  const meta = { ...phoneMeta, levelCandidate: tokens[levelIndex] };

  if (!name) {
    return trace({ success: false, reason: "MISSING_NAME" }, meta);
  }

  return trace({ success: true, data: { name, phone, level } }, meta);
}

export function parseDeleteUserInput(raw: string): ParsedDeleteUserInput | null {
  const tokens = tokenize(raw);
  if (tokens.length < 2) return null;

  const found = findPhoneToken(tokens);
  if (!found) return null;

  const name = tokens
    .filter((_, index) => index !== found.index)
    .join(" ")
    .trim();
  if (!name) return null;

  return { name, phone: found.phone };
}

async function failInvalid(
  adminPhone: string,
  session: AdminSession,
  retryMessage: string
): Promise<UserManagementFlowResult> {
  if ((await recordInvalidAttempt(adminPhone, session)) >= MAX_INVALID_ATTEMPTS) {
    return { type: "text", answer: SESSION_ABANDONED_MESSAGE };
  }
  return { type: "text", answer: retryMessage };
}

/**
 * Ends the add/delete prompt and answers in one step. Every terminal outcome of
 * those flows — success, denial, and "no such user" alike — closes the session,
 * so clearing it is not conditional on the answer.
 */
async function clearSessionAndReply(
  adminPhone: string,
  answer: string
): Promise<UserManagementFlowResult> {
  await clearAdminSession(adminPhone);
  return { type: "text", answer };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function operationalContext(
  userId: string,
  permissionLevel: PermissionLevel,
  messageId: string | null
) {
  return { userId, permissionLevel, requestId: operationalRequestId(messageId) };
}

async function sendUserManagementMenu(
  to: string,
  userLevel: PermissionLevel,
  messageId: string | null,
  finalAttempt: boolean,
  signal?: AbortSignal | null
): Promise<DeliveryResult> {
  await setAdminSession(to, "AWAITING_USER_MANAGEMENT_CHOICE");
  return deliverInteractiveMenu(
    to,
    { menu: "user_admin", level: userLevel },
    { messageId, finalAttempt, signal }
  );
}

function formatUserTable(
  users: Array<{ phone_number: string; display_name: string; permission_level: number }>
): string {
  if (users.length === 0) return EMPTY_USER_TABLE_MESSAGE;
  const rows = users.map(
    (user) =>
      `${user.permission_level} | ${user.display_name || "—"} | ${user.phone_number}`
  );
  return [USER_TABLE_HEADER, ...rows].join("\n");
}

async function handleAddUserInput(
  adminPhone: string,
  query: string,
  commandText: string | undefined,
  requesterLevel: PermissionLevel,
  session: AdminSession,
  userId: string,
  messageId: string | null
): Promise<UserManagementFlowResult> {
  // `query` has been through `redactPii`, which rewrites any Israeli phone
  // number to "[PHONE_REDACTED]" — parsing it can only ever yield MISSING_PHONE.
  // `commandText` is the same message before redaction, supplied for exactly
  // this reason (lib/domain/whatsapp/webhook.ts). It falls back to
  // `query` for callers outside the WhatsApp pipeline, such as the evaluator.
  const parsed = parseAddUserInput(commandText ?? query);

  if (USER_MGMT_DEBUG) {
    logInfo("add_user_branch_trace", "handleAddUserInput branch selected.", {
      adminPhone: redactPhone(adminPhone),
      ...describeRaw("query", query),
      ...describeRaw("commandText", commandText ?? ""),
      usedCommandText: commandText !== undefined,
      outcome: parsed.success ? "SUCCESS" : parsed.reason,
      replyConstant: parsed.success ? null : ADD_PARSE_ERROR_MESSAGES[parsed.reason],
      // Echoed so a log line proves which build produced it.
      addInputExample: ADD_INPUT_EXAMPLE,
    });
  }

  if (!parsed.success) {
    return failInvalid(adminPhone, session, ADD_PARSE_ERROR_MESSAGES[parsed.reason]);
  }

  const { name, phone, level } = parsed.data;

  // Same rule as the manage_user policy (outranksManagedLevel), checked here
  // first so the manager gets the hierarchy reason without a tool call.
  if (!outranksManagedLevel(requesterLevel, level)) {
    return clearSessionAndReply(adminPhone, HIERARCHY_DENIED_MESSAGE);
  }

  const result = await getLiveToolRegistry().invoke(
    "manage_user",
    { action: "add", displayName: name, phone, targetLevel: level },
    operationalContext(userId, requesterLevel, messageId)
  );
  if (!result.ok) return clearSessionAndReply(adminPhone, userActionFailedMessage("add", result));
  if (!isRecord(result.data) || result.data.outcome !== "accepted") {
    return clearSessionAndReply(adminPhone, userExistsMessage(phone));
  }
  return clearSessionAndReply(adminPhone, userAddedMessage(name, phone, level));
}

async function handleDeleteUserInput(
  adminPhone: string,
  query: string,
  commandText: string | undefined,
  requesterLevel: PermissionLevel,
  session: AdminSession,
  userId: string,
  messageId: string | null
): Promise<UserManagementFlowResult> {
  // Same redaction problem as handleAddUserInput — see the note there.
  const parsed = parseDeleteUserInput(commandText ?? query);

  if (USER_MGMT_DEBUG) {
    logInfo("delete_user_branch_trace", "handleDeleteUserInput branch selected.", {
      adminPhone: redactPhone(adminPhone),
      ...describeRaw("query", query),
      ...describeRaw("commandText", commandText ?? ""),
      usedCommandText: commandText !== undefined,
      outcome: parsed ? "SUCCESS" : "PARSE_FAILED",
    });
  }

  if (!parsed) return failInvalid(adminPhone, session, DELETE_FORMAT_RETRY);

  const requesterPhone = normalizePhoneNumber(adminPhone) ?? adminPhone;
  if (parsed.phone === requesterPhone) {
    return clearSessionAndReply(adminPhone, SELF_DELETE_DENIED_MESSAGE);
  }

  // The hierarchy check is inside the DELETE (see deleteAdminManagedUser), so
  // there is no separate read of the target's level to go stale.
  const result = await getLiveToolRegistry().invoke(
    "manage_user",
    { action: "delete", phone: parsed.phone },
    operationalContext(userId, requesterLevel, messageId)
  );
  if (!result.ok) return clearSessionAndReply(adminPhone, userActionFailedMessage("delete", result));
  const outcome = isRecord(result.data) ? result.data.outcome : "denied";
  if (outcome === "not_found") return clearSessionAndReply(adminPhone, userNotFoundMessage(parsed.phone));
  if (outcome !== "accepted") return clearSessionAndReply(adminPhone, HIERARCHY_DENIED_MESSAGE);
  return clearSessionAndReply(adminPhone, userDeletedMessage(parsed.phone));
}

async function applyUserManagementChoice(
  adminPhone: string,
  choice: UserManagementMenuChoice,
  requesterLevel: PermissionLevel,
  userId: string,
  messageId: string | null
): Promise<UserManagementFlowResult> {
  switch (choice) {
    case "cancel":
      return clearSessionAndReply(adminPhone, USER_MANAGEMENT_CANCELLED_MESSAGE);

    case "add":
      await setAdminSession(adminPhone, "AWAITING_ADD_USER_DETAILS");
      return { type: "prompt_sent", promptText: ADD_USER_PROMPT };

    case "delete":
      await setAdminSession(adminPhone, "AWAITING_DELETE_USER_DETAILS");
      return { type: "prompt_sent", promptText: DELETE_USER_PROMPT };

    case "list": {
      // The full directory spans every tier, so only L0 may see it — the menu
      // omits the button below L0, and this re-checks for a typed "3".
      if (!isAdminRole(requesterLevel)) {
        return { type: "text", answer: LIST_USERS_DENIED_MESSAGE };
      }
      await clearAdminSession(adminPhone);
      const listed = await getLiveToolRegistry().invoke(
        "manage_user",
        { action: "list" },
        operationalContext(userId, requesterLevel, messageId)
      );
      const directory =
        listed.ok && isRecord(listed.data) && Array.isArray(listed.data.directory) ? listed.data.directory : null;
      if (!directory) {
        return {
          type: "text",
          answer: listed.ok ? LIST_USERS_DENIED_MESSAGE : "לא הצלחתי לטעון את טבלת המשתמשים. נסה שוב בעוד מספר דקות.",
        };
      }
      const users = directory.flatMap((row) => {
        if (!isRecord(row) || typeof row.phone !== "string" || typeof row.permissionLevel !== "number") return [];
        return [
          {
            phone_number: row.phone,
            display_name: typeof row.displayName === "string" ? row.displayName : "",
            permission_level: row.permissionLevel,
          },
        ];
      });
      return { type: "text", answer: formatUserTable(users) };
    }
  }
}

export async function resolveUserManagementFlow(input: {
  adminPhone: string;
  /** PII-redacted text. Safe to log; used for menu/heuristic matching. */
  query: string;
  /**
   * The same message *before* redaction, for the deterministic add/delete
   * parsers only — a redacted phone number carries no digits, so parsing
   * `query` can never succeed. Never logged (outside USER_MGMT_DEBUG),
   * persisted, traced, or sent to an LLM. Optional so non-WhatsApp callers
   * keep working.
   */
  commandText?: string;
  buttonId?: string;
  requesterPermissionLevel: PermissionLevel;
  requesterUserId: string;
  signal?: AbortSignal | null;
  messageId?: string | null;
  finalAttempt?: boolean;
}): Promise<UserManagementFlowResult> {
  if (!isElevatedRole(input.requesterPermissionLevel)) {
    logError(
      "user_management_permission_violation",
      new Error("non-elevated role reached user management flow"),
      {
        adminPhone: redactPhone(input.adminPhone),
        requesterPermissionLevel: input.requesterPermissionLevel,
      }
    );
    return { type: "text", answer: "" };
  }

  const session = await getAdminSession(input.adminPhone);
  const menuChoice = parseUserManagementMenuChoice(input.query, input.buttonId);

  if (input.buttonId && isUserManagementButtonId(input.buttonId) && menuChoice) {
    logInfo("user_management_choice_resolved", "User-management button selected.", {
      adminPhone: redactPhone(input.adminPhone),
      choice: menuChoice,
    });
    return applyUserManagementChoice(
      input.adminPhone,
      menuChoice,
      input.requesterPermissionLevel,
      input.requesterUserId,
      input.messageId ?? null
    );
  }

  if (input.buttonId && isUserManagementButtonId(input.buttonId)) {
    return { type: "text", answer: UNKNOWN_BUTTON_MESSAGE };
  }

  if (session && isUserManagementSessionMode(session.mode) && menuChoice === "cancel") {
    await clearAdminSession(input.adminPhone);
    return { type: "text", answer: USER_MANAGEMENT_CANCELLED_MESSAGE };
  }

  if (session?.mode === "AWAITING_USER_MANAGEMENT_CHOICE") {
    if (menuChoice && menuChoice !== "cancel") {
      logInfo("user_management_choice_resolved", "User-management text selected.", {
        adminPhone: redactPhone(input.adminPhone),
        choice: menuChoice,
      });
      return applyUserManagementChoice(
        input.adminPhone,
        menuChoice,
        input.requesterPermissionLevel,
        input.requesterUserId,
        input.messageId ?? null
      );
    }
    if (matchesUserManagementHeuristic(input.query)) {
      const delivery = await sendUserManagementMenu(
        input.adminPhone,
        input.requesterPermissionLevel,
        input.messageId ?? null,
        input.finalAttempt ?? false,
        input.signal
      );
      return { type: "interactive_sent", delivery };
    }
    return failInvalid(input.adminPhone, session, USER_MANAGEMENT_MENU_RETRY);
  }

  if (session?.mode === "AWAITING_ADD_USER_DETAILS") {
    return handleAddUserInput(
      input.adminPhone,
      input.query,
      input.commandText,
      input.requesterPermissionLevel,
      session,
      input.requesterUserId,
      input.messageId ?? null
    );
  }

  if (session?.mode === "AWAITING_DELETE_USER_DETAILS") {
    return handleDeleteUserInput(
      input.adminPhone,
      input.query,
      input.commandText,
      input.requesterPermissionLevel,
      session,
      input.requesterUserId,
      input.messageId ?? null
    );
  }

  const delivery = await sendUserManagementMenu(
    input.adminPhone,
    input.requesterPermissionLevel,
    input.messageId ?? null,
    input.finalAttempt ?? false,
    input.signal
  );
  return { type: "interactive_sent", delivery };
}
