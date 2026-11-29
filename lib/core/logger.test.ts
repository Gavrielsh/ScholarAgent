import { logError, logInfo, logWarn } from "@/lib/core/logger";

function parseLine(spy: jest.SpyInstance, index = 0): Record<string, unknown> {
  return JSON.parse(String(spy.mock.calls[index][0])) as Record<string, unknown>;
}

describe("logger redaction", () => {
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("replaces denylisted keys without mutating the caller's meta", () => {
    const meta = {
      authorization: "Bearer abc",
      token: "live-token",
      query: "מה כתוב בפרוטוקול?",
      phone: "+972501234567",
      phoneNumber: "0501234567",
      count: 3,
    };
    logInfo("test_event", "ok", meta);

    const payload = parseLine(logSpy);
    expect(payload.meta).toEqual({
      authorization: "[redacted]",
      token: "[redacted]",
      query: "[redacted]",
      phone: "[redacted]",
      phoneNumber: "[redacted]",
      count: 3,
    });
    expect(meta.query).toBe("מה כתוב בפרוטוקול?");
    expect(meta.authorization).toBe("Bearer abc");
  });

  it("redacts nested denylisted keys", () => {
    logInfo("test_event", "ok", {
      nested: { body: "raw payload", cookie: "sid=1", latencyMs: 12 },
    });
    const payload = parseLine(logSpy);
    expect(payload.meta).toEqual({
      nested: { body: "[redacted]", cookie: "[redacted]", latencyMs: 12 },
    });
  });

  it("scrubs E.164, Israeli mobiles, JWTs and bearer tokens in strings", () => {
    logInfo(
      "test_event",
      "call +972501234567 or 0501234567 with Bearer abcdef and eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaa.bbb"
    );
    const payload = parseLine(logSpy);
    const message = String(payload.message);
    expect(message).not.toContain("+972501234567");
    expect(message).not.toContain("0501234567");
    expect(message).not.toContain("abcdef");
    expect(message).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(message).toContain("[redacted-phone]");
    expect(message).toContain("Bearer [redacted]");
    expect(message).toContain("[redacted-jwt]");
  });

  it("does not redact operational secret-name mentions in messages", () => {
    logWarn(
      "whatsapp_webhook_signature_unconfigured",
      "WHATSAPP_APP_SECRET is not set — inbound webhook signatures are NOT verified. Set it before production."
    );
    const payload = parseLine(warnSpy);
    expect(String(payload.message)).toContain("WHATSAPP_APP_SECRET is not set");
  });

  it("redacts phones and tokens in error stacks", () => {
    logError("test_event", new Error("failed for +14155550100"));
    const payload = parseLine(errorSpy);
    expect(String(payload.message)).toContain("[redacted-phone]");
    expect(String(payload.message)).not.toContain("+14155550100");
  });

  it("breaks circular meta instead of throwing", () => {
    const meta: Record<string, unknown> = { count: 1 };
    meta.self = meta;
    expect(() => logInfo("test_event", "ok", meta)).not.toThrow();
    const payload = parseLine(logSpy);
    expect(payload.meta).toEqual({ count: 1, self: "[circular]" });
  });
});
