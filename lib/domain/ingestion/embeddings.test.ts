import {
  assertReembedProvider,
  cachedEmbedding,
  clearEmbeddingCache,
  currentEmbeddingIdentity,
  embeddingIsStale,
  embeddingModelName,
  embedText,
  embedTextBatch,
  isMockEmbeddingProvider,
  mockEmbedding,
  rememberEmbedding,
} from "@/lib/domain/ingestion/embeddings";
import {
  abortableSleep,
  fetchTextWithTimeout,
  HttpTimeoutError,
  type HttpTextResponse,
} from "@/lib/core/http";
import { logWarn } from "@/lib/core/logger";

jest.mock("@/lib/core/http", () => ({
  ...jest.requireActual("@/lib/core/http"),
  fetchTextWithTimeout: jest.fn(),
  abortableSleep: jest.fn(),
}));
jest.mock("@/lib/core/logger", () => ({
  ...jest.requireActual("@/lib/core/logger"),
  logWarn: jest.fn(),
}));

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

// ---------------------------------------------------------------------------
// Gemini retry behavior (characterization)
//
// Pins what embedText and embedTextBatch do on throttling, deterministic
// failures, exhaustion and cancellation: the log event names, the backoff
// schedule, the error that surfaces, and the batch path's sequential fallback.
// ---------------------------------------------------------------------------

const fetchMock = fetchTextWithTimeout as jest.MockedFunction<typeof fetchTextWithTimeout>;
const sleepMock = abortableSleep as jest.MockedFunction<typeof abortableSleep>;
const logWarnMock = logWarn as jest.MockedFunction<typeof logWarn>;
const ORIGINAL_KEY = process.env.GEMINI_API_KEY;

function vectorFor(text: string): number[] {
  return new Array<number>(768).fill(text.length / 1000);
}

function httpResponse(status: number, body: unknown): HttpTextResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

function singleOk(url: string, init: { body?: unknown }): HttpTextResponse {
  expect(url).toContain(":embedContent?");
  const parsed = JSON.parse(String(init.body)) as { content: { parts: Array<{ text: string }> } };
  return httpResponse(200, { embedding: { values: vectorFor(parsed.content.parts[0].text) } });
}

function batchOk(init: { body?: unknown }): HttpTextResponse {
  const parsed = JSON.parse(String(init.body)) as {
    requests: Array<{ content: { parts: Array<{ text: string }> } }>;
  };
  return httpResponse(200, {
    embeddings: parsed.requests.map((r) => ({ values: vectorFor(r.content.parts[0].text) })),
  });
}

function warnEvents(): string[] {
  return logWarnMock.mock.calls.map((c) => c[0]);
}

