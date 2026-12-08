/**
 * Chat process. Consumes whatsapp-incoming and memory-summarization.
 * Owns the inbox/outbox sweep and both purges.
 *
 *   npm run worker:chat
 */

import { logError } from "@/lib/core/logger";

import { startWorker } from "./worker_main";

void startWorker("chat").catch((err) => {
  logError("worker_start_failed", err, { role: "chat" });
  process.exit(1);
});
