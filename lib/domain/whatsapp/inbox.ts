// Durable accept-record for one inbound WhatsApp message.
//
// The webhook inserts a row and then ACKs. BullMQ is a wake-up signal: the
// body lives here, and the sweeper can re-enqueue from this table when Redis
// was down or the process died after the insert. scholaragent_app writes only
// its own sender's rows. Reclaim, release, and purge are SECURITY DEFINER
// functions executed as scholaragent_runtime — the app role cannot call them.

import { query, withSenderTransaction } from "@/lib/core/db";
import { logWarn } from "@/lib/core/logger";
import type { DeliveryResult } from "@/lib/domain/whatsapp/outbox";
import { TerminalNotifyError, UserNotifiedFailureError } from "@/lib/core/queue";
import { truncateInboundMessage } from "@/lib/domain/chat/session/context";
import type {
  ParsedInboundDocumentEvent,
  ParsedInboundEvent,
} from "@/lib/domain/whatsapp/types";

export const INBOX_GLOBAL_FLOOD_WINDOW_MS = 60_000;
/** Matches the SQL window in whatsapp_inbox_flood(). One acknowledgment per sender per window. */
export const INBOX_REGISTERED_FLOOD_WINDOW_MS = 10 * 60 * 1000;

const FILENAME_MAX_CHARS = 512;
const LAST_ERROR_RE = /^[a-z0-9_]{1,64}$/;

export type InboxKind = "chat" | "document";
export type InboxTerminalStatus = "done" | "failed";

export interface InboxJobRef {
  messageId: string;
  senderId: string;
  kind: InboxKind;
}

export type InboxInsertResult = "inserted" | "duplicate";

export interface InboxClaim {
  payload: unknown;
  attempts: number;
}

export class InboxPayloadError extends Error {
  constructor() {
    super("inbox_payload_unreadable");
    this.name = "InboxPayloadError";
  }
}

export class InboxFloodError extends Error {
  readonly scope: "sender" | "registered" | "global";

  constructor(scope: "sender" | "registered" | "global") {
    super(scope === "global" ? "inbox_global_flood" : "inbox_sender_flood");
    this.name = "InboxFloodError";
    this.scope = scope;
  }
}

interface PostgresErrorShape {
  code?: unknown;
}

function postgresCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as PostgresErrorShape).code;
  return typeof code === "string" ? code : undefined;
}

function asRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  return payload as Record<string, unknown>;
}

export function chatInboxPayload(event: ParsedInboundEvent): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    messageBody: truncateInboundMessage(event.messageBody),
  };
  if (event.buttonId) payload.buttonId = event.buttonId.slice(0, 256);
  return payload;
}

export function documentInboxPayload(event: ParsedInboundDocumentEvent): Record<string, unknown> {
  return {
    mediaId: event.mediaId,
    mimeType: event.mimeType,
    filename: event.filename.slice(0, FILENAME_MAX_CHARS),
    caption: event.caption ? truncateInboundMessage(event.caption) : null,
    sha256: event.sha256,
  };
}

export function chatEventFromInbox(ref: InboxJobRef, payload: unknown): ParsedInboundEvent {
  const record = asRecord(payload);
  const buttonId = typeof record.buttonId === "string" ? record.buttonId : undefined;
  return {
    senderId: ref.senderId,
    messageId: ref.messageId,
    messageBody: typeof record.messageBody === "string" ? record.messageBody : "",
    buttonId,
  };
}

export function documentEventFromInbox(
  ref: InboxJobRef,
  payload: unknown
): ParsedInboundDocumentEvent | null {
  const record = asRecord(payload);
  if (typeof record.mediaId !== "string" || typeof record.mimeType !== "string") return null;
  return {
    senderId: ref.senderId,
    messageId: ref.messageId,
    mediaId: record.mediaId,
    mimeType: record.mimeType,
    filename: typeof record.filename === "string" ? record.filename : "document",
    caption: typeof record.caption === "string" ? record.caption : null,
    sha256: typeof record.sha256 === "string" ? record.sha256 : null,
  };
}

export function assertInboxLastError(token: string | null): void {
  if (token !== null && !LAST_ERROR_RE.test(token)) {
    throw new Error("inbox last_error must match ^[a-z0-9_]{1,64}$");
  }
}

/**
 * One structured global-flood warning per window, in this process.
 * The database rejects every excess insert; the log must not repeat per row.
 */
