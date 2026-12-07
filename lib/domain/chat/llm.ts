// LLM provider factory.
//
// All four providers speak raw HTTP through the shared fetchWithTimeout helper —
// this repo depends on no vendor SDK — so merging them costs nothing at import
// time. Every API key is read inside generateText(), never at module scope, and
// getLlmAdapter() constructs exactly one adapter for the configured provider.
// Importing this module therefore reads no credentials and opens no connection.

import {
  abortableSleep,
  fetchTextWithTimeout,
  isHttpTimeoutError,
  parseJsonBody,
  type FetchWithTimeoutOptions,
  type HttpTextResponse,
} from "@/lib/core/http/fetchWithTimeout";
import { logWarn } from "@/lib/core/logger";
import { parsePositiveInt } from "@/lib/core/env";
import type { LlmUsage } from "@/lib/core/telemetry";

// -------------------------------------------------------------------------
// Retry
// -------------------------------------------------------------------------

/**
 * Short, capped backoff for a provider call — same retry rule
 * lib/domain/ingestion/embeddings.ts already applies to Gemini embedding
 * calls (retry 429, 5xx, or our own timeout; never a 4xx, which is
 * deterministic), scaled down to 2 retries / ≤2s of backoff so a transient
 * throttle cannot blow the chat job's 90s deadline
 * (lib/domain/whatsapp/worker.ts). Before this, none of the three adapters
 * retried at all: a single 429 failed the whole BullMQ attempt and cost its
 * exponential backoff — up to tens of seconds — for a blip a quick retry
 * would likely have absorbed in under a second.
 */
const LLM_RETRY_DELAYS_MS = [500, 1500] as const;

function isRetryableLlmStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function llmAttemptLimit(attempts: number | undefined): number {
  const fallback = LLM_RETRY_DELAYS_MS.length + 1;
  if (attempts === undefined) return fallback;
  if (!Number.isInteger(attempts) || attempts < 1) return 1;
  return Math.min(attempts, fallback);
}

/**
 * `fetchTextWithTimeout`, retried on the same transient failures. Returns the
 * response as-is — including a final non-2xx — once attempts are exhausted or
 * the failure is not retryable, so every caller keeps its own `!response.ok`
 * handling and error message exactly as before this retry was added.
 * `maxAttempts` includes the first call. The default is 3. `1` does not retry.
 */
async function fetchLlmWithRetry(
  url: string,
  options: FetchWithTimeoutOptions,
  label: string,
  maxAttempts = LLM_RETRY_DELAYS_MS.length + 1
): Promise<HttpTextResponse> {
  const delays = LLM_RETRY_DELAYS_MS.slice(0, Math.max(0, maxAttempts - 1));
  for (let attempt = 0; ; attempt++) {
    const moreAttempts = attempt < delays.length;
    try {
      const response = await fetchTextWithTimeout(url, { ...options, label });
      if (
        !response.ok &&
        moreAttempts &&
        isRetryableLlmStatus(response.status) &&
        !options.signal?.aborted
      ) {
        logWarn("llm_call_retry", `HTTP ${response.status}`, {
          label,
          attempt: attempt + 1,
          delayMs: delays[attempt],
        });
        await abortableSleep(delays[attempt], options.signal);
        continue;
      }
      return response;
    } catch (err) {
      if (!moreAttempts || !isHttpTimeoutError(err) || options.signal?.aborted) throw err;
      logWarn("llm_call_retry", err instanceof Error ? err.message : String(err), {
        label,
        attempt: attempt + 1,
        delayMs: delays[attempt],
      });
      await abortableSleep(delays[attempt], options.signal);
    }
  }
}

// -------------------------------------------------------------------------
// Shared types
// -------------------------------------------------------------------------

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** JSON-schema fragment for providers that support structured output natively. */
export type ResponseSchema = Record<string, unknown>;

export interface GenerateTextInput {
  messages: LlmMessage[];
  temperature?: number;
  model?: string;
  responseSchema?: ResponseSchema;
  /**
   * Cancellation from the surrounding unit of work (BullMQ job deadline,
   * worker shutdown). Providers must forward this to their HTTP call so a
   * cancelled job stops paying for tokens it will never deliver.
   */
  signal?: AbortSignal | null;
  /** Per-call override of the default 15s HTTP deadline. */
  timeoutMs?: number;
  /**
   * HTTP attempts, including the first. Defaults to 3 (two retries on 429,
   * 5xx, and our own timeout). `1` performs a single attempt. The groundedness
   * judge sets this so a failed judge is recorded and not retried.
   */
  attempts?: number;
  /**
   * Called once per successful provider call with the token counts the provider
   * reported, so a caller can price the query (`estimateLlmCostUsd`). Never
   * called by the mock adapter or when the response carries no usage block. A
   * throwing callback is swallowed — telemetry must not cost anyone an answer.
   */
  onUsage?: (usage: LlmUsage) => void;
}

