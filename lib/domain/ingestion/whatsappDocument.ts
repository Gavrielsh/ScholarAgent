// WhatsApp document ingestion: authorise the sender, download, parse, chunk,
// embed, store, and reply. Loaded by the document worker's job processor.

import { redactPii } from "@/lib/security/guardrails";
import {
  isElevatedRole,
  lookupUserByPhone,
  redactPhone,
  type UserContext,
} from "@/lib/security/auth";
import { randomUUID } from "node:crypto";
import {
  insertDocumentWithChunks,
  isUniqueViolation,
  type DocumentChunkRecord,
} from "@/lib/core/db";
import { TerminalNotifyError, UserNotifiedFailureError } from "@/lib/core/queue";
import { isAbortError, isHttpTimeoutError } from "@/lib/core/http";
import {
  currentEmbeddingIdentity,
  embedChunksInBatches,
  MAX_CHUNKS_PER_DOCUMENT,
} from "@/lib/domain/ingestion/embeddings";
import {
  DocumentParseError,
  EXTRACTION_FAILED_MESSAGE,
  extractTextFromUpload,
  isSizeParseCode,
} from "@/lib/domain/ingestion/parseIsolate";
import {
  UPLOAD_TOO_LARGE_MESSAGE,
  UPLOAD_UNSUPPORTED_MESSAGE,
} from "@/lib/domain/ingestion/uploadJob";
import {
  buildParentChildRecords,
  chunkTextParentChild,
  resolveClassificationLevel,
  withContextualHeader,
  type ChildChunk,
  type Chunk,
} from "@/lib/domain/ingestion/chunking";

import { logError, logInfo, logWarn } from "@/lib/core/logger";
import {
  downloadWhatsAppMedia,
  isRetryableMediaError,
  sendWhatsAppTextMessage,
  UNAUTHORIZED_NUMBER_MESSAGE,
  WhatsAppMediaError,
} from "@/lib/domain/whatsapp/client";
import { dispatchOutbound, whatsAppOutboxEnabled } from "@/lib/domain/whatsapp/dispatch";
import type { DeliveryResult, OutboxKind } from "@/lib/domain/whatsapp/outbox";
import type { ParsedInboundDocumentEvent } from "@/lib/domain/whatsapp/types";

// -------------------------------------------------------------------------
// WhatsApp document ingestion processor
// -------------------------------------------------------------------------

// ── Replies ────────────────────────────────────────────────────────────────
const DOCUMENT_RECEIPT_MESSAGE = "המסמך התקבל ונכנס לתור עיבוד.";
const SUCCESS_MESSAGE = "המסמך עובד בהצלחה וזמין במערכת.";
const FAILURE_MESSAGE = "עיבוד המסמך נכשל. אפשר לנסות לשלוח אותו שוב בעוד מספר דקות.";
const PERMISSION_DENIED_MESSAGE =
  "אין לך הרשאה להוסיף מסמכים למאגר הידע. הפעולה שמורה לצוות מטה (L0) ולמנהלות הכשרה (L1).";
const NO_TEXT_MESSAGE =
  "לא נמצא במסמך טקסט שניתן לחלץ. ייתכן שמדובר בסריקה או בתמונה ללא שכבת טקסט.";

export interface DocumentIngestionContext {
  /** 1-based index of the attempt currently executing. */
  attempt: number;
  /** Total attempts configured on the job (`job.opts.attempts`). */
  maxAttempts: number;
  /** Fires on job deadline or worker shutdown; forwarded to every network call. */
  signal: AbortSignal;
}

/**
 * A failure the sender caused and can fix (wrong file type, scanned PDF, file
 * too big). Answered immediately with a specific message and never retried —
 * three attempts at parsing the same image-only PDF produce the same result
 * three times and delay the explanation the admin needs.
 */
class DocumentIngestionUserError extends Error {
  readonly reply: string;

  constructor(reply: string, detail: string) {
    super(detail);
    this.name = "DocumentIngestionUserError";
    this.reply = reply;
  }
}

async function deliverDoc(
  event: ParsedInboundDocumentEvent,
  kind: OutboxKind,
  body: string,
  ctx: DocumentIngestionContext,
  signal: AbortSignal | null
): Promise<DeliveryResult> {
  const messageId = event.messageId;
  if (!messageId || !whatsAppOutboxEnabled()) {
    await sendWhatsAppTextMessage({ to: event.senderId, body, signal });
    return "sent";
  }
  return dispatchOutbound({
    key: `${messageId}:${kind}`,
    senderId: event.senderId,
    kind,
    body,
    inboxMessageId: messageId,
    finalAttempt: ctx.attempt >= ctx.maxAttempts,
    signal,
  });
}