let lastGlobalFloodLogAt = Number.NEGATIVE_INFINITY;

export function noteGlobalInboxFlood(
  nowMs: number,
  windowMs = INBOX_GLOBAL_FLOOD_WINDOW_MS
): boolean {
  if (nowMs - lastGlobalFloodLogAt < windowMs) return false;
  lastGlobalFloodLogAt = nowMs;
  return true;
}

export function resetGlobalInboxFloodLogForTests(): void {
  lastGlobalFloodLogAt = Number.NEGATIVE_INFINITY;
}

/**
 * Whether this process should send the one Hebrew acknowledgment for a
 * registered sender who is over the high cap. Further messages in the window
 * are still rejected and logged; they do not send again.
 */
const registeredFloodAckAt = new Map<string, number>();

export function noteRegisteredFloodAck(
  senderId: string,
  nowMs: number,
  windowMs = INBOX_REGISTERED_FLOOD_WINDOW_MS
): boolean {
  for (const [sender, at] of registeredFloodAckAt) {
    if (nowMs - at >= windowMs) registeredFloodAckAt.delete(sender);
  }
  const previous = registeredFloodAckAt.get(senderId);
  if (previous !== undefined && nowMs - previous < windowMs) return false;
  registeredFloodAckAt.set(senderId, nowMs);
  return true;
}

export function resetRegisteredFloodAckForTests(): void {
  registeredFloodAckAt.clear();
}

export async function insertInboxMessage(input: {
  messageId: string;
  senderId: string;
  kind: InboxKind;
  payload: Record<string, unknown>;
}): Promise<InboxInsertResult> {
  try {
    const result = await withSenderTransaction(input.senderId, (client) =>
      client.query(
        `INSERT INTO whatsapp_inbox (message_id, sender_id, kind, payload)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (message_id) DO NOTHING`,
        [input.messageId, input.senderId, input.kind, JSON.stringify(input.payload)]
      )
    );
    return (result.rowCount ?? 0) > 0 ? "inserted" : "duplicate";
  } catch (err) {
    const code = postgresCode(err);
    if (code === "SAF01") throw new InboxFloodError("sender");
    if (code === "SAF04") throw new InboxFloodError("registered");
    if (code === "SAF02") throw new InboxFloodError("global");
    throw err;
  }
}

/** received → processing. Null when the row is not waiting (duplicate job or terminal). */
export async function claimInboxMessage(ref: InboxJobRef): Promise<InboxClaim | null> {
  const result = await withSenderTransaction(ref.senderId, (client) =>
    client.query<{ payload: unknown; attempts: number }>(
      `UPDATE whatsapp_inbox
          SET status = 'processing',
              claimed_at = now(),
              attempts = attempts + 1
        WHERE message_id = $1
          AND sender_id = $2
          AND kind = $3
          AND status = 'received'
        RETURNING payload, attempts`,
      [ref.messageId, ref.senderId, ref.kind]
    )
  );
  return result.rows[0] ?? null;
}

export async function readInboxStatus(ref: InboxJobRef): Promise<string | null> {
  const result = await withSenderTransaction(ref.senderId, (client) =>
    client.query<{ status: string }>(
      `SELECT status FROM whatsapp_inbox WHERE message_id = $1 AND sender_id = $2`,
      [ref.messageId, ref.senderId]
    )
  );
  return result.rows[0]?.status ?? null;
}

/**
 * Settles a processing inbox row by message id. The outbox row does not store
 * the inbox kind, and the guard still only allows processing → done|failed.
 */
