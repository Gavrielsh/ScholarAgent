/**
 * Outer deadline for scripts/smoke/recovery_reliability.ts.
 *
 * The suite's own timer cannot fire when that process is blocked in a libuv
 * poll: an unref'd timer is not part of the poll timeout, and even a
 * referenced one cannot run while the main thread is inside a native call.
 * Workers catch SIGTERM and the hang parser ignores it, so a runner waiting
 * on the process group never finishes the step and never publishes the log.
 *
 * This process stays responsive, and on deadline or on SIGTERM it SIGKILLs
 * the suite's process group. Linux puts that group in its own session so a
 * leftover parser cannot pin the Actions step after this process exits.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

const LIMIT_MS = 6 * 60 * 1000;
const linux = process.platform !== "win32";

const child = spawn(
  process.execPath,
  ["--env-file-if-exists=.env.local", "--import", "tsx", "scripts/smoke/recovery_reliability.ts"],
  {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    detached: linux,
    windowsHide: true,
  }
);

let finished = false;

function killTree() {
  const pid = child.pid;
  if (!pid) return;
  if (linux) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
    return;
  }
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
}

function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  killTree();
  process.exit(code);
}

const timer = setTimeout(() => {
  fs.writeSync(1, "\n  recovery watchdog: 6 minutes elapsed; killing the suite\n");
  finish(1);
}, LIMIT_MS);

child.on("error", (err) => {
  fs.writeSync(2, `recovery watchdog: failed to start suite: ${err.message}\n`);
  finish(1);
});

child.on("exit", (code, signal) => {
  if (signal) finish(1);
  else finish(code ?? 1);
});

process.on("SIGTERM", () => finish(1));
process.on("SIGINT", () => finish(1));
