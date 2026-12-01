/**
 * Test child that ignores SIGTERM and stays up until SIGKILL.
 *
 * spawnParseChild only selects this file when PARSE_CHILD_SCRIPT resolves
 * inside scripts/recovery/ and NODE_ENV is not production. It writes its pid
 * so the recovery script can see that the child started, and can reap it
 * after a hard kill of the parent.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

writeFileSync(path.join(tmpdir(), "scholaragent-recovery-hang.pid"), String(process.pid));

process.on("SIGTERM", () => {
  // The parent drain path must SIGKILL. Surviving SIGTERM is the point.
});

setInterval(() => undefined, 60_000);
