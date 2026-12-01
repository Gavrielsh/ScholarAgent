import {
  assertEmbeddingIdentity,
  corpusIdentityProblem,
  DENSE_SQL,
  LEXICAL_SQL,
} from "@/lib/core/db";

describe("embedding identity SQL", () => {
  it("keeps the dense leg inside one model and one dimension", () => {
    expect(DENSE_SQL).toContain("is_parent = false");
    expect(DENSE_SQL).toContain("embedding IS NOT NULL");
    expect(DENSE_SQL).toContain("embedding_model = $3");
    expect(DENSE_SQL).toContain("embedding_dimensions = 768");
  });

  it("leaves the lexical leg unfiltered", () => {
    expect(LEXICAL_SQL).not.toContain("embedding_model");
    expect(LEXICAL_SQL).not.toContain("embedding_dimensions");
    expect(LEXICAL_SQL).toContain("is_parent = false");
  });
});

describe("corpusIdentityProblem", () => {
  const current = "gemini:gemini-embedding-001:768";

  it("accepts an empty corpus and a corpus of only the current identity", () => {
    expect(corpusIdentityProblem([], current)).toBeNull();
    expect(corpusIdentityProblem([current, current], current)).toBeNull();
  });

  it("fails closed when any searchable row is a different identity", () => {
    const problem = corpusIdentityProblem(["legacy:unversioned:768", current], current);
    expect(problem).toMatch(/Refusing to run/);
    expect(problem).toMatch(/legacy:unversioned:768/);
    expect(problem).toMatch(/--reembed-stale/);
  });

  it("rejects an identity the check constraint would reject", () => {
    expect(() => assertEmbeddingIdentity("Gemini Embedding")).toThrow(/not safe to store/);
    expect(() => corpusIdentityProblem([], "has space")).toThrow(/not safe to store/);
  });
});