/**
 * Authorisation gate.
 *
 * Runs here rather than in the webhook route on purpose: the route must ACK
 * within a couple of seconds or Meta redelivers, and a `users` lookup is a
 * Postgres round trip. The route ACKs 200 unconditionally; the decision to
 * accept or refuse the document is made on this side of the queue.
 *
 * A refusal carries the delivery result. An unknown number is told
 * `unauthorized` and never receives the queued receipt. A registered sender
 * who may not upload is told `doc-denied`, also with no receipt.
 */
async function authorizeSender(
  event: ParsedInboundDocumentEvent,
  ctx: DocumentIngestionContext
): Promise<{ ok: true; user: UserContext } | { ok: false; delivery: DeliveryResult }> {
  // A UserRegistryDbError propagates on purpose: Postgres being unreachable is
  // transient, so BullMQ should retry silently rather than tell an admin they
  // lack permission they actually have.
  const user = await lookupUserByPhone(event.senderId);

  if (!user) {
    const delivery = await deliverDoc(
      event,
      "unauthorized",
      UNAUTHORIZED_NUMBER_MESSAGE,
      ctx,
      ctx.signal
    );
    return { ok: false, delivery };
  }

  if (!isElevatedRole(user.permissionLevel)) {
    logWarn(
      "document_ingestion_permission_denied",
      "Non-admin attempted to upload a document via WhatsApp.",
      {
        senderId: redactPhone(event.senderId),
        messageId: event.messageId,
        permissionLevel: user.permissionLevel,
        filename: event.filename,
      }
    );
    const delivery = await deliverDoc(
      event,
      "doc-denied",
      PERMISSION_DENIED_MESSAGE,
      ctx,
      ctx.signal
    );
    return { ok: false, delivery };
  }

  return { ok: true, user };
}

function userParseError(err: DocumentParseError): DocumentIngestionUserError {
  if (err.code === "unsupported") {
    return new DocumentIngestionUserError(UPLOAD_UNSUPPORTED_MESSAGE, err.message);
  }
  if (err.code === "mismatch") {
    return new DocumentIngestionUserError(err.message, err.message);
  }
  if (isSizeParseCode(err.code)) {
    return new DocumentIngestionUserError(UPLOAD_TOO_LARGE_MESSAGE, err.message);
  }
  return new DocumentIngestionUserError(EXTRACTION_FAILED_MESSAGE, err.message);
}

/** Download → parse → redact → chunk. Throws `DocumentIngestionUserError` on bad input. */
async function extractChunks(
  event: ParsedInboundDocumentEvent,
  ctx: DocumentIngestionContext
): Promise<{
  parents: Chunk[];
  children: ChildChunk[];
  sizeBytes: number;
  sha256: string | null;
}> {
  let media;
  try {
    media = await downloadWhatsAppMedia(event.mediaId, { signal: ctx.signal });
  } catch (err) {
    // Meta rejecting the media id (expired handle, 4xx) will not change on a
    // retry, so it is turned into a terminal answer instead of burning attempts.
    if (err instanceof WhatsAppMediaError && !isRetryableMediaError(err)) {
      throw new DocumentIngestionUserError(UPLOAD_TOO_LARGE_MESSAGE, err.message);
    }
    throw err;
  }

  // Same extractor the HTTP upload route and the CLI use. PDF and DOCX run in
  // a child process; a failure of that child is a property of the file.
  let rawText: string;
  try {
    rawText = await extractTextFromUpload(media.bytes, event.mimeType, ctx.signal);
  } catch (err) {
    if (err instanceof DocumentParseError) {
      if (err.retryable) throw err;
      throw userParseError(err);
    }
    throw err;
  }

  if (!rawText.trim()) {
    throw new DocumentIngestionUserError(
      NO_TEXT_MESSAGE,
      `No extractable text in ${event.filename} (${event.mimeType}).`
    );
  }

  // REUSE: redactPii before anything is embedded, logged, or persisted.
  // chunkText redacts again internally; that is idempotent, and doing it here
  // means the length/emptiness checks below run on already-masked text.
  const redacted = redactPii(rawText);

  // REUSE: the Hebrew/Latin-aware semantic chunker, in small-to-big mode.
  const { parents, children } = chunkTextParentChild(redacted);

  if (children.length === 0) {
    throw new DocumentIngestionUserError(
      NO_TEXT_MESSAGE,
      `Chunking produced nothing usable for ${event.filename}.`
    );
  }

  // The ceiling counts SEARCHABLE chunks, so it keeps its original meaning
  // after parent/child chunking. Children are ~400 chars against the previous
  // ~1500, so a document near the old limit now yields roughly 3.5x as many —
  // the cap is applied to children deliberately, as that is what drives
  // embedding cost and index size.
  if (children.length > MAX_CHUNKS_PER_DOCUMENT) {
    throw new DocumentIngestionUserError(
      UPLOAD_TOO_LARGE_MESSAGE,
      `${children.length} chunks exceeds the ${MAX_CHUNKS_PER_DOCUMENT}-chunk ceiling.`
    );
  }

  return {
    parents,
    children,
    sizeBytes: media.sizeBytes,
    sha256: media.sha256 ?? event.sha256,
  };
}

