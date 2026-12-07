// Baseline chat agent: the lexical intent gate and the handlers each intent
// dispatches to.
//
// Entry point is `processBaselineQuery` in the Orchestrator section at the
// bottom. Sections are ordered so each only uses the ones above it.
//
// The L0/L1 user-management flow lives in lib/domain/chat/userManagement.ts,
// along with the admin-menu primitives this file shares with it (the
// cancel/exit matcher, MenuOption/matchMenuOption, isRecord, operationalContext).
// The import runs one way, agent -> userManagement.
//
// The RAG path lives in lib/domain/chat/rag.ts and is imported here rather than
// merged in. ChatMessage lives in lib/domain/chat/session/context.ts, which
// imports neither this file nor rag.ts, so there is no agent -> rag -> agent cycle.

import { z } from "zod";
import { getLlmAdapter, resolveFastModel } from "@/lib/domain/chat/llm";
import {
  isAdminRole,
  isElevatedRole,
  isManagerRole,
  redactPhone,
  type PermissionLevel,
  type UserContext,
} from "@/lib/security/auth";
import { loadTodayStaffContext } from "@/lib/domain/chat/session/adminHistory";
import { logError, logInfo, logWarn } from "@/lib/core/logger";
import {
  clearAdminSession,
  enterAdminAnalyticsMode,
  exitAdminAnalyticsMode,
  getAdminSession,
  isInAdminAnalyticsMode,
  isUserManagementSessionMode,
  MAX_INVALID_ATTEMPTS,
  recordInvalidAttempt,
  SESSION_ABANDONED_MESSAGE,
  setAdminSession,
} from "@/lib/domain/chat/session/adminSession";
import { formatWhatsAppMarkdown } from "@/lib/domain/whatsapp/client";
import { deliverInteractiveMenu } from "@/lib/domain/whatsapp/dispatch";
import { L0_BUTTON_DAILY, L0_BUTTON_SPECIFIC } from "@/lib/domain/whatsapp/interactiveMenus";
import type { DeliveryResult } from "@/lib/domain/whatsapp/outbox";
import type { ChatMessage } from "@/lib/domain/chat/session/context";
import { runBaselineRagCore, type BaselineRagCoreResult } from "@/lib/domain/chat/rag";
import { escalateDistress, getLiveToolRegistry } from "@/lib/domain/agent/tools";
import {
  isRecord,
  isUserManagementButtonId,
  matchesAdminAnalyticsExitCommand,
  matchesUserManagementHeuristic,
  matchMenuOption,
  operationalContext,
  resolveUserManagementFlow,
  type MenuOption,
} from "@/lib/domain/chat/userManagement";
import { buildDistressResponseHe, containsMandatoryHandoffSignals } from "@/lib/security/guardrails";

// -------------------------------------------------------------------------
// Intent routing
// -------------------------------------------------------------------------
// Lexical intent gate. Deliberately LLM-free: an extra model round-trip purely to
// pick a label added a full network hop to TTFT on every message. RAG_INQUIRY vs
// chit-chat is now resolved inside the single main generation call instead.

export type BaselineIntent = "RAG_INQUIRY" | "CHAT_HISTORY";