/** Reports usage to the caller's callback, isolating the call from its failures. */
function reportUsage(
  input: GenerateTextInput,
  model: string,
  promptTokens: unknown,
  completionTokens: unknown
): void {
  if (!input.onUsage) return;
  if (typeof promptTokens !== "number" || typeof completionTokens !== "number") return;
  try {
    input.onUsage({ model, promptTokens, completionTokens });
  } catch (err) {
    logWarn("llm_usage_callback_failed", err instanceof Error ? err.message : String(err), {
      model,
    });
  }
}

export interface LlmAdapter {
  generateText(input: GenerateTextInput): Promise<string>;
}

// -------------------------------------------------------------------------
// Mock provider
// -------------------------------------------------------------------------

export class MockLlmAdapter implements LlmAdapter {
  async generateText(input: GenerateTextInput): Promise<string> {
    const lastUserMessage = [...input.messages].reverse().find((m) => m.role === "user");
    const mission = lastUserMessage?.content ?? "No mission found.";

    // Deterministic on purpose: the mock is what CI and the offline test paths
    // run against, so its output must depend only on the input.
    return [
      "Decision-Support Draft:",
      mission.slice(0, 500),
      "",
      "This is a mock LLM response. Switch LLM_PROVIDER to `openai` to enable real generation.",
    ].join("\n");
  }
}

// -------------------------------------------------------------------------
// OpenAI provider
// -------------------------------------------------------------------------

interface OpenAiChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class OpenAiAdapter implements LlmAdapter {
  async generateText(input: GenerateTextInput): Promise<string> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("Missing OPENAI_API_KEY environment variable.");
    }

    const model = input.model ?? "gpt-4o-mini";
    const label = `OpenAI(${model})`;

    const response = await fetchLlmWithRetry(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: input.messages,
          temperature: input.temperature ?? 0.2,
        }),
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      },
      label,
      llmAttemptLimit(input.attempts)
    );

    if (!response.ok) {
      throw new Error(`OpenAI request failed: ${response.status} ${response.body}`);
    }

    const json = parseJsonBody<OpenAiChatCompletionResponse>(response.body, label);
    reportUsage(input, model, json.usage?.prompt_tokens, json.usage?.completion_tokens);
    return json.choices?.[0]?.message?.content?.trim() ?? "";
  }
}

// -------------------------------------------------------------------------
// Gemini provider
// -------------------------------------------------------------------------

interface GeminiContent {
  role: "user" | "model";
  parts: Array<{ text: string }>;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    /** Reasoning tokens: billed as output but not part of candidatesTokenCount. */
    thoughtsTokenCount?: number;
  };
}

// Maps our internal roles to Gemini's role format.
// Gemini enforces strict user→model alternation and rejects empty text parts.
// This function merges consecutive same-role turns and guards every edge case.
function buildGeminiContents(input: GenerateTextInput): {
  systemInstruction: string | null;
  contents: GeminiContent[];
} {
  const systemParts = input.messages.filter((m) => m.role === "system");
  const nonSystemMessages = input.messages.filter((m) => m.role !== "system");

  const systemInstruction =
    systemParts.length > 0 ? systemParts.map((m) => m.content).join("\n") : null;

  const contents: GeminiContent[] = [];

  for (const m of nonSystemMessages) {
    const geminiRole: "user" | "model" = m.role === "assistant" ? "model" : "user";

    // Gemini rejects empty text parts with a 400; substitute a safe placeholder.
    const safeContent =
      m.content.trim() === "" ? "[Empty message / No context]" : m.content;

    const last = contents[contents.length - 1];
    if (last && last.role === geminiRole) {
      // Merge consecutive same-role turns — Gemini requires strict alternation.
      last.parts.push({ text: safeContent });
    } else {
      contents.push({ role: geminiRole, parts: [{ text: safeContent }] });
    }
  }

  // Gemini requires the conversation to start with a user turn.
  if (contents.length > 0 && contents[0].role === "model") {
    contents.unshift({ role: "user", parts: [{ text: "[Conversation Start]" }] });
  }

  return { systemInstruction, contents };
}

