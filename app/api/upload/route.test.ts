import { NextRequest } from "next/server";

import { POST } from "@/app/api/upload/route";
import { GET as getStatus } from "@/app/api/upload/[jobId]/route";
import { extractUserContext, UnauthenticatedError } from "@/lib/security/extractUser";
import { enqueueHttpUploadJob } from "@/lib/domain/ingestion/worker";
import {
  insertUploadJob,
  readUploadJob,
  UPLOAD_CAP_MESSAGE,
  UploadJobCapError,
} from "@/lib/domain/ingestion/uploadJob";
import { EXTRACTION_FAILED_MESSAGE } from "@/lib/domain/ingestion/parseIsolate";

jest.mock("@/lib/security/extractUser", () => {
  class UnauthenticatedError extends Error {
    constructor(message = "unauthenticated") {
      super(message);
      this.name = "UnauthenticatedError";
    }
  }
  return {
    UnauthenticatedError,
    extractUserContext: jest.fn(),
  };
});

jest.mock("@/lib/domain/ingestion/worker", () => ({
  enqueueHttpUploadJob: jest.fn(async () => "upl_test"),
}));

jest.mock("@/lib/domain/ingestion/uploadJob", () => {
  const actual = jest.requireActual("@/lib/domain/ingestion/uploadJob");
  return {
    ...actual,
    insertUploadJob: jest.fn(async () => undefined),
    readUploadJob: jest.fn(async () => null),
  };
});

const manager = {
  userId: "11111111-1111-4111-8111-111111111111",
  permissionLevel: 1 as const,
  roleName: "manager",
};

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function asUser(user: { userId: string; permissionLevel: 0 | 1 | 2 | 3 }) {
  (extractUserContext as jest.Mock).mockResolvedValue({
    organizationId: undefined,
    roleName: "role",
    ...user,
  });
}

function uploadRequest(file: File | null, classification: string | null): NextRequest {
  const form = new FormData();
  if (file) form.set("file", file);
  if (classification !== null) form.set("classificationLevel", classification);
  return new NextRequest("http://localhost/api/upload", {
    method: "POST",
    body: form,
    headers: { authorization: "Bearer test" },
  });
}

function textFile(contents = "fixture", type = "text/plain"): File {
  return new File([contents], "fixture.txt", { type });
}