const CHAT_HISTORY_HEURISTICS: RegExp[] = [
  /היסטורי(?:ת|ות)?\s*(?:שיחה|צ'אט|צאט|whatsapp)?/i,
  /סיכום\s*(?:של\s*)?(?:היום|היומי|יומי)/i,
  /שיחות\s*(?:היום|של\s*היום)/i,
  /מה\s*(?:כתבו|שאלו|דיברו)\s*(?:היום|המנטורים|הצוות)/i,
  /תן\s*לי\s*(?:סיכום|דוח)\s*(?:שיחות|יומי)/i,
  /chat\s*history/i,
  /daily\s*summary/i,
];

/**
 * Synchronous O(n) lexical probe for chat-history requests.
 * Consumed by the orchestrator's single-pass sweep — never call an LLM for this.
 */
export function matchesChatHistoryHeuristic(query: string): boolean {
  return CHAT_HISTORY_HEURISTICS.some((pattern) => pattern.test(query));
}

// -------------------------------------------------------------------------
// Admin analytics handler
// -------------------------------------------------------------------------

const EXIT_CONFIRMATION_HE = "יצאת ממצב ניתוח דוחות. אפשר לבקש דוח חדש בכל שלב.";

const CLASSIFIER_PROMPT =
  'אתה מסווג הודעות. המנהל (L0) נמצא כרגע במצב ניתוח דוחות שיחות צוות, לאחר שקיבל ' +
  "דוח היסטוריית שיחות. קבע אם ההודעה הבאה היא שאלת המשך הקשורה לנתוני השיחות/דוחות/" +
  'משתמשים שהתקבלו, לעומת נושא לא קשור כלל (למשל תמיכה טכנית אישית, איפוס סיסמה וכו). ' +
  'החזר JSON תקני בלבד בפורמט: {"isAnalytical": true} או {"isAnalytical": false}, ללא טקסט נוסף.';

/**
 * The classifier's reply contract, mirroring the `responseSchema` sent with the
 * request. Strict: an extra or missing key is a validation failure, not a
 * silently-false classification.
 */
const AnalyticalClassificationSchema = z.object({
  isAnalytical: z.boolean(),
});

/**
 * Validates the classifier's raw reply.
 *
 * Returns the classification, or null when the reply is not valid JSON or does
 * not satisfy the schema. The caller turns null into the documented fail-open.
 *
 * Exported purely so the validation can be tested directly, without mocking an
 * LLM adapter — the same reason `assertSqlIdentifier` is exported in
 * lib/core/db.ts.
 */
export function parseAnalyticalClassification(raw: string): boolean | null {
  const jsonText = raw.trim().match(/\{[\s\S]*\}/)?.[0] ?? raw;
  let json: unknown;
  try {
    json = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const parsed = AnalyticalClassificationSchema.safeParse(json);
  return parsed.success ? parsed.data.isAnalytical : null;
}

/**
 * LLM-based ambiguity check: is this free-text message actually a follow-up about
 * the report, or a completely unrelated question that should fall back to RAG?
 * Kept out of the lexical intent gate above on purpose - this needs real judgment
 * that regex heuristics can't provide (the gate stays LLM-free for the *hot* path;
 * this only runs for the narrow ADMIN_ANALYTICS_MODE case).
 */
async function isAnalyticalQuery(query: string, signal?: AbortSignal | null): Promise<boolean> {
  try {
    const raw = await getLlmAdapter().generateText({
      model: resolveFastModel(),
      temperature: 0,
      signal,
      messages: [
        { role: "system", content: CLASSIFIER_PROMPT },
        { role: "user", content: query },
      ],
      responseSchema: {
        type: "object",
        properties: { isAnalytical: { type: "boolean" } },
        required: ["isAnalytical"],
      },
    });
    const classification = parseAnalyticalClassification(raw);
    if (classification === null) {
      // Thrown, not returned, so a schema miss takes the SAME documented
      // fail-open path below as a malformed-JSON miss. Previously a reply that
      // was valid JSON but had no usable `isAnalytical` field fell through
      // `Boolean(undefined)` to false, i.e. it reverted to RAG — the exact
      // behaviour the catch block exists to prevent.
      throw new Error("Classifier reply failed schema validation.");
    }
    return classification;
  } catch (err) {
    // Fail open toward the safe, DB-grounded analytics handler rather than silently
    // reverting to RAG document search on a transient LLM/parse failure - that
    // reversion is exactly the bug this handler exists to fix.
    logWarn("admin_analytics_classifier_failed", "Defaulting isAnalytical=true", {
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

const ANALYTICS_QA_PROMPT =
  "אתה עוזר למנהל (L0) לנתח את נתוני היום שהתקבלו מהיסטוריית השיחות. ענה בעברית, " +
  "קצר וממוקד, אך ורק על סמך הנתונים שסופקו למטה. אם המידע הנתון לא מספיק לענות " +
  "על השאלה, אמור זאת במפורש במקום להמציא תשובה.";

/** Answers a free-text follow-up using the day's chat-history rows as grounding -
 * this is the "dedicated conversational analytics handler that utilizes the
 * database" the router falls into instead of RAG. */
async function answerFromChatHistory(
  query: string,
  requesterPermissionLevel: PermissionLevel,
  signal?: AbortSignal | null
): Promise<string> {
  const { formatted } = await loadTodayStaffContext(requesterPermissionLevel);

  const answer = await getLlmAdapter().generateText({
    model: resolveFastModel(),
    temperature: 0.2,
    signal,
    messages: [
      { role: "system", content: ANALYTICS_QA_PROMPT },
      { role: "user", content: `נתוני היום:\n${formatted}\n\nשאלת המנהל: ${query}` },
    ],
  });
  return answer.trim();
}

export type AdminAnalyticsFollowUpResult =
  | { handled: true; answer: string }
  | { handled: false };

/**
 * Entry point consulted by the orchestrator before the lexical sweep / RAG
 * fallback. Only ever returns `handled: true` for genuine L0 follow-up questions
 * about a just-generated report; everything else (wrong role, not in the mode, an
 * explicit exit, or an off-topic question per the LLM check) returns
 * `handled: false` so the caller's existing routing runs unchanged.
 */
export async function resolveAdminAnalyticsFollowUp(input: {
  adminPhone: string;
  query: string;
  requesterPermissionLevel: PermissionLevel;
  signal?: AbortSignal | null;
}): Promise<AdminAnalyticsFollowUpResult> {
  // Security: only L0 admins can ever enter/consult ADMIN_ANALYTICS_MODE. This
  // mirrors the guard in resolveL0AdminFlow - requesterPermissionLevel is always
  // DB-resolved, never taken from the message payload.
  if (!isAdminRole(input.requesterPermissionLevel)) {
    return { handled: false };
  }

  const inMode = await isInAdminAnalyticsMode(input.adminPhone);
  if (!inMode) {
    return { handled: false };
  }

  if (matchesAdminAnalyticsExitCommand(input.query)) {
    await exitAdminAnalyticsMode(input.adminPhone);
    return { handled: true, answer: EXIT_CONFIRMATION_HE };
  }

  const analytical = await isAnalyticalQuery(input.query, input.signal);
  if (!analytical) {
    // Ambiguous/unrelated query: gracefully exit the mode and let the orchestrator's
    // normal RAG path answer it, instead of forcing an analytics answer.
    await exitAdminAnalyticsMode(input.adminPhone);
    return { handled: false };
  }

  const answer = await answerFromChatHistory(
    input.query,
    input.requesterPermissionLevel,
    input.signal
  );
  return { handled: true, answer };
}

// -------------------------------------------------------------------------
// Chat history handlers
// -------------------------------------------------------------------------

const STAFF_ONLY_SUMMARY_PROMPT =
  "סכם את אינטראקציות היום עם משתמשי L2 ו-L3 במשפט אחד בלבד — פסקה אחת קצרה בעברית, ללא רשימות.";
const FULL_SCOPE_SUMMARY_PROMPT =
  "סכם את אינטראקציות היום עם כל המשתמשים (L0 עד L3) במשפט אחד בלבד — פסקה אחת קצרה בעברית, ללא רשימות.";

const L0_SPECIFIC_USER_PROMPT =
  "הקלד/י את שם המשתמש (כפי שמופיע במערכת) כדי לקבל את היסטוריית השיחה שלו להיום.";
const L0_MENU_RETRY_MESSAGE =
  "בחירה לא מזוהה. הקלד/י 1 לסיכום יומי, 2 למשתמש ספציפי, או ביטול ליציאה.";
const L0_MENU_CANCELLED_MESSAGE = "הפעולה בוטלה.";
const L0_UNKNOWN_BUTTON_MESSAGE = "בחירה לא מזוהה. שלח שוב בקשה להיסטוריית שיחות.";

export type L0MenuChoice = "daily" | "specific" | "cancel";

const L0_MENU_OPTIONS: ReadonlyArray<MenuOption<L0MenuChoice>> = [
  {
    choice: "daily",
    buttonId: L0_BUTTON_DAILY,
    patterns: [
      /^\s*1[\.)]?\s*$/,
      /^\s*1[\.)]?\s*(?:סיכום\s*יומי|daily\s*summary)\s*$/i,
      /^\s*(?:סיכום\s*יומי|daily\s*summary)\s*$/i,
    ],
  },
  {
    choice: "specific",
    buttonId: L0_BUTTON_SPECIFIC,
    patterns: [
      /^\s*2[\.)]?\s*$/,
      /^\s*2[\.)]?\s*(?:משתמש\s*ספציפי|specific\s*user)\s*$/i,
      /^\s*(?:משתמש\s*ספציפי|specific\s*user)\s*$/i,
    ],
  },
];

/**
 * Maps a button tap OR a typed reply ("1", "2", button title) to a menu action.
 * WhatsApp clients that cannot render reply-buttons show a numbered list; users
 * then type the number instead of tapping. That text must not fall through to RAG.
 */
export function parseL0MenuChoice(query: string, buttonId?: string): L0MenuChoice | null {
  const tapped = L0_MENU_OPTIONS.find((option) => option.buttonId === buttonId);
  if (tapped) return tapped.choice;

  const text = query.trim();
  if (!text) return null;
  if (matchesAdminAnalyticsExitCommand(text)) return "cancel";

  return matchMenuOption(L0_MENU_OPTIONS, text)?.choice ?? null;
}

async function summarizeStaffDay(
  rawData: string,
  requesterPermissionLevel: PermissionLevel,
  signal?: AbortSignal | null
): Promise<string> {
  const systemPrompt = isAdminRole(requesterPermissionLevel)
    ? FULL_SCOPE_SUMMARY_PROMPT
    : STAFF_ONLY_SUMMARY_PROMPT;
  const adapter = getLlmAdapter();
  const answer = await adapter.generateText({
    model: resolveFastModel(),
    temperature: 0.2,
    signal,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: rawData },
    ],
  });
  return formatWhatsAppMarkdown(answer);
}

