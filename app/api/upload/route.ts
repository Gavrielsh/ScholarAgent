import { randomUUID } from "node:crypto";

import { NextRequest, NextResponse } from "next/server";

import { parsePositiveInt } from "@/lib/core/env";
import {
  isPayloadTooLargeError,
  readRequestBodyWithLimit,
  requestFromLimitedBody,
} from "@/lib/core/http/readBodyWithLimit";
import { logError, logWarn } from "@/lib/core/logger";
import { assertMinimumLevel, canClassifyAtLevel, type PermissionLevel } from "@/lib/security/auth";
import { extractUserContext, UnauthenticatedError } from "@/lib/security/extractUser";
import { enqueueHttpUploadJob } from "@/lib/domain/ingestion/worker";
import {
  assertDocxZipBudget,
  assertMimeMatchesContent,
  DocumentParseError,
  EXTRACTION_FAILED_MESSAGE,
} from "@/lib/domain/ingestion/parseIsolate";
import {
  insertUploadJob,
  sanitizeUploadFilename,
  UPLOAD_CAP_MESSAGE,
  UPLOAD_TOO_LARGE_MESSAGE,
  UploadJobCapError,
} from "@/lib/domain/ingestion/uploadJob";

// Per-upload size ceiling, 10 MB unless UPLOAD_MAX_BYTES says otherwise.
const MAX_FILE_BYTES = parsePositiveInt(process.env.UPLOAD_MAX_BYTES, 10 * 1024 * 1024);
// Multipart envelope (file + fields + boundary) sits a little above the file cap.
const MAX_BODY_BYTES = parsePositiveInt(
  process.env.UPLOAD_BODY_MAX_BYTES,
  11 * 1024 * 1024
);
const ENQUEUE_TIMEOUT_MS = parsePositiveInt(process.env.UPLOAD_ENQUEUE_TIMEOUT_MS, 2_000);

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const ALLOWED_MIME_TYPES = new Set<string>([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/pdf",
  DOCX_MIME,
]);

// Only Manager (L1) and Admin (L0) may upload knowledge into the corpus.
const MIN_UPLOAD_LEVEL: PermissionLevel = 1;

const VALID_CLASSIFICATION_LEVELS: ReadonlySet<number> = new Set([0, 1, 2, 3]);

function jsonError(
  status: number,
  message: string,
  extra?: Record<string, unknown>
): NextResponse {
  return NextResponse.json({ ok: false, error: message, ...extra }, { status });
}

