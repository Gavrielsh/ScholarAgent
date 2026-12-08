/**
 * Parent side of document parsing.
 *
 * Text, Markdown, and CSV are decoded here. PDF and DOCX are handed to
 * parseChild.mjs, which receives no application secrets. The child is killed
 * if it exceeds the wall-clock cap, or immediately when the caller's signal
 * aborts (job deadline or worker drain). A heap abort stays inside that process.
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parsePositiveInt } from "@/lib/core/env";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TEXT_MIMES = new Set(["text/plain", "text/markdown", "text/csv"]);

/** Hard ceilings. Environment variables may lower these, not raise them. */
export const PARSE_MAX_INPUT_BYTES = 20 * 1024 * 1024;
export const PARSE_MAX_OUTPUT_CHARS = 2_000_000;
const PARSE_TIMEOUT_MS = 30_000;
const PARSE_KILL_GRACE_MS = 2_000;
const PARSE_MAX_OLD_SPACE_MB = 256;

const DOCX_MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const DOCX_MAX_ENTRIES = 1_000;
const DOCX_MAX_RATIO = 100;

const ZIP_CENTRAL = 0x02014b50;
const ZIP_EOCD = 0x06054b50;

export const EXTRACTION_FAILED_MESSAGE =
  "חילוץ הטקסט מהקובץ נכשל. ודאו שהקובץ תקין ולא מוגן בסיסמה.";

export type DocumentParseCode =
  | "unsupported"
  | "mismatch"
  | "timeout"
  | "oom"
  | "crashed"
  | "too-large"
  | "output-cap"
  | "zip-bomb"
  | "parse"
  | "spawn";

export class DocumentParseError extends Error {
  readonly code: DocumentParseCode;
  readonly retryable: boolean;

  constructor(code: DocumentParseCode, message: string) {
    super(message);
    this.name = "DocumentParseError";
    this.code = code;
    this.retryable = code === "spawn";
  }
}

/** The file is too big to parse within budget: input, output, or zip expansion. */
export function isSizeParseCode(code: DocumentParseCode): boolean {
  return code === "too-large" || code === "output-cap" || code === "zip-bomb";
}

function cappedInt(name: string, fallback: number, ceiling: number): number {
  return Math.min(parsePositiveInt(process.env[name], fallback), ceiling);
}

function normalizeMime(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * Rejects a claimed MIME type that does not match the file's magic bytes.
 * Text types are not sniffed (UTF-8 has no reliable header).
 */
export function assertMimeMatchesContent(bytes: Uint8Array, mimeType: string): void {
  const mime = normalizeMime(mimeType);
  if (mime === "application/pdf") {
    const header = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
    if (header !== "%PDF") {
      throw new DocumentParseError("mismatch", "סוג הקובץ המוצהר הוא PDF אך תוכן הקובץ אינו PDF.");
    }
    return;
  }
  if (mime === DOCX_MIME) {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new DocumentParseError(
        "mismatch",
        "סוג הקובץ המוצהר הוא DOCX אך תוכן הקובץ אינו ארכיון ZIP."
      );
    }
  }
}

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

/**
 * Reads the ZIP central directory only. A declared uncompressed size, entry
 * count, or ratio past the budget is rejected before the archive is inflated.
 */
export function assertDocxZipBudget(bytes: Uint8Array): void {
  if (bytes.length < 22) {
    throw new DocumentParseError("parse", "DOCX zip directory is missing");
  }
  const windowStart = Math.max(0, bytes.length - (65_535 + 22));
  let eocd = -1;
  for (let i = bytes.length - 22; i >= windowStart; i -= 1) {
    if (readU32(bytes, i) === ZIP_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new DocumentParseError("parse", "DOCX zip directory is missing");
  }

  const entries = readU16(bytes, eocd + 10);
  const directorySize = readU32(bytes, eocd + 12);
  const directoryOffset = readU32(bytes, eocd + 16);
  if (entries > DOCX_MAX_ENTRIES) {
    throw new DocumentParseError("zip-bomb", "DOCX declares too many entries");
  }
  if (directoryOffset === 0xffffffff || directorySize === 0xffffffff) {
    throw new DocumentParseError("too-large", "DOCX uses a zip64 directory");
  }
  if (directoryOffset + directorySize > bytes.length) {
    throw new DocumentParseError("parse", "DOCX zip directory is truncated");
  }

  let offset = directoryOffset;
  let uncompressed = 0;
  let compressed = 0;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > bytes.length || readU32(bytes, offset) !== ZIP_CENTRAL) {
      throw new DocumentParseError("parse", "DOCX zip directory entry is truncated");
    }
    const entryCompressed = readU32(bytes, offset + 20);
    const entryUncompressed = readU32(bytes, offset + 24);
    const nameLength = readU16(bytes, offset + 28);
    const extraLength = readU16(bytes, offset + 30);
    const commentLength = readU16(bytes, offset + 32);
    if (entryCompressed === 0xffffffff || entryUncompressed === 0xffffffff) {
      throw new DocumentParseError("too-large", "DOCX entry uses zip64 sizes");
    }
    if (
      entryUncompressed > DOCX_MAX_UNCOMPRESSED_BYTES ||
      (entryCompressed === 0
        ? entryUncompressed > 0
        : entryUncompressed > entryCompressed * DOCX_MAX_RATIO)
    ) {
      throw new DocumentParseError("zip-bomb", "DOCX entry exceeds the compression budget");
    }
    uncompressed += entryUncompressed;
    compressed += entryCompressed;
    if (
      uncompressed > DOCX_MAX_UNCOMPRESSED_BYTES ||
      (compressed === 0 ? uncompressed > 0 : uncompressed > compressed * DOCX_MAX_RATIO)
    ) {
      throw new DocumentParseError("zip-bomb", "DOCX exceeds the compression budget");
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
}

const activeParseChildren = new Set<ChildProcess>();

/** SIGKILL every parser child this process still has. Synchronous. */
export function killActiveParseChildren(): void {
  for (const child of activeParseChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      // The child has already exited.
    }
  }
}