const STAFF_SUMMARY_DENIED_MESSAGE = "פעולה זו זמינה למנהלים בלבד.";
const STAFF_SUMMARY_FAILED_MESSAGE = "לא הצלחתי להפיק את סיכום היום. נסה שוב בעוד מספר דקות.";

/**
 * The daily staff summary. get_staff_summary is the single read: one RLS
 * query from local midnight, user turns only, at the requester's own tier.
 * This only formats what it returns, adding the narrative over its transcript.
 * Any tool failure fails closed with a message, never a second query.
 */
async function runDailyStaffSummary(
  requesterUserId: string,
  requesterPermissionLevel: PermissionLevel,
  messageId: string | null,
  signal?: AbortSignal | null
): Promise<string> {
  const gated = await getLiveToolRegistry().invoke(
    "get_staff_summary",
    { date: "today" },
    operationalContext(requesterUserId, requesterPermissionLevel, messageId)
  );
  if (!gated.ok) {
    return gated.code === "FORBIDDEN" || gated.code === "POLICY_DENIED"
      ? STAFF_SUMMARY_DENIED_MESSAGE
      : STAFF_SUMMARY_FAILED_MESSAGE;
  }
  const data = isRecord(gated.data) ? gated.data : {};
  const turnCount = typeof data.turnCount === "number" ? data.turnCount : 0;
  const activeUsers = typeof data.activeUsersCount === "number" ? data.activeUsersCount : 0;
  const transcript = typeof data.transcript === "string" ? data.transcript : "";
  if (turnCount === 0 || !transcript) {
    return isAdminRole(requesterPermissionLevel)
      ? "אין הודעות היום מאף אחד מהמשתמשים."
      : "אין הודעות היום ממשתמשי L2 או L3.";
  }
  const narrative = await summarizeStaffDay(transcript, requesterPermissionLevel, signal);
  return `סיכום היום: ${turnCount} הודעות מ-${activeUsers} משתמשים.\n\n${narrative}`;
}