export async function settleInboxByMessage(
  senderId: string,
  messageId: string,
  status: InboxTerminalStatus,
  lastError: string | null
): Promise<boolean> {
  assertInboxLastError(lastError);
  const result = await withSenderTransaction(senderId, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = $3,
              last_error = $4
        WHERE message_id = $1
          AND sender_id = $2
          AND status = 'processing'`,
      [messageId, senderId, status, lastError]
    )
  );
  return (result.rowCount ?? 0) > 0;
}

export async function completeInboxMessage(
  ref: InboxJobRef,
  status: InboxTerminalStatus,
  lastError: string | null
): Promise<boolean> {
  assertInboxLastError(lastError);
  const result = await withSenderTransaction(ref.senderId, (client) =>
    client.query(
      `UPDATE whatsapp_inbox
          SET status = $4,
              last_error = $5
        WHERE message_id = $1
          AND sender_id = $2
          AND kind = $3
          AND status = 'processing'`,
      [ref.messageId, ref.senderId, ref.kind, status, lastError]
    )
  );
  return (result.rowCount ?? 0) > 0;
}

export async function releaseInboxLease(messageId: string): Promise<boolean> {
  const result = await query<{ release_inbox_lease: boolean }>(
    `SELECT release_inbox_lease($1) AS release_inbox_lease`,
    [messageId]
  );
  return result.rows[0]?.release_inbox_lease === true;
}

export interface InboxReclaimRow {
  message_id: string | null;
  sender_id: string | null;
  kind: string | null;
  dead_promoted: number | string | null;
}

/** Work rows for the sweeper, plus how many rows this pass marked dead. */
export function readReclaimResult(rows: readonly InboxReclaimRow[]): {
  jobs: InboxJobRef[];
  deadPromoted: number;
} {
  let deadPromoted = 0;
  const jobs: InboxJobRef[] = [];
  for (const row of rows) {
    const promoted = Number(row.dead_promoted ?? 0);
    if (Number.isFinite(promoted) && promoted > deadPromoted) deadPromoted = promoted;
    if (row.message_id && (row.kind === "chat" || row.kind === "document") && row.sender_id) {
      jobs.push({ messageId: row.message_id, senderId: row.sender_id, kind: row.kind });
    }
  }
  return { jobs, deadPromoted };
}

/** Interim signal until an outbox can tell the sender. No phone number and no message text. */
export function logInboxRowsPromotedDead(count: number): void {
  if (count <= 0) return;
  logWarn(
    "inbox_rows_promoted_dead",
    "Inbox rows were marked dead because they were stuck for 24 hours or used their attempt budget.",
    { count }
  );
}

export async function reclaimStaleInbox(): Promise<InboxJobRef[]> {
  const result = await query<InboxReclaimRow>(
    `SELECT message_id, sender_id, kind, dead_promoted FROM reclaim_stale_inbox()`
  );
  const { jobs, deadPromoted } = readReclaimResult(result.rows);
  logInboxRowsPromotedDead(deadPromoted);
  return jobs;
}

/**
 * Claims the inbox row, runs the handler, then settles the inbox.
 *
 * `sent` (and a handler that returns nothing) marks done. `in_flight` leaves
 * the row processing so BullMQ does not retry; the sweeper finishes the group.
 * `dead` marks failed/outbox_dead when the row is still processing, and never
 * marks it done. A retryable failure releases the lease so the next BullMQ
 * attempt can claim the same row. The final attempt, and a failure that
 * already told the user, moves the row to failed (which scrubs the payload).
 * A row that is already terminal is a no-op. A row still in processing belongs
 * to a live attempt or a lease the sweeper has not expired yet — the caller
 * must retry, not start a second handler.
 */
export async function runInboxJob(
  ref: InboxJobRef,
  attempt: number,
  maxAttempts: number,
  run: (claim: InboxClaim) => Promise<DeliveryResult | void>
): Promise<void> {
  const claim = await claimInboxMessage(ref);
  if (!claim) {
    const status = await readInboxStatus(ref);
    if (status === "processing") {
      throw new Error("inbox_lease_held");
    }
    return;
  }

  try {
    const outcome = (await run(claim)) ?? "sent";
    if (outcome === "in_flight") return;
    if (outcome === "dead") {
      await completeInboxMessage(ref, "failed", "outbox_dead");
      return;
    }
  } catch (err) {
    const notified = err instanceof UserNotifiedFailureError;
    const noticeFailed = err instanceof TerminalNotifyError;
    const unreadable = err instanceof InboxPayloadError;
    if (unreadable || notified || noticeFailed || attempt >= maxAttempts) {
      const token = unreadable
        ? "payload_unreadable"
        : notified
          ? "user_notified"
          : noticeFailed
            ? "notify_failed"
            : "job_exhausted";
      await completeInboxMessage(ref, "failed", token);
    } else {
      await releaseInboxLease(ref.messageId);
    }
    throw err;
  }

  await completeInboxMessage(ref, "done", null);
}

export async function purgeWhatsAppInbox(): Promise<number> {
  const result = await query<{ purge_whatsapp_inbox: number }>(
    `SELECT purge_whatsapp_inbox() AS purge_whatsapp_inbox`
  );
  return result.rows[0]?.purge_whatsapp_inbox ?? 0;
}
