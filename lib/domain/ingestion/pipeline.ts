// Document ingestion pipeline: ingestDocument stores a document whose text has
// already been extracted. It is the only corpus writer for new documents: HTTP
// upload, WhatsApp documents and the ingestion scripts all call it.
//
// Chunking lives in chunking.ts and the WhatsApp document processor in
// whatsappDocument.ts; callers import those modules directly.
//
// Embedding, including paced batch embedding, lives in
// lib/domain/ingestion/embeddings.ts, not here. PDF and DOCX
// parsing lives in parseChild.mjs, spawned by parseIsolate.ts, so this module
// does not load either parser. The retrieval path needs embedText on every RAG
// query — merging the two would put both parsers in the chat agent's module graph.

import {
  MANAGER_PERMISSION_LEVEL,
  type PermissionLevel,
} from "@/lib/security/auth";
import { randomUUID } from "node:crypto";
import { insertDocumentWithChunks } from "@/lib/core/db";
import {
  currentEmbeddingIdentity,
  embedChunksInBatches,
  MAX_CHUNKS_PER_DOCUMENT,
} from "@/lib/domain/ingestion/embeddings";
import {
  buildParentChildRecords,
  planParentChildChunks,
  type ChunkOptions,
} from "@/lib/domain/ingestion/chunking";

// -------------------------------------------------------------------------
// Upload extraction and ingestion
// -------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface UploadDocumentInput {
  filename: string;
  mimeType: string;
  /** Pre-extracted plain text (from extractTextFromUpload or callers that handle extraction themselves). */
  text: string;
  classificationLevel: PermissionLevel;
  uploadedByUserId: string;
  /** Must be L0 or L1 — used for write-path RLS. */
  uploadedByPermissionLevel: PermissionLevel;
  extraMetadata?: Record<string, unknown>;
  /** Override chunking parameters per document type (optional). */
  chunkOptions?: ChunkOptions;
  source?: string;
  /** Caller-supplied corpus id. HTTP upload uses the upload job id. */
  documentId?: string;
  /**
   * Idempotency key. A second attempt that already committed this value is
   * reported as already ingested instead of inserting another document.
   */
  externalMessageId?: string | null;
  /**
   * Stored file size. Defaults to `extraMetadata.original_size_bytes` when that
   * is a number.
   */
  sizeBytes?: number | null;
  /** Provenance checksum (WhatsApp supplies Meta's). */
  sha256?: string | null;
  /** WhatsApp media handle the file was downloaded from. */
  externalMediaId?: string | null;
  /** Sender phone for WhatsApp uploads. */
  uploadedByPhone?: string | null;
  /**
   * Metadata for the `ingested_documents` row. Defaults to `extraMetadata`,
   * which always goes onto every chunk.
   */
  documentMetadata?: Record<string, unknown>;
  /**
   * Cancellation from the caller — the HTTP request's own signal, so a client
   * that disconnects stops the embedding run instead of letting it finish and
   * bill for a document nobody is waiting on.
   */
  signal?: AbortSignal | null;
}

/**
 * The document produced more searchable chunks than a single ingestion may
 * embed. A caller-correctable condition (split the file), distinct from an
 * infrastructure failure, so the HTTP layer can answer it with a 4xx.
 */
export class DocumentLimitError extends Error {
  readonly chunkCount: number;
  readonly limit: number;

  constructor(chunkCount: number, limit: number) {
    super(`${chunkCount} chunks exceeds the ${limit}-chunk ceiling.`);
    this.name = "DocumentLimitError";
    this.chunkCount = chunkCount;
    this.limit = limit;
  }
}

export interface UploadDocumentResult {
  documentId: string;
  chunkCount: number;
  insertedChunkIds: string[];
  /**
   * True when `externalMessageId` was already committed by an earlier attempt:
   * nothing new was written and `documentId` is the existing document.
   */
  alreadyIngested: boolean;
}

// ---------------------------------------------------------------------------
// Core ingestion function
// ---------------------------------------------------------------------------

export async function ingestDocument(input: UploadDocumentInput): Promise<UploadDocumentResult> {
  if (!input.text.trim()) {
    throw new Error("Cannot ingest a document with no extractable text.");
  }
  if (input.uploadedByPermissionLevel > MANAGER_PERMISSION_LEVEL) {
    throw new Error("Corpus writes require L0 or L1.");
  }

  const documentId = input.documentId ?? randomUUID();

  // Small-to-big: children are embedded and searched, parents are what the LLM
  // reads back. Both carry the contextual header, because `content_tsv` is
  // generated from `content` and the lexical leg must see it too.
  const { parents, children, parentTexts, childTexts } = planParentChildChunks({
    text: input.text,
    filename: input.filename,
    classificationLevel: input.classificationLevel,
    chunkOptions: input.chunkOptions,
  });

  if (children.length === 0) {
    return { documentId, chunkCount: 0, insertedChunkIds: [], alreadyIngested: false };
  }

  // One ceiling for every source, applied to SEARCHABLE chunks because those are what cost embedding quota. Checked
  // before any network call, so an oversized file fails in milliseconds and
  // spends nothing.
  if (children.length > MAX_CHUNKS_PER_DOCUMENT) {
    throw new DocumentLimitError(children.length, MAX_CHUNKS_PER_DOCUMENT);
  }

  // Only the children are embedded; parents are stored with embedding = NULL.
  // The header is part of the embedded string, which is the point of contextual
  // enrichment — the vector encodes the document and section, not just the slice.
  // Embedded in paced slices rather than one request: a single call carrying
  // every chunk is itself what exceeds the provider's batch limit and quota.
  const vectors = await embedChunksInBatches(childTexts, input.signal);

  if (vectors.length !== children.length) {
    throw new Error(
      `Embedding count mismatch: got ${vectors.length}, expected ${children.length}.`
    );
  }

  const sizeBytes =
    input.sizeBytes !== undefined
      ? input.sizeBytes
      : typeof input.extraMetadata?.original_size_bytes === "number"
        ? input.extraMetadata.original_size_bytes
        : null;

  const result = await insertDocumentWithChunks({
    documentId,
    source: input.source ?? "upload_api",
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes,
    sha256: input.sha256 ?? null,
    externalMediaId: input.externalMediaId ?? null,
    externalMessageId: input.externalMessageId ?? null,
    uploadedByUserId: input.uploadedByUserId,
    uploadedByPhone: input.uploadedByPhone ?? null,
    classificationLevel: input.classificationLevel,
    writePermissionLevel: input.uploadedByPermissionLevel,
    documentMetadata: input.documentMetadata ?? input.extraMetadata ?? {},
    embeddingIdentity: currentEmbeddingIdentity(),
    // Parents first (FK order); insertDocumentWithChunks asserts the ordering.
    chunks: buildParentChildRecords({
      parents,
      children,
      parentTexts,
      childTexts,
      vectors,
      documentId,
      filename: input.filename,
      mimeType: input.mimeType,
      uploadedByUserId: input.uploadedByUserId,
      classificationLevel: input.classificationLevel,
      extra: {
        source: input.source ?? "upload_api",
        ...(input.extraMetadata ?? {}),
      },
    }),
  });

  return {
    documentId: result.documentId,
    // The searchable chunk count, which is what every caller reports and what
    // ingested_documents.chunk_count has always meant. Parents are storage for
    // the generation step, not corpus entries in their own right.
    chunkCount: children.length,
    insertedChunkIds: result.insertedChunkIds,
    alreadyIngested: result.alreadyIngested,
  };
}
