/**
 * WhatsApp outbox. One row per outbound chunk, sent in order.
 *
 * Nothing on the live send path calls this yet. PR 2b is what switches the
 * webhook, the document worker, and the stuck notice onto deliverOutbound.
 * Until then the only callers are tests and the sweeper's reclaim/purge/list
 * functions, which do not send.
 *
 * Identity. scholaragent_runtime cannot read or write the table. Every body
 * read and every chunk write runs inside withSenderTransaction, which enters
 * scholaragent_app under RLS. The definers (release, reclaim, purge,
 * claim_stuck_notices) are executed as runtime and do not return bodies.
 * The sweeper creates a :stuck row by calling stageStuckNotice, which is that
 * same sender transaction. 2a does not call it.
 *
 * A crash after Graph accepts a chunk and before the row is marked sent can
 * duplicate that in-flight chunk only. Lower chunks are already sent and are
 * not retried. Later chunks stay pending until this one is marked sent.
 *
 * When an assistant chunk uses its attempt budget, deliverOutbound sets the
 * inbox row to failed with last_error outbox_dead, in the same sender
 * transaction that marks the unsent chunks dead. The inbox guard scrubs the
 * payload. Other kinds are logged and do not change the inbox row.
 *
 * If the insert fails on the final BullMQ attempt, the apology cannot be
 * sent. That is logged once as outbox_unavailable, with no phone number and
 * no message text, and the error is rethrown.
 */

import type { PoolClient } from "pg";

import { query, withSenderTransaction } from "@/lib/core/db";
import { logInfo, logWarn } from "@/lib/core/logger";
import {
  chunkWhatsAppText,
  FALLBACK_ERROR_MESSAGE,
  formatWhatsAppMarkdown,
} from "@/lib/domain/whatsapp/client";

export const STUCK_NOTICE_TEXT =
  "לא הצלחנו לטפל בהודעה שלך. אם זה דחוף, נסו לשלוח אותה שוב בעוד כמה דקות.";

export const OUTBOX_KINDS = [
  "assistant",
  "apology",
  "unauthorized",
  "interactive",
  "doc-receipt",
  "doc-success",
  "doc-failure",
  "doc-denied",
  "stuck",
] as const;

export type OutboxKind = (typeof OUTBOX_KINDS)[number];

/**
 * Defaults of whatsapp_inbox_limits. The trigger reads the table through
 * outbox_attempt_budget(); these constants decide whether a failed send is
 * released for another try or retired. Document kinds use the document budget.
 */
const CHAT_ATTEMPT_BUDGET = 5;
const DOCUMENT_ATTEMPT_BUDGET = 3;
const DOCUMENT_KINDS = new Set<OutboxKind>([
  "doc-receipt",
  "doc-success",
  "doc-failure",
  "doc-denied",
]);

/** Matches reclaim_stale_outbox and the in-place lease refresh. */
const LEASE_MS = 120_000;

const STUCK_LOG_WINDOW_MS = 60_000;
let lastStuckLogAt = Number.NEGATIVE_INFINITY;

export function resetStuckNoticeLogForTests(): void {
  lastStuckLogAt = Number.NEGATIVE_INFINITY;
}

export interface OutboxChunkPlan {
  sequence: number;
  baseKey: string;
  idempotencyKey: string;
  body: string;
  kind: OutboxKind;
}

export interface OutboxSendChunk {
  sequence: number;
  body: string;
  idempotencyKey: string;
}