describe("Gemini embedding retry", () => {
  beforeEach(() => {
    process.env.EMBEDDING_PROVIDER = "gemini";
    process.env.GEMINI_API_KEY = "test-key";
    fetchMock.mockReset();
    sleepMock.mockReset();
    sleepMock.mockResolvedValue(undefined);
    logWarnMock.mockReset();
  });

  afterAll(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = ORIGINAL_KEY;
  });

  describe("embedText", () => {
    it("retries 429 and 5xx on the backoff schedule, then returns the vector", async () => {
      fetchMock
        .mockResolvedValueOnce(httpResponse(429, "slow down"))
        .mockResolvedValueOnce(httpResponse(503, "unavailable"))
        .mockImplementationOnce(async (url, init) => singleOk(url, init ?? {}));

      await expect(embedText("שלום")).resolves.toEqual(vectorFor("שלום"));

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(sleepMock.mock.calls.map((c) => c[0])).toEqual([2000, 4000]);
      expect(logWarnMock.mock.calls).toEqual([
        ["embed_text_retry", "Rate limit hit: 429 slow down", { attempt: 1, delayMs: 2000, timedOut: false }],
        ["embed_text_retry", "Rate limit hit: 503 unavailable", { attempt: 2, delayMs: 4000, timedOut: false }],
      ]);
    });

    // Current behavior, pinned as-is: isAbortError() is true for HttpTimeoutError,
    // so isRetryable() rejects our own timeout before its timeout branch runs.
    it("does not retry our own timeout (isAbortError classifies it as abort-shaped)", async () => {
      const timeout = new HttpTimeoutError("GeminiEmbeddings", 15_000);
      fetchMock.mockRejectedValueOnce(timeout);

      await expect(embedText("timeout")).rejects.toBe(timeout);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sleepMock).not.toHaveBeenCalled();
      expect(logWarnMock).not.toHaveBeenCalled();
    });

    it("does not retry a deterministic 4xx", async () => {
      fetchMock.mockResolvedValueOnce(httpResponse(400, "bad request"));

      await expect(embedText("bad")).rejects.toThrow("Gemini embedding failed: 400 bad request");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sleepMock).not.toHaveBeenCalled();
      expect(logWarnMock).not.toHaveBeenCalled();
    });

    it("gives up after five retries and surfaces the last error", async () => {
      fetchMock.mockResolvedValue(httpResponse(429, "quota"));

      await expect(embedText("always throttled")).rejects.toThrow("Rate limit hit: 429 quota");
      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(sleepMock.mock.calls.map((c) => c[0])).toEqual([2000, 4000, 8000, 16000, 32000]);
      expect(warnEvents()).toEqual(new Array(5).fill("embed_text_retry"));
    });

    it("rethrows the failure when the caller aborts during the backoff", async () => {
      const controller = new AbortController();
      fetchMock.mockResolvedValue(httpResponse(429, "quota"));
      sleepMock.mockImplementationOnce(async () => {
        controller.abort();
      });

      await expect(embedText("cancelled", controller.signal)).rejects.toThrow(
        "Rate limit hit: 429 quota"
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warnEvents()).toEqual(["embed_text_retry"]);
    });
  });

  describe("embedTextBatch", () => {
    it("retries a throttled batch and keeps the vectors index-aligned", async () => {
      fetchMock
        .mockResolvedValueOnce(httpResponse(503, "busy"))
        .mockImplementationOnce(async (url, init) => {
          expect(url).toContain(":batchEmbedContents?");
          return batchOk(init ?? {});
        });

      const out = await embedTextBatch(["a", "bb", "a"]);

      expect(out).toEqual([vectorFor("a"), vectorFor("bb"), vectorFor("a")]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(logWarnMock.mock.calls).toEqual([
        [
          "embed_text_batch_retry",
          "Batch Rate limit hit: 503 busy",
          { attempt: 1, delayMs: 2000, timedOut: false },
        ],
      ]);
    });

    it("falls back to one call per distinct text when the batch fails deterministically", async () => {
      fetchMock
        .mockResolvedValueOnce(httpResponse(400, "batch rejected"))
        .mockImplementation(async (url, init) => singleOk(url, init ?? {}));

      const out = await embedTextBatch(["x", "yy", "x"]);

      expect(out).toEqual([vectorFor("x"), vectorFor("yy"), vectorFor("x")]);
      // One batch call, then one embedContent call per distinct text.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(sleepMock).not.toHaveBeenCalled();
      expect(warnEvents()).toEqual(["embed_text_batch_fallback_sequential"]);
      expect(logWarnMock.mock.calls[0][1]).toBe("Batch embed HTTP 400 batch rejected");
    });

    it("falls back to sequential calls once the batch retries are exhausted", async () => {
      let batchCalls = 0;
      fetchMock.mockImplementation(async (url, init) => {
        if (url.includes(":batchEmbedContents?")) {
          batchCalls += 1;
          return httpResponse(429, "quota");
        }
        return singleOk(url, init ?? {});
      });

      const out = await embedTextBatch(["p", "qq"]);

      expect(out).toEqual([vectorFor("p"), vectorFor("qq")]);
      expect(batchCalls).toBe(6);
      expect(fetchMock).toHaveBeenCalledTimes(8);
      expect(warnEvents()).toEqual([
        ...new Array(5).fill("embed_text_batch_retry"),
        "embed_text_batch_fallback_sequential",
      ]);
    });

    it("rethrows instead of falling back when the caller aborts during the backoff", async () => {
      const controller = new AbortController();
      fetchMock.mockResolvedValue(httpResponse(429, "quota"));
      sleepMock.mockImplementationOnce(async () => {
        controller.abort();
      });

      await expect(embedTextBatch(["m", "n"], controller.signal)).rejects.toThrow(
        "Batch Rate limit hit: 429 quota"
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warnEvents()).toEqual(["embed_text_batch_retry"]);
    });
  });
});
