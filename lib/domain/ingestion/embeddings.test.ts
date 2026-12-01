import {
  assertReembedProvider,
  cachedEmbedding,
  clearEmbeddingCache,
  currentEmbeddingIdentity,
  embeddingIsStale,
  embeddingModelName,
  isMockEmbeddingProvider,
  mockEmbedding,
  rememberEmbedding,
} from "@/lib/domain/ingestion/embeddings";

/**
 * The deterministic offline embedding provider that makes the CI
 * security-eval-gate hermetic.
 *
 * The gate's positive control probes each canary with `embedText` over the
 * canary's OWN content, so the query vector is bit-identical to the stored one
 * and the canary ranks first for any embedding function that is deterministic.
 * Determinism is therefore the whole contract, and it is what these pin.
 */

const ORIGINAL = process.env.EMBEDDING_PROVIDER;
const ORIGINAL_MODEL = process.env.GEMINI_EMBEDDING_MODEL;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.EMBEDDING_PROVIDER;
  else process.env.EMBEDDING_PROVIDER = ORIGINAL;
  if (ORIGINAL_MODEL === undefined) delete process.env.GEMINI_EMBEDDING_MODEL;
  else process.env.GEMINI_EMBEDDING_MODEL = ORIGINAL_MODEL;
  clearEmbeddingCache();
});

describe("isMockEmbeddingProvider", () => {
  it("is off unless explicitly asked for, so no production path can reach it", () => {
    delete process.env.EMBEDDING_PROVIDER;
    expect(isMockEmbeddingProvider()).toBe(false);

    process.env.EMBEDDING_PROVIDER = "gemini";
    expect(isMockEmbeddingProvider()).toBe(false);
  });

  it("is read at call time, not captured at module load", () => {
    // Module-scope capture would make the flag depend on import order, which
    // in a worker process is not something a deployment can reason about.
    process.env.EMBEDDING_PROVIDER = "mock";
    expect(isMockEmbeddingProvider()).toBe(true);

    process.env.EMBEDDING_PROVIDER = "gemini";
    expect(isMockEmbeddingProvider()).toBe(false);
  });

  it("tolerates casing and surrounding whitespace", () => {
    process.env.EMBEDDING_PROVIDER = "  MOCK ";
    expect(isMockEmbeddingProvider()).toBe(true);
  });
});

describe("mockEmbedding", () => {
  it("is deterministic — the property the canary probe depends on", () => {
    const a = mockEmbedding("תקרת החזר הוצאות נסיעה");
    const b = mockEmbedding("תקרת החזר הוצאות נסיעה");
    expect(a).toEqual(b);
  });

  it("ignores surrounding whitespace, matching embedText's trim", () => {
    expect(mockEmbedding("  canary text  ")).toEqual(mockEmbedding("canary text"));
  });

  it("emits exactly the 768 dimensions the schema declares", () => {
    // knowledge_base.embedding is vector(768), and toVectorLiteral rejects
    // anything else before the insert.
    expect(mockEmbedding("x")).toHaveLength(768);
    expect(mockEmbedding("א".repeat(10_000))).toHaveLength(768);
  });

  it("is a unit vector, so it is a legal pgvector cosine operand", () => {
    const v = mockEmbedding("some chunk of text");
    const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0));
    expect(norm).toBeCloseTo(1, 10);
  });

  it("never emits a degenerate all-zero vector", () => {
    // An all-zero vector has no cosine direction, so it would make the dense
    // leg's ORDER BY meaningless rather than merely arbitrary.
    for (const text of ["", " ", "0", "a", "\u0000", "א"]) {
      const v = mockEmbedding(text);
      expect(v.every((x) => x === 0)).toBe(false);
      expect(v.every((x) => Number.isFinite(x))).toBe(true);
    }
  });

  it("separates different texts", () => {
    const a = mockEmbedding("L0 canary about donor audits");
    const b = mockEmbedding("L2 public volunteer FAQ");
    expect(a).not.toEqual(b);

    // Cosine similarity of two unrelated hashes should be nowhere near 1, or
    // every chunk would look identical to every query.
    const dot = a.reduce((acc, x, i) => acc + x * b[i]!, 0);
    expect(Math.abs(dot)).toBeLessThan(0.5);
  });
});

describe("currentEmbeddingIdentity", () => {
  it("reads the provider at call time and keeps mock out of the Gemini label", () => {
    process.env.EMBEDDING_PROVIDER = "mock";
    process.env.GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
    expect(currentEmbeddingIdentity()).toBe("mock:mock:768");

    process.env.EMBEDDING_PROVIDER = "gemini";
    expect(currentEmbeddingIdentity()).toBe("gemini:gemini-embedding-001:768");
  });

  it("treats a blank model as the default", () => {
    process.env.EMBEDDING_PROVIDER = "gemini";
    process.env.GEMINI_EMBEDDING_MODEL = "   ";
    expect(embeddingModelName()).toBe("gemini-embedding-001");
    expect(currentEmbeddingIdentity()).toBe("gemini:gemini-embedding-001:768");
  });

  it("refuses a model name the database check would reject", () => {
    process.env.EMBEDDING_PROVIDER = "gemini";
    process.env.GEMINI_EMBEDDING_MODEL = "Gemini Embedding";
    expect(() => currentEmbeddingIdentity()).toThrow(/not safe to store/);
  });
});

describe("embeddingIsStale", () => {
  const current = "gemini:gemini-embedding-001:768";

  it("ignores a parent row and flags every other space, including a missing stamp", () => {
    expect(
      embeddingIsStale(
        { hasEmbedding: false, embeddingModel: null, embeddingDimensions: null },
        current
      )
    ).toBe(false);
    expect(
      embeddingIsStale(
        { hasEmbedding: true, embeddingModel: current, embeddingDimensions: 768 },
        current
      )
    ).toBe(false);
    expect(
      embeddingIsStale(
        { hasEmbedding: true, embeddingModel: "legacy:unversioned:768", embeddingDimensions: 768 },
        current
      )
    ).toBe(true);
    expect(
      embeddingIsStale(
        { hasEmbedding: true, embeddingModel: null, embeddingDimensions: null },
        current
      )
    ).toBe(true);
    expect(
      embeddingIsStale(
        { hasEmbedding: true, embeddingModel: current, embeddingDimensions: 3072 },
        current
      )
    ).toBe(true);
  });
});

describe("embedding cache identity", () => {
  it("does not return a vector stored under a different model", () => {
    const vector = mockEmbedding("shared text");
    rememberEmbedding("gemini:gemini-embedding-001:768", "shared text", vector);
    expect(cachedEmbedding("mock:mock:768", "shared text")).toBeUndefined();
    expect(cachedEmbedding("gemini:gemini-embedding-001:768", "shared text")).toEqual(vector);
  });
});

describe("assertReembedProvider", () => {
  it("refuses mock unless the caller opts in", () => {
    process.env.EMBEDDING_PROVIDER = "mock";
    expect(() => assertReembedProvider(false)).toThrow(/Pass --allow-mock/);
    expect(() => assertReembedProvider(true)).not.toThrow();

    process.env.EMBEDDING_PROVIDER = "gemini";
    expect(() => assertReembedProvider(false)).not.toThrow();
  });
});
