/**
 * PDF and DOCX text extraction. Spawned by parseIsolate.ts.
 *
 * This process must not import the application. The parent passes an allow-listed
 * environment, the bytes on stdin, and the caps as arguments. Caps passed in
 * are clamped to the hard ceilings below so a caller cannot raise them.
 *
 * Imports of the parsers are dynamic and happen after the environment scrub.
 * On Windows, Node injects account-path variables even when the parent passed
 * a smaller env block. Those are removed before pdf-parse or mammoth load.
 */

const KEEP_ENV = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "TEMP",
  "TMP",
  "WINDIR",
  "LANG",
  "LC_ALL",
]);

for (const key of Object.keys(process.env)) {
  if (!KEEP_ENV.has(key.toUpperCase())) delete process.env[key];
}

if (process.argv.includes("--probe-env")) {
  process.stdout.write(Object.keys(process.env).sort().join("\n"));
  process.exit(0);
}

const { createRequire } = await import("node:module");
const { PDFParse } = await import("pdf-parse");
const mammoth = createRequire(import.meta.url)("mammoth");

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const HARD_MAX_INPUT_BYTES = 20 * 1024 * 1024;
const HARD_MAX_OUTPUT_CHARS = 2_000_000;

function flag(argv, name, fallback, ceiling) {
  const index = argv.indexOf(name);
  const parsed = index === -1 ? fallback : Number(argv[index + 1]);
  if (!Number.isFinite(parsed) || parsed < 1) return Math.min(fallback, ceiling);
  return Math.min(Math.floor(parsed), ceiling);
}

function fail(token, code) {
  process.stderr.write(token);
  process.exit(code);
}

async function readStdin(maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > maxBytes) fail("too-large", 3);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function main() {
  const mime = flagValue(process.argv, "--mime");
  const maxInput = flag(process.argv, "--max-input", HARD_MAX_INPUT_BYTES, HARD_MAX_INPUT_BYTES);
  const maxOutput = flag(process.argv, "--max-output", HARD_MAX_OUTPUT_CHARS, HARD_MAX_OUTPUT_CHARS);
  const bytes = await readStdin(maxInput);

  let text = "";
  if (mime === "application/pdf") {
    const parser = new PDFParse({ data: new Uint8Array(bytes) });
    try {
      const result = await parser.getText();
      text = String(result.text ?? "").trim();
    } finally {
      await parser.destroy();
    }
  } else if (mime === DOCX_MIME) {
    const result = await mammoth.extractRawText({ buffer: bytes });
    text = String(result.value ?? "");
  } else {
    fail("unsupported", 4);
  }

  if (text.length > maxOutput) fail("output-cap", 2);
  process.stdout.write(text);
}

function flagValue(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? "" : String(argv[index + 1] ?? "");
}

main().catch(() => {
  fail("parse", 1);
});
