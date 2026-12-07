// HTTP upload processor. Runs inside the document worker, never in the request.
// A user-caused failure settles the row and throws UploadJobTerminalError.
// A failure to start the parser, or an embedding/database failure, releases
// the row so BullMQ can retry until the attempt budget is spent.

import { isAbortError } from "@/lib/core/http";
import { logError, logWarn } from "@/lib/core/logger";
import { UploadJobTerminalError } from "@/lib/core/queue";
import {
  canClassifyAtLevel,
  isElevatedRole,
  lookupUserById,
  type PermissionLevel,
} from "@/lib/security/auth";
import { DocumentLimitError, ingestDocument } from "@/lib/domain/ingestion/pipeline";
import type { DocumentIngestionContext } from "@/lib/domain/ingestion/whatsappDocument";
import {
  DocumentParseError,
  extractTextFromUpload,
  isSizeParseCode,
} from "@/lib/domain/ingestion/parseIsolate";
import {
  claimUploadJob,
  completeUploadJob,
  failUploadJob,
  releaseUploadJob,
  uploadJobState,
  type UploadErrorCode,
  type UploadJobClaim,
} from "@/lib/domain/ingestion/uploadJob";

class UploadInputError extends Error {
  readonly errorCode: UploadErrorCode;

  constructor(errorCode: UploadErrorCode) {
    super(errorCode);
    this.name = "UploadInputError";
    this.errorCode = errorCode;
  }
}

function parseErrorCode(code: DocumentParseError["code"]): UploadErrorCode {
  if (code === "unsupported") return "unsupported";
  if (isSizeParseCode(code)) return "too_large";
  return "extraction_failed";
}

async function runClaimed(claim: UploadJobClaim, ctx: DocumentIngestionContext): Promise<void> {
  const user = await lookupUserById(claim.uploadedBy);
  const level = claim.classificationLevel as PermissionLevel;
  if (!user || !isElevatedRole(user.permissionLevel) || !canClassifyAtLevel(user, level)) {
    throw new UploadInputError("forbidden");
  }

  let text: string;
  try {
    text = await extractTextFromUpload(claim.fileBytes, claim.mimeType, ctx.signal);
  } catch (err) {
    if (err instanceof DocumentParseError && !err.retryable) {
      throw new UploadInputError(parseErrorCode(err.code));
    }
    throw err;
  }

  if (!text.trim()) {
    throw new UploadInputError("no_text");
  }

  let result;
  try {
    result = await ingestDocument({
      documentId: claim.id,
      externalMessageId: claim.id,
      filename: claim.filename,
      mimeType: claim.mimeType,
      text,
      classificationLevel: level,
      uploadedByUserId: user.userId,
      uploadedByPermissionLevel: user.permissionLevel,
      source: "upload_api",
      extraMetadata: {
        organization_id: user.organizationId ?? null,
        original_size_bytes: claim.sizeBytes,
      },
      signal: ctx.signal,
    });
  } catch (err) {
    if (err instanceof DocumentLimitError) throw new UploadInputError("too_large");
    throw err;
  }

  const settled = await completeUploadJob(claim.id, result.documentId, result.chunkCount);
  if (settled) return;

  const status = await uploadJobState(claim.id);
  if (status === "completed" || status === "failed") return;
  throw new Error("upload_job_complete_missed");
}

export async function processHttpUpload(
  uploadJobId: string,
  ctx: DocumentIngestionContext
): Promise<void> {
  const claim = await claimUploadJob(uploadJobId);
  if (!claim) {
    const status = await uploadJobState(uploadJobId);
    if (status === "processing") throw new Error("upload_job_lease_held");
    return;
  }

  try {
    await runClaimed(claim, ctx);
  } catch (err) {
    if (err instanceof UploadJobTerminalError) throw err;
    if (err instanceof UploadInputError) {
      logWarn("upload_job_rejected", "Upload job rejected before ingestion.", {
        jobId: uploadJobId,
        errorCode: err.errorCode,
        mimeType: claim.mimeType,
        sizeBytes: claim.sizeBytes,
      });
      await failUploadJob(uploadJobId, err.errorCode);
      throw new UploadJobTerminalError(err.errorCode);
    }

    const finalAttempt = ctx.attempt >= ctx.maxAttempts;
    logError("upload_job_failed", err, {
      jobId: uploadJobId,
      mimeType: claim.mimeType,
      sizeBytes: claim.sizeBytes,
      attempt: ctx.attempt,
      maxAttempts: ctx.maxAttempts,
      finalAttempt,
      aborted: isAbortError(err),
    });

    if (!finalAttempt) {
      await releaseUploadJob(uploadJobId);
      throw err;
    }
    await failUploadJob(uploadJobId, "ingest_failed");
    throw new UploadJobTerminalError("ingest_failed");
  }
}