async function enqueueOrTimeout(jobId: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      enqueueHttpUploadJob(jobId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("enqueue_timeout")), ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  // ── 1. Authentication & authorisation ────────────────────────────────────
  let user;
  try {
    user = await extractUserContext(request);
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      return jsonError(401, err.message);
    }
    logError("upload_auth_failed", err);
    return jsonError(500, "קריאת פרטי האימות נכשלה.");
  }

  try {
    assertMinimumLevel(user, MIN_UPLOAD_LEVEL);
  } catch {
    return jsonError(403, "רק צוות מטה ומנהלות הכשרה רשאים להעלות מסמכים.");
  }

  // ── 2. Bound the body, then parse multipart form ─────────────────────────
  // Auth runs first so an anonymous flood is 401 rather than 413. The stream
  // counter then caps memory before formData() materialises the file.
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readRequestBodyWithLimit(request, MAX_BODY_BYTES);
  } catch (err) {
    if (isPayloadTooLargeError(err)) {
      logWarn("upload_body_too_large", "Upload request exceeded body limit.", {
        maxBytes: err.maxBytes,
        userId: user.userId,
      });
      return jsonError(413, "גוף הבקשה חורג מהמגבלה המותרת.");
    }
    throw err;
  }

  let form: FormData;
  try {
    form = await requestFromLimitedBody(request, rawBytes).formData();
  } catch {
    return jsonError(400, "גוף הבקשה אינו בפורמט multipart/form-data תקין.");
  }

  const file = form.get("file");
  const classificationRaw = form.get("classificationLevel");

  if (!(file instanceof File)) {
    return jsonError(400, "שדה חובה חסר: file.");
  }

  if (classificationRaw === null) {
    return jsonError(400, "שדה חובה חסר: classificationLevel.");
  }

  const classificationLevel = Number.parseInt(String(classificationRaw), 10);
  if (
    !Number.isInteger(classificationLevel) ||
    !VALID_CLASSIFICATION_LEVELS.has(classificationLevel)
  ) {
    return jsonError(
      400,
      `classificationLevel לא תקין: "${classificationRaw}". הערכים המותרים הם 0–3.`
    );
  }

  // The rule itself lives in the security layer; the route only renders it.
  if (!canClassifyAtLevel(user, classificationLevel as PermissionLevel)) {
    return jsonError(
      403,
      `אין לך הרשאה לסווג מסמך מתחת לרמת ההרשאה שלך (${user.permissionLevel}).`
    );
  }

  // ── 3. File validation ───────────────────────────────────────────────────
  if (file.size === 0) {
    return jsonError(400, "הקובץ שהועלה ריק.");
  }

  if (file.size > MAX_FILE_BYTES) {
    return jsonError(413, `הקובץ חורג מהמגבלה המותרת (${MAX_FILE_BYTES} בתים).`);
  }

  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    return jsonError(415, `סוג קובץ לא נתמך: ${file.type || "<unknown>"}.`);
  }

  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch (err) {
    logError("upload_read_failed", err, { userId: user.userId });
    return jsonError(400, "קריאת הקובץ שהועלה נכשלה.");
  }

  const view = new Uint8Array(bytes);
  try {
    assertMimeMatchesContent(view, file.type);
    if (file.type === DOCX_MIME) assertDocxZipBudget(view);
  } catch (err) {
    if (err instanceof DocumentParseError && err.code === "mismatch") {
      return jsonError(422, err.message);
    }
    if (
      err instanceof DocumentParseError &&
      (err.code === "zip-bomb" || err.code === "too-large")
    ) {
      return jsonError(422, UPLOAD_TOO_LARGE_MESSAGE);
    }
    logError("upload_check_failed", err, { userId: user.userId, mimeType: file.type });
    return jsonError(422, EXTRACTION_FAILED_MESSAGE);
  }

  // ── 4. Persist and wake the document worker ──────────────────────────────
  // Parsing and embedding happen on doc-worker. A failed enqueue still returns
  // 202: the row is durable and the document sweeper re-enqueues it.
  const jobId = randomUUID();
  try {
    await insertUploadJob({
      id: jobId,
      userId: user.userId,
      permissionLevel: user.permissionLevel,
      bytes: view,
      mimeType: file.type,
      filename: sanitizeUploadFilename(file.name),
      classificationLevel: classificationLevel as PermissionLevel,
    });
  } catch (err) {
    if (err instanceof UploadJobCapError) {
      logWarn("upload_job_cap", "Uploader already has the maximum number of in-flight jobs.", {
        userId: user.userId,
      });
      return jsonError(429, UPLOAD_CAP_MESSAGE);
    }
    logError("upload_job_insert_failed", err, {
      userId: user.userId,
      mimeType: file.type,
      sizeBytes: file.size,
    });
    return jsonError(503, "שמירת בקשת ההעלאה נכשלה. אפשר לנסות שוב בעוד מספר דקות.");
  }

  try {
    await enqueueOrTimeout(jobId);
  } catch (err) {
    logError("upload_enqueue_failed", err, { userId: user.userId, jobId });
  }

  return NextResponse.json({ ok: true, jobId, status: "queued" }, { status: 202 });
}

// Reject other verbs explicitly so misconfigured clients get a clear signal.
export async function GET(): Promise<NextResponse> {
  return jsonError(405, "יש להשתמש ב-POST בפורמט multipart/form-data להעלאת מסמך.");
}