/** Happy path. Throws on any failure; `processDocumentIngestion` owns the policy. */
async function handleDocumentIngestion(
  event: ParsedInboundDocumentEvent,
  ctx: DocumentIngestionContext
): Promise<DeliveryResult> {
  // ── STEP 1: identity + RBAC ───────────────────────────────────────────────
  const auth = await authorizeSender(event, ctx);
  if (!auth.ok) return auth.delivery;
  const user = auth.user;

  // The queued receipt is a progress note. It does not finish the inbox row.
  // A retry resumes the same key, so a receipt that already went out is not sent twice.
  await deliverDoc(event, "doc-receipt", DOCUMENT_RECEIPT_MESSAGE, ctx, ctx.signal);

  const classificationLevel = resolveClassificationLevel(event.caption, user.permissionLevel);

  // ── STEP 2: download, parse, redact, chunk ────────────────────────────────
  const { parents, children, sizeBytes, sha256 } = await extractChunks(event, ctx);

  // Contextual header, applied before embedding and stored as part of `content`
  // so the generated `content_tsv` carries it into the lexical leg too.
  const headerContext = { filename: event.filename, classificationLevel };
  const parentTexts = parents.map((chunk) => withContextualHeader(chunk, headerContext));
  const childTexts = children.map((chunk) => withContextualHeader(chunk, headerContext));

  // ── STEP 3: embed in rate-limit-friendly batches ──────────────────────────
  // Children only — parent rows are stored with embedding = NULL.
  const vectors = await embedChunksInBatches(childTexts, ctx.signal);

  // Generated up front: every chunk's metadata embeds it, and the document row
  // and its chunks must agree on the same id.
  const documentId = randomUUID();

  const chunkMetadata = {
    source: "whatsapp",
    organization_id: user.organizationId ?? null,
    wa_media_id: event.mediaId,
    wa_message_id: event.messageId,
    original_size_bytes: sizeBytes,
  };

  // Parents first — the FK needs them inserted before their children.
  const records: DocumentChunkRecord[] = buildParentChildRecords({
    parents,
    children,
    parentTexts,
    childTexts,
    vectors,
    documentId,
    filename: event.filename,
    mimeType: event.mimeType,
    uploadedByUserId: user.userId,
    classificationLevel,
    extra: chunkMetadata,
  });

  // ── STEP 4: single transaction — document row + every chunk ───────────────
  const result = await insertDocumentWithChunks({
    documentId,
    source: "whatsapp",
    filename: event.filename,
    mimeType: event.mimeType,
    sizeBytes,
    sha256,
    externalMediaId: event.mediaId,
    externalMessageId: event.messageId,
    uploadedByUserId: user.userId,
    uploadedByPhone: event.senderId,
    classificationLevel,
    writePermissionLevel: user.permissionLevel,
    documentMetadata: {
      organization_id: user.organizationId ?? null,
      uploaded_via: "whatsapp",
      caption: event.caption,
    },
    embeddingIdentity: currentEmbeddingIdentity(),
    chunks: records,
  });

  logInfo("document_ingestion_completed", "Document stored in the knowledge base.", {
    senderId: redactPhone(event.senderId),
    messageId: event.messageId,
    documentId: result.documentId,
    filename: event.filename,
    mimeType: event.mimeType,
    classificationLevel,
    chunkCount: children.length,
    insertedChunks: result.insertedChunkIds.length,
    alreadyIngested: result.alreadyIngested,
  });

  // ── STEP 5: close the loop ────────────────────────────────────────────────
  return deliverDoc(event, "doc-success", SUCCESS_MESSAGE, ctx, ctx.signal);
}

