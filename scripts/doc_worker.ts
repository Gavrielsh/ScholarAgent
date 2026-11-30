/**
 * Document process. Consumes document-ingestion only.
 * A crash or a long parse stays in this process.
 *
 *   npm run worker:doc
 */

import { logError } from "@/lib/core/logger";

import { startWorker } from "./worker_main";

void startWorker("doc").catch((err) => {
  logError("worker_start_failed", err, { role: "doc" });
  process.exit(1);
});
