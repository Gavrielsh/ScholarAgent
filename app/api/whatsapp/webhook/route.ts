// Meta retries any webhook it does not see ACKed within a few seconds, which
// causes duplicate deliveries. This route therefore does the absolute minimum:
// verify the signature, insert one inbox row, enqueue, ACK. All real work
// (user lookup, chat history, RAG, LLM, outbound send) happens in the BullMQ
// worker. The single Postgres insert is the accept record; an LLM call still
// does not belong in this file.

import { NextRequest, NextResponse } from "next/server";

import { logError, logInfo, logWarn } from "@/lib/core/logger";
import { parsePositiveInt } from "@/lib/core/env";
import {
  isPayloadTooLargeError,
  readRequestBodyWithLimit,
} from "@/lib/core/http/readBodyWithLimit";
import { enqueueDocumentIngestion } from "@/lib/domain/ingestion/worker";
import {
  chatInboxPayload,
  documentInboxPayload,
  InboxFloodError,
  INBOX_GLOBAL_FLOOD_WINDOW_MS,
  insertInboxMessage,
  noteGlobalInboxFlood,
  noteRegisteredFloodAck,
} from "@/lib/domain/whatsapp/inbox";
import { enqueueWhatsAppIncomingMessage } from "@/lib/domain/whatsapp/worker";
import {
  isStatusOnlyWebhook,
  parseInboundDelivery,
  peekInboundMessageType,
  type InboundDelivery,
} from "@/lib/domain/whatsapp/webhook";
import { sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import { redactPhone } from "@/lib/security/auth";
import {
  isWebhookSignatureRequired,
  META_SIGNATURE_HEADER,
  timingSafeStringEqual,
  verifyMetaSignature,
} from "@/lib/security/crypto";
import type { WhatsAppWebhookPayload } from "@/lib/domain/whatsapp/types";

export const runtime = "nodejs";

const DOCUMENT_RECEIPT_MESSAGE = "המסמך התקבל ונכנס לתור עיבוד.";

/** Over-cap notice. The body was not stored, so this must not say the message was received. */
const REGISTERED_FLOOD_ACK = "יש עומס כבד כרגע. נסו שוב בקרוב, ואם ההודעה דחופה נסו שוב בעוד כמה דקות.";

/**
 * Budget for the receipt send, well inside Meta's webhook patience.
 *
 * `sendWhatsAppTextMessage` retries up to 5 times with backoff, which can run
 * for tens of seconds — far longer than Meta will wait before treating this
 * delivery as failed and redelivering it. The abort signal caps the whole retry
 * loop instead of just one attempt.
 */
const RECEIPT_TIMEOUT_MS = parsePositiveInt(
  process.env.WHATSAPP_WEBHOOK_RECEIPT_TIMEOUT_MS,
  2_500
);

/** Inbound webhook envelope cap. Meta's chat payloads are kilobytes, not megabytes. */
const WEBHOOK_MAX_BYTES = parsePositiveInt(
  process.env.WHATSAPP_WEBHOOK_MAX_BYTES,
  1024 * 1024
);

/** The only success response Meta needs. Kept byte-small and allocation-cheap. */
function ack(): Response {
  return new Response("OK", { status: 200 });
}

/**
 * Sends the "received, queued" confirmation. Fired, not awaited — see the
 * call site.
 *
 * Best effort by construction: the document is already on the queue at this
 * point, so a failed or slow confirmation must not turn into a non-2xx that
 * makes Meta redeliver a document we are about to ingest. Every path through
 * this function resolves (its own try/catch swallows the send error), so
 * firing it without awaiting can never surface as an unhandled rejection.
 *
 * Note this fires before the sender's role is known — the RBAC gate needs a
 * Postgres round trip and runs in the worker. An unauthorised sender therefore
 * gets this confirmation and then the permission error.
 */
/**
 * One acknowledgment for a registered sender over the high cap. Fired, not
 * awaited. Awaiting sendWhatsAppTextMessage can take tens of seconds of
 * retries, and Meta would redeliver the webhook. The abort signal bounds the
 * attempt; every path resolves, so the floating promise cannot reject.
 */
async function sendRegisteredFloodAck(to: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RECEIPT_TIMEOUT_MS);

  try {
    await sendWhatsAppTextMessage({
      to,
      body: REGISTERED_FLOOD_ACK,
      signal: controller.signal,
    });
    logInfo(
      "inbox_sender_flood_ack_sent",
      "Registered sender over the inbox cap was acknowledged.",
      { senderId: redactPhone(to) }
    );
  } catch (err) {
    logWarn(
      "inbox_sender_flood_ack_failed",
      err instanceof Error ? err.message : String(err),
      { senderId: redactPhone(to), timeoutMs: RECEIPT_TIMEOUT_MS }
    );
  } finally {
    clearTimeout(timer);
  }
}

