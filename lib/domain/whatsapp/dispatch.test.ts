import { sendWhatsAppInteractiveButtons, sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import { deliverOutbound } from "@/lib/domain/whatsapp/outbox";

import { dispatchOutbound, sendStoredChunk, whatsAppOutboxEnabled } from "@/lib/domain/whatsapp/dispatch";

jest.mock("@/lib/core/db", () => ({
  postgresCode: jest.requireActual("@/lib/core/db").postgresCode,
  withSenderTransaction: jest.fn(),
}));

jest.mock("@/lib/domain/whatsapp/outbox", () => ({
  deliverOutbound: jest.fn(),
}));

jest.mock("@/lib/domain/whatsapp/client", () => ({
  sendWhatsAppTextMessage: jest.fn(),
  sendWhatsAppInteractiveButtons: jest.fn(),
}));

const mockedDeliver = deliverOutbound as jest.MockedFunction<typeof deliverOutbound>;
const mockedText = sendWhatsAppTextMessage as jest.MockedFunction<typeof sendWhatsAppTextMessage>;
const mockedButtons = sendWhatsAppInteractiveButtons as jest.MockedFunction<
  typeof sendWhatsAppInteractiveButtons
>;

const base = {
  key: "wamid.fixture:assistant",
  senderId: "15550001111",
  kind: "assistant" as const,
  body: "fixture",
  inboxMessageId: "wamid.fixture",
  finalAttempt: true,
  signal: null,
};

describe("dispatchOutbound", () => {
  const previous = process.env.WHATSAPP_OUTBOX_ENABLED;

  beforeEach(() => {
    mockedDeliver.mockReset();
    mockedText.mockReset();
    mockedButtons.mockReset();
    delete process.env.WHATSAPP_OUTBOX_ENABLED;
  });

  afterAll(() => {
    if (previous === undefined) delete process.env.WHATSAPP_OUTBOX_ENABLED;
    else process.env.WHATSAPP_OUTBOX_ENABLED = previous;
  });

  it("defaults to the outbox and passes finalAttempt through", async () => {
    expect(whatsAppOutboxEnabled()).toBe(true);
    mockedDeliver.mockResolvedValue("sent");
    await dispatchOutbound(base);
    expect(mockedDeliver).toHaveBeenCalledWith(
      expect.objectContaining({ key: base.key, finalAttempt: true, kind: "assistant" })
    );
    expect(mockedText).not.toHaveBeenCalled();
  });

  it("sends directly and does not touch the outbox when the flag is off", async () => {
    process.env.WHATSAPP_OUTBOX_ENABLED = "false";
    expect(whatsAppOutboxEnabled()).toBe(false);
    const result = await dispatchOutbound(base);
    expect(result).toBe("sent");
    expect(mockedText).toHaveBeenCalledWith({ to: base.senderId, body: "fixture", signal: null });
    expect(mockedDeliver).not.toHaveBeenCalled();
  });

  it("treats 0 as off and a blank value as on", () => {
    process.env.WHATSAPP_OUTBOX_ENABLED = "0";
    expect(whatsAppOutboxEnabled()).toBe(false);
    process.env.WHATSAPP_OUTBOX_ENABLED = "";
    expect(whatsAppOutboxEnabled()).toBe(true);
  });

  it("resumes an interactive row through the menu sender, never as JSON", async () => {
    const body = JSON.stringify({ menu: "l0_history" });
    await sendStoredChunk("interactive", "15550001111", body, null);
    expect(mockedButtons).toHaveBeenCalledTimes(1);
    const sent = mockedButtons.mock.calls[0]?.[0];
    expect(sent?.bodyText).toContain("סיכום יומי");
    expect(sent?.bodyText).not.toContain("l0_history");
    expect(mockedText).not.toHaveBeenCalled();
  });

  it("refuses an interactive body that is not a menu", async () => {
    await expect(sendStoredChunk("interactive", "15550001111", "{menu:nope}", null)).rejects.toThrow(
      "interactive_menu_invalid"
    );
    expect(mockedButtons).not.toHaveBeenCalled();
    expect(mockedText).not.toHaveBeenCalled();
  });
});