export class GeminiAdapter implements LlmAdapter {
  async generateText(input: GenerateTextInput): Promise<string> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("Missing GEMINI_API_KEY environment variable.");
    }
    const model = input.model ?? process.env.GEMINI_MODEL ?? "gemini-3.5-flash";
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const { systemInstruction, contents } = buildGeminiContents(input);

    const payload: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: input.temperature ?? 0.2,
      },
    };

    if (systemInstruction) {
      payload.systemInstruction = {
        parts: [{ text: systemInstruction }],
      };
    }

    if (input.responseSchema) {
      payload.generationConfig = {
        ...(payload.generationConfig as Record<string, unknown>),
        response_mime_type: "application/json",
        response_schema: input.responseSchema,
      };
    }

    // `label` is mandatory here: the endpoint carries ?key=<GEMINI_API_KEY>, and
    // the default label would otherwise put a live credential into error strings.
    const label = `Gemini(${model})`;

    const response = await fetchLlmWithRetry(
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      },
      label,
      llmAttemptLimit(input.attempts)
    );

    if (!response.ok) {
      throw new Error(`Gemini request failed: ${response.status} ${response.body}`);
    }

    const json = parseJsonBody<GeminiResponse>(response.body, label);
    const usage = json.usageMetadata;
    reportUsage(
      input,
      model,
      usage?.promptTokenCount,
      typeof usage?.candidatesTokenCount === "number"
        ? usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0)
        : undefined
    );
    return json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "";
  }
}

// -------------------------------------------------------------------------
// Claude provider
// -------------------------------------------------------------------------

// Claude adapter — Anthropic Messages API (thesis comparison: commercial closed-source LLM).
// Uses raw fetch to match the pattern of all other providers in this codebase.
// Docs: https://docs.anthropic.com/en/api/messages

// Claude 5 family. The thesis reports model-comparison results, so the arms
// must name the current frontier rather than whichever generation was current
// when the proposal was written — a faithfulness number on a superseded model
// dates the finding rather than supporting it.
const DEFAULT_MODEL = "claude-sonnet-4-6";
/** Lightweight model for fast intent-classification calls. */
const DEFAULT_FAST_MODEL = "claude-haiku-4-5";
const ANTHROPIC_VERSION = "2023-06-01";
const ENDPOINT = "https://api.anthropic.com/v1/messages";

/**
 * Generic aliases used by evaluation runners or configs, plus the superseded
 * ids. The old ids stay mapped so an older config or a recorded run keeps
 * resolving instead of failing against the API.
 *
 * A Map rather than an object literal: the lookup key is whatever the caller
 * passed, and an object would resolve "constructor" or "toString" to an
 * inherited member instead of missing.
 */
const MODEL_ALIASES = new Map<string, string>([
  ["claude", DEFAULT_MODEL],
  ["claude-3-5-sonnet", DEFAULT_MODEL],
  ["claude-sonnet-4-6", DEFAULT_MODEL],
  ["claude-fast", DEFAULT_FAST_MODEL],
  ["claude-3-haiku", DEFAULT_FAST_MODEL],
  ["claude-haiku-4-5-20251001", DEFAULT_FAST_MODEL],
]);

interface AnthropicRequestMessage {
  role: "user" | "assistant";
  content: string;
}

interface AnthropicResponseContent {
  type: string;
  text?: string;
}

interface AnthropicErrorBody {
  error?: {
    type?: string;
    message?: string;
  };
}

interface AnthropicResponse {
  content?: AnthropicResponseContent[];
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { type: string; message: string };
}

/**
 * Separates system-role messages (Anthropic top-level `system` param) from
 * the conversational turns (Anthropic `messages` array, roles user|assistant only).
 */
function buildAnthropicPayload(
  input: GenerateTextInput,
  model: string
): Record<string, unknown> {
  const systemParts = input.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content);

  const conversationMessages: AnthropicRequestMessage[] = input.messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    }));

  const payload: Record<string, unknown> = {
    model,
    messages: conversationMessages,
    max_tokens: parsePositiveInt(process.env.CLAUDE_MAX_TOKENS, 4096),
    temperature: input.temperature ?? 0.2,
  };

  if (systemParts.length > 0) {
    let systemText = systemParts.join("\n");
    // When the caller requests structured JSON output, reinforce the format in
    // the system prompt since the Anthropic API does not accept a response_schema
    // parameter directly (unlike Gemini).
    if (input.responseSchema) {
      systemText +=
        "\n\nIMPORTANT: Your response MUST be valid JSON only — no prose, no markdown fences.";
    }
    payload.system = systemText;
  }

  return payload;
}