const DEFAULT_PARSE_SCRIPT = path.join(
  process.cwd(),
  "lib",
  "domain",
  "ingestion",
  "parseChild.mjs"
);

/**
 * `scriptPath` is the unit-test override and is used as given.
 * `PARSE_CHILD_SCRIPT` is ignored in production. Otherwise its real path must
 * stay inside `scripts/ops/recovery/`.
 */
export function resolveParseChildScript(explicit?: string): string {
  if (explicit) return explicit;
  const override = process.env.PARSE_CHILD_SCRIPT?.trim();
  if (!override || process.env.NODE_ENV === "production") return DEFAULT_PARSE_SCRIPT;

  const recoveryDir = fs.realpathSync(path.join(process.cwd(), "scripts", "ops", "recovery"));
  let resolved: string;
  try {
    resolved = fs.realpathSync(override);
  } catch {
    throw new DocumentParseError("spawn", "PARSE_CHILD_SCRIPT does not resolve");
  }
  const relative = path.relative(recoveryDir, resolved);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new DocumentParseError("spawn", "PARSE_CHILD_SCRIPT is outside scripts/ops/recovery");
  }
  return resolved;
}

export function parserChildEnv(): NodeJS.ProcessEnv {
  const names =
    process.platform === "win32"
      ? ["SYSTEMROOT", "SYSTEMDRIVE", "PATH", "TEMP", "TMP", "PATHEXT"]
      : ["PATH", "LANG", "LC_ALL"];
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
}

export interface ParseChildRequest {
  bytes: Uint8Array;
  mimeType: string;
  signal?: AbortSignal | null;
  /** Test-only replacement for parseChild.mjs. */
  scriptPath?: string;
  /** Test-only arguments. Production passes the mime type and the caps. */
  scriptArgs?: string[];
  timeoutMs?: number;
  killGraceMs?: number;
  maxOldSpaceMb?: number;
  maxOutputChars?: number;
  maxInputBytes?: number;
}

function abortError(): Error {
  const error = new Error("Parser aborted");
  error.name = "AbortError";
  return error;
}

function writeStdin(stdin: NodeJS.WritableStream, payload: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stdin.off("error", onError);
      stdin.off("finish", onDone);
      stdin.off("close", onDone);
    };
    stdin.on("error", onError);
    stdin.on("finish", onDone);
    stdin.on("close", onDone);
    if (stdin.write(payload)) stdin.end();
    else stdin.once("drain", () => stdin.end());
  });
}