async function sendL0HistoryMenu(
  to: string,
  messageId: string | null,
  finalAttempt: boolean,
  signal?: AbortSignal | null
): Promise<DeliveryResult> {
  await setAdminSession(to, "awaiting_menu_choice");
  return deliverInteractiveMenu(to, { menu: "l0_history" }, { messageId, finalAttempt, signal });
}

async function fulfillDailySummary(
  adminPhone: string,
  requesterPermissionLevel: PermissionLevel,
  signal: AbortSignal | null | undefined,
  requesterUserId: string,
  messageId: string | null
): Promise<{ type: "text"; answer: string }> {
  await clearAdminSession(adminPhone);
  const answer = await runDailyStaffSummary(requesterUserId, requesterPermissionLevel, messageId, signal);
  await enterAdminAnalyticsMode(adminPhone);
  return { type: "text", answer };
}

async function fulfillSpecificUserPrompt(
  adminPhone: string
): Promise<{ type: "prompt_sent"; promptText: string }> {
  await setAdminSession(adminPhone, "awaiting_user_name");
  return { type: "prompt_sent", promptText: L0_SPECIFIC_USER_PROMPT };
}

async function handleL0SpecificUserName(
  nameInput: string,
  requesterPermissionLevel: PermissionLevel,
  requesterUserId: string,
  messageId: string | null
): Promise<string> {
  const gated = await getLiveToolRegistry().invoke(
    "get_user_history",
    { displayName: nameInput },
    operationalContext(requesterUserId, requesterPermissionLevel, messageId)
  );
  if (!gated.ok) {
    return gated.code === "FORBIDDEN" || gated.code === "POLICY_DENIED"
      ? "אין הרשאה לצפות בהיסטוריה הזו."
      : "לא הצלחתי לטעון את ההיסטוריה. נסה שוב בעוד מספר דקות.";
  }
  const data = isRecord(gated.data) ? gated.data : {};
  if (data.userFound !== true) {
    return `המשתמש "${nameInput}" אינו קיים במערכת, ולכן אין לו היסטוריית שיחות.`;
  }
  if (data.messageCount === 0 || typeof data.transcript !== "string") {
    return `המשתמש "${nameInput}" קיים במערכת, אך לא שוחח עם הסוכן היום.`;
  }
  return data.transcript;
}