async function sendQueuedReceipt(to: string, messageId: string | null): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RECEIPT_TIMEOUT_MS);

  try {
    await sendWhatsAppTextMessage({
      to,
      body: DOCUMENT_RECEIPT_MESSAGE,
      signal: controller.signal,
    });
    logInfo("whatsapp_document_receipt_sent", "Queued-for-processing notice delivered.", {
      to: redactPhone(to),
      messageId,
    });
  } catch (err) {
    logWarn(
      "whatsapp_document_receipt_failed",
      err instanceof Error ? err.message : String(err),
      { to: redactPhone(to), messageId, timeoutMs: RECEIPT_TIMEOUT_MS }
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pushes the delivery onto the queue that owns its message type.
 *
 * The type dispatch itself lives in `parseInboundDelivery`; this switch only
 * maps the resulting kind to a producer. Exhaustive by construction — adding a
 * third kind to `InboundDelivery` fails the build here rather than silently
 * falling through to the chat queue.
 *
 * The sender's role is NOT checked in this file. A `users` lookup is a database
 * round trip and Meta redelivers anything not ACKed within a few seconds, so
 * the RBAC gate lives in the ingestion worker (`authorizeSender` in
 * lib/domain/ingestion/pipeline.ts). Postgres being unreachable on the inbox
 * insert is the one 503; everything else ACKs.
 */
function enqueueDelivery(delivery: InboundDelivery): Promise<string> {
  switch (delivery.kind) {
    case "document":
      return enqueueDocumentIngestion(delivery.event);
    case "chat":
      return enqueueWhatsAppIncomingMessage(delivery.event);
  }
}

/**
 * BullMQ waits forever when Redis is down (`maxRetriesPerRequest: null`).
 * Bound that wait so the webhook can ACK the inbox row instead of holding
 * Meta open until it redelivers.
 */
const ENQUEUE_TIMEOUT_MS = parsePositiveInt(process.env.WHATSAPP_ENQUEUE_TIMEOUT_MS, 2_000);

async function enqueueDeliveryOrTimeout(delivery: InboundDelivery): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enqueue = enqueueDelivery(delivery);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("enqueue_timeout")), ENQUEUE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([enqueue, timeout]);
  } catch (err) {
    void enqueue.catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN?.trim();

  if (
    mode === "subscribe" &&
    token &&
    verifyToken &&
    timingSafeStringEqual(token, verifyToken)
  ) {
    return new NextResponse(challenge ?? "", { status: 200 });
  }

  return NextResponse.json({ error: "אימות ה-Webhook נכשל." }, { status: 403 });
}