export interface DeliverOutboundInput {
  /** Group key, without the :1 suffix. Chunk keys are {key}:1, {key}:2, ... */
  key: string;
  senderId: string;
  body: string;
  kind: OutboxKind;
  inboxMessageId?: string | null;
  /** When the insert fails on the last BullMQ attempt, log outbox_unavailable once. */
  finalAttempt?: boolean;
  send: (chunk: OutboxSendChunk) => Promise<void>;
  /**
   * Runs after send() resolves and before the row is marked sent. A throw
   * here is the crash-after-2xx window: the chunk stays sending and a later
   * resume delivers it again. Production callers omit this.
   */
  beforeMarkSent?: (chunk: { sequence: number; idempotencyKey: string }) => Promise<void>;
  /**
   * Runs after the row is marked sent. A throw here is the crash-before-the-
   * next-chunk window. Production callers omit this.
   */
  afterChunkSent?: (chunk: { sequence: number; idempotencyKey: string }) => Promise<void>;
}

interface OutboxRow {
  idempotency_key: string;
  sequence: number;
  kind: string;
  status: string;
  attempts: number;
  body: string | null;
  inbox_message_id: string | null;
  claimed_at: Date | string | null;
}

const ROW_COLUMNS = `idempotency_key, sequence, kind, status, attempts, body, inbox_message_id, claimed_at`;

export class OutboxDeadError extends Error {
  constructor() {
    super("outbox_dead");
    this.name = "OutboxDeadError";
  }
}

/** What a caller should do with the inbox row after `deliverOutbound`. */
export type DeliveryResult = "sent" | "in_flight" | "dead";

/**
 * A `sent` UPDATE that matches zero rows is not a failure. The chunk was
 * finished by the owner (`sent`), taken over (`sending`), or retired (`dead`).
 * `continue` means this chunk is done and later chunks may still be claimed.
 */
export function interpretSentUpdate(
  rowCount: number,
  status: string | null
): "continue" | "in_flight" | "dead" {
  if (rowCount > 0 || status === "sent") return "continue";
  if (status === "dead") return "dead";
  return "in_flight";
}

/** `{messageId}:assistant` → `{messageId}:apology`. Any other key has none. */
export function apologyKeyForAssistant(baseKey: string): string | null {
  const suffix = ":assistant";
  if (!baseKey.endsWith(suffix)) return null;
  const messageId = baseKey.slice(0, -suffix.length);
  return messageId.length > 0 ? `${messageId}:apology` : null;
}

export function planOutboxChunks(baseKey: string, body: string, kind: OutboxKind): OutboxChunkPlan[] {
  const parts =
    kind === "interactive" ? [body] : chunkWhatsAppText(formatWhatsAppMarkdown(body));
  const usable = parts.length > 0 ? parts : [""];
  return usable.map((part, index) => {
    const sequence = index + 1;
    return {
      sequence,
      baseKey,
      idempotencyKey: `${baseKey}:${sequence}`,
      body: part,
      kind,
    };
  });
}

/**
 * Sequences a resume should send. Sent chunks are skipped. A dead chunk stops
 * the group, so a later pending chunk is not sent after an earlier failure.
 * A sending chunk is included: that is the in-flight duplicate window.
 */
export function chunksToSend(rows: readonly { sequence: number; status: string }[]): number[] {
  const ordered = [...rows].sort((a, b) => a.sequence - b.sequence);
  const firstOpen = ordered.find((row) => row.status !== "sent");
  if (!firstOpen || firstOpen.status === "dead") return [];
  const sequences: number[] = [];
  for (const row of ordered) {
    if (row.sequence < firstOpen.sequence) continue;
    if (row.status === "dead") break;
    if (row.status !== "sent") sequences.push(row.sequence);
  }
  return sequences;
}

export function attemptBudget(kind: string): number {
  return DOCUMENT_KINDS.has(kind as OutboxKind) ? DOCUMENT_ATTEMPT_BUDGET : CHAT_ATTEMPT_BUDGET;
}

function pgCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** One structured line. No phone number and no message text. */
export function logOutboxFinalAttemptUnavailable(code?: string): void {
  logWarn(
    "outbox_unavailable",
    "Outbox insert failed on the final attempt; the apology cannot be sent.",
    code ? { finalAttempt: true, code } : { finalAttempt: true }
  );
}

