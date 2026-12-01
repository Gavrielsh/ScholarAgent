/**
 * Resumes outbox groups the worker no longer holds, and sends the stuck
 * notice. Bodies are read inside deliverOutbound's sender transaction.
 * The Graph call stays outside that transaction.
 *
 * WHATSAPP_OUTBOX_ENABLED=false skips both. Purge is separate and does not send.
 */

import { withSenderTransaction } from "@/lib/core/db";
import { logError } from "@/lib/core/logger";
import {
  persistUnstoredAssistant,
  sendStoredChunk,
  whatsAppOutboxEnabled,
} from "@/lib/domain/whatsapp/dispatch";
import { settleInboxByMessage } from "@/lib/domain/whatsapp/inbox";
import {
  claimStuckNotices,
  deliverOutbound,
  logStuckNoticesPending,
  reclaimStaleOutbox,
  stageStuckNotice,
  STUCK_NOTICE_TEXT,
  type DeliveryResult,
  type OutboxKind,
} from "@/lib/domain/whatsapp/outbox";

const DONE_KINDS = new Set([
  "assistant",
  "unauthorized",
  "interactive",
  "doc-success",
  "doc-denied",
  "doc-failure",
]);

export type StoredSend = (
  kind: string,
  to: string,
  body: string,
  signal?: AbortSignal | null
) => Promise<void>;

/**
 * What a finished group does to the inbox. A receipt and a stuck notice do
 * not. A sent doc-failure is marked done: the sweeper cannot tell a user
 * error from the final failure, because they share a kind and there is no
 * extra column. The worker still marks the final failure failed when the
 * send itself returns sent.
 */
export function inboxSettlement(
  kind: string,
  result: DeliveryResult
): { status: "done" | "failed"; lastError: string | null } | null {
  if (kind === "doc-receipt" || kind === "stuck") return null;
  if (result === "in_flight") return null;
  if (result === "sent" && kind === "apology") return { status: "failed", lastError: "user_notified" };
  if (result === "sent" && DONE_KINDS.has(kind)) return { status: "done", lastError: null };
  if (result === "dead" && kind === "apology") return { status: "failed", lastError: "notify_failed" };
  if (result === "dead") return { status: "failed", lastError: "outbox_dead" };
  return null;
}

async function inboxMessageId(senderId: string, baseKey: string): Promise<string | null> {
  return withSenderTransaction(senderId, async (client) => {
    const result = await client.query<{ inbox_message_id: string | null }>(
      `SELECT inbox_message_id
         FROM whatsapp_outbox
        WHERE base_key = $1 AND sender_id = $2 AND inbox_message_id IS NOT NULL
        LIMIT 1`,
      [baseKey, senderId]
    );
    return result.rows[0]?.inbox_message_id ?? null;
  });
}

async function settleGroup(
  senderId: string,
  baseKey: string,
  kind: string,
  result: DeliveryResult
): Promise<void> {
  const settlement = inboxSettlement(kind, result);
  if (!settlement) return;
  const messageId = await inboxMessageId(senderId, baseKey);
  if (!messageId) return;
  await settleInboxByMessage(senderId, messageId, settlement.status, settlement.lastError);
}

export async function sweepOutbound(options?: {
  senderId?: string;
  send?: StoredSend;
}): Promise<void> {
  if (!whatsAppOutboxEnabled()) return;
  const send = options?.send ?? sendStoredChunk;
  const only = options?.senderId;

  const pending = await reclaimStaleOutbox();
  const seen = new Set<string>();
  for (const row of pending) {
    if (only && row.senderId !== only) continue;
    if (seen.has(row.baseKey)) continue;
    seen.add(row.baseKey);
    try {
      const result = await deliverOutbound({
        key: row.baseKey,
        senderId: row.senderId,
        body: "",
        kind: row.kind as OutboxKind,
        inboxMessageId: null,
        send: (chunk) => send(row.kind, row.senderId, chunk.body, null),
        beforeMarkSent: () => persistUnstoredAssistant(row.senderId, row.baseKey),
      });
      await settleGroup(row.senderId, row.baseKey, row.kind, result);
    } catch (err) {
      logError("outbox_sweep_resume_failed", err, { idempotencyKey: row.idempotencyKey });
    }
  }

  const notices = await claimStuckNotices(50);
  const visible = only ? notices.filter((notice) => notice.senderId === only) : notices;
  logStuckNoticesPending(visible.map((notice) => notice.messageId));
  for (const notice of visible) {
    try {
      await stageStuckNotice(notice.messageId, notice.senderId);
      await deliverOutbound({
        key: `${notice.messageId}:stuck`,
        senderId: notice.senderId,
        body: STUCK_NOTICE_TEXT,
        kind: "stuck",
        inboxMessageId: notice.messageId,
        send: (chunk) => send("stuck", notice.senderId, chunk.body, null),
      });
    } catch (err) {
      logError("outbox_stuck_notice_failed", err, { messageId: notice.messageId });
    }
  }
}
