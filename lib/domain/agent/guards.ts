// Shared predicates for the agent layer. A permission value is accepted only
// when it is exactly 0, 1, 2, or 3. `-1` and `null` both pass a raw `<=`.

import type { AccessLevel } from "@/lib/core/db/accessLevel";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAccessLevel(value: unknown): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

/** Sync stores must stay sync. Awaiting every return yields before `execute`. */
export function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === "object" && value !== null && typeof (value as Promise<T>).then === "function";
}
