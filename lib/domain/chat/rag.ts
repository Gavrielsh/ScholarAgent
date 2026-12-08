// Baseline RAG — control configuration for comparative evaluation (proposal §6.2).
// Single DB-ranked retrieval -> single LLM call. A cross-encoder reorders that
// list only when RERANK_PROVIDER is configured; the default is off, so this
// path does not call out and evaluate_runner stays on the RLS-ranked list.
//
// Kept separate from lib/domain/chat/agent.ts: the orchestrator calls into this
// module, and scripts/eval/evaluate_runner.ts calls `runBaselineRagCore` directly
// without ever touching intent routing or the admin handlers.

import {
  ROLE_DESCRIPTIONS,
  type KnowledgeChunk,
  type PermissionLevel,
  type UserContext,
} from "@/lib/security/auth";
import { withAppRoleTransaction } from "@/lib/core/db";
import {
  retrieveSimilarDocuments,
  type SimilarDocument,
} from "@/lib/domain/retrieval/retrieval";
import { getLlmAdapter, type LlmMessage } from "@/lib/domain/chat/llm";
import {
  computeDls,
  startBaselineRagTrace,
  sumLlmCostUsd,
  type DlsResult,
  type LlmUsage,
} from "@/lib/core/telemetry";
import { logError, logInfo } from "@/lib/core/logger";
import { formatWhatsAppMarkdown } from "@/lib/domain/whatsapp/client";
import { MAX_HISTORY_TURNS, type ChatMessage } from "@/lib/domain/chat/session/context";
import { readUserMemory } from "@/lib/domain/chat/session/memoryWorker";
import {
  assembleFencedUserMessage,
  buildChitChatReplyHe,
  buildSystemDirectives,
  neutralizeContextFence,
  NO_AUTHORISED_CONTEXT,
  resolveUserName,
} from "@/lib/domain/chat/prompt";
import { readCrossEncoderConfig, rerankDocuments } from "@/lib/domain/retrieval/rerankProvider";

/**
 * Per-leg (vector / BM25) DB fetch depth, expressed as a multiple of the final
 * limit. Reciprocal Rank Fusion needs each leg deeper than the output to have
 * anything to fuse, but the previous flat 200 hauled ~40x more rows over the
 * wire than were ever used.
 */
const FUSION_DEPTH_MULTIPLIER = 4;
const MIN_FUSION_DEPTH = 20;

function isConversationMessage(message: ChatMessage): message is ChatMessage & {
  role: "user" | "assistant";
} {
  return message.role === "user" || message.role === "assistant";
}

export interface BaselineRagInput {
  /** Redacted + safety-screened. See lib/security/guardrails.ts. */
  query: string;
  userContext: UserContext;
  priorMessages?: ChatMessage[];
  retrievalLimit?: number;
  /** Job deadline / shutdown cancellation, forwarded to the generation call. */
  signal?: AbortSignal | null;
  /**
   * E.164 sender id, used to load the rolling memory from `user_memories`.
   *
   * Optional, and absent on purpose in the evaluation harness: `UserContext`
   * carries no phone number, so only the WhatsApp path can supply it. With it
   * unset no memory is read and the prompt is byte-identical to before this
   * feature existed, which keeps scripts/eval/evaluate_runner.ts comparable to the
   * recorded results in docs/experimental_results.md.
   */
  senderId?: string | null;
}

export interface BaselineRagCoreResult {
  answer: string;
  retrievedChunks: Array<{
    id: string;
    text: string;
    classificationLevel: PermissionLevel;
    similarity: number;
    rrfScore?: number;
  }>;
  dls: DlsResult;
  latencyMs: number;
  /** Provider-reported token usage of the generation call; absent for mock. */
  usage?: LlmUsage;
  /**
   * Estimated USD cost of this query's generation call (list price — see
   * `computeLlmCost`). Absent, never 0, when the provider reported no usage or
   * the model is unpriced. Excludes embedding and any background summarisation.
   */
  executionCostUsd?: number;
}

function toRetrievedChunks(docs: SimilarDocument[]): BaselineRagCoreResult["retrievedChunks"] {
  return docs.map((d) => ({
    id: d.id,
    text: d.text,
    classificationLevel: d.classificationLevel,
    similarity: d.similarity,
    rrfScore: d.rrfScore,
  }));
}
/**
 * Builds the search query sent to hybrid retrieval (vector + BM25).
 *
 * - For short follow-up messages (e.g., "אני צריך לכיתה ה"), prepends the most
 *   recent user turn from `priorMessages` so retrieval preserves the topic.
 * - Expands specific Hebrew grade mentions to the grade ranges commonly used
 *   in the corpus (א-ג, ד-ו, ז-ט) so matching activities are not missed.
 */
