import { withSenderTransaction } from "@/lib/core/db";
import {
  chatInboxPayload,
  documentInboxPayload,
  InboxFloodError,
  insertInboxMessage,
  logInboxRowsPromotedDead,
  noteGlobalInboxFlood,
  noteRegisteredFloodAck,
  readReclaimResult,
  resetGlobalInboxFloodLogForTests,
  resetRegisteredFloodAckForTests,
} from "@/lib/domain/whatsapp/inbox";

// Only the transaction wrapper is replaced, so an insert can fail with a chosen
// Postgres error code without a database.
jest.mock("@/lib/core/db", () => ({
  ...jest.requireActual("@/lib/core/db"),
  withSenderTransaction: jest.fn(),
}));

const SENDER = "+15550000001";

/** Characterization: which flood scope each custom SQLSTATE becomes. */
describe("insertInboxMessage — Postgres flood codes", () => {
  const tx = withSenderTransaction as jest.MockedFunction<typeof withSenderTransaction>;
  const input = { messageId: "wamid.flood", senderId: SENDER, kind: "chat" as const, payload: {} };

  beforeEach(() => {
    tx.mockReset();
  });

  it.each([
    ["SAF01", "sender"],
    ["SAF04", "registered"],
    ["SAF02", "global"],
  ])("maps %s to an InboxFloodError with scope %s", async (code, scope) => {
    tx.mockRejectedValue(Object.assign(new Error("flood"), { code }));
    const attempt = insertInboxMessage(input);
    await expect(attempt).rejects.toBeInstanceOf(InboxFloodError);
    await expect(attempt).rejects.toMatchObject({ scope });
  });

  it.each([
    ["another SQLSTATE", Object.assign(new Error("dup"), { code: "23505" })],
    ["a non-string code", Object.assign(new Error("odd"), { code: 1 })],
    ["an error with no code", new Error("down")],
    ["a thrown non-object", "boom"],
  ])("rethrows %s unchanged", async (_label, err) => {
    tx.mockRejectedValue(err);
    await expect(insertInboxMessage(input)).rejects.toBe(err);
  });
});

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

describe("inbox rows promoted to dead", () => {
  it("reads the promotion count even when no work row remains", () => {
    const parsed = readReclaimResult([
      { message_id: null, sender_id: null, kind: null, dead_promoted: 2 },
    ]);
    expect(parsed.deadPromoted).toBe(2);
    expect(parsed.jobs).toEqual([]);
  });

  it("logs the count and nothing that could be a phone number or message text", () => {
    const lines: string[] = [];
    const spy = jest.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    logInboxRowsPromotedDead(0);
    logInboxRowsPromotedDead(2);
    spy.mockRestore();
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}") as { event?: string; meta?: { count?: number } };
    expect(payload.event).toBe("inbox_rows_promoted_dead");
    expect(payload.meta?.count).toBe(2);
    expect(lines[0]).not.toMatch(/\+?\d{8,}/);
    expect(lines[0]).not.toMatch(/messageBody|sender_id|phone/i);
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
