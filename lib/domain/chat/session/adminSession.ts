import {
  deleteSessionValue,
  getSessionValue,
  setSessionValue,
} from "@/lib/core/redis";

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
  /** Set while an add or delete is waiting for a different L0. Never a phone. */
  pendingApprovalId?: string;
}

export const MAX_INVALID_ATTEMPTS = 3;
export const SESSION_ABANDONED_MESSAGE =
  "יצאת מהתפריט עקב כמה בחירות שלא זוהו. אפשר לשלוח שאלה רגילה או לפתוח את התפריט מחדש.";

/**
 * L0/L1 menu and prompt state (chat-history + user management).
 *
 * Backed by Redis (same rationale as lib/domain/chat/session/adminAnalyticsSession.ts): the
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
      pendingApprovalId?: unknown;
    };
    if (!isAdminSessionMode(parsed.mode)) {
      return null;
    }
    const pendingApprovalId =
      typeof parsed.pendingApprovalId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.pendingApprovalId)
        ? parsed.pendingApprovalId
        : undefined;
    return {
      mode: parsed.mode,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      invalidAttempts:
        typeof parsed.invalidAttempts === "number" && parsed.invalidAttempts > 0
          ? parsed.invalidAttempts
          : 0,
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
    };
  } catch {
    return null;
  }
}

export async function setAdminSession(
  adminPhone: string,
  mode: AdminSessionMode,
  invalidAttempts = 0,
  pendingApprovalId?: string
): Promise<void> {
  const session: AdminSession = {
    mode,
    updatedAt: Date.now(),
    invalidAttempts,
    ...(pendingApprovalId ? { pendingApprovalId } : {}),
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