export async function spawnParseChild(request: ParseChildRequest): Promise<string> {
  if (request.signal?.aborted) throw abortError();

  const maxInputBytes = Math.min(
    request.maxInputBytes ?? cappedInt("PARSE_MAX_INPUT_BYTES", PARSE_MAX_INPUT_BYTES, PARSE_MAX_INPUT_BYTES),
    PARSE_MAX_INPUT_BYTES
  );
  const maxOutputChars = Math.min(
    request.maxOutputChars ??
      cappedInt("PARSE_MAX_OUTPUT_CHARS", PARSE_MAX_OUTPUT_CHARS, PARSE_MAX_OUTPUT_CHARS),
    PARSE_MAX_OUTPUT_CHARS
  );
  const timeoutMs = request.timeoutMs ?? cappedInt("PARSE_TIMEOUT_MS", PARSE_TIMEOUT_MS, PARSE_TIMEOUT_MS);
  const killGraceMs =
    request.killGraceMs ?? cappedInt("PARSE_KILL_GRACE_MS", PARSE_KILL_GRACE_MS, PARSE_KILL_GRACE_MS);
  const maxOldSpaceMb = Math.min(
    request.maxOldSpaceMb ??
      cappedInt("PARSE_MAX_OLD_SPACE_MB", PARSE_MAX_OLD_SPACE_MB, PARSE_MAX_OLD_SPACE_MB),
    PARSE_MAX_OLD_SPACE_MB
  );
  const scriptPath = resolveParseChildScript(request.scriptPath);
  const scriptArgs = request.scriptArgs ?? [
    "--mime",
    request.mimeType,
    "--max-input",
    String(maxInputBytes),
    "--max-output",
    String(maxOutputChars),
  ];

  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${maxOldSpaceMb}`, scriptPath, ...scriptArgs],
    {
      env: parserChildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }
  ) as ChildProcessWithoutNullStreams;

  activeParseChildren.add(child);
  child.once("close", () => {
    activeParseChildren.delete(child);
  });

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 4_096) stderr += chunk.toString("utf8");
  });

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let outputCapped = false;
  const maxStdoutBytes = (maxOutputChars + 1) * 4;
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxStdoutBytes) {
      outputCapped = true;
      child.kill("SIGKILL");
      return;
    }
    stdoutChunks.push(chunk);
  });

  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  const clearTimers = () => {
    if (killTimer) clearTimeout(killTimer);
    if (graceTimer) clearTimeout(graceTimer);
  };
  const onAbort = () => {
    child.kill("SIGKILL");
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });

  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    }
  ).then(
    (value) => ({ ok: true as const, value }),
    (err: unknown) => ({ ok: false as const, err })
  );

  killTimer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    graceTimer = setTimeout(() => child.kill("SIGKILL"), killGraceMs);
  }, timeoutMs);

  child.stdin.on("error", () => undefined);
  try {
    await writeStdin(child.stdin, Buffer.from(request.bytes));
  } catch {
    // The child may already have exited. The close handler decides why.
  }

  const outcome = await done;
  clearTimers();
  request.signal?.removeEventListener("abort", onAbort);

  if (!outcome.ok) {
    const code =
      typeof outcome.err === "object" && outcome.err !== null && "code" in outcome.err
        ? String((outcome.err as { code: unknown }).code)
        : "error";
    throw new DocumentParseError("spawn", `Parser child failed to start (${code})`);
  }
  if (request.signal?.aborted) throw abortError();
  if (outputCapped) {
    throw new DocumentParseError("output-cap", "Parser output exceeded the character cap");
  }
  if (timedOut) {
    throw new DocumentParseError("timeout", "Parser exceeded the wall-clock cap");
  }

  const errText = stderr.trim();
  if (
    outcome.value.code === 134 ||
    outcome.value.signal === "SIGABRT" ||
    /heap out of memory|FATAL ERROR/i.test(errText)
  ) {
    throw new DocumentParseError("oom", "Parser ran out of memory");
  }
  if (outcome.value.code === 0) {
    const text = Buffer.concat(stdoutChunks).toString("utf8");
    if (text.length > maxOutputChars) {
      throw new DocumentParseError("output-cap", "Parser output exceeded the character cap");
    }
    return text;
  }
  if (outcome.value.code === 2 || errText === "output-cap") {
    throw new DocumentParseError("output-cap", "Parser output exceeded the character cap");
  }
  if (outcome.value.code === 3 || errText === "too-large") {
    throw new DocumentParseError("too-large", "Parser input exceeded the byte cap");
  }
  if (outcome.value.code === 4 || errText === "unsupported") {
    throw new DocumentParseError("unsupported", "Parser rejected the MIME type");
  }
  if (outcome.value.signal === "SIGKILL" || outcome.value.code === null) {
    throw new DocumentParseError("crashed", "Parser child was killed");
  }
  throw new DocumentParseError("parse", "Parser could not read the document");
}

function asBytes(bytes: ArrayBuffer | Uint8Array): Uint8Array {
  if (bytes instanceof Uint8Array) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

/**
 * Extracts plain text from a raw file buffer based on its MIME type, and throws
 * DocumentParseError rather than returning empty text for a bad file. Supported
 * MIME types: text/plain, text/markdown, text/csv, application/pdf, and
 * application/vnd.openxmlformats-officedocument.wordprocessingml.document.
 */
export async function extractTextFromUpload(
  bytes: ArrayBuffer | Uint8Array,
  mimeType: string,
  signal?: AbortSignal | null
): Promise<string> {
  const mime = normalizeMime(mimeType);
  const view = asBytes(bytes);
  const maxInputBytes = cappedInt("PARSE_MAX_INPUT_BYTES", PARSE_MAX_INPUT_BYTES, PARSE_MAX_INPUT_BYTES);
  if (view.byteLength > maxInputBytes) {
    throw new DocumentParseError("too-large", `Input is ${view.byteLength} bytes, above the ${maxInputBytes}-byte cap`);
  }
  if (TEXT_MIMES.has(mime)) {
    return new TextDecoder("utf-8").decode(view);
  }
  if (mime !== "application/pdf" && mime !== DOCX_MIME) {
    throw new DocumentParseError("unsupported", `Unsupported MIME type for text extraction: "${mime}"`);
  }
  assertMimeMatchesContent(view, mime);
  if (mime === DOCX_MIME) assertDocxZipBudget(view);
  return spawnParseChild({ bytes: view, mimeType: mime, signal, maxInputBytes });
}
