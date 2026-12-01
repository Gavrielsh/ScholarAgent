// Pure migration checksum and advisory-lock helpers.
//
// Hashing normalizes newlines only. The runner still executes the original
// file bytes. The advisory-lock key is a fixed pair so it cannot collide with
// hashtext('whatsapp_inbox_flood') or hashtextextended('upload_jobs:' || id).

import { createHash } from "node:crypto";

/** Two-int session lock held for an entire `npm run migrate`. */
export const MIGRATION_ADVISORY_LOCK_A = 1_095_973_203;
export const MIGRATION_ADVISORY_LOCK_B = 1_296_648_807;

const VERSION_PATTERN = /^[A-Za-z0-9_]+$/;
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;

export type MigrationAction = "apply" | "skip" | "backfill" | "mismatch";

/** `\r\n` and a lone `\r` become `\n`. Nothing else is rewritten. */
export function normalizeMigrationNewlines(sql: string): string {
  return sql.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** SHA-256 hex of the newline-normalized file. The original text is not hashed. */
export function migrationChecksum(sql: string): string {
  return createHash("sha256").update(normalizeMigrationNewlines(sql), "utf8").digest("hex");
}

export function versionFromFilename(filename: string): string {
  if (!filename.endsWith(".sql")) {
    throw new Error(`Migration filename ${JSON.stringify(filename)} does not end in .sql.`);
  }
  const version = filename.slice(0, -".sql".length);
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(
      `Migration filename ${JSON.stringify(filename)} is not a safe version. ` +
        "Use only letters, digits, and underscores."
    );
  }
  return version;
}

/**
 * Applied versions whose `.sql` file is not in the directory.
 * Names every missing version. Does not execute anything.
 */
export function missingAppliedVersions(
  appliedVersions: readonly string[],
  filenames: readonly string[]
): string[] {
  const present = new Set(filenames.map(versionFromFilename));
  return [...appliedVersions].filter((version) => !present.has(version)).sort();
}

export function migrationAction(
  stored: string | null | undefined,
  checksum: string
): MigrationAction {
  if (!CHECKSUM_PATTERN.test(checksum)) {
    throw new Error("Refusing to compare a checksum that is not 64 lowercase hex characters.");
  }
  if (stored === undefined) return "apply";
  if (stored === null) return "backfill";
  if (stored === checksum) return "skip";
  return "mismatch";
}

/**
 * Statement appended to the original file in the same simple query.
 * The leading newline and semicolon keep a trailing `-- comment` (with no
 * newline) or a missing semicolon from swallowing the checksum stamp.
 * `version` and `checksum` are validated, then inlined. The file may already
 * use `$1`, so this statement cannot take a parameter.
 */
export function checksumStampSql(version: string, checksum: string): string {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(
      `Migration version ${JSON.stringify(version)} is not safe to stamp. ` +
        "Use only letters, digits, and underscores."
    );
  }
  if (!CHECKSUM_PATTERN.test(checksum)) {
    throw new Error("Refusing to stamp a checksum that is not 64 lowercase hex characters.");
  }
  return `\n;\nUPDATE schema_migrations SET checksum = '${checksum}' WHERE version = '${version}';\n`;
}

/** Bounded session-lock acquisition. `timeoutMs` is a positive integer. */
export function advisoryLockSql(timeoutMs: number): string {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Migration lock timeout must be a positive integer.");
  }
  return [
    "BEGIN",
    `SET LOCAL lock_timeout = '${timeoutMs}ms'`,
    `SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_A}, ${MIGRATION_ADVISORY_LOCK_B})`,
    "COMMIT",
  ].join(";\n") + ";";
}

export function advisoryUnlockSql(): string {
  return `SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_A}, ${MIGRATION_ADVISORY_LOCK_B});`;
}
