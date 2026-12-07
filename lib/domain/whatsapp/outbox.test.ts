import { withSenderTransaction } from "@/lib/core/db";
import { WHATSAPP_TEXT_CHAR_LIMIT } from "@/lib/domain/whatsapp/client";

import {
  STUCK_NOTICE_TEXT,
  apologyKeyForAssistant,
  chunksToSend,
  deliverOutbound,
  interpretSentUpdate,
  logStuckNoticesPending,
  planOutboxChunks,
  resetStuckNoticeLogForTests,
} from "@/lib/domain/whatsapp/outbox";

jest.mock("@/lib/core/db", () => ({
  postgresCode: jest.requireActual("@/lib/core/db").postgresCode,
  withSenderTransaction: jest.fn(),
  query: jest.fn(),
}));

const mockedTransaction = withSenderTransaction as jest.MockedFunction<typeof withSenderTransaction>;

describe("planOutboxChunks", () => {
  it("uses :1 for a single-message answer", () => {
    const chunks = planOutboxChunks("wamid.fixture:assistant", "hello", "assistant");
    expect(chunks).toEqual([
      {
        sequence: 1,
        baseKey: "wamid.fixture:assistant",
        idempotencyKey: "wamid.fixture:assistant:1",
        body: "hello",
        kind: "assistant",
      },
    ]);
  });

  it("numbers a long answer :1, :2, ... and keeps an interactive menu as one row", () => {
    const long = "a".repeat(WHATSAPP_TEXT_CHAR_LIMIT + 10);
    const chunks = planOutboxChunks("wamid.fixture:assistant", long, "assistant");
    expect(chunks.map((chunk) => chunk.sequence)).toEqual([1, 2]);
    expect(chunks.map((chunk) => chunk.idempotencyKey)).toEqual([
      "wamid.fixture:assistant:1",
      "wamid.fixture:assistant:2",
    ]);
    expect(chunks[0]?.body.length).toBe(WHATSAPP_TEXT_CHAR_LIMIT);
    expect(chunks[1]?.body.length).toBe(10);

    const menu = planOutboxChunks("wamid.fixture:interactive", long, "interactive");
    expect(menu).toHaveLength(1);
    expect(menu[0]?.idempotencyKey).toBe("wamid.fixture:interactive:1");
    expect(menu[0]?.body).toBe(long);
  });
});

describe("chunksToSend", () => {
  it("resumes at the first unsent chunk, including one left in sending", () => {
    expect(
      chunksToSend([
        { sequence: 1, status: "sent" },
        { sequence: 2, status: "sent" },
        { sequence: 3, status: "pending" },
        { sequence: 4, status: "pending" },
      ])
    ).toEqual([3, 4]);

    expect(
      chunksToSend([
        { sequence: 1, status: "sent" },
        { sequence: 2, status: "sent" },
        { sequence: 3, status: "sending" },
        { sequence: 4, status: "pending" },
      ])
    ).toEqual([3, 4]);
  });

  it("does not send later chunks after a dead one", () => {
    expect(
      chunksToSend([
        { sequence: 1, status: "sent" },
        { sequence: 2, status: "dead" },
        { sequence: 3, status: "pending" },
      ])
    ).toEqual([]);
    expect(chunksToSend([{ sequence: 1, status: "sent" }])).toEqual([]);
  });
});

describe("deliverOutbound final attempt", () => {
  const body = "UNIQUEBODY";
  const senderId = "fixture-sender";

  beforeEach(() => {
    mockedTransaction.mockReset();
  });

  it("logs once with no phone number and no message text when the insert fails", async () => {
    mockedTransaction.mockRejectedValueOnce(Object.assign(new Error("connect refused"), { code: "08006" }));
    const lines: string[] = [];
    const spy = jest.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const send = jest.fn();

    await expect(
      deliverOutbound({
        key: "wamid.fixture:apology",
        senderId,
        body,
        kind: "apology",
        finalAttempt: true,
        send,
      })
    ).rejects.toThrow("connect refused");

    spy.mockRestore();
    expect(send).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}") as { event?: string; meta?: { finalAttempt?: boolean } };
    expect(payload.event).toBe("outbox_unavailable");
    expect(payload.meta?.finalAttempt).toBe(true);
    expect(lines[0]).not.toContain(body);
    expect(lines[0]).not.toContain(senderId);
    expect(lines[0]).not.toMatch(/\+\d{10,15}/);
  });

  it("does not log that event when a later attempt can still retry", async () => {
    mockedTransaction.mockRejectedValueOnce(new Error("connect refused"));
    const lines: string[] = [];
    const spy = jest.spyOn(console, "warn").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await expect(
      deliverOutbound({
        key: "wamid.fixture:apology",
        senderId,
        body,
        kind: "apology",
        send: jest.fn(),
      })
    ).rejects.toThrow("connect refused");
    spy.mockRestore();
    expect(lines).toEqual([]);
  });
});

describe("stuck notice log", () => {
  beforeEach(() => {
    resetStuckNoticeLogForTests();
  });

  it("logs the count and message ids once per minute, never a sender", () => {
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    logStuckNoticesPending(["wamid.fixture-a", "wamid.fixture-b"], 1_000);
    logStuckNoticesPending(["wamid.fixture-a"], 1_001);
    spy.mockRestore();
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}") as {
      event?: string;
      meta?: { count?: number; ids?: string[] };
    };
    expect(payload.event).toBe("inbox_stuck_notice_pending");
    expect(payload.meta).toEqual({ count: 2, ids: ["wamid.fixture-a", "wamid.fixture-b"] });
    expect(lines[0]).not.toContain(STUCK_NOTICE_TEXT);
    expect(lines[0]).not.toMatch(/\+\d{10,15}/);
  });
});

describe("sent update and apology key", () => {
  it("treats a zero-row sent update as finished, in flight, or dead", () => {
    expect(interpretSentUpdate(1, null)).toBe("continue");
    expect(interpretSentUpdate(0, "sent")).toBe("continue");
    expect(interpretSentUpdate(0, "sending")).toBe("in_flight");
    expect(interpretSentUpdate(0, null)).toBe("in_flight");
    expect(interpretSentUpdate(0, "dead")).toBe("dead");
  });

  it("builds one apology key for an assistant group and none for an apology", () => {
    expect(apologyKeyForAssistant("wamid.fixture:assistant")).toBe("wamid.fixture:apology");
    expect(apologyKeyForAssistant("wamid.fixture:apology")).toBeNull();
    expect(apologyKeyForAssistant("wamid.fixture:doc-failure")).toBeNull();
  });
});
