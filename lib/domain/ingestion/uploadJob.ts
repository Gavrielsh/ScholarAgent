// Durable HTTP upload job. The route inserts the file and returns 202.
// The document worker claims it through a definer; scholaragent_app cannot
// read file_bytes and cannot move the status.

import { query, withUserTransaction } from "@/lib/core/db";
import type { AccessLevel } from "@/lib/core/db/accessLevel";
import { EXTRACTION_FAILED_MESSAGE } from "@/lib/domain/ingestion/parseIsolate";

export const UPLOAD_JOB_CAP = 10;
export const UPLOAD_JOB_CAP_CODE = "UPL01";

const FILENAME_MAX_CHARS = 512;

export const UPLOAD_TOO_LARGE_MESSAGE =
  "המסמך גדול מכדי להיקלט בבת אחת. כדאי לפצל אותו ולשלוח שוב.";
export const UPLOAD_NO_TEXT_MESSAGE = "לא נמצא טקסט שניתן לחלץ מהקובץ.";
export const UPLOAD_UNSUPPORTED_MESSAGE =
  "סוג הקובץ אינו נתמך. אפשר לשלוח קבצים מסוג PDF, DOCX, TXT, MD או CSV.";
export const UPLOAD_FORBIDDEN_MESSAGE = "רק צוות מטה ומנהלות הכשרה רשאים להעלות מסמכים.";
export const UPLOAD_INGEST_FAILED_MESSAGE =
  "טעינת המסמך נכשלה. אפשר לנסות שוב בעוד מספר דקות.";
export const UPLOAD_CAP_MESSAGE =
  "יש יותר מדי מסמכים שממתינים לעיבוד. אפשר לנסות שוב אחרי שחלק מהם יסתיימו.";

export type UploadJobStatus = "queued" | "processing" | "completed" | "failed";

export type UploadErrorCode =
  | "extraction_failed"
  | "too_large"
  | "no_text"
  | "unsupported"
  | "forbidden"
  | "ingest_failed";

const ERROR_MESSAGES: Record<UploadErrorCode, string> = {
  extraction_failed: EXTRACTION_FAILED_MESSAGE,
  too_large: UPLOAD_TOO_LARGE_MESSAGE,
  no_text: UPLOAD_NO_TEXT_MESSAGE,
  unsupported: UPLOAD_UNSUPPORTED_MESSAGE,
  forbidden: UPLOAD_FORBIDDEN_MESSAGE,
  ingest_failed: UPLOAD_INGEST_FAILED_MESSAGE,
};

export function uploadErrorMessage(code: string | null): string | null {
  if (!code) return null;
  if (code in ERROR_MESSAGES) return ERROR_MESSAGES[code as UploadErrorCode];
  return UPLOAD_INGEST_FAILED_MESSAGE;
}

export function sanitizeUploadFilename(name: string): string {
  const base = name.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f]/g, "").trim();
  const sliced = base.slice(0, FILENAME_MAX_CHARS);
  return sliced.length > 0 ? sliced : "document";
}

export class UploadJobCapError extends Error {
  constructor() {
    super("upload_job_cap");
    this.name = "UploadJobCapError";
  }
}

export interface UploadJobView {
  id: string;
  status: UploadJobStatus;
  mimeType: string;
  filename: string;
  classificationLevel: number;
  sizeBytes: number;
  errorCode: string | null;
  documentId: string | null;
  chunkCount: number | null;
}

export interface UploadJobClaim {
  id: string;
  uploadedBy: string;
  mimeType: string;
  filename: string;
  classificationLevel: AccessLevel;
  sizeBytes: number;
  attempts: number;
  fileBytes: Buffer;
}

interface PostgresErrorShape {
  code?: unknown;
}

function postgresCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as PostgresErrorShape).code;
  return typeof code === "string" ? code : undefined;
}

function asStatus(value: string): UploadJobStatus {
  if (value === "queued" || value === "processing" || value === "completed" || value === "failed") {
    return value;
  }
  throw new Error("upload_job_status_unreadable");
}

