import {
  sanitizeUploadFilename,
  uploadErrorMessage,
  UPLOAD_CAP_MESSAGE,
  UPLOAD_INGEST_FAILED_MESSAGE,
  UPLOAD_NO_TEXT_MESSAGE,
} from "@/lib/domain/ingestion/uploadJob";
import { EXTRACTION_FAILED_MESSAGE } from "@/lib/domain/ingestion/parseIsolate";

describe("upload job status copy", () => {
  it("maps a known error code to a fixed sentence", () => {
    expect(uploadErrorMessage("extraction_failed")).toBe(EXTRACTION_FAILED_MESSAGE);
    expect(uploadErrorMessage("no_text")).toBe(UPLOAD_NO_TEXT_MESSAGE);
    expect(uploadErrorMessage(null)).toBeNull();
  });

  it("does not echo an unknown code", () => {
    expect(uploadErrorMessage("parser said hello")).toBe(UPLOAD_INGEST_FAILED_MESSAGE);
    expect(uploadErrorMessage("parser said hello")).not.toContain("hello");
  });

  it("keeps the cap sentence free of request text", () => {
    expect(UPLOAD_CAP_MESSAGE).not.toMatch(/\d{8,}/);
  });
});

describe("sanitizeUploadFilename", () => {
  it("drops path separators and control characters", () => {
    expect(sanitizeUploadFilename("../../secret.txt")).toBe(".._.._secret.txt");
    expect(sanitizeUploadFilename("a\u0000b")).toBe("ab");
    expect(sanitizeUploadFilename("   ")).toBe("document");
  });

  it("caps the stored name", () => {
    expect(sanitizeUploadFilename("n".repeat(600)).length).toBe(512);
  });
});
