import {
  deleteSessionValue,
  expireSessionValue,
  getSessionValue,
  setSessionValue,
} from "@/lib/core/redis";

// Two independent Redis-backed admin states live in this module, each under its
// own key prefix and TTL: the L0/L1 menu and prompt session below, and the
// ADMIN_ANALYTICS_MODE flag at the end of the file.

/**
 * Every persisted session mode, in one list: the exported union and the
 * runtime guard below are both derived from it, so a new mode cannot be added
 * to the type while `getAdminSession` silently keeps rejecting it as unknown.
 */
const ADMIN_SESSION_MODES = [
  "awaiting_menu_choice",
  "awaiting_user_name",
  "AWAITING_USER_MANAGEMENT_CHOICE",
  "AWAITING_ADD_USER_DETAILS",
  "AWAITING_DELETE_USER_DETAILS",
] as const;

export type AdminSessionMode = (typeof ADMIN_SESSION_MODES)[number];

export interface AdminSession {
  mode: AdminSessionMode;
  updatedAt: number;
  invalidAttempts: number;
}

export const MAX_INVALID_ATTEMPTS = 3;
export const SESSION_ABANDONED_MESSAGE =
  "יצאת מהתפריט עקב כמה בחירות שלא זוהו. אפשר לשלוח שאלה רגילה או לפתוח את התפריט מחדש.";

/**
 * L0/L1 menu and prompt state (chat-history + user management).
 *
 * Backed by Redis (same rationale as the analytics flag below): the
 * BullMQ worker runs with concurrency > 1 and no per-sender lock, so a process-
 * local Map desyncs when two messages from the same admin overlap or land on
 * different instances.
 *
 * Key prefix is historical (`l0session`) so in-flight sessions survive the
 * L0-only → L0/L1 rename.
 */
const KEY_PREFIX = "admin:l0session:";
const TTL_SECONDS = 60 * 60;
// User-management modes preempt other intents, so they expire fast.
const USER_MANAGEMENT_TTL_SECONDS = 10 * 60;

function sessionKey(adminPhone: string): string {
  return `${KEY_PREFIX}${adminPhone}`;
}

function isAdminSessionMode(value: unknown): value is AdminSessionMode {
  return ADMIN_SESSION_MODES.some((mode) => mode === value);
}

export function isUserManagementSessionMode(mode: AdminSessionMode): boolean {
  return (
    mode === "AWAITING_USER_MANAGEMENT_CHOICE" ||
    mode === "AWAITING_ADD_USER_DETAILS" ||
    mode === "AWAITING_DELETE_USER_DETAILS"
  );
}

function ttlForMode(mode: AdminSessionMode): number {
  return isUserManagementSessionMode(mode) ? USER_MANAGEMENT_TTL_SECONDS : TTL_SECONDS;
}

export async function getAdminSession(adminPhone: string): Promise<AdminSession | null> {
  const raw = await getSessionValue(sessionKey(adminPhone));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      mode?: unknown;
      updatedAt?: unknown;
      invalidAttempts?: unknown;
    };
    if (!isAdminSessionMode(parsed.mode)) {
      return null;
    }
    return {
      mode: parsed.mode,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      invalidAttempts:
        typeof parsed.invalidAttempts === "number" && parsed.invalidAttempts > 0
          ? parsed.invalidAttempts
          : 0,
    };
  } catch {
    return null;
  }
}

export async function setAdminSession(
  adminPhone: string,
  mode: AdminSessionMode,
  invalidAttempts = 0
): Promise<void> {
  const session: AdminSession = {
    mode,
    updatedAt: Date.now(),
    invalidAttempts,
  };
  await setSessionValue(sessionKey(adminPhone), JSON.stringify(session), ttlForMode(mode));
}

export async function recordInvalidAttempt(
  adminPhone: string,
  session: AdminSession
): Promise<number> {
  const next = session.invalidAttempts + 1;
  if (next >= MAX_INVALID_ATTEMPTS) {
    await clearAdminSession(adminPhone);
    return next;
  }
  await setAdminSession(adminPhone, session.mode, next);
  return next;
}

export async function clearAdminSession(adminPhone: string): Promise<void> {
  await deleteSessionValue(sessionKey(adminPhone));
}

// -------------------------------------------------------------------------
// ADMIN_ANALYTICS_MODE flag
// -------------------------------------------------------------------------

/**
 * ADMIN_ANALYTICS_MODE session flag for L0 admins who just received a chat-history
 * report and may now ask free-text follow-up questions about it.
 *
 * Backed by Redis (same store as the admin session above) because:
 *  - it must survive across serverless/worker instances and restarts, and
 *  - the BullMQ worker runs with concurrency > 1 and no per-sender lock
 *    (lib/domain/whatsapp/worker.ts), so two rapid messages from the
 *    same admin can be processed concurrently. Every operation below is a single
 *    atomic Redis command (SET/GET/EXPIRE/DEL) - there is no read-modify-write of
 *    the stored value itself, so concurrent calls can never corrupt the flag.
 */

const ANALYTICS_KEY_PREFIX = "admin:analytics:";
/** Inactivity window: state expires 5 minutes after the last analytics turn. */
const ANALYTICS_TTL_SECONDS = 5 * 60;

function analyticsSessionKey(adminPhone: string): string {
  return `${ANALYTICS_KEY_PREFIX}${adminPhone}`;
}

/** Atomically enters ADMIN_ANALYTICS_MODE via a single SET...EX. */
export async function enterAdminAnalyticsMode(adminPhone: string): Promise<void> {
  await setSessionValue(analyticsSessionKey(adminPhone), "1", ANALYTICS_TTL_SECONDS);
}

/**
 * Checks whether the admin is currently in ADMIN_ANALYTICS_MODE and, if so, slides
 * the inactivity window forward. The GET and EXPIRE are two separate commands, but
 * since the value itself is immutable ("1"), the only possible race is the TTL
 * being refreshed a moment earlier/later than another concurrent call would - never
 * a torn or corrupted read.
 */
export async function isInAdminAnalyticsMode(adminPhone: string): Promise<boolean> {
  const key = analyticsSessionKey(adminPhone);
  const value = await getSessionValue(key);
  if (value === null) return false;

  await expireSessionValue(key, ANALYTICS_TTL_SECONDS);
  return true;
}

/** Explicit exit (cancel/exit command, or an off-topic query per the LLM classifier). */
export async function exitAdminAnalyticsMode(adminPhone: string): Promise<void> {
  await deleteSessionValue(analyticsSessionKey(adminPhone));
}