export async function insertUploadJob(input: {
  id: string;
  userId: string;
  permissionLevel: AccessLevel;
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
  classificationLevel: AccessLevel;
}): Promise<void> {
  const filename = sanitizeUploadFilename(input.filename);
  const bytes = Buffer.from(input.bytes);
  try {
    await withUserTransaction(input.userId, input.permissionLevel, (client) =>
      client.query(
        `INSERT INTO upload_jobs (
           id, uploaded_by, file_bytes, mime_type, filename, classification_level, size_bytes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          input.id,
          input.userId,
          bytes,
          input.mimeType,
          filename,
          input.classificationLevel,
          bytes.byteLength,
        ]
      )
    );
  } catch (err) {
    if (postgresCode(err) === UPLOAD_JOB_CAP_CODE) throw new UploadJobCapError();
    throw err;
  }
}

export async function readUploadJob(
  userId: string,
  permissionLevel: AccessLevel,
  jobId: string
): Promise<UploadJobView | null> {
  const result = await withUserTransaction(userId, permissionLevel, (client) =>
    client.query<{
      id: string;
      status: string;
      mime_type: string;
      filename: string;
      classification_level: number;
      size_bytes: number;
      error_code: string | null;
      document_id: string | null;
      chunk_count: number | null;
    }>(
      `SELECT id, status, mime_type, filename, classification_level, size_bytes,
              error_code, document_id, chunk_count
         FROM upload_jobs
        WHERE id = $1`,
      [jobId]
    )
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    status: asStatus(row.status),
    mimeType: row.mime_type,
    filename: row.filename,
    classificationLevel: row.classification_level,
    sizeBytes: row.size_bytes,
    errorCode: row.error_code,
    documentId: row.document_id,
    chunkCount: row.chunk_count,
  };
}

export async function claimUploadJob(jobId: string): Promise<UploadJobClaim | null> {
  const result = await query<{
    id: string;
    uploaded_by: string;
    mime_type: string;
    filename: string;
    classification_level: number;
    size_bytes: number;
    attempts: number;
    file_bytes: Buffer;
  }>(
    `SELECT id, uploaded_by, mime_type, filename, classification_level, size_bytes,
            attempts, file_bytes
       FROM claim_upload_job($1)`,
    [jobId]
  );
  const row = result.rows[0];
  if (!row) return null;
  const level = row.classification_level;
  if (level !== 0 && level !== 1 && level !== 2 && level !== 3) {
    throw new Error("upload_job_classification_unreadable");
  }
  return {
    id: row.id,
    uploadedBy: row.uploaded_by,
    mimeType: row.mime_type,
    filename: row.filename,
    classificationLevel: level,
    sizeBytes: row.size_bytes,
    attempts: row.attempts,
    fileBytes: row.file_bytes,
  };
}

export async function uploadJobState(jobId: string): Promise<UploadJobStatus | null> {
  const result = await query<{ upload_job_state: string | null }>(
    `SELECT upload_job_state($1) AS upload_job_state`,
    [jobId]
  );
  const status = result.rows[0]?.upload_job_state;
  if (!status) return null;
  return asStatus(status);
}

export async function completeUploadJob(
  jobId: string,
  documentId: string,
  chunkCount: number
): Promise<boolean> {
  const result = await query<{ complete_upload_job: boolean }>(
    `SELECT complete_upload_job($1, $2, $3) AS complete_upload_job`,
    [jobId, documentId, chunkCount]
  );
  return result.rows[0]?.complete_upload_job === true;
}

export async function failUploadJob(jobId: string, code: UploadErrorCode): Promise<boolean> {
  const result = await query<{ fail_upload_job: boolean }>(
    `SELECT fail_upload_job($1, $2) AS fail_upload_job`,
    [jobId, code]
  );
  return result.rows[0]?.fail_upload_job === true;
}

export async function releaseUploadJob(jobId: string): Promise<boolean> {
  const result = await query<{ release_upload_job: boolean }>(
    `SELECT release_upload_job($1) AS release_upload_job`,
    [jobId]
  );
  return result.rows[0]?.release_upload_job === true;
}

export interface UploadReclaimRow {
  id: string | null;
  promoted: number | string | null;
}

export async function reclaimStaleUploadJobs(leaseSeconds: number): Promise<{
  ids: string[];
  promoted: number;
}> {
  const result = await query<UploadReclaimRow>(
    `SELECT id, promoted FROM reclaim_stale_upload_jobs($1)`,
    [leaseSeconds]
  );
  let promoted = 0;
  const ids: string[] = [];
  for (const row of result.rows) {
    const count = Number(row.promoted ?? 0);
    if (Number.isFinite(count) && count > promoted) promoted = count;
    if (row.id) ids.push(row.id);
  }
  return { ids, promoted };
}

export async function listUploadJobsToEnqueue(minAgeSeconds: number): Promise<string[]> {
  const result = await query<{ id: string }>(
    `SELECT id FROM list_upload_jobs_to_enqueue($1)`,
    [minAgeSeconds]
  );
  return result.rows.map((row) => row.id);
}

export async function purgeUploadJobs(): Promise<number> {
  const result = await query<{ purge_upload_jobs: number }>(
    `SELECT purge_upload_jobs() AS purge_upload_jobs`
  );
  return result.rows[0]?.purge_upload_jobs ?? 0;
}
