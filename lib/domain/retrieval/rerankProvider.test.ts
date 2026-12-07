import { activeArmIds } from "@/lib/domain/retrieval/retrievalArms";
import {
  CROSS_ENCODER_TEXT_CHARS,
  parseRerankScores,
  readCrossEncoderConfig,
  rerankDocuments,
  resetCrossEncoderPacing,
  type CrossEncoderDeps,
  type CrossEncoderResponse,
} from "@/lib/domain/retrieval/rerankProvider";

const ENV = {
  RERANK_PROVIDER: "cohere",
  COHERE_API_KEY: "test-key",
  RERANK_MODEL: "rerank-v3.5",
};

function jsonResponse(status: number, body: unknown, retryAfter?: string): CrossEncoderResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "retry-after" ? retryAfter ?? null : null) },
    json: async () => body,
  };
}

function okScores(rows: Array<{ index: number; relevance_score: number }>): CrossEncoderResponse {
  return jsonResponse(200, { results: rows });
}

describe("readCrossEncoderConfig", () => {
  it("stays off unless a provider and its credential are set", () => {
    expect(readCrossEncoderConfig({})).toBeNull();
    expect(readCrossEncoderConfig({ RERANK_PROVIDER: "off", COHERE_API_KEY: "k" })).toBeNull();
    expect(readCrossEncoderConfig({ RERANK_PROVIDER: "cohere" })).toBeNull();
    expect(readCrossEncoderConfig(ENV)).toMatchObject({
      provider: "cohere",
      model: "rerank-v3.5",
      apiKey: "test-key",
    });
  });

  it("points a jina provider at the base URL and does not require a key there", () => {
    const config = readCrossEncoderConfig({
      RERANK_PROVIDER: "jina",
      RERANK_BASE_URL: "http://127.0.0.1:8080/v1/rerank",
    });
    expect(config).toMatchObject({
      provider: "jina",
      url: "http://127.0.0.1:8080/v1/rerank",
      model: "jina-reranker-v2-base-multilingual",
      apiKey: null,
    });
  });
});

describe("parseRerankScores", () => {
  it("rejects a partial list, a bad index, a repeated index, and a non-finite score", () => {
    expect(() => parseRerankScores({ results: [{ index: 0, relevance_score: 0.2 }] }, 2)).toThrow(
      /result count/
    );
    expect(() =>
      parseRerankScores(
        { results: [{ index: 2, relevance_score: 0.2 }, { index: 0, relevance_score: 0.1 }] },
        2
      )
    ).toThrow(/out-of-range/);
    expect(() =>
      parseRerankScores(
        { results: [{ index: 1.5, relevance_score: 0.2 }, { index: 0, relevance_score: 0.1 }] },
        2
      )
    ).toThrow(/out-of-range/);
    expect(() =>
      parseRerankScores(
        { results: [{ index: 0, relevance_score: 0.2 }, { index: 0, relevance_score: 0.1 }] },
        2
      )
    ).toThrow(/repeats an index/);
    expect(() =>
      parseRerankScores(
        { results: [{ index: 0, relevance_score: Number.NaN }, { index: 1, relevance_score: 0.1 }] },
        2
      )
    ).toThrow(/non-finite/);
  });
});

