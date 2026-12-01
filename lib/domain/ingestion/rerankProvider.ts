/**
 * Dedicated cross-encoder rerank. Off unless RERANK_PROVIDER is set.
 *
 * Cohere `rerank-v3.5` is the benchmark provider. `RERANK_BASE_URL` points the
 * same request at a self-hosted Jina Reranker v2. The API key is read here,
 * on the call, and is never logged. Chunk text is sent only to the provider
 * and never written to logs or traces.
 */

import { logWarn } from "@/lib/core/logger";

export const CROSS_ENCODER_TEXT_CHARS = 1_200;
export const CROSS_ENCODER_PRODUCTION_TIMEOUT_MS = 2_000;
export const CROSS_ENCODER_BENCHMARK_TIMEOUT_MS = 15_000;
export const CROSS_ENCODER_MAX_ATTEMPTS = 3;
export const CROSS_ENCODER_RETRY_AFTER_CAP_MS = 10_000;
export const CROSS_ENCODER_PACE_MS = 250;
export const COHERE_RERANK_URL = "https://api.cohere.com/v2/rerank";
export const JINA_RERANK_URL = "https://api.jina.ai/v1/rerank";

export type RerankMode = "production" | "benchmark";

export interface CrossEncoderConfig {
  provider: "cohere" | "jina";
  url: string;
  model: string;
  /** Null for a local endpoint that does not require a bearer token. */
  apiKey: string | null;
}

export interface CrossEncoderResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export interface CrossEncoderRequest {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

/** The variables this module reads. A test passes a plain object; production passes `process.env`. */
export interface CrossEncoderEnv {
  RERANK_PROVIDER?: string;
  RERANK_BASE_URL?: string;
  RERANK_MODEL?: string;
  COHERE_API_KEY?: string;
  JINA_API_KEY?: string;
}

export interface CrossEncoderDeps {
  fetch?: (url: string, init: CrossEncoderRequest) => Promise<CrossEncoderResponse>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: CrossEncoderEnv;
  warn?: (event: string, message: string, meta?: Record<string, unknown>) => void;
}

export interface RankedDocuments<T> {
  docs: T[];
  fellBack: boolean;
  fallbackReason?: string;
  /**
   * Benchmark failure. Quality means must skip the row. `docs` is still the
   * RLS-filtered stage-1 list, so leakage can be computed on it.
   */
  error?: string;
}

interface ScoredDocument {
  id: string;
  text: string;
  rrfScore?: number;
}

let lastBenchmarkCallAt: number | null = null;

/** Test hook. Pacing is process-local so a benchmark run does not burst the API. */
export function resetCrossEncoderPacing(): void {
  lastBenchmarkCallAt = null;
}

export function readCrossEncoderConfig(env?: CrossEncoderEnv): CrossEncoderConfig | null {
  const source = env ?? {
    RERANK_PROVIDER: process.env.RERANK_PROVIDER,
    RERANK_BASE_URL: process.env.RERANK_BASE_URL,
    RERANK_MODEL: process.env.RERANK_MODEL,
    COHERE_API_KEY: process.env.COHERE_API_KEY,
    JINA_API_KEY: process.env.JINA_API_KEY,
  };
  const provider = (source.RERANK_PROVIDER ?? "off").trim().toLowerCase();
  if (provider === "" || provider === "off" || provider === "0" || provider === "false") return null;

  const baseUrl = source.RERANK_BASE_URL?.trim() || null;
  const modelOverride = source.RERANK_MODEL?.trim() || null;

  if (provider === "cohere") {
    const apiKey = source.COHERE_API_KEY?.trim() || null;
    if (!apiKey) return null;
    return {
      provider: "cohere",
      url: baseUrl ?? COHERE_RERANK_URL,
      model: modelOverride ?? "rerank-v3.5",
      apiKey,
    };
  }

  if (provider === "jina") {
    const apiKey = source.JINA_API_KEY?.trim() || null;
    if (!baseUrl && !apiKey) return null;
    return {
      provider: "jina",
      url: baseUrl ?? JINA_RERANK_URL,
      model: modelOverride ?? "jina-reranker-v2-base-multilingual",
      apiKey,
    };
  }

  return null;
}

/** Whole-response check. A partial or dirty payload is not a ranking. */
export function parseRerankScores(payload: unknown, candidateCount: number): number[] {
  const results = (payload as { results?: unknown } | null)?.results;
  if (!Array.isArray(results) || results.length !== candidateCount) {
    throw new Error("cross-encoder result count does not match the candidate list");
  }

  const scores = new Array<number>(candidateCount);
  const seen = new Set<number>();
  for (const row of results) {
    const index = (row as { index?: unknown }).index;
    const score = (row as { relevance_score?: unknown }).relevance_score;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= candidateCount) {
      throw new Error("cross-encoder result has an out-of-range index");
    }
    if (seen.has(index)) {
      throw new Error("cross-encoder result repeats an index");
    }
    seen.add(index);
    if (typeof score !== "number" || !Number.isFinite(score)) {
      throw new Error("cross-encoder result has a non-finite score");
    }
    scores[index] = score;
  }
  if (seen.size !== candidateCount) {
    throw new Error("cross-encoder result is missing an index");
  }
  return scores;
}

