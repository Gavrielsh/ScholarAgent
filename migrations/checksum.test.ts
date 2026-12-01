import {
  advisoryLockSql,
  advisoryUnlockSql,
  checksumStampSql,
  migrationAction,
  migrationChecksum,
  MIGRATION_ADVISORY_LOCK_A,
  MIGRATION_ADVISORY_LOCK_B,
  missingAppliedVersions,
  normalizeMigrationNewlines,
  versionFromFilename,
} from "./checksum";

describe("migration checksums", () => {
  it("normalizes CRLF and a lone CR to LF and nothing else", () => {
    expect(normalizeMigrationNewlines("a\r\nb\rc\n  d  ")).toBe("a\nb\nc\n  d  ");
  });

  it("hashes CRLF and LF files to the same digest", () => {
    const lf = "SELECT 1;\n";
    const crlf = "SELECT 1;\r\n";
    const loneCr = "SELECT 1;\r";
    expect(migrationChecksum(crlf)).toBe(migrationChecksum(lf));
    expect(migrationChecksum(loneCr)).toBe(migrationChecksum(lf));
    expect(migrationChecksum(lf)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes the digest when the SQL changes", () => {
    expect(migrationChecksum("SELECT 1;\n")).not.toBe(migrationChecksum("SELECT 2;\n"));
  });

  it("applies, skips, backfills, or rejects", () => {
    const checksum = migrationChecksum("SELECT 1;\n");
    expect(migrationAction(undefined, checksum)).toBe("apply");
    expect(migrationAction(null, checksum)).toBe("backfill");
    expect(migrationAction(checksum, checksum)).toBe("skip");
    expect(migrationAction("a".repeat(64), checksum)).toBe("mismatch");
  });

  it("names every applied version whose file is gone", () => {
    expect(
      missingAppliedVersions(
        ["003_gone", "001_present", "002_also_gone"],
        ["001_present.sql"]
      )
    ).toEqual(["002_also_gone", "003_gone"]);
    expect(missingAppliedVersions(["001_present"], ["001_present.sql"])).toEqual([]);
  });

  it("rejects a filename that is not a safe version", () => {
    expect(() => versionFromFilename("001_ok.sql")).not.toThrow();
    expect(() => versionFromFilename("001';drop.sql")).toThrow(/not a safe version/);
    expect(() => missingAppliedVersions([], ["001';drop.sql"])).toThrow(/not a safe version/);
  });

  it("prefixes the checksum stamp so a trailing comment cannot swallow it", () => {
    const checksum = migrationChecksum("SELECT 1;\n");
    const stamp = checksumStampSql("001_comment", checksum);
    expect(stamp.startsWith("\n;\nUPDATE schema_migrations SET checksum = ")).toBe(true);
    expect(stamp).toContain(`'${checksum}'`);
    expect(stamp).toContain("WHERE version = '001_comment'");
    const commented = "INSERT INTO schema_migrations (version) VALUES ('001_comment');\n-- trailing";
    expect(commented + stamp).toContain("\n;\nUPDATE schema_migrations");
  });

  it("refuses to interpolate an unsafe version or a non-hex checksum", () => {
    const checksum = migrationChecksum("SELECT 1;\n");
    expect(() => checksumStampSql("001'; DROP TABLE schema_migrations; --", checksum)).toThrow(
      /not safe to stamp/
    );
    expect(() => checksumStampSql("001_ok", "not-a-checksum")).toThrow(/64 lowercase hex/);
    expect(migrationAction("abc", checksum)).toBe("mismatch");
  });
});

describe("migration advisory lock", () => {
  it("builds a bounded session lock and the matching unlock", () => {
    const sql = advisoryLockSql(500);
    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("SET LOCAL lock_timeout = '500ms';");
    expect(sql).toContain(
      `SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_A}, ${MIGRATION_ADVISORY_LOCK_B});`
    );
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(MIGRATION_ADVISORY_LOCK_A).toBe(1095973203);
    expect(MIGRATION_ADVISORY_LOCK_B).toBe(1296648807);
    expect(advisoryUnlockSql()).toBe(
      `SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_A}, ${MIGRATION_ADVISORY_LOCK_B});`
    );
  });

  it("rejects a non-positive lock timeout", () => {
    expect(() => advisoryLockSql(0)).toThrow(/positive integer/);
    expect(() => advisoryLockSql(-5)).toThrow(/positive integer/);
    expect(() => advisoryLockSql(1.5)).toThrow(/positive integer/);
  });
});