/**
 * Parses Anthropic's JSON error body and returns a human-readable detail string.
 * Falls back to the raw text if the body is not valid JSON.
 */
function parseAnthropicError(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as AnthropicErrorBody;
    const { type, message } = parsed.error ?? {};
    if (message) {
      return type ? `[${type}] ${message}` : message;
    }
  } catch {
    // body is plain text — use as-is
  }
  return bodyText;
}

export class ClaudeAdapter implements LlmAdapter {
  async generateText(input: GenerateTextInput): Promise<string> {
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        "Missing ANTHROPIC_API_KEY environment variable. " +
          "Set it before using the Claude provider."
      );
    }

    // Resolve the incoming model parameter to an official Anthropic model string.
    const requested =
      input.model?.trim() ?? process.env.CLAUDE_MODEL?.trim() ?? DEFAULT_MODEL;
    const modelRequested = MODEL_ALIASES.get(requested.toLowerCase()) ?? requested;

    const payload = buildAnthropicPayload(input, modelRequested);

    const label = `Anthropic(${modelRequested})`;

    const response = await fetchLlmWithRetry(
      ENDPOINT,
      {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      },
      label,
      llmAttemptLimit(input.attempts)
    );

    if (!response.ok) {
      const detail = parseAnthropicError(response.body);
      throw new Error(
        `Anthropic Claude request failed: HTTP ${response.status} | model="${modelRequested}" | ${detail}`
      );
    }

    const json = parseJsonBody<AnthropicResponse>(response.body, label);
    reportUsage(input, modelRequested, json.usage?.input_tokens, json.usage?.output_tokens);
    return json.content?.find((c) => c.type === "text")?.text?.trim() ?? "";
  }
}

/** Reads an env var, trimmed; unset, empty, or whitespace-only yields the fallback. */
function envOrDefault(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

/** Read once at module load; `resolveFastModel` returns it for the Claude provider. */
export const CLAUDE_FAST_MODEL = envOrDefault("CLAUDE_FAST_MODEL", DEFAULT_FAST_MODEL);

/**
 * Cheap/fast model tier, used by the L0/L1 chat-history summarisers and by the
 * rolling-memory worker.
 *
 * Lives here rather than in agent.ts because agent.ts imports from
 * lib/domain/chat/session/*, so a session module reaching back for this would
 * close an `agent -> session -> agent` cycle — the same hazard that keeps
 * ChatMessage in session/context.ts, which imports neither agent nor rag (see
 * CLAUDE.md). llm.ts already owns every
 * other model-name decision and imports nothing from agent or session.
 */
export function resolveFastModel(): string {
  const provider = (process.env.LLM_PROVIDER ?? "mock").toLowerCase();
  const explicit = process.env.LLM_FAST_MODEL?.trim();
  if (explicit) return explicit;

  switch (provider) {
    case "openai":
      return "gpt-4o-mini";
    case "gemini":
      return envOrDefault("GEMINI_FAST_MODEL", "gemini-3.5-flash");
    case "claude":
      return CLAUDE_FAST_MODEL;
    default:
      return "mock-fast";
  }
}

// -------------------------------------------------------------------------
// Factory
// -------------------------------------------------------------------------

let cachedAdapter: LlmAdapter | null = null;
let cachedProvider: string | null = null;

function createLlmAdapter(provider: string): LlmAdapter {
  switch (provider) {
    case "openai":
      return new OpenAiAdapter();
    case "gemini":
      return new GeminiAdapter();
    case "claude":
      return new ClaudeAdapter();
    case "mock":
    default:
      return new MockLlmAdapter();
  }
}

/** Returns a module-scoped singleton LLM adapter for the configured provider. */
export function getLlmAdapter(): LlmAdapter {
  const provider = (process.env.LLM_PROVIDER ?? "mock").toLowerCase();

  if (cachedAdapter && cachedProvider === provider) {
    return cachedAdapter;
  }

  cachedProvider = provider;
  cachedAdapter = createLlmAdapter(provider);
  return cachedAdapter;
}