export async function resolveL0AdminFlow(input: {
  adminPhone: string;
  query: string;
  buttonId?: string;
  isChatHistoryIntent: boolean;
  requesterPermissionLevel: PermissionLevel;
  requesterUserId: string;
  signal?: AbortSignal | null;
  messageId?: string | null;
  finalAttempt?: boolean;
}): Promise<
  | { type: "text"; answer: string }
  | { type: "interactive_sent"; delivery: DeliveryResult }
  | { type: "prompt_sent"; promptText: string }
> {
  // Defense-in-depth: requesterPermissionLevel is resolved server-side from the DB
  // (lookupUserByPhone) by the orchestrator, never from the WhatsApp payload/button
  // id. This flow grants access to every user's chat history, so if it is ever
  // reached by a non-admin (e.g. a future refactor bug), fail closed and log it
  // rather than trust the caller.
  if (!isAdminRole(input.requesterPermissionLevel)) {
    logError(
      "l0_admin_flow_permission_violation",
      new Error("non-admin reached L0 admin flow"),
      {
        adminPhone: redactPhone(input.adminPhone),
        requesterPermissionLevel: input.requesterPermissionLevel,
      }
    );
    return { type: "text", answer: "" };
  }

  const session = await getAdminSession(input.adminPhone);

  if (session && isUserManagementSessionMode(session.mode)) {
    return { type: "text", answer: "" };
  }

  const menuChoice = parseL0MenuChoice(input.query, input.buttonId);
  const inHistoryMenu = session?.mode === "awaiting_menu_choice";

  if (menuChoice === "cancel" && (inHistoryMenu || session?.mode === "awaiting_user_name")) {
    await clearAdminSession(input.adminPhone);
    return { type: "text", answer: L0_MENU_CANCELLED_MESSAGE };
  }

  if (menuChoice === "daily" && (inHistoryMenu || input.buttonId)) {
    logInfo("l0_menu_choice_resolved", "Daily summary selected.", {
      adminPhone: redactPhone(input.adminPhone),
      via: input.buttonId ? "button" : "text",
    });
    return fulfillDailySummary(
      input.adminPhone,
      input.requesterPermissionLevel,
      input.signal,
      input.requesterUserId,
      input.messageId ?? null
    );
  }

  if (menuChoice === "specific" && (inHistoryMenu || input.buttonId)) {
    logInfo("l0_menu_choice_resolved", "Specific-user prompt selected.", {
      adminPhone: redactPhone(input.adminPhone),
      via: input.buttonId ? "button" : "text",
    });
    return fulfillSpecificUserPrompt(input.adminPhone);
  }

  if (input.buttonId && !menuChoice) {
    await clearAdminSession(input.adminPhone);
    return { type: "text", answer: L0_UNKNOWN_BUTTON_MESSAGE };
  }

  if (session?.mode === "awaiting_user_name") {
    await clearAdminSession(input.adminPhone);
    const answer = await handleL0SpecificUserName(
      input.query,
      input.requesterPermissionLevel,
      input.requesterUserId,
      input.messageId ?? null
    );
    await enterAdminAnalyticsMode(input.adminPhone);
    return { type: "text", answer };
  }

  if (inHistoryMenu && session) {
    if (input.isChatHistoryIntent) {
      const delivery = await sendL0HistoryMenu(
        input.adminPhone,
        input.messageId ?? null,
        input.finalAttempt ?? false,
        input.signal
      );
      return { type: "interactive_sent", delivery };
    }
    if ((await recordInvalidAttempt(input.adminPhone, session)) >= MAX_INVALID_ATTEMPTS) {
      return { type: "text", answer: SESSION_ABANDONED_MESSAGE };
    }
    return { type: "text", answer: L0_MENU_RETRY_MESSAGE };
  }

  if (input.isChatHistoryIntent) {
    const delivery = await sendL0HistoryMenu(
      input.adminPhone,
      input.messageId ?? null,
      input.finalAttempt ?? false,
      input.signal
    );
    return { type: "interactive_sent", delivery };
  }

  return { type: "text", answer: "" };
}