/**
 * Logs once per minute while dead inbox rows are waiting for a stuck notice.
 * Ids are inbox message ids. Callers must not pass sender ids.
 */
export function logStuckNoticesPending(messageIds: readonly string[], now = Date.now()): void {
  if (messageIds.length === 0) return;
  if (now - lastStuckLogAt < STUCK_LOG_WINDOW_MS) return;
  lastStuckLogAt = now;
  logInfo("inbox_stuck_notice_pending", "Dead inbox rows are waiting for a stuck notice.", {
    count: messageIds.length,
    ids: [...messageIds],
  });
}

function leaseExpired(claimedAt: Date | string | null, now = Date.now()): boolean {
  if (!claimedAt) return true;
  const time = claimedAt instanceof Date ? claimedAt.getTime() : Date.parse(String(claimedAt));
  if (!Number.isFinite(time)) return true;
  return now - time >= LEASE_MS;
}

function asRow(row: OutboxRow): OutboxRow {
  return { ...row, attempts: Number(row.attempts) };
}

/**
 * Inserts every chunk, then sends the ones that are not yet sent.
 * Existing rows for the key are resumed; the body argument is ignored then,
 * so a retry cannot mint a second copy of an earlier chunk.
 */
export async function deliverOutbound(input: DeliverOutboundInput): Promise<DeliveryResult> {
  const plan = planOutboxChunks(input.key, input.body, input.kind);
  try {
    await withSenderTransaction(input.senderId, async (client) => {
      const existing = await client.query(
        `SELECT 1 FROM whatsapp_outbox WHERE base_key = $1 AND sender_id = $2 LIMIT 1`,
        [input.key, input.senderId]
      );
      if ((existing.rowCount ?? 0) > 0) return;
      for (const chunk of plan) {
        await client.query(
          `INSERT INTO whatsapp_outbox
             (idempotency_key, base_key, sequence, sender_id, inbox_message_id, kind, body)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            chunk.idempotencyKey,
            chunk.baseKey,
            chunk.sequence,
            input.senderId,
            input.inboxMessageId ?? null,
            input.kind,
            chunk.body,
          ]
        );
      }
    });
  } catch (err) {
    if (input.finalAttempt) logOutboxFinalAttemptUnavailable(pgCode(err));
    throw err;
  }

  return sendPendingChunks(input);
}

async function loadGroup(senderId: string, baseKey: string): Promise<OutboxRow[]> {
  return withSenderTransaction(senderId, async (client) => {
    const result = await client.query<OutboxRow>(
      `SELECT ${ROW_COLUMNS}
         FROM whatsapp_outbox
        WHERE base_key = $1 AND sender_id = $2
        ORDER BY sequence`,
      [baseKey, senderId]
    );
    return result.rows.map(asRow);
  });
}

async function claimChunk(senderId: string, row: OutboxRow): Promise<OutboxRow | null> {
  if (row.status === "sending" && !leaseExpired(row.claimed_at)) return null;
  return withSenderTransaction(senderId, async (client) => {
    const result =
      row.status === "pending"
        ? await client.query<OutboxRow>(
            `UPDATE whatsapp_outbox
                SET status = 'sending', claimed_at = now()
              WHERE idempotency_key = $1 AND sender_id = $2 AND status = 'pending'
              RETURNING ${ROW_COLUMNS}`,
            [row.idempotency_key, senderId]
          )
        : await client.query<OutboxRow>(
            `UPDATE whatsapp_outbox
                SET claimed_at = now()
              WHERE idempotency_key = $1
                AND sender_id = $2
                AND status = 'sending'
                AND claimed_at < now() - interval '120 seconds'
              RETURNING ${ROW_COLUMNS}`,
            [row.idempotency_key, senderId]
          );
    const claimed = result.rows[0];
    return claimed ? asRow(claimed) : null;
  });
}

/**
 * Marks this chunk and every later unsent chunk dead, and fails the inbox
 * row when the chunk is the user's assistant reply. The inbox update runs
 * here, as scholaragent_app, while the inbox row is still processing.
 */
async function retireGroup(senderId: string, baseKey: string, failed: OutboxRow): Promise<void> {
  const ids = await withSenderTransaction(senderId, async (client) => {
    const keys: string[] = [];
    if (failed.status !== "dead") {
      const current = await client.query<{ idempotency_key: string }>(
        `UPDATE whatsapp_outbox
            SET status = 'dead', last_error = 'attempts_exhausted'
          WHERE idempotency_key = $1 AND sender_id = $2 AND status = 'sending'
          RETURNING idempotency_key`,
        [failed.idempotency_key, senderId]
      );
      for (const row of current.rows) keys.push(row.idempotency_key);
    } else {
      keys.push(failed.idempotency_key);
    }

    const rest = await client.query<{ idempotency_key: string }>(
      `UPDATE whatsapp_outbox
          SET status = 'dead', last_error = 'attempts_exhausted'
        WHERE sender_id = $1
          AND base_key = $2
          AND sequence > $3
          AND status = 'pending'
        RETURNING idempotency_key`,
      [senderId, baseKey, failed.sequence]
    );
    for (const row of rest.rows) keys.push(row.idempotency_key);

    if (failed.kind === "assistant" && failed.inbox_message_id) {
      await client.query(
        `UPDATE whatsapp_inbox
            SET status = 'failed', last_error = 'outbox_dead'
          WHERE message_id = $1 AND sender_id = $2 AND status = 'processing'`,
        [failed.inbox_message_id, senderId]
      );
    }
    return keys;
  });

  logWarn("outbox_dead", "An outbound chunk used its attempt budget.", {
    count: ids.length,
    ids,
  });
}

/**
 * One apology for a dead assistant reply. A different key, so it is not a
 * second copy of the answer, and its own death does not stage another one.
 * Insert is ON CONFLICT DO NOTHING; a retry resumes the same row.
 */
async function sendApologyOnce(input: DeliverOutboundInput): Promise<void> {
  if (input.kind !== "assistant") return;
  const key = apologyKeyForAssistant(input.key);
  if (!key) return;
  await deliverOutbound({
    key,
    senderId: input.senderId,
    body: FALLBACK_ERROR_MESSAGE,
    kind: "apology",
    inboxMessageId: input.inboxMessageId ?? null,
    finalAttempt: input.finalAttempt,
    signal: input.signal,
    send: input.send,
  });
}

async function recordChunkSent(
  senderId: string,
  idempotencyKey: string
): Promise<"continue" | "in_flight" | "dead"> {
  const updated = await withSenderTransaction(senderId, (client) =>
    client.query(
      `UPDATE whatsapp_outbox
          SET status = 'sent'
        WHERE idempotency_key = $1 AND sender_id = $2 AND status = 'sending'`,
      [idempotencyKey, senderId]
    )
  );
  const rowCount = updated.rowCount ?? 0;
  if (rowCount > 0) return "continue";
  const current = await withSenderTransaction(senderId, async (client) => {
    const result = await client.query<{ status: string }>(
      `SELECT status FROM whatsapp_outbox
        WHERE idempotency_key = $1 AND sender_id = $2`,
      [idempotencyKey, senderId]
    );
    return result.rows[0]?.status ?? null;
  });
  return interpretSentUpdate(0, current);
}

async function finishDead(input: DeliverOutboundInput, failed: OutboxRow): Promise<"dead"> {
  await retireGroup(input.senderId, input.key, failed);
  await sendApologyOnce(input);
  return "dead";
}

async function sendPendingChunks(input: DeliverOutboundInput): Promise<DeliveryResult> {
  const rows = await loadGroup(input.senderId, input.key);
  if (rows.length === 0 || rows.every((row) => row.status === "sent")) return "sent";
  if (rows.some((row) => row.status === "dead")) {
    await sendApologyOnce(input);
    return "dead";
  }

  const wanted = new Set(chunksToSend(rows));
  for (const row of rows) {
    if (!wanted.has(row.sequence)) continue;

    const claimed = await claimChunk(input.senderId, row);
    if (!claimed) {
      throw new Error("outbox_lease_held");
    }
    if (claimed.status === "dead") {
      return finishDead(input, claimed);
    }
    if (claimed.body == null) {
      throw new Error("outbox_missing_body");
    }

    try {
      await input.send({
        sequence: claimed.sequence,
        body: claimed.body,
        idempotencyKey: claimed.idempotency_key,
      });
    } catch (err) {
      if (claimed.attempts >= attemptBudget(claimed.kind)) {
        return finishDead(input, claimed);
      }
      try {
        await query(`SELECT release_outbox_lease($1)`, [claimed.idempotency_key]);
      } catch (releaseErr) {
        logWarn("outbox_release_failed", "Could not release an outbound chunk after a send failure.", {
          code: pgCode(releaseErr),
        });
      }
      throw err;
    }

    if (input.beforeMarkSent) {
      await input.beforeMarkSent({
        sequence: claimed.sequence,
        idempotencyKey: claimed.idempotency_key,
      });
    }

    const marked = await recordChunkSent(input.senderId, claimed.idempotency_key);
    if (marked === "dead") return finishDead(input, claimed);
    if (marked === "in_flight") return "in_flight";

    if (input.afterChunkSent) {
      await input.afterChunkSent({
        sequence: claimed.sequence,
        idempotencyKey: claimed.idempotency_key,
      });
    }
  }

  return "sent";
}

/**
 * Inserts {messageId}:stuck:1 as the sender, under RLS. Does not send.
 * The worker calls this only from PR 2b.
 */
export async function stageStuckNotice(messageId: string, senderId: string): Promise<void> {
  const baseKey = `${messageId}:stuck`;
  await withSenderTransaction(senderId, async (client: PoolClient) => {
    await client.query(
      `INSERT INTO whatsapp_outbox
         (idempotency_key, base_key, sequence, sender_id, inbox_message_id, kind, body)
       VALUES ($1, $2, 1, $3, $4, 'stuck', $5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [`${baseKey}:1`, baseKey, senderId, messageId, STUCK_NOTICE_TEXT]
    );
  });
}

export interface OutboxSweepRef {
  idempotencyKey: string;
  baseKey: string;
  senderId: string;
  sequence: number;
  kind: string;
}

/** Ids only. The body stays behind RLS for withSenderTransaction. */
export async function reclaimStaleOutbox(): Promise<OutboxSweepRef[]> {
  const result = await query<{
    idempotency_key: string;
    base_key: string;
    sender_id: string;
    sequence: number;
    kind: string;
  }>(
    `SELECT idempotency_key, base_key, sender_id, sequence, kind FROM reclaim_stale_outbox()`
  );
  return result.rows.map((row) => ({
    idempotencyKey: row.idempotency_key,
    baseKey: row.base_key,
    senderId: row.sender_id,
    sequence: Number(row.sequence),
    kind: row.kind,
  }));
}

export async function purgeWhatsAppOutbox(): Promise<number> {
  const result = await query<{ purge_whatsapp_outbox: number | string }>(
    `SELECT purge_whatsapp_outbox()`
  );
  return Number(result.rows[0]?.purge_whatsapp_outbox ?? 0);
}

export interface StuckNoticeRef {
  messageId: string;
  /** Needed by stageStuckNotice in 2b. Do not log this. */
  senderId: string;
}

export async function claimStuckNotices(limit: number): Promise<StuckNoticeRef[]> {
  const result = await query<{ message_id: string; sender_id: string }>(
    `SELECT message_id, sender_id FROM claim_stuck_notices($1)`,
    [limit]
  );
  return result.rows.map((row) => ({ messageId: row.message_id, senderId: row.sender_id }));
}
