import { withUserTransaction } from "@/lib/core/db";
import {
  insertUploadJob,
  sanitizeUploadFilename,
  uploadErrorMessage,
  UploadJobCapError,
  UPLOAD_CAP_MESSAGE,
  UPLOAD_INGEST_FAILED_MESSAGE,
  UPLOAD_NO_TEXT_MESSAGE,
} from "@/lib/domain/ingestion/uploadJob";
import { EXTRACTION_FAILED_MESSAGE } from "@/lib/domain/ingestion/parseIsolate";

// Only the transaction wrapper is replaced, so the insert can fail with a chosen
// Postgres error code without a database.
jest.mock("@/lib/core/db", () => ({
  ...jest.requireActual("@/lib/core/db"),
  withUserTransaction: jest.fn(),
}));

/** Characterization: the in-flight cap's custom SQLSTATE becomes UploadJobCapError. */
describe("insertUploadJob — Postgres cap code", () => {
  const tx = withUserTransaction as jest.MockedFunction<typeof withUserTransaction>;
  const input = {
    id: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222",
    permissionLevel: 0 as const,
    bytes: new Uint8Array([1, 2, 3]),
    mimeType: "text/plain",
    filename: "a.txt",
    classificationLevel: 2 as const,
  };

  beforeEach(() => {
    tx.mockReset();
  });

  it("maps UPL01 to UploadJobCapError", async () => {
    tx.mockRejectedValue(Object.assign(new Error("cap"), { code: "UPL01" }));
    await expect(insertUploadJob(input)).rejects.toBeInstanceOf(UploadJobCapError);
  });

  it.each([
    ["another SQLSTATE", Object.assign(new Error("dup"), { code: "23505" })],
    ["a non-string code", Object.assign(new Error("odd"), { code: 1 })],
    ["an error with no code", new Error("down")],
    ["a thrown non-object", "boom"],
  ])("rethrows %s unchanged", async (_label, err) => {
    tx.mockRejectedValue(err);
    await expect(insertUploadJob(input)).rejects.toBe(err);
  });
});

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
