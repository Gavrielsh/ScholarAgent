/**
 * The one send path for a user-visible WhatsApp reply.
 *
 * WHATSAPP_OUTBOX_ENABLED defaults to on. "false" or "0" keeps today's direct
 * Graph send so a bad deploy can roll back without a migration. The Hebrew
 * stays in the menu and text helpers; this file only chooses the transport.
 *
 * Removal rule: once the outbox path has been stable, delete the env var, the
 * direct branch, and the flag-off test in one commit. CI must fail if anything
 * still reads WHATSAPP_OUTBOX_ENABLED.
 */

import { withSenderTransaction } from "@/lib/core/db";
import { logError } from "@/lib/core/logger";
import { appendChatEntries, hasStoredMessage } from "@/lib/domain/chat/session/history";
import { redactPhone } from "@/lib/security/auth";
import { sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import {
  interactiveMenuBody,
  sendInteractiveMenu,
  type InteractiveMenu,
} from "@/lib/domain/whatsapp/interactiveMenus";
import {
  deliverOutbound,
  type DeliveryResult,
  type OutboxKind,
} from "@/lib/domain/whatsapp/outbox";

export interface DispatchOutboundInput {
  key: string;
  senderId: string;
  kind: OutboxKind;
  body: string;
  inboxMessageId: string | null;
  finalAttempt: boolean;
  signal?: AbortSignal | null;
}

export function whatsAppOutboxEnabled(): boolean {
  const raw = process.env.WHATSAPP_OUTBOX_ENABLED;
  if (raw == null || raw.trim() === "") return true;
  const value = raw.trim().toLowerCase();
  return value !== "false" && value !== "0";
}

/** Text goes out as text. An interactive row is rebuilt into buttons. */
export async function sendStoredChunk(
  kind: string,
  to: string,
  body: string,
  signal?: AbortSignal | null
): Promise<void> {
  if (kind === "interactive") {
    await sendInteractiveMenu(to, body, signal);
    return;
  }
  await sendWhatsAppTextMessage({ to, body, signal });
}

export async function dispatchOutbound(input: DispatchOutboundInput): Promise<DeliveryResult> {
  if (!whatsAppOutboxEnabled()) {
    await sendStoredChunk(input.kind, input.senderId, input.body, input.signal);
    return "sent";
  }
  return deliverOutbound({
    key: input.key,
    senderId: input.senderId,
    body: input.body,
    kind: input.kind,
    inboxMessageId: input.inboxMessageId,
    finalAttempt: input.finalAttempt,
    send: (chunk) => sendStoredChunk(input.kind, input.senderId, chunk.body, input.signal),
  });
}

/**
 * Session is set by the caller before this, so a failed send leaves an
 * idempotent session and the retry resumes the same menu.
 */
export async function deliverInteractiveMenu(
  to: string,
  menu: InteractiveMenu,
  ctx: { messageId: string | null; finalAttempt: boolean; signal?: AbortSignal | null }
): Promise<DeliveryResult> {
  const body = interactiveMenuBody(menu);
  if (!ctx.messageId) {
    await sendInteractiveMenu(to, body, ctx.signal);
    return "sent";
  }
  return dispatchOutbound({
    key: `${ctx.messageId}:interactive`,
    senderId: to,
    kind: "interactive",
    body,
    inboxMessageId: ctx.messageId,
    finalAttempt: ctx.finalAttempt,
    signal: ctx.signal,
  });
}

/**
 * When the assistant group already exists, resume it and do not generate
 * again. A lookup error throws: failing open here would send a second answer.
 * No rows means this attempt is the first one to reach the send.
 */
export async function resumeAssistantIfPresent(
  senderId: string,
  messageId: string,
  finalAttempt: boolean,
  signal?: AbortSignal | null
): Promise<DeliveryResult | null> {
  const key = `${messageId}:assistant`;
  const count = await withSenderTransaction(senderId, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM whatsapp_outbox WHERE base_key = $1 AND sender_id = $2 LIMIT 1`,
      [key, senderId]
    );
    return result.rowCount ?? 0;
  });
  if (count === 0) return null;
  return deliverOutbound({
    key,
    senderId,
    body: "",
    kind: "assistant",
    inboxMessageId: messageId,
    finalAttempt,
    send: (chunk) => sendStoredChunk("assistant", senderId, chunk.body, signal),
    beforeMarkSent: () => persistUnstoredAssistant(senderId, key),
  });
}

/**
 * Stores the assistant turn when a crash resumed the send before the
 * transcript write. The outbox still holds the chunk bodies until the chunk
 * is marked sent, and that mark is what clears them. A turn that is already
 * stored is left as it is, so the original full answer wins over a replay.
 */
export async function persistUnstoredAssistant(senderId: string, baseKey: string): Promise<void> {
  if (!baseKey.endsWith(":assistant")) return;
  try {
    if (await hasStoredMessage(senderId, baseKey)) return;
    const content = await withSenderTransaction(senderId, async (client) => {
      const result = await client.query<{ body: string | null }>(
        `SELECT body FROM whatsapp_outbox
          WHERE base_key = $1 AND sender_id = $2 AND body IS NOT NULL
          ORDER BY sequence`,
        [baseKey, senderId]
      );
      return result.rows.map((row) => row.body ?? "").join("");
    });
    if (!content) return;
    await appendChatEntries(senderId, [
      {
        role: "assistant",
        content,
        timestamp: new Date().toISOString(),
        messageId: baseKey,
      },
    ]);
  } catch (err) {
    logError("chat_history_outbound_persist_failed", err, {
      senderId: redactPhone(senderId),
      messageId: baseKey,
    });
  }
}
