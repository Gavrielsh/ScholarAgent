import {
  chatInboxPayload,
  documentInboxPayload,
  noteGlobalInboxFlood,
  noteRegisteredFloodAck,
  resetGlobalInboxFloodLogForTests,
  resetRegisteredFloodAckForTests,
} from "@/lib/domain/whatsapp/inbox";

const SENDER = "+15550000001";

describe("noteGlobalInboxFlood", () => {
  beforeEach(() => {
    resetGlobalInboxFloodLogForTests();
  });

  it("returns true once per window and false until the window elapses", () => {
    expect(noteGlobalInboxFlood(1_000)).toBe(true);
    expect(noteGlobalInboxFlood(1_001)).toBe(false);
    expect(noteGlobalInboxFlood(60_999)).toBe(false);
    expect(noteGlobalInboxFlood(61_000)).toBe(true);
    expect(noteGlobalInboxFlood(61_001)).toBe(false);
  });
});

describe("noteRegisteredFloodAck", () => {
  const windowMs = 10 * 60 * 1000;

  beforeEach(() => {
    resetRegisteredFloodAckForTests();
  });

  it("sends one acknowledgment per registered sender per window", () => {
    expect(noteRegisteredFloodAck("+15550000001", 1_000, windowMs)).toBe(true);
    expect(noteRegisteredFloodAck("+15550000001", 1_001, windowMs)).toBe(false);
    expect(noteRegisteredFloodAck("+15550000001", windowMs, windowMs)).toBe(false);
    expect(noteRegisteredFloodAck("+15550000002", 2_000, windowMs)).toBe(true);
    expect(noteRegisteredFloodAck("+15550000001", 1_000 + windowMs, windowMs)).toBe(true);
  });
});

describe("inbox payloads", () => {
  it("stores a truncated chat body and drops nothing the worker needs to rebuild the turn", () => {
    const payload = chatInboxPayload({
      senderId: SENDER,
      messageId: "wamid.TEST",
      messageBody: `  ${"א".repeat(9_000)}`,
      buttonId: "menu-daily",
    });
    expect(typeof payload.messageBody).toBe("string");
    expect((payload.messageBody as string).length).toBeLessThanOrEqual(8_000);
    expect(payload.buttonId).toBe("menu-daily");
    expect(payload).not.toHaveProperty("senderId");
  });

  it("keeps document metadata and truncates a long caption", () => {
    const payload = documentInboxPayload({
      senderId: SENDER,
      messageId: "wamid.DOC",
      mediaId: "media-1",
      mimeType: "application/pdf",
      filename: `${"n".repeat(600)}.pdf`,
      caption: "כ".repeat(9_000),
      sha256: "abc",
    });
    expect(payload.mediaId).toBe("media-1");
    expect((payload.filename as string).length).toBe(512);
    expect((payload.caption as string).length).toBeLessThanOrEqual(8_000);
  });
});