export async function POST(request: NextRequest): Promise<Response> {
  // 1 — Bound the body, then authenticate against the raw UTF-8 bytes.
  // Content-Length is a fast reject; the stream counter is the real cap.
  // HMAC and JSON.parse both run only after the body is known to fit.
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readRequestBodyWithLimit(request, WEBHOOK_MAX_BYTES);
  } catch (err) {
    if (isPayloadTooLargeError(err)) {
      logWarn("whatsapp_webhook_payload_too_large", "Inbound webhook exceeded body limit.", {
        maxBytes: err.maxBytes,
      });
      return new Response("Payload Too Large", { status: 413 });
    }
    throw err;
  }
  const rawBody = new TextDecoder("utf-8").decode(rawBytes);

  const signatureVerdict = verifyMetaSignature(
    rawBody,
    request.headers.get(META_SIGNATURE_HEADER)
  );
  if (
    signatureVerdict === "invalid" ||
    (signatureVerdict === "unconfigured" && isWebhookSignatureRequired())
  ) {
    logError("whatsapp_webhook_signature_rejected", new Error("Invalid X-Hub-Signature-256"), {
      bodyBytes: rawBytes.byteLength,
      verdict: signatureVerdict,
    });
    return new Response("Forbidden", { status: 403 });
  }

  let body: WhatsAppWebhookPayload;
  try {
    body = JSON.parse(rawBody) as WhatsAppWebhookPayload;
  } catch {
    return ack();
  }

  // Delivery/read receipts carry no inbound message — ACK and drop.
  if (isStatusOnlyWebhook(body)) {
    return ack();
  }

  const delivery = parseInboundDelivery(body);
  if (!delivery) {
    // Images, audio, stickers, locations, and malformed documents land here.
    // Logged with the observed type so an unsupported kind is visible in the
    // logs instead of being an unexplained silent 200.
    logInfo("whatsapp_webhook_unroutable", "No queue owns this message type.", {
      messageType: peekInboundMessageType(body),
    });
    return ack();
  }

  const { senderId, messageId } = delivery.event;

  // Deliveries without a Meta message id cannot be stored or de-duplicated.
  // ACK without enqueue so Meta does not retry a payload we will never process
  // safely; an unidentified flood must not reach the worker.
  if (!messageId) {
    logWarn(
      "whatsapp_webhook_missing_message_id",
      "Inbound delivery dropped because it has no message id.",
      { senderId: redactPhone(senderId), kind: delivery.kind }
    );
    return ack();
  }

  // 2 — One inbox insert. The unique message_id is the accept record. Postgres
  // being down is a 503 so Meta redelivers; a duplicate or a flood is a 200
  // because another attempt will not make the insert succeed.
  const payload =
    delivery.kind === "chat" ? chatInboxPayload(delivery.event) : documentInboxPayload(delivery.event);
  try {
    const inserted = await insertInboxMessage({
      messageId,
      senderId,
      kind: delivery.kind,
      payload,
    });
    if (inserted === "duplicate") {
      logInfo(
        "whatsapp_webhook_duplicate_ignored",
        "Duplicate message skipped because the inbox row already exists.",
        { messageId, kind: delivery.kind }
      );
      return ack();
    }
  } catch (err) {
    if (err instanceof InboxFloodError) {
      if (err.scope === "global") {
        if (noteGlobalInboxFlood(Date.now())) {
          logWarn(
            "inbox_global_flood",
            "Global inbox cap exceeded. Unknown senders are dropped until the window passes. Registered senders are not subject to this cap.",
            { windowMs: INBOX_GLOBAL_FLOOD_WINDOW_MS }
          );
        }
      } else if (err.scope === "registered") {
        logWarn("inbox_sender_flood", "Registered sender exceeded the inbox rate cap.", {
          senderId: redactPhone(senderId),
          kind: delivery.kind,
        });
        if (noteRegisteredFloodAck(senderId, Date.now())) {
          void sendRegisteredFloodAck(senderId);
        }
      } else {
        logWarn("inbox_sender_flood", "Sender exceeded the inbox rate cap.", {
          senderId: redactPhone(senderId),
          kind: delivery.kind,
        });
      }
      return ack();
    }
    logError("whatsapp_inbox_insert_failed", err, {
      messageId,
      senderId: redactPhone(senderId),
      kind: delivery.kind,
    });
    return new Response("Service Unavailable", { status: 503 });
  }

  // 3 — Hand off to the worker. A failed enqueue still ACKs: the inbox row is
  // received, and the sweeper inside the worker process re-enqueues it. A 503
  // here would make Meta redeliver a message we have already accepted.
  try {
    const jobId = await enqueueDeliveryOrTimeout(delivery);
    logInfo("whatsapp_webhook_enqueued", "Inbound message queued for processing.", {
      jobId,
      kind: delivery.kind,
      messageId,
      senderId: redactPhone(senderId),
    });
  } catch (err) {
    logError("whatsapp_webhook_enqueue_failed", err, {
      kind: delivery.kind,
      messageId,
      senderId: redactPhone(senderId),
    });
    return ack();
  }

  // 4 — Confirm receipt of a document. Fired, not awaited: the job is already
  // on the queue (step 3), so this notice's own outcome cannot change the ACK,
  // and awaiting it would add up to RECEIPT_TIMEOUT_MS of pure latency to a
  // route whose own file header promises "the absolute minimum" before ACKing.
  // Safe because sendQueuedReceipt never rejects (see its docstring) and this
  // route runs as a long-lived Node process (`runtime = "nodejs"`, one process
  // per docker-compose), not on a runtime that can freeze after `return`.
  //
  // Ingestion runs for anywhere between seconds and minutes, so without this the
  // admin has no feedback at all until it finishes. Chat messages skip it: the
  // worker's read receipt and typing indicator already cover that case, and a
  // second message per turn would be noise.
  if (delivery.kind === "document") {
    void sendQueuedReceipt(senderId, messageId);
  }

  // 5 — ACK.
  return ack();
}
