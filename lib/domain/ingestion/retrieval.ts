import {
  querySimilarDocuments,
  querySimilarDocumentsBypassRls,
  type QuerySimilarOptions,
  type SimilarDocument,
} from "@/lib/core/db";
import { currentEmbeddingIdentity, embedText } from "@/lib/domain/ingestion/embeddings";
import type { PermissionLevel } from "@/lib/security/auth";

export type { SimilarDocument };

export interface RetrieveSimilarOptions extends QuerySimilarOptions {
  /** Job deadline / shutdown cancellation, forwarded to the query embedding. */
  signal?: AbortSignal;
}

/**
 * Embeds the query, or reports that there is nothing to retrieve on.
 *
 * A blank query and an empty embedding both mean the dense leg cannot run, and
 * neither is an error — the caller returns no documents rather than throwing.
 */
async function embedQuery(
  queryText: string,
  options?: number | RetrieveSimilarOptions
): Promise<{ vector: number[]; identity: string } | null> {
  if (!queryText.trim()) {
    return null;
  }
  const identity = currentEmbeddingIdentity();
  const signal = typeof options === "number" ? undefined : options?.signal;
  const queryEmbedding = await embedText(queryText, signal);
  return queryEmbedding.length === 0 ? null : { vector: queryEmbedding, identity };
}

/**
 * RLS-scoped hybrid retrieval.
 *
 * Owns the embed step so that `lib/core/db.ts` stays a pure
 * persistence layer: it receives the finished vector and runs SQL.
 */
export async function retrieveSimilarDocuments(
  queryText: string,
  permissionLevel: PermissionLevel,
  options?: number | RetrieveSimilarOptions
): Promise<SimilarDocument[]> {
  const embedded = await embedQuery(queryText, options);
  if (!embedded) return [];
  return querySimilarDocuments(
    queryText,
    embedded.vector,
    embedded.identity,
    permissionLevel,
    options
  );
}

/**
 * Unrestricted hybrid retrieval for DLS evaluation (service-role / RLS bypass).
 * Never call this on a user-facing path — it returns every classification level.
 */
export async function retrieveSimilarDocumentsBypassRls(
  queryText: string,
  options?: number | RetrieveSimilarOptions
): Promise<SimilarDocument[]> {
  const embedded = await embedQuery(queryText, options);
  if (!embedded) return [];
  return querySimilarDocumentsBypassRls(queryText, embedded.vector, embedded.identity, options);
}