function declaredZipBomb(): File {
  const name = Buffer.from("word/document.xml");
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(10, 20);
  central.writeUInt32LE(10_000, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  const bytes = Buffer.concat([central, eocd]);
  return new File([bytes], "bomb.docx", { type: DOCX });
}

describe("POST /api/upload", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    asUser(manager);
  });

  it("rejects a missing token", async () => {
    (extractUserContext as jest.Mock).mockRejectedValue(new UnauthenticatedError("missing"));
    const response = await POST(uploadRequest(textFile(), "2"));
    expect(response.status).toBe(401);
    expect(insertUploadJob).not.toHaveBeenCalled();
  });

  it("rejects a caller below L1", async () => {
    asUser({ userId: manager.userId, permissionLevel: 2 });
    const response = await POST(uploadRequest(textFile(), "2"));
    expect(response.status).toBe(403);
    expect(insertUploadJob).not.toHaveBeenCalled();
  });

  it("rejects a missing file and an empty file", async () => {
    expect((await POST(uploadRequest(null, "2"))).status).toBe(400);
    expect((await POST(uploadRequest(new File([], "empty.txt", { type: "text/plain" }), "2"))).status).toBe(
      400
    );
    expect(insertUploadJob).not.toHaveBeenCalled();
  });

  it("rejects a file over the size cap", async () => {
    const response = await POST(
      uploadRequest(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.txt", { type: "text/plain" }), "2")
    );
    expect(response.status).toBe(413);
    expect(insertUploadJob).not.toHaveBeenCalled();
  });

  it("rejects an unsupported MIME type", async () => {
    const response = await POST(uploadRequest(textFile("fixture", "application/zip"), "2"));
    expect(response.status).toBe(415);
  });

  it("rejects a PDF that does not start with the PDF header", async () => {
    const response = await POST(
      uploadRequest(new File(["not-a-pdf"], "notes.pdf", { type: "application/pdf" }), "2")
    );
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toContain("PDF");
    expect(insertUploadJob).not.toHaveBeenCalled();
    expect(enqueueHttpUploadJob).not.toHaveBeenCalled();
  });

  it("rejects a DOCX whose central directory declares an unsafe ratio", async () => {
    const response = await POST(uploadRequest(declaredZipBomb(), "2"));
    expect(response.status).toBe(422);
    expect(insertUploadJob).not.toHaveBeenCalled();
  });

  it("accepts a valid file without parsing it", async () => {
    const response = await POST(uploadRequest(textFile(), "2"));
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.status).toBe("queued");
    expect(body.jobId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(insertUploadJob).toHaveBeenCalledTimes(1);
    expect(enqueueHttpUploadJob).toHaveBeenCalledWith(body.jobId);
    const stored = (insertUploadJob as jest.Mock).mock.calls[0][0] as {
      bytes: Uint8Array;
      filename: string;
    };
    expect(Buffer.from(stored.bytes).toString("utf8")).toBe("fixture");
    expect(stored.filename).toBe("fixture.txt");
  });

  it("still returns 202 when the enqueue fails", async () => {
    (enqueueHttpUploadJob as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    const response = await POST(uploadRequest(textFile(), "2"));
    expect(response.status).toBe(202);
    expect(insertUploadJob).toHaveBeenCalledTimes(1);
  });

  it("maps the in-flight cap to 429 and does not enqueue", async () => {
    (insertUploadJob as jest.Mock).mockRejectedValueOnce(new UploadJobCapError());
    const response = await POST(uploadRequest(textFile(), "2"));
    expect(response.status).toBe(429);
    const body = await response.json();
    expect(body.error).toBe(UPLOAD_CAP_MESSAGE);
    expect(enqueueHttpUploadJob).not.toHaveBeenCalled();
  });

  it("returns 503 when the insert fails for another reason", async () => {
    (insertUploadJob as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    const response = await POST(uploadRequest(textFile(), "2"));
    expect(response.status).toBe(503);
    expect(enqueueHttpUploadJob).not.toHaveBeenCalled();
  });
});

describe("GET /api/upload/[jobId]", () => {
  const jobId = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    jest.clearAllMocks();
    asUser(manager);
  });

  function statusRequest(): NextRequest {
    return new NextRequest(`http://localhost/api/upload/${jobId}`, {
      headers: { authorization: "Bearer test" },
    });
  }

  it("rejects a missing token and a caller below L1", async () => {
    (extractUserContext as jest.Mock).mockRejectedValueOnce(new UnauthenticatedError("missing"));
    expect((await getStatus(statusRequest(), { params: Promise.resolve({ jobId }) })).status).toBe(401);

    asUser({ userId: manager.userId, permissionLevel: 3 });
    expect((await getStatus(statusRequest(), { params: Promise.resolve({ jobId }) })).status).toBe(403);
  });

  it("rejects a job id that is not a UUID", async () => {
    const response = await getStatus(statusRequest(), {
      params: Promise.resolve({ jobId: "not-a-uuid" }),
    });
    expect(response.status).toBe(400);
    expect(readUploadJob).not.toHaveBeenCalled();
  });

  it("returns 404 when the caller cannot see the row", async () => {
    (readUploadJob as jest.Mock).mockResolvedValueOnce(null);
    const response = await getStatus(statusRequest(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(404);
  });

  it("returns the status and a fixed failure sentence", async () => {
    (readUploadJob as jest.Mock).mockResolvedValueOnce({
      id: jobId,
      status: "failed",
      mimeType: "application/pdf",
      filename: "fixture.pdf",
      classificationLevel: 2,
      sizeBytes: 12,
      errorCode: "extraction_failed",
      documentId: null,
      chunkCount: null,
    });
    const response = await getStatus(statusRequest(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("failed");
    expect(body.errorCode).toBe("extraction_failed");
    expect(body.error).toBe(EXTRACTION_FAILED_MESSAGE);
    expect(body.fileBytes).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("fixture.pdf");
  });
});