/**
 * Failure policy, deliberately identical in shape to the chat pipeline's
 * (see `handleProcessingFailure` in lib/domain/whatsapp/webhook.ts):
 *
 *   - user error       → one specific explanation, then resolve. No retry.
 *   - unique violation → an earlier attempt already committed; confirm success.
 *   - not the last try → stay silent and rethrow so BullMQ retries.
 *   - the last try     → notify once, then throw UserNotifiedFailureError so the
 *                        retry loop terminates and the job stays in `failed`.
 */
async function handleIngestionFailure(
  err: unknown,
  event: ParsedInboundDocumentEvent,
  ctx: DocumentIngestionContext
): Promise<DeliveryResult> {
  if (err instanceof TerminalNotifyError) {
    throw err;
  }

  const { senderId, messageId } = event;

  if (err instanceof DocumentIngestionUserError) {
    logWarn("document_ingestion_rejected", err.message, {
      senderId: redactPhone(senderId),
      messageId,
      filename: event.filename,
      mimeType: event.mimeType,
    });
    return notify(event, err.reply, ctx, "doc-failure");
  }

  // The document row is keyed on the Meta message id (migration 002), so a
  // duplicate means the work is already in the corpus. Confirming is correct;
  // retrying could only produce the same violation again.
  if (isUniqueViolation(err)) {
    logInfo("document_ingestion_duplicate_ignored", "Unique violation treated as success.", {
      senderId: redactPhone(senderId),
      messageId,
      attempt: ctx.attempt,
    });
    return notify(event, SUCCESS_MESSAGE, ctx, "doc-success");
  }

  const isFinalAttempt = ctx.attempt >= ctx.maxAttempts;
  const aborted = isAbortError(err);
  const timedOut = isHttpTimeoutError(err);

  logError("document_ingestion_failed", err, {
    senderId: redactPhone(senderId),
    messageId,
    filename: event.filename,
    mimeType: event.mimeType,
    attempt: ctx.attempt,
    maxAttempts: ctx.maxAttempts,
    isFinalAttempt,
    timedOut,
    aborted: aborted && !timedOut,
  });

  if (!isFinalAttempt) {
    throw err;
  }

  const told = await notify(event, FAILURE_MESSAGE, ctx, "doc-failure");
  if (told === "sent") {
    // The admin has been told; end the retry loop but keep the failure on record.
    // UserNotifiedFailureError is unrecoverable, so BullMQ files the job under
    // `failed` rather than reporting a document that never landed as `completed`.
    throw new UserNotifiedFailureError(err);
  }
  // in_flight stays processing with no BullMQ retry. dead must not be recorded
  // as user_notified: the failure text did not go out.
  return told;
}

/**
 * Best-effort terminal notification.
 *
 * `signal: null` is deliberate — if the job deadline is what failed, ctx.signal
 * is already aborted and passing it would suppress the one message the admin
 * actually needs. A send failure here is swallowed: rethrowing would restart
 * the retry loop this branch exists to end.
 */
async function notify(
  event: ParsedInboundDocumentEvent,
  body: string,
  ctx: DocumentIngestionContext,
  kind: OutboxKind
): Promise<DeliveryResult> {
  try {
    return await deliverDoc(event, kind, body, ctx, null);
  } catch (sendErr) {
    logError("document_ingestion_notice_failed", sendErr, {
      senderId: redactPhone(event.senderId),
      messageId: event.messageId,
      attempt: ctx.attempt,
    });
    throw new TerminalNotifyError(sendErr);
  }
}

/**
 * Business logic for one inbound document. Runs inside the BullMQ worker, which
 * owns the read receipt and the job deadline around this call.
 *
 * A terminal failure throws UserNotifiedFailureError once the admin has been
 * told — see `handleIngestionFailure`.
 */
export async function processDocumentIngestion(
  event: ParsedInboundDocumentEvent,
  ctx: DocumentIngestionContext
): Promise<DeliveryResult> {
  try {
    return await handleDocumentIngestion(event, ctx);
  } catch (err) {
    return await handleIngestionFailure(err, event, ctx);
  }
}
