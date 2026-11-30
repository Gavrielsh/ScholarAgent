/**
 * Test stand-in for parseChild.mjs. Production never spawns this file.
 */

const mode = process.argv[2];

if (mode === "hang") {
  setInterval(() => undefined, 1_000);
} else if (mode === "oom") {
  const chunks = [];
  for (;;) {
    chunks.push(new Array(1_000_000).fill(1));
  }
} else {
  process.stderr.write("parse");
  process.exit(1);
}