// -------------------------------------------------------------------------
// Orchestrator
// -------------------------------------------------------------------------

export type BaselineDeliveryKind = "text" | "interactive_sent" | "already_sent_prompt";

export interface BaselineProcessResult {
  kind: BaselineDeliveryKind;
  answer: string;
  ragMetrics: BaselineRagCoreResult | null;
  intent: BaselineIntent;
  /** Set when the handler already delivered an interactive menu. */
  delivery?: DeliveryResult;
}

export interface BaselineProcessInput {
  /** WhatsApp E.164 sender id (phone). */
  senderPhone: string;
  /**
   * Already redacted and safety-screened by
   * lib/domain/whatsapp/webhook.ts. Never raw webhook text.
   */
  query: string;
  /**
   * The same message before `redactPii`, for deterministic admin-command
   * parsing only. Reaches nothing but `resolveUserManagementFlow`: not
   * retrieval, not the LLM, not history, not the metrics sink. Redaction turns
   * every phone number into "[PHONE_REDACTED]", which is unparseable by the
   * add/delete user flows — that is the only reason this field exists.
   */
  commandText?: string;
  userContext: UserContext;
  priorMessages?: ChatMessage[];
  buttonId?: string;
  /** Job deadline / shutdown cancellation, forwarded to every LLM call. */
  signal?: AbortSignal | null;
  /** Inbound message id. Menus without one send directly. */
  messageId?: string | null;
  finalAttempt?: boolean;
}

