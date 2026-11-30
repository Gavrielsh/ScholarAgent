import { documentIngestionJobId, isHttpUploadJob, uploadJobBullId } from "@/lib/domain/ingestion/worker";

describe("documentIngestionJobId", () => {
  // BullMQ's Queue.add throws `Custom Id cannot contain :`, which surfaced as a
  // 503 from the webhook and a Meta redelivery loop rather than as a test
  // failure. The prefix is the part that got this wrong originally.
  it("never produces a colon, prefix included", () => {
    const realWorldId = "wamid.HBgMOTcyNTQzMTMzMjkyFQIAEhgUM0EzREVEMjQ3RkRDMDY0NUQ5MkEA";
    expect(documentIngestionJobId(realWorldId)).not.toContain(":");
    expect(documentIngestionJobId("wamid:with:colons")).not.toContain(":");
  });

  it("stays unique per message id, so BullMQ dedupes redeliveries", () => {
    expect(documentIngestionJobId("wamid.A")).toBe("doc_wamid.A");
    expect(documentIngestionJobId("wamid.A")).toBe(documentIngestionJobId("wamid.A"));
    expect(documentIngestionJobId("wamid.A")).not.toBe(documentIngestionJobId("wamid.B"));
  });
});

describe("uploadJobBullId", () => {
  it("never produces a colon and stays distinct from a WhatsApp document id", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(uploadJobBullId(id)).toBe(`upl_${id}`);
    expect(uploadJobBullId(id)).not.toContain(":");
    expect(uploadJobBullId("a:b")).toBe("upl_a_b");
    expect(uploadJobBullId(id)).not.toBe(documentIngestionJobId(id));
  });

  it("recognises only an HTTP upload payload", () => {
    expect(isHttpUploadJob({ source: "http", uploadJobId: "job-1" })).toBe(true);
    expect(
      isHttpUploadJob({ messageId: "m1", senderId: "15550000000", kind: "document" })
    ).toBe(false);
  });
});
