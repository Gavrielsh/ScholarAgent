// Shared predicates for the agent layer. A permission value is accepted only
// when it is exactly 0, 1, 2, or 3. `-1` and `null` both pass a raw `<=`.

import type { AccessLevel } from "@/lib/core/db/accessLevel";

/** Opaque `users.id` cap. Shared by the tool context, approvers, and responders. */
export const USER_ID_MAX = 128;

/** Policy ids are closed, dotted snake_case. A phone or free text cannot match. */
export const POLICY_ID_PATTERN = /^[a-z0-9_.]+$/;

export interface Actor {
  userId: string;
  permissionLevel: AccessLevel;
}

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

/**
 * Reads an approver or responder context. The id must be a non-blank opaque
 * string within USER_ID_MAX, and the tier must be exactly 0..3.
 */
export function readActor(ctx: unknown): Actor | null {
  if (!isRecord(ctx) || typeof ctx.userId !== "string" || !isAccessLevel(ctx.permissionLevel)) return null;
  if (ctx.userId.length === 0 || ctx.userId.length > USER_ID_MAX || !/\S/.test(ctx.userId)) return null;
  return { userId: ctx.userId, permissionLevel: ctx.permissionLevel };
}