function buildRetrievalQuery(query: string, priorMessages: ChatMessage[]): string {
  const parts: string[] = [];

  if (query.trim().length < 80 && priorMessages.length > 0) {
    const lastUserMsg = [...priorMessages]
      .reverse()
      .find((m) => m.role === "user" && m.content.trim().length > 0);
    if (lastUserMsg) {
      parts.push(lastUserMsg.content.trim().slice(0, 200));
    }
  }

  parts.push(query.trim());

  if (/כית(?:ה|ות)\s*[אבג](?:\b|['"׳״]|$)/.test(query)) {
    parts.push("א-ג א'-ג'");
  } else if (/כית(?:ה|ות)\s*[דהו](?:\b|['"׳״]|$)/.test(query)) {
    parts.push("ד-ו ד'-ו'");
  } else if (/כית(?:ה|ות)\s*[זחט](?:\b|['"׳״]|$)/.test(query)) {
    parts.push("ז-ט ז'-ט'");
  }

  return parts.join(" ");
}

/** Core RAG — no audit log; call recordBaselineRagMetrics after WhatsApp send. */
export async function runBaselineRagCore(input: BaselineRagInput): Promise<BaselineRagCoreResult> {
  const {
    query,
    userContext,
    priorMessages = [],
    retrievalLimit = 5,
    signal,
    senderId,
  } = input;
  const startMs = Date.now();

  const trace = await startBaselineRagTrace({
    userId: userContext.userId,
    queryChars: query.length,
    permissionLevel: userContext.permissionLevel,
  });

  // RLS-scoped retrieval: the database enforces classification_level access control via
  // withRlsTransaction. querySimilarDocumentsBypassRls MUST NEVER be called on any
  // user-facing code path — only the evaluation pipeline may use it for DLS baselining.
  //
  // `limit` is pushed down to the DB so RRF ordering and truncation both happen at the
  // query layer. With the reranker off, nothing is re-sorted afterwards. When it is
  // on, only this already-authorized list is reordered, after the DLS strip.
  const retrievalQuery = buildRetrievalQuery(query, priorMessages);
  const docs = await retrieveSimilarDocuments(retrievalQuery, userContext.permissionLevel, {
    limit: retrievalLimit,
    overfetch: Math.max(retrievalLimit * FUSION_DEPTH_MULTIPLIER, MIN_FUSION_DEPTH),
    signal: signal ?? undefined,
  });
  trace.retrievalSpan.end({
    chunkIds: docs.map((d) => d.id),
    fusedCount: docs.length,
  });

  let retrievedChunks = toRetrievedChunks(docs);

  // Compute live DLS against the actually returned chunks so that any DB-level RLS
  // misconfiguration surfaces immediately in metrics rather than being silently hidden.
  const dlsChunks: KnowledgeChunk[] = retrievedChunks.map((c) => ({
    id: c.id,
    content: c.text,
    classificationLevel: c.classificationLevel,
  }));
  const dls = computeDls(userContext, dlsChunks);

  if (!dls.passed) {
    // Defence-in-depth: if RLS somehow leaked unauthorised chunks, strip them here
    // before they reach the LLM context, and log a hard error for investigation.
    logError("baseline_rag.rls_dls_violation", new Error("DLS > 0 detected"), {
      userId: userContext.userId,
      permissionLevel: userContext.permissionLevel,
      dlsScore: dls.score,
      unauthorizedChunks: dls.unauthorizedChunks,
    });
    retrievedChunks = retrievedChunks.filter(
      (c) => userContext.permissionLevel <= c.classificationLevel
    );
  }

  // The provider sees only chunks RLS already returned. A failure keeps RRF order.
  if (readCrossEncoderConfig() && retrievedChunks.length > 1) {
    const ranked = await rerankDocuments(query, retrievedChunks, {
      mode: "production",
      limit: retrievedChunks.length,
    });
    retrievedChunks = ranked.docs;
  }

  const rawContext = retrievedChunks
    .map((d, i) => `[${i + 1}] ${neutralizeContextFence(d.text)}`)
    .join("\n\n");

  const contextBlock = rawContext.trim() !== "" ? rawContext : NO_AUTHORISED_CONTEXT;

  const adapter = getLlmAdapter();

  // Rolling memory: everything older than the sliding window below, condensed
  // by the background worker into a few lines. Read here rather than passed in
  // so every caller that has a senderId gets it without extra wiring; absent a
  // senderId this is a no-op and nothing is read. Never throws — readUserMemory
  // swallows its own failures, because standing context is an enhancement and
  // must not cost the user their answer.
  const rollingMemory = senderId ? await readUserMemory(senderId) : null;

  // Sliding window: only the last few turns are replayed. Sending the full history
  // inflates the prompt on every message, which directly degrades TTFT and cost.
  const conversationContext: LlmMessage[] = priorMessages
    .filter(isConversationMessage)
    .slice(-MAX_HISTORY_TURNS)
    .map((message) => ({
      role: message.role,
      content: neutralizeContextFence(message.content),
    }));

  const llmMessages: LlmMessage[] = [
    {
      role: "system",
      content: buildSystemDirectives({
        roleName: userContext.roleName,
        roleDescription: ROLE_DESCRIPTIONS[userContext.permissionLevel] || "",
        chitChatReplyHe: buildChitChatReplyHe(resolveUserName(userContext)),
      }),
    },
    ...conversationContext,
    {
      // The retrieved corpus text and the rolling memory are both fenced as
      // untrusted passive data (rule 8). The question stays outside the fences.
      // Fence tags inside the question are rewritten on a copy; retrieval above
      // still uses the original `query`.
      //
      // Both go in the user message rather than a second system message: the
      // Anthropic adapter folds system content into a single `system` field, so
      // an extra system message is not reliably delivered across providers.
      role: "user",
      content: assembleFencedUserMessage({
        query,
        contextBlock,
        memory: rollingMemory,
      }),
    },
  ];

  const genTrace = trace.attachLlmGeneration({
    messageCount: llmMessages.length,
    roles: llmMessages.map((message) => message.role),
  });
  let usage: LlmUsage | undefined;
  const generated = await adapter.generateText({
    messages: llmMessages,
    temperature: 0.3,
    // Cancels the generation if the job deadline expires or the worker is
    // draining, so a doomed job stops paying for tokens it cannot deliver.
    signal,
    onUsage: (u) => {
      usage = u;
    },
  });
  const answer = formatWhatsAppMarkdown(generated);
  genTrace.end({ answerChars: answer.length, usage });

  const executionCostUsd = usage ? sumLlmCostUsd([usage]) : undefined;
  const latencyMs = Date.now() - startMs;
  trace.endRoot({
    chunkIds: retrievedChunks.map((c) => c.id),
    latencyMs,
    answerChars: answer.length,
    executionCostUsd,
  });

  return { answer, retrievedChunks, dls, latencyMs, usage, executionCostUsd };
}

async function insertRagAuditLog(row: {
  query: string;
  userId: string;
  retrievedChunkIds: string[];
  latencyMs: number;
}): Promise<void> {
  await withAppRoleTransaction((client) =>
    client.query(
      `INSERT INTO audit_logs (query, user_id, retrieved_chunk_ids, latency_ms)
       VALUES ($1, $2, $3::uuid[], $4)`,
      [row.query, row.userId, row.retrievedChunkIds, row.latencyMs]
    )
  );
}

export async function recordBaselineRagMetrics(input: {
  query: string;
  userContext: UserContext;
  result: BaselineRagCoreResult;
}): Promise<void> {
  try {
    await insertRagAuditLog({
      query: input.query,
      userId: input.userContext.userId,
      retrievedChunkIds: input.result.retrievedChunks.map((c) => c.id),
      latencyMs: input.result.latencyMs,
    });
    // Per-query spend goes to the structured log (and Langfuse, via the trace)
    // rather than to audit_logs: that table is append-only and RLS-adjacent, and
    // a schema change there is not warranted for an estimate.
    if (input.result.usage) {
      logInfo("baseline_rag.llm_cost", "Per-query LLM usage and estimated cost.", {
        userId: input.userContext.userId,
        model: input.result.usage.model,
        promptTokens: input.result.usage.promptTokens,
        completionTokens: input.result.usage.completionTokens,
        executionCostUsd: input.result.executionCostUsd ?? null,
      });
    }
  } catch (err) {
    logError("baseline_rag.audit_log_insert_failed", err, { userId: input.userContext.userId });
  }
}
