import { UploadJobTerminalError } from "@/lib/core/queue";
import { processHttpUpload } from "@/lib/domain/ingestion/httpUpload";
import {
  DocumentParseError,
  extractTextFromUpload,
  type DocumentParseCode,
} from "@/lib/domain/ingestion/parseIsolate";
import {
  claimUploadJob,
  failUploadJob,
  releaseUploadJob,
  type UploadErrorCode,
} from "@/lib/domain/ingestion/uploadJob";
import { lookupUserById } from "@/lib/security/auth";

// Only the database, registry and parser edges are replaced.
jest.mock("@/lib/domain/ingestion/parseIsolate", () => ({
  ...jest.requireActual("@/lib/domain/ingestion/parseIsolate"),
  extractTextFromUpload: jest.fn(),
}));
jest.mock("@/lib/domain/ingestion/uploadJob", () => ({
  ...jest.requireActual("@/lib/domain/ingestion/uploadJob"),
  claimUploadJob: jest.fn(),
  failUploadJob: jest.fn(),
  releaseUploadJob: jest.fn(),
  completeUploadJob: jest.fn(),
  uploadJobState: jest.fn(),
}));
jest.mock("@/lib/security/auth", () => ({
  ...jest.requireActual("@/lib/security/auth"),
  lookupUserById: jest.fn(),
}));

/**
 * Characterization: which error code an HTTP upload job records for each parser
 * failure. The WhatsApp channel maps the same codes in pipeline.test.ts. The two
 * channels differ on "mismatch" on purpose: HTTP records extraction_failed.
 */
describe("processHttpUpload — parse error codes", () => {
  const claim = claimUploadJob as jest.MockedFunction<typeof claimUploadJob>;
  const fail = failUploadJob as jest.MockedFunction<typeof failUploadJob>;
  const release = releaseUploadJob as jest.MockedFunction<typeof releaseUploadJob>;
  const extract = extractTextFromUpload as jest.MockedFunction<typeof extractTextFromUpload>;
  const lookup = lookupUserById as jest.MockedFunction<typeof lookupUserById>;

  const jobId = "11111111-1111-4111-8111-111111111111";
  const ctx = () => ({ attempt: 1, maxAttempts: 3, signal: new AbortController().signal });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    claim.mockResolvedValue({
      id: jobId,
      uploadedBy: "u-1",
      mimeType: "application/pdf",
      filename: "file.pdf",
      classificationLevel: 2,
      sizeBytes: 4,
      attempts: 1,
      fileBytes: Buffer.from("%PDF"),
    });
    lookup.mockResolvedValue({ userId: "u-1", permissionLevel: 0, roleName: "admin" });
    fail.mockResolvedValue(true);
    release.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const cases: Array<[DocumentParseCode, UploadErrorCode]> = [
    ["unsupported", "unsupported"],
    ["mismatch", "extraction_failed"],
    ["too-large", "too_large"],
    ["output-cap", "too_large"],
    ["zip-bomb", "too_large"],
    ["timeout", "extraction_failed"],
    ["oom", "extraction_failed"],
    ["crashed", "extraction_failed"],
    ["parse", "extraction_failed"],
  ];

  it.each(cases)("records %s as %s and ends the job", async (code, expected) => {
    extract.mockRejectedValue(new DocumentParseError(code, `parser said ${code}`));

    const attempt = processHttpUpload(jobId, ctx());
    await expect(attempt).rejects.toBeInstanceOf(UploadJobTerminalError);
    await expect(attempt).rejects.toMatchObject({ errorCode: expected });
    expect(fail).toHaveBeenCalledWith(jobId, expected);
    expect(release).not.toHaveBeenCalled();
  });

  it("releases the row and rethrows a spawn failure on a non-final attempt", async () => {
    const err = new DocumentParseError("spawn", "Parser child failed to start (EAGAIN)");
    extract.mockRejectedValue(err);

    await expect(processHttpUpload(jobId, ctx())).rejects.toBe(err);
    expect(release).toHaveBeenCalledWith(jobId);
    expect(fail).not.toHaveBeenCalled();
  });
});