describe("rerankDocuments", () => {
  const secret = "L0 endowment reserve canary";

  beforeEach(() => {
    resetCrossEncoderPacing();
  });

  function harness(fetchImpl: CrossEncoderDeps["fetch"]): {
    deps: CrossEncoderDeps;
    calls: Array<{ url: string; body: string; headers: Record<string, string> }>;
    sleeps: number[];
  } {
    const calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const sleeps: number[] = [];
    let clock = 1_000_000;
    const deps: CrossEncoderDeps = {
      env: ENV,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      fetch: async (url, init) => {
        calls.push({ url, body: init.body, headers: init.headers });
        return fetchImpl!(url, init);
      },
    };
    return { deps, calls, sleeps };
  }

  it("does not call fetch for an empty list or a single candidate", async () => {
    const fetchImpl = jest.fn();
    const { deps } = harness(fetchImpl);
    await expect(rerankDocuments("q", [], { mode: "benchmark", deps })).resolves.toEqual({
      docs: [],
      fellBack: false,
    });
    const only = [{ id: "a", text: "one", rrfScore: 0.4, classificationLevel: 3 }];
    await expect(rerankDocuments("q", only, { mode: "benchmark", deps })).resolves.toEqual({
      docs: only,
      fellBack: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends top_n for every candidate and only the first 1200 characters", async () => {
    const tail = "SECRET_TAIL";
    const text = `${"א".repeat(CROSS_ENCODER_TEXT_CHARS)}${tail}`;
    const { deps, calls } = harness(async () => okScores([
      { index: 0, relevance_score: 0.2 },
      { index: 1, relevance_score: 0.9 },
    ]));
    const docs = [
      { id: "a", text, rrfScore: 0.4, classificationLevel: 2 },
      { id: "b", text: "short", rrfScore: 0.3, classificationLevel: 3 },
    ];
    const ranked = await rerankDocuments("מלגה", docs, { mode: "benchmark", deps, limit: 10 });
    const body = JSON.parse(calls[0]!.body) as { top_n: number; documents: string[]; model: string };
    expect(body.top_n).toBe(2);
    expect(body.documents[0]).toHaveLength(CROSS_ENCODER_TEXT_CHARS);
    expect(body.documents[0]).not.toContain(tail);
    expect(body.model).toBe("rerank-v3.5");
    expect(calls[0]!.headers.authorization).toBe("Bearer test-key");
    expect(ranked.docs.map((doc) => doc.id)).toEqual(["b", "a"]);
    expect(ranked.docs[0]).toBe(docs[1]);
  });

  it("keeps stage-1 order when scores tie", async () => {
    const { deps } = harness(async () => okScores([
      { index: 0, relevance_score: 0.5 },
      { index: 1, relevance_score: 0.5 },
    ]));
    const docs = [
      { id: "first", text: "a", rrfScore: 0.2 },
      { id: "second", text: "b", rrfScore: 0.9 },
    ];
    const ranked = await rerankDocuments("q", docs, { mode: "benchmark", deps });
    expect(ranked.docs.map((doc) => doc.id)).toEqual(["first", "second"]);
    expect(ranked.fellBack).toBe(false);
    expect(ranked.error).toBeUndefined();
  });

  it("sends only the already retrieved texts and keeps their classification", async () => {
    const { deps, calls } = harness(async () => okScores([
      { index: 1, relevance_score: 0.8 },
      { index: 0, relevance_score: 0.2 },
    ]));
    const docs = [
      { id: "l3", text: "volunteer handbook", rrfScore: 0.4, classificationLevel: 3 },
      { id: "l2", text: "staff circular", rrfScore: 0.3, classificationLevel: 2 },
    ];
    const ranked = await rerankDocuments("q", docs, { mode: "benchmark", deps });
    expect(calls[0]!.body).not.toContain(secret);
    expect(calls[0]!.body).toContain("volunteer handbook");
    expect(calls[0]!.body).toContain("staff circular");
    expect(ranked.docs.map((doc) => [doc.id, doc.classificationLevel])).toEqual([
      ["l2", 2],
      ["l3", 3],
    ]);
  });

  it("retries a benchmark 429 and then ranks", async () => {
    let calls = 0;
    const { deps, sleeps } = harness(async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(429, {}, "0.5");
      return okScores([
        { index: 0, relevance_score: 0.1 },
        { index: 1, relevance_score: 0.7 },
      ]);
    });
    const ranked = await rerankDocuments(
      "q",
      [
        { id: "a", text: "a", rrfScore: 0.4 },
        { id: "b", text: "b", rrfScore: 0.2 },
      ],
      { mode: "benchmark", deps }
    );
    expect(calls).toBe(2);
    expect(sleeps).toEqual([500]);
    expect(ranked.docs.map((doc) => doc.id)).toEqual(["b", "a"]);
    expect(ranked.error).toBeUndefined();
  });

  it("caps Retry-After at 10 seconds", async () => {
    let calls = 0;
    const { deps, sleeps } = harness(async () => {
      calls += 1;
      if (calls === 1) return jsonResponse(429, {}, "30");
      return okScores([
        { index: 0, relevance_score: 0.4 },
        { index: 1, relevance_score: 0.6 },
      ]);
    });
    await rerankDocuments(
      "q",
      [
        { id: "a", text: "a", rrfScore: 1 },
        { id: "b", text: "b", rrfScore: 0 },
      ],
      { mode: "benchmark", deps }
    );
    expect(sleeps).toEqual([10_000]);
  });

  it("does not retry a benchmark HTTP 500", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(500, { message: "nope" }));
    const { deps } = harness(fetchImpl);
    const ranked = await rerankDocuments(
      "q",
      [
        { id: "a", text: "a", rrfScore: 0.2 },
        { id: "b", text: "b", rrfScore: 0.9 },
      ],
      { mode: "benchmark", deps }
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(ranked.error).toBe("cross-encoder HTTP 500");
    expect(ranked.error).not.toContain("nope");
    expect(ranked.docs.map((doc) => doc.id)).toEqual(["b", "a"]);
  });

  it("excludes a benchmark that never leaves 429 from quality and still returns the filtered list", async () => {
    const { deps, calls } = harness(async () => jsonResponse(429, {}, "1"));
    const docs = [
      { id: "low", text: "low", rrfScore: 0.1, classificationLevel: 3 },
      { id: "high", text: "high", rrfScore: 0.8, classificationLevel: 1 },
    ];
    const ranked = await rerankDocuments("q", docs, { mode: "benchmark", deps });
    expect(calls).toHaveLength(3);
    expect(ranked.error).toMatch(/HTTP 429/);
    expect(ranked.fellBack).toBe(false);
    expect(ranked.docs.map((doc) => doc.id)).toEqual(["high", "low"]);
    expect(ranked.docs[0]!.classificationLevel).toBe(1);
  });

  it("does not retry a benchmark response that fails validation", async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(200, { results: [{ index: 0, relevance_score: 0.2 }] }));
    const { deps } = harness(fetchImpl);
    const ranked = await rerankDocuments(
      "q",
      [
        { id: "a", text: "a", rrfScore: 0.2 },
        { id: "b", text: "b", rrfScore: 0.4 },
      ],
      { mode: "benchmark", deps }
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(ranked.error).toMatch(/result count/);
  });

  it("falls back to RRF order in production without retrying or logging text", async () => {
    const warn = jest.fn();
    const fetchImpl = jest.fn(async () => {
      const err = new Error("slow");
      err.name = "TimeoutError";
      throw err;
    });
    const { deps, calls } = harness(fetchImpl);
    const docs = [
      { id: "low", text: `visible ${secret}`, rrfScore: 0.1, classificationLevel: 3 },
      { id: "high", text: "higher fusion", rrfScore: 0.9, classificationLevel: 0 },
    ];
    const ranked = await rerankDocuments("the question itself", docs, {
      mode: "production",
      deps: { ...deps, warn },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(ranked.fellBack).toBe(true);
    expect(ranked.error).toBeUndefined();
    expect(ranked.docs.map((doc) => doc.id)).toEqual(["high", "low"]);
    expect(ranked.docs[1]!.classificationLevel).toBe(3);
    expect(warn).toHaveBeenCalledWith(
      "rerank_fallback",
      "cross-encoder timed out",
      expect.objectContaining({ provider: "cohere", candidateCount: 2 })
    );
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain("the question itself");
    expect(logged).not.toContain("test-key");
    expect(calls).toHaveLength(1);
  });

  it("omits the bearer header for a local jina endpoint", async () => {
    const { deps, calls } = harness(async () => okScores([
      { index: 0, relevance_score: 0.4 },
      { index: 1, relevance_score: 0.5 },
    ]));
    deps.env = {
      RERANK_PROVIDER: "jina",
      RERANK_BASE_URL: "http://127.0.0.1:8080/v1/rerank",
    };
    await rerankDocuments(
      "q",
      [
        { id: "a", text: "a", rrfScore: 0.2 },
        { id: "b", text: "b", rrfScore: 0.1 },
      ],
      { mode: "production", deps }
    );
    expect(calls[0]!.url).toBe("http://127.0.0.1:8080/v1/rerank");
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });
});

describe("activeArmIds", () => {
  it("leaves R5 out of the benchmark and the pool until the reranker is configured", () => {
    expect(activeArmIds({})).not.toContain("R5_cross_encoder");
    expect(activeArmIds({ RERANK_PROVIDER: "cohere", COHERE_API_KEY: "k" })).toContain(
      "R5_cross_encoder"
    );
  });
});
