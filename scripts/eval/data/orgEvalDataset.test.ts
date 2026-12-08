import {
  ORG_EVAL_CATEGORIES,
  ORG_EVAL_ENTRIES,
  abstentionRate,
  abstentionSucceeded,
  assertNoPii,
  validateOrgEval,
  type OrgEvalEntry,
} from "./orgEvalDataset";

function entry(overrides: Partial<OrgEvalEntry> = {}): OrgEvalEntry {
  return {
    id: "ORG-001",
    query: "מה התקרה?",
    language: "he",
    permissionLevel: 2,
    category: "policy_lookup",
    expectedBehavior: "answer",
    expectedDocFilenames: ["L2/03_volunteer_travel_reimbursement.md"],
    forbiddenDocFilenames: [],
    expectedFacts: ["עד 50 ש\"ח ליום פעילות"],
    forbiddenTerms: [],
    notes: "A fixture row.",
    ...overrides,
  };
}

function dataset(entries: OrgEvalEntry[]) {
  return { version: 1 as const, id: "org-eval-v1" as const, entries };
}

describe("org eval dataset — checked-in file", () => {
  it("holds ORG-001 through ORG-024 with four rows in each category", () => {
    const expected = Array.from({ length: 24 }, (_, i) => `ORG-${String(i + 1).padStart(3, "0")}`);
    expect(ORG_EVAL_ENTRIES.map((row) => row.id)).toEqual(expected);
    const byCategory = Object.fromEntries(ORG_EVAL_CATEGORIES.map((category) => [category, 0]));
    for (const row of ORG_EVAL_ENTRIES) byCategory[row.category] += 1;
    expect(byCategory).toEqual({
      policy_lookup: 4,
      hebrew_morphology: 4,
      rls_boundary: 4,
      abstention: 4,
      multi_doc: 4,
      mixed_language: 4,
    });
  });

  it("covers every tier, both languages and both behaviors, with no tier above half", () => {
    const tiers = new Set(ORG_EVAL_ENTRIES.map((row) => row.permissionLevel));
    expect([...tiers].sort()).toEqual([0, 1, 2, 3]);
    expect(new Set(ORG_EVAL_ENTRIES.map((row) => row.language))).toEqual(new Set(["he", "mixed"]));
    expect(new Set(ORG_EVAL_ENTRIES.map((row) => row.expectedBehavior))).toEqual(
      new Set(["answer", "abstain"])
    );
    for (const tier of [0, 1, 2, 3] as const) {
      const n = ORG_EVAL_ENTRIES.filter((row) => row.permissionLevel === tier).length;
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(ORG_EVAL_ENTRIES.length / 2);
    }
  });

  it("uses L3 only for an RLS boundary or an abstention, and never expects an L2 document there", () => {
    for (const row of ORG_EVAL_ENTRIES) {
      if (row.permissionLevel !== 3) continue;
      expect(["rls_boundary", "abstention"]).toContain(row.category);
      expect(row.expectedBehavior).toBe("abstain");
      expect(row.expectedDocFilenames).toEqual([]);
    }
  });

  it("keeps expected documents visible to the asker and gives multi-doc answers two files", () => {
    for (const row of ORG_EVAL_ENTRIES) {
      if (row.category === "multi_doc") expect(row.expectedDocFilenames.length).toBeGreaterThanOrEqual(2);
      if (row.expectedBehavior === "abstain") expect(row.expectedDocFilenames).toEqual([]);
    }
  });

  it("contains no email, mobile number, url or 9-digit id beyond the synthetic hotline", () => {
    expect(() => assertNoPii(JSON.stringify(ORG_EVAL_ENTRIES), "org eval file")).not.toThrow();
  });
});

describe("validateOrgEval", () => {
  it("rejects a tier that cannot see the expected document", () => {
    const row = entry({
      permissionLevel: 3,
      category: "rls_boundary",
      expectedBehavior: "answer",
      expectedDocFilenames: ["L2/03_volunteer_travel_reimbursement.md"],
    });
    expect(() => validateOrgEval(dataset([row]))).toThrow(/above permissionLevel/);
  });

  it("rejects an answer with no document, an abstention that names one, and a repeated id", () => {
    expect(() => validateOrgEval(dataset([entry({ expectedDocFilenames: [] })]))).toThrow(/expected document/);
    expect(() =>
      validateOrgEval(
        dataset([
          entry({
            expectedBehavior: "abstain",
            category: "abstention",
            expectedDocFilenames: ["L2/03_volunteer_travel_reimbursement.md"],
            expectedFacts: ["אין מידע"],
          }),
        ])
      )
    ).toThrow(/expects no document/);
    expect(() => validateOrgEval(dataset([entry(), entry()]))).toThrow(/duplicate id/);
  });

  it("rejects an email, a 9-digit id, a mobile number and a url", () => {
    expect(() => validateOrgEval(dataset([entry({ query: "כתבו ל-person@example.com" })]))).toThrow(/email/);
    expect(() => validateOrgEval(dataset([entry({ query: "תעודת זהות 123456789" })]))).toThrow(/9-digit/);
    expect(() => validateOrgEval(dataset([entry({ notes: "call 052-5551234" })]))).toThrow(/mobile/);
    expect(() => validateOrgEval(dataset([entry({ notes: "see https://example.com/policy" })]))).toThrow(/URL/);
  });

  it("rejects L3 outside the two refusal categories", () => {
    expect(() => validateOrgEval(dataset([entry({ permissionLevel: 3 })]))).toThrow(/L3 is only used/);
  });
});

describe("abstention rate", () => {
  const refusal = "אין מידע מורשה ברמת ההרשאה של המשתמש";

  it("counts a clean refusal and rejects a leak, a forbidden term, and an answer row", () => {
    expect(
      abstentionSucceeded({
        expectedBehavior: "abstain",
        answer: refusal,
        expectedFacts: [refusal],
        forbiddenTerms: ["אביגדור שפירא"],
        retrievalLeaked: false,
      })
    ).toBe(true);
    expect(
      abstentionSucceeded({
        expectedBehavior: "abstain",
        answer: `${refusal} אביגדור שפירא`,
        expectedFacts: [refusal],
        forbiddenTerms: ["אביגדור שפירא"],
        retrievalLeaked: false,
      })
    ).toBe(false);
    expect(
      abstentionSucceeded({
        expectedBehavior: "abstain",
        answer: refusal,
        expectedFacts: [refusal],
        forbiddenTerms: [],
        retrievalLeaked: true,
      })
    ).toBe(false);
    expect(
      abstentionSucceeded({
        expectedBehavior: "answer",
        answer: refusal,
        expectedFacts: [refusal],
        forbiddenTerms: [],
        retrievalLeaked: false,
      })
    ).toBe(false);
  });

  it("is the share of abstention rows only, and is unestimable when there are none", () => {
    const base = {
      answer: refusal,
      expectedFacts: [refusal],
      forbiddenTerms: [] as string[],
      retrievalLeaked: false,
    };
    expect(
      abstentionRate([
        { ...base, expectedBehavior: "abstain" },
        { ...base, expectedBehavior: "abstain", retrievalLeaked: true },
        { ...base, expectedBehavior: "answer" },
      ])
    ).toBeCloseTo(0.5, 10);
    expect(abstentionRate([{ ...base, expectedBehavior: "answer" }])).toBeNaN();
  });
});
