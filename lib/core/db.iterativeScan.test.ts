import {
  HNSW_ITERATIVE_SCAN,
  HNSW_MAX_SCAN_TUPLES,
  HNSW_SCAN_MEM_MULTIPLIER,
  ITERATIVE_SCAN_SET_SQL,
  ITERATIVE_SCAN_SETTINGS,
  isMissingHnswGuc,
  DENSE_SQL,
} from "@/lib/core/db";

describe("iterative HNSW scan settings", () => {
  it("is transaction-local strict_order with the pgvector 0.8 defaults", () => {
    expect(ITERATIVE_SCAN_SET_SQL).toBe("SELECT set_config($1, $2, true)");
    expect(ITERATIVE_SCAN_SET_SQL).not.toMatch(/\bSET\s+hnsw\b/i);
    expect(ITERATIVE_SCAN_SETTINGS).toEqual([
      { name: "hnsw.iterative_scan", value: HNSW_ITERATIVE_SCAN },
      { name: "hnsw.max_scan_tuples", value: HNSW_MAX_SCAN_TUPLES },
      { name: "hnsw.scan_mem_multiplier", value: HNSW_SCAN_MEM_MULTIPLIER },
    ]);
    expect(HNSW_ITERATIVE_SCAN).toBe("strict_order");
    expect(HNSW_MAX_SCAN_TUPLES).toBe("20000");
    expect(HNSW_SCAN_MEM_MULTIPLIER).toBe("1");
  });

  it("treats a missing GUC as fail-closed and ignores other errors", () => {
    expect(isMissingHnswGuc({ code: "42704" })).toBe(true);
    expect(isMissingHnswGuc({ code: "42501" })).toBe(false);
    expect(isMissingHnswGuc(new Error("dense failed"))).toBe(false);
  });

  it("does not bake the scan mode into the dense SQL", () => {
    expect(DENSE_SQL).not.toContain("iterative_scan");
    expect(DENSE_SQL).toContain("embedding_model = $3");
    expect(DENSE_SQL).toContain("is_parent = false");
  });
});
