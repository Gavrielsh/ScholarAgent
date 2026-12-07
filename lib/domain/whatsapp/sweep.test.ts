import { withSenderTransaction } from "@/lib/core/db";
import { sendWhatsAppInteractiveButtons } from "@/lib/domain/whatsapp/client";
import { deliverOutbound, reclaimStaleOutbox } from "@/lib/domain/whatsapp/outbox";

import { inboxSettlement, sweepOutbound } from "@/lib/domain/whatsapp/sweep";

jest.mock("@/lib/core/db", () => ({
  postgresCode: jest.requireActual("@/lib/core/db").postgresCode,
  withSenderTransaction: jest.fn(),
}));

jest.mock("@/lib/domain/whatsapp/outbox", () => ({
  claimStuckNotices: jest.fn(async () => []),
  deliverOutbound: jest.fn(),
  logStuckNoticesPending: jest.fn(),
  reclaimStaleOutbox: jest.fn(async () => []),
  stageStuckNotice: jest.fn(),
  STUCK_NOTICE_TEXT: "stuck-fixture",
}));

jest.mock("@/lib/domain/whatsapp/client", () => ({
  sendWhatsAppTextMessage: jest.fn(),
  sendWhatsAppInteractiveButtons: jest.fn(),
}));

const mockedDeliver = deliverOutbound as jest.MockedFunction<typeof deliverOutbound>;
const mockedReclaim = reclaimStaleOutbox as jest.MockedFunction<typeof reclaimStaleOutbox>;
const mockedButtons = sendWhatsAppInteractiveButtons as jest.MockedFunction<
  typeof sendWhatsAppInteractiveButtons
>;
const mockedTx = withSenderTransaction as jest.MockedFunction<typeof withSenderTransaction>;

describe("inboxSettlement", () => {
  it("marks a sent completing group done and leaves a receipt alone", () => {
    expect(inboxSettlement("assistant", "sent")).toEqual({ status: "done", lastError: null });
    expect(inboxSettlement("doc-failure", "sent")).toEqual({ status: "done", lastError: null });
    expect(inboxSettlement("doc-receipt", "sent")).toBeNull();
    expect(inboxSettlement("stuck", "sent")).toBeNull();
    expect(inboxSettlement("apology", "sent")).toEqual({ status: "failed", lastError: "user_notified" });
    expect(inboxSettlement("unauthorized", "dead")).toEqual({ status: "failed", lastError: "outbox_dead" });
    expect(inboxSettlement("apology", "dead")).toEqual({ status: "failed", lastError: "notify_failed" });
    expect(inboxSettlement("assistant", "in_flight")).toBeNull();
  });
});

describe("sweepOutbound", () => {
  const previous = process.env.WHATSAPP_OUTBOX_ENABLED;

  beforeEach(() => {
    mockedDeliver.mockReset();
    mockedReclaim.mockReset();
    mockedButtons.mockReset();
    mockedReclaim.mockResolvedValue([]);
    mockedTx.mockImplementation(async (_sender, fn) =>
      fn({ query: async () => ({ rows: [], rowCount: 0 }) } as never)
    );
    delete process.env.WHATSAPP_OUTBOX_ENABLED;
  });

  afterAll(() => {
    if (previous === undefined) delete process.env.WHATSAPP_OUTBOX_ENABLED;
    else process.env.WHATSAPP_OUTBOX_ENABLED = previous;
  });

  it("skips resume and the stuck notice when the flag is off", async () => {
    process.env.WHATSAPP_OUTBOX_ENABLED = "false";
    await sweepOutbound();
    expect(mockedReclaim).not.toHaveBeenCalled();
    expect(mockedDeliver).not.toHaveBeenCalled();
  });

  it("resumes an interactive row through the menu sender", async () => {
    mockedReclaim.mockResolvedValue([
      {
        idempotencyKey: "wamid.fixture:interactive:1",
        baseKey: "wamid.fixture:interactive",
        senderId: "15550001111",
        sequence: 1,
        kind: "interactive",
      },
    ]);
    mockedDeliver.mockImplementation(async (input) => {
      await input.send({
        sequence: 1,
        body: JSON.stringify({ menu: "l0_history" }),
        idempotencyKey: "wamid.fixture:interactive:1",
      });
      return "sent";
    });
    await sweepOutbound();
    expect(mockedButtons).toHaveBeenCalledTimes(1);
    const sent = mockedButtons.mock.calls[0]?.[0];
    expect(sent?.bodyText).toContain("סיכום יומי");
    expect(sent?.bodyText).not.toContain("{");
  });
});
