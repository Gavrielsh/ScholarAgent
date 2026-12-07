import { NextRequest, NextResponse } from "next/server";

import { logError } from "@/lib/core/logger";
import { assertMinimumLevel, type PermissionLevel } from "@/lib/security/auth";
import {
  AUTH_LOOKUP_FAILED_MESSAGE,
  extractUserContext,
  UnauthenticatedError,
} from "@/lib/security/extractUser";
import {
  readUploadJob,
  UPLOAD_FORBIDDEN_MESSAGE,
  uploadErrorMessage,
} from "@/lib/domain/ingestion/uploadJob";

const MIN_UPLOAD_LEVEL: PermissionLevel = 1;
const JOB_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonError(status: number, message: string): NextResponse {
  return NextResponse.json({ ok: false, error: message }, { status });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ jobId: string }> }
): Promise<NextResponse> {
  let user;
  try {
    user = await extractUserContext(request);
  } catch (err) {
    if (err instanceof UnauthenticatedError) {
      return jsonError(401, err.message);
    }
    logError("upload_status_auth_failed", err);
    return jsonError(500, AUTH_LOOKUP_FAILED_MESSAGE);
  }

  try {
    assertMinimumLevel(user, MIN_UPLOAD_LEVEL);
  } catch {
    return jsonError(403, UPLOAD_FORBIDDEN_MESSAGE);
  }

  const { jobId } = await context.params;
  if (!JOB_ID_RE.test(jobId)) {
    return jsonError(400, "מזהה בקשה אינו תקין.");
  }

  let job;
  try {
    job = await readUploadJob(user.userId, user.permissionLevel, jobId);
  } catch (err) {
    logError("upload_status_read_failed", err, { userId: user.userId, jobId });
    return jsonError(503, "קריאת סטטוס ההעלאה נכשלה. אפשר לנסות שוב בעוד מספר דקות.");
  }

  if (!job) {
    return jsonError(404, "בקשת ההעלאה לא נמצאה.");
  }

  return NextResponse.json({
    ok: true,
    jobId: job.id,
    status: job.status,
    documentId: job.documentId,
    chunkCount: job.chunkCount,
    classificationLevel: job.classificationLevel,
    sizeBytes: job.sizeBytes,
    mimeType: job.mimeType,
    errorCode: job.errorCode,
    error: uploadErrorMessage(job.errorCode),
  });
}
