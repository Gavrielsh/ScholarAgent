// Opt-in aggregate for get_staff_summary. The live WhatsApp summary does not
// use this module. Scope comes from the caller's permission level. Rows from
// the provider are filtered again before they are counted.

import type { AccessLevel } from "@/lib/core/db/accessLevel";

export const MAX_REPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

const ORGANIZATION_LEVELS: readonly AccessLevel[] = Object.freeze([0, 1, 2, 3]);
const STAFF_LEVELS: readonly AccessLevel[] = Object.freeze([2, 3]);

export interface ReportTurn {
  userId: unknown;
  permissionLevel: unknown;
  occurredAt: unknown;
  [key: string]: unknown;
}

export interface ReportQuery {
  allowedLevels: readonly AccessLevel[];
  windowStart: number;
  windowEnd: number;
}

export interface ReportDataProvider {
  loadTurns(query: ReportQuery): readonly ReportTurn[] | Promise<readonly ReportTurn[]>;
}

export interface OrganizationalReport {
  scope: "organization" | "staff";
  allowedLevels: AccessLevel[];
  turnCount: number;
  activeUsersCount: number;
  byPermissionLevel: Record<string, number>;
  windowStart: number;
  windowEnd: number;
  generatedAt: number;
}

export type ReportScope =
  | { ok: true; scope: "organization" | "staff"; allowedLevels: AccessLevel[] }
  | { ok: false; code: "FORBIDDEN" };

export function resolveReportScope(level: AccessLevel): ReportScope {
  if (level === 0) return { ok: true, scope: "organization", allowedLevels: [...ORGANIZATION_LEVELS] };
  if (level === 1) return { ok: true, scope: "staff", allowedLevels: [...STAFF_LEVELS] };
  return { ok: false, code: "FORBIDDEN" };
}

export function windowPairIsValid(start: unknown, end: unknown): boolean {
  if (start === undefined && end === undefined) return true;
  if (typeof start !== "number" || typeof end !== "number") return false;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (start >= end) return false;
  return end - start <= MAX_REPORT_WINDOW_MS;
}

export function resolveReportWindow(
  start: number | undefined,
  end: number | undefined,
  now: number
): { windowStart: number; windowEnd: number; generatedAt: number } | null {
  if (!Number.isSafeInteger(now)) return null;
  if (start === undefined && end === undefined) {
    return {
      windowStart: now - DEFAULT_REPORT_WINDOW_MS,
      windowEnd: now,
      generatedAt: now,
    };
  }
  if (!windowPairIsValid(start, end) || typeof start !== "number" || typeof end !== "number") return null;
  return { windowStart: start, windowEnd: end, generatedAt: now };
}

function isAccessLevel(value: unknown): value is AccessLevel {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function isKept(row: ReportTurn, allowed: readonly AccessLevel[], windowStart: number, windowEnd: number): boolean {
  if (typeof row.userId !== "string" || row.userId.length === 0 || !/\S/.test(row.userId)) return false;
  if (!isAccessLevel(row.permissionLevel) || !allowed.includes(row.permissionLevel)) return false;
  if (typeof row.occurredAt !== "number" || !Number.isFinite(row.occurredAt)) return false;
  return row.occurredAt >= windowStart && row.occurredAt < windowEnd;
}

export async function buildOrganizationalReport(args: {
  permissionLevel: AccessLevel;
  windowStart?: number;
  windowEnd?: number;
  provider: ReportDataProvider;
  now: () => number;
}): Promise<{ ok: true; report: OrganizationalReport } | { ok: false; code: "FORBIDDEN" }> {
  const scope = resolveReportScope(args.permissionLevel);
  if (!scope.ok) return scope;

  const window = resolveReportWindow(args.windowStart, args.windowEnd, args.now());
  if (!window) throw new Error("report window");

  const loaded = await args.provider.loadTurns({
    allowedLevels: [...scope.allowedLevels],
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
  });
  if (!Array.isArray(loaded)) throw new Error("report rows");

  const counts = new Map<AccessLevel, number>();
  for (const level of scope.allowedLevels) counts.set(level, 0);
  const users = new Set<string>();
  let turnCount = 0;
  for (const row of loaded) {
    if (!isKept(row, scope.allowedLevels, window.windowStart, window.windowEnd)) continue;
    turnCount += 1;
    users.add(row.userId);
    counts.set(row.permissionLevel, (counts.get(row.permissionLevel) ?? 0) + 1);
  }

  const byPermissionLevel: Record<string, number> = {};
  for (const level of scope.allowedLevels) byPermissionLevel[String(level)] = counts.get(level) ?? 0;

  return {
    ok: true,
    report: {
      scope: scope.scope,
      allowedLevels: [...scope.allowedLevels],
      turnCount,
      activeUsersCount: users.size,
      byPermissionLevel,
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      generatedAt: window.generatedAt,
    },
  };
}

export class MemoryReportDataProvider implements ReportDataProvider {
  private readonly turns: ReportTurn[];

  constructor(turns: readonly ReportTurn[]) {
    this.turns = turns.map((turn) => ({ ...turn }));
  }

  loadTurns(query: ReportQuery): ReportTurn[] {
    return this.turns
      .filter(
        (turn) =>
          isAccessLevel(turn.permissionLevel) &&
          query.allowedLevels.includes(turn.permissionLevel) &&
          typeof turn.occurredAt === "number" &&
          turn.occurredAt >= query.windowStart &&
          turn.occurredAt < query.windowEnd
      )
      .map((turn) => ({ ...turn }));
  }
}