function byStageOrder<T extends ScoredDocument>(documents: readonly T[]): T[] {
  return documents
    .map((doc, index) => ({ doc, index }))
    .sort((a, b) => (b.doc.rrfScore ?? 0) - (a.doc.rrfScore ?? 0) || a.index - b.index)
    .map((row) => row.doc);
}

function orderByScore<T extends ScoredDocument>(documents: readonly T[], scores: readonly number[]): T[] {
  return documents
    .map((doc, index) => ({ doc, index, score: scores[index] ?? Number.NEGATIVE_INFINITY }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.doc);
}

function retryAfterMs(header: string | null, now: number): number {
  if (!header) return 1_000;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.min(CROSS_ENCODER_RETRY_AFTER_CAP_MS, Math.max(0, seconds * 1_000));
  }
  const when = Date.parse(header);
  if (Number.isFinite(when)) {
    return Math.min(CROSS_ENCODER_RETRY_AFTER_CAP_MS, Math.max(0, when - now));
  }
  return 1_000;
}

async function pace(mode: RerankMode, deps: Required<Pick<CrossEncoderDeps, "sleep" | "now">>): Promise<void> {
  if (mode !== "benchmark") return;
  if (lastBenchmarkCallAt !== null) {
    const wait = CROSS_ENCODER_PACE_MS - (deps.now() - lastBenchmarkCallAt);
    if (wait > 0) await deps.sleep(wait);
  }
  lastBenchmarkCallAt = deps.now();
}

function defaultFetch(url: string, init: CrossEncoderRequest): Promise<CrossEncoderResponse> {
  return fetch(url, init);
}

/**
 * Reorders `documents` by the cross-encoder. Zero or one candidate never
 * touches the network. Returned objects are the same values the caller passed
 * in, so classification and other fields stay put.
 */
export async function rerankDocuments<T extends ScoredDocument>(
  query: string,
  documents: readonly T[],
  options: { mode?: RerankMode; limit?: number; deps?: CrossEncoderDeps } = {}
): Promise<RankedDocuments<T>> {
  const mode = options.mode ?? "production";
  const limit = options.limit ?? documents.length;
  const stageOrder = () => byStageOrder(documents).slice(0, limit);

  if (documents.length <= 1) {
    return { docs: documents.slice(0, limit), fellBack: false };
  }

  const config = readCrossEncoderConfig(options.deps?.env);
  if (!config) {
    if (mode === "benchmark") {
      return { docs: stageOrder(), fellBack: false, error: "reranker is not configured" };
    }
    return { docs: stageOrder(), fellBack: true, fallbackReason: "reranker is not configured" };
  }

  const deps = {
    fetch: options.deps?.fetch ?? defaultFetch,
    sleep: options.deps?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    now: options.deps?.now ?? Date.now,
  };
  const timeoutMs = mode === "benchmark" ? CROSS_ENCODER_BENCHMARK_TIMEOUT_MS : CROSS_ENCODER_PRODUCTION_TIMEOUT_MS;
  const attempts = mode === "benchmark" ? CROSS_ENCODER_MAX_ATTEMPTS : 1;
  const truncated = documents.map((doc) => doc.text.slice(0, CROSS_ENCODER_TEXT_CHARS));

  let failure = "cross-encoder request failed";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await pace(mode, deps);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
      const response = await deps.fetch(config.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: config.model,
          query,
          documents: truncated,
          top_n: truncated.length,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429 && mode === "benchmark" && attempt < attempts) {
        await deps.sleep(retryAfterMs(response.headers.get("retry-after"), deps.now()));
        continue;
      }
      if (!response.ok) {
        failure = `cross-encoder HTTP ${response.status}`;
        break;
      }
      const scores = parseRerankScores(await response.json(), documents.length);
      return { docs: orderByScore(documents, scores).slice(0, limit), fellBack: false };
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        failure = "cross-encoder timed out";
      } else if (err instanceof Error && err.message.startsWith("cross-encoder")) {
        failure = err.message;
      } else {
        failure = "cross-encoder request failed";
      }
      break;
    }
  }

  if (mode === "benchmark") {
    return { docs: stageOrder(), fellBack: false, error: failure };
  }
  const warn = options.deps?.warn ?? logWarn;
  warn("rerank_fallback", failure, {
    provider: config.provider,
    candidateCount: documents.length,
    timeoutMs,
  });
  return { docs: stageOrder(), fellBack: true, fallbackReason: failure };
}