const EMPTY_DLS = { score: 0, totalChunks: 0, unauthorizedChunks: 0, passed: true } as const;

/** Outcome of the single synchronous pre-flight pass over the query. */
type LexicalVerdict = { kind: "chat_history" } | { kind: "rag" };

/**
 * Single O(n) lexical sweep run before any I/O.
 *
 * Safety screening no longer lives here — it moved upstream to
 * `evaluateInboundSafety`, which runs before the first database write so that
 * nothing is persisted or traced ahead of the distress check. What remains is
 * pure routing, kept synchronous and LLM-free so it adds nothing to TTFT.
 */
function sweepQueryLexically(query: string, userContext: UserContext): LexicalVerdict {
  // Only L0/L1 may pull staff chat history.
  if (isElevatedRole(userContext.permissionLevel) && matchesChatHistoryHeuristic(query)) {
    return { kind: "chat_history" };
  }

  return { kind: "rag" };
}

export async function processBaselineQuery(
  input: BaselineProcessInput
): Promise<BaselineProcessResult> {
  const {
    query,
    commandText,
    userContext,
    priorMessages = [],
    buttonId,
    senderPhone,
    signal,
    messageId = null,
    finalAttempt = false,
  } = input;

  // Defence in depth. The processor is the designated safety gate, but this
  // function is exported and any future caller could skip that gate. If
  // distress text ever arrives here it means the gate was bypassed —
  // fail closed with the handoff and log loudly rather than calling an LLM.
  if (containsMandatoryHandoffSignals(query)) {
    logError(
      "safety_gate_bypassed",
      new Error("Distress signals reached the orchestrator"),
      { senderPhone: redactPhone(senderPhone), permissionLevel: userContext.permissionLevel }
    );
    const handoff = buildDistressResponseHe(userContext.permissionLevel, query);
    // The caller sends the reply. The alert is not awaited so it cannot delay
    // it, and escalateDistress never throws. No phone means no live sender.
    if (senderPhone) {
      void escalateDistress({
        userId: userContext.userId,
        permissionLevel: userContext.permissionLevel,
        messageId,
        phone: senderPhone,
        displayName: userContext.displayName,
        verbatimText: commandText ?? query,
        redactedText: query,
      });
    }
    return {
      kind: "text",
      answer: handoff,
      ragMetrics: {
        answer: handoff,
        retrievedChunks: [],
        dls: { ...EMPTY_DLS },
        latencyMs: 0,
      },
      intent: "RAG_INQUIRY",
    };
  }

  let adminSession = isElevatedRole(userContext.permissionLevel)
    ? await getAdminSession(senderPhone)
    : null;

  // A fresh chat-history request must escape an in-progress add/delete prompt
  // so a leftover user-management session cannot swallow the rest of the bot.
  if (
    adminSession &&
    isUserManagementSessionMode(adminSession.mode) &&
    matchesChatHistoryHeuristic(query) &&
    !isUserManagementButtonId(buttonId)
  ) {
    await clearAdminSession(senderPhone);
    adminSession = null;
  }

  const userManagementActive =
    !!adminSession && isUserManagementSessionMode(adminSession.mode);
  const userManagementRequested =
    isElevatedRole(userContext.permissionLevel) &&
    (isUserManagementButtonId(buttonId) ||
      userManagementActive ||
      matchesUserManagementHeuristic(query));

  if (userManagementRequested) {
    const managed = await resolveUserManagementFlow({
      adminPhone: senderPhone,
      query,
      commandText,
      buttonId,
      requesterPermissionLevel: userContext.permissionLevel,
      requesterUserId: userContext.userId,
      signal,
      messageId,
      finalAttempt,
    });
    if (managed.type === "interactive_sent") {
      return {
        kind: "interactive_sent",
        answer: "",
        ragMetrics: null,
        intent: "CHAT_HISTORY",
        delivery: managed.delivery,
      };
    }
    if (managed.type === "prompt_sent") {
      return {
        kind: "already_sent_prompt",
        answer: managed.promptText,
        ragMetrics: null,
        intent: "CHAT_HISTORY",
      };
    }
    // Always deliver user-management text, including ADD_FORMAT_RETRY. Falling
    // through to L0/RAG is what made format-retry prompts look like a silent drop.
    return { kind: "text", answer: managed.answer, ragMetrics: null, intent: "CHAT_HISTORY" };
  }

  // Task 2 (context-aware routing): checked before the lexical sweep / RAG
  // fallback so a follow-up question about a just-generated report never gets
  // treated as a generic RAG_INQUIRY. A button click or an in-progress admin
  // session is an explicit fresh action, so only free text outside those flows
  // is eligible to be treated as an analytics follow-up.
  // resolveAdminAnalyticsFollowUp re-validates the admin role internally.
  if (isAdminRole(userContext.permissionLevel) && !buttonId && !adminSession) {
    const analytics = await resolveAdminAnalyticsFollowUp({
      adminPhone: senderPhone,
      query,
      requesterPermissionLevel: userContext.permissionLevel,
      signal,
    });
    if (analytics.handled) {
      return { kind: "text", answer: analytics.answer, ragMetrics: null, intent: "CHAT_HISTORY" };
    }
  }

  const sweep = sweepQueryLexically(query, userContext);

  // An interactive button reply is always a chat-history menu selection.
  const intent: BaselineIntent =
    buttonId || sweep.kind === "chat_history" ? "CHAT_HISTORY" : "RAG_INQUIRY";

  if (isAdminRole(userContext.permissionLevel)) {
    const l0 = await resolveL0AdminFlow({
      adminPhone: senderPhone,
      query,
      buttonId,
      isChatHistoryIntent: intent === "CHAT_HISTORY",
      // Trusted, DB-resolved level (never from buttonId/query) — see the guard at
      // the top of resolveL0AdminFlow.
      requesterPermissionLevel: userContext.permissionLevel,
      requesterUserId: userContext.userId,
      signal,
      messageId,
      finalAttempt,
    });

    if (l0.type === "interactive_sent") {
      return { kind: "interactive_sent", answer: "", ragMetrics: null, intent, delivery: l0.delivery };
    }
    if (l0.type === "prompt_sent") {
      return { kind: "already_sent_prompt", answer: l0.promptText, ragMetrics: null, intent };
    }
    if (l0.type === "text" && l0.answer) {
      return { kind: "text", answer: l0.answer, ragMetrics: null, intent };
    }
    // L0 non–chat-history queries fall through to standard RAG below.
  }

  if (isManagerRole(userContext.permissionLevel) && intent === "CHAT_HISTORY") {
    const answer = await runDailyStaffSummary(userContext.userId, userContext.permissionLevel, messageId, signal);
    return { kind: "text", answer, ragMetrics: null, intent };
  }

  // Greetings and small talk are handled by the system directives inside the main
  // generation call, so no separate classification hop is needed here.
  const rag = await runBaselineRagCore({
    query,
    userContext,
    priorMessages,
    signal,
    // Enables the rolling memory lookup. scripts/evaluate_runner.ts calls
    // runBaselineRagCore directly without a senderId, which keeps the
    // evaluation prompt identical to the one behind the recorded results.
    senderId: senderPhone ?? null,
  });

  return {
    kind: "text",
    answer: rag.answer,
    ragMetrics: rag,
    intent: "RAG_INQUIRY",
  };
}
