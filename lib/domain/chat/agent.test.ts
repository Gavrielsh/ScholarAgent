import {
  parseAnalyticalClassification,
  parseL0MenuChoice,
  processBaselineQuery,
} from "@/lib/domain/chat/agent";
import {
  ADD_FORMAT_RETRY,
  ADD_INPUT_EXAMPLE,
  ADD_INVALID_LEVEL_MESSAGE,
  ADD_MISSING_NAME_MESSAGE,
  ADD_MISSING_PHONE_MESSAGE,
  ADD_NOT_ENOUGH_ARGS_MESSAGE,
  ADD_PARSE_ERROR_MESSAGES,
  isUserManagementButtonId,
  matchesUserManagementHeuristic,
  parseAddUserInput,
  parseDeleteUserInput,
  parseUserManagementMenuChoice,
} from "@/lib/domain/chat/userManagement";
import {
  ADMIN_ACTION_ADD_USER,
  ADMIN_ACTION_LIST_USERS,
  L0_BUTTON_DAILY,
  L0_BUTTON_SPECIFIC,
} from "@/lib/domain/whatsapp/interactiveMenus";
import { SESSION_ABANDONED_MESSAGE } from "@/lib/domain/chat/session/adminSession";
import { normalizePhoneNumber, type UserContext } from "@/lib/security/auth";
import { redactPii } from "@/lib/security/guardrails";
import { chunkWhatsAppText, WHATSAPP_TEXT_CHAR_LIMIT } from "@/lib/domain/whatsapp/client";
import {
  deleteSessionValue,
  expireSessionValue,
  getSessionValue,
  setSessionValue,
} from "@/lib/core/redis";
import { escalateDistress, getLiveToolRegistry, type ToolRegistry } from "@/lib/domain/agent/tools";
import { deliverInteractiveMenu } from "@/lib/domain/whatsapp/dispatch";
import { runBaselineRagCore, type BaselineRagCoreResult } from "@/lib/domain/chat/rag";
import { getLlmAdapter, type LlmAdapter } from "@/lib/domain/chat/llm";
import { loadTodayStaffContext } from "@/lib/domain/chat/session/adminHistory";

// Only the orchestrator characterization tests at the bottom of this file use
// these. Every other test here calls pure functions that touch none of them.
jest.mock("@/lib/core/redis", () => ({
  ...jest.requireActual("@/lib/core/redis"),
  getSessionValue: jest.fn(),
  setSessionValue: jest.fn(),
  deleteSessionValue: jest.fn(),
  expireSessionValue: jest.fn(),
}));
jest.mock("@/lib/domain/agent/tools", () => ({
  ...jest.requireActual("@/lib/domain/agent/tools"),
  getLiveToolRegistry: jest.fn(),
  escalateDistress: jest.fn(),
}));
jest.mock("@/lib/domain/whatsapp/dispatch", () => ({
  ...jest.requireActual("@/lib/domain/whatsapp/dispatch"),
  deliverInteractiveMenu: jest.fn(),
}));
jest.mock("@/lib/domain/chat/rag", () => ({
  ...jest.requireActual("@/lib/domain/chat/rag"),
  runBaselineRagCore: jest.fn(),
}));
jest.mock("@/lib/domain/chat/llm", () => ({
  ...jest.requireActual("@/lib/domain/chat/llm"),
  getLlmAdapter: jest.fn(),
}));
jest.mock("@/lib/domain/chat/session/adminHistory", () => ({
  ...jest.requireActual("@/lib/domain/chat/session/adminHistory"),
  loadTodayStaffContext: jest.fn(),
}));

describe("normalizePhoneNumber", () => {
  it("converts Israeli local numbers to the WhatsApp E.164 form stored in the DB", () => {
    expect(normalizePhoneNumber("050-123-4567")).toBe("972501234567");
    expect(normalizePhoneNumber("+972501234567")).toBe("972501234567");
    expect(normalizePhoneNumber("972501234567")).toBe("972501234567");
  });

  it("rejects empty or too-short input", () => {
    expect(normalizePhoneNumber("abc")).toBeNull();
    expect(normalizePhoneNumber("123")).toBeNull();
  });
});

describe("parseAddUserInput / parseDeleteUserInput", () => {
  it("parses a multi-word name, phone, and level despite extra spaces", () => {
    expect(parseAddUserInput("יוסי כהן   0501234567   2")).toEqual({
      success: true,
      data: {
        name: "יוסי כהן",
        phone: "972501234567",
        level: 2,
      },
    });
  });

  it("returns INVALID_LEVEL or NOT_ENOUGH_ARGS instead of a generic null", () => {
    expect(parseAddUserInput("יוסי 0501234567 9")).toEqual({
      success: false,
      reason: "INVALID_LEVEL",
    });
    expect(parseAddUserInput("יוסי 0501234567")).toEqual({
      success: false,
      reason: "NOT_ENOUGH_ARGS",
    });
  });

  it("strips WhatsApp RTL bidi marks so a wrapped 0–3 level still parses", () => {
    expect(parseAddUserInput(`ישראל 0541234567 \u200E0`)).toEqual({
      success: true,
      data: {
        name: "ישראל",
        phone: "972541234567",
        level: 0,
      },
    });
    expect(parseAddUserInput(`ישראל \u200F0541234567\u200E \u202A0\u202C`)).toEqual({
      success: true,
      data: {
        name: "ישראל",
        phone: "972541234567",
        level: 0,
      },
    });
  });

  it("strips bidi isolate marks (U+2066 to U+2069) around an add-user level", () => {
    const plain = parseAddUserInput("ישראל 0541234567 0");
    expect(plain).toEqual({
      success: true,
      data: { name: "ישראל", phone: "972541234567", level: 0 },
    });
    expect(parseAddUserInput("ישראל 0541234567 \u20680\u2069")).toEqual(plain);
    expect(parseAddUserInput("ישראל 0541234567 \u2066L0\u2069")).toEqual(plain);
  });

  it("strips bidi isolate marks around a delete-user name", () => {
    const plain = parseDeleteUserInput("דנה לוי 0501234567");
    expect(plain).toEqual({ name: "דנה לוי", phone: "972501234567" });
    expect(parseDeleteUserInput("\u2067דנה\u2069 לוי 0501234567")).toEqual(plain);
  });

  it("parses a phone number with an isolate mark in the middle", () => {
    const plainAdd = parseAddUserInput("ישראל 0541234567 0");
    expect(parseAddUserInput("ישראל 054\u20661234567 0")).toEqual(plainAdd);
    const plainDelete = parseDeleteUserInput("דנה לוי 0501234567");
    expect(parseDeleteUserInput("דנה לוי 050\u20681234567")).toEqual(plainDelete);
  });

  it("classifies missing phone when a level is present but no number", () => {
    expect(parseAddUserInput("ישראל לאטלפון 0")).toEqual({
      success: false,
      reason: "MISSING_PHONE",
    });
  });

  it("accepts L-prefixed levels and comma-separated tokens", () => {
    expect(parseAddUserInput("יוסי כהן, 0501234567, L1")).toEqual({
      success: true,
      data: {
        name: "יוסי כהן",
        phone: "972501234567",
        level: 1,
      },
    });
    expect(parseAddUserInput("דנה 0501234567 l0")).toEqual({
      success: true,
      data: {
        name: "דנה",
        phone: "972501234567",
        level: 0,
      },
    });
  });

  it("parses delete input as name + phone", () => {
    expect(parseDeleteUserInput("דנה לוי 0501234567")).toEqual({
      name: "דנה לוי",
      phone: "972501234567",
    });
    expect(parseDeleteUserInput("0501234567")).toBeNull();
  });

  it("parses add/delete input regardless of phone and level token order", () => {
    expect(parseAddUserInput("אח שלי 1 0543118077")).toEqual({
      success: true,
      data: {
        name: "אח שלי",
        phone: "972543118077",
        level: 1,
      },
    });
    expect(parseAddUserInput("L2 אח שלי 0543118077")).toEqual({
      success: true,
      data: {
        name: "אח שלי",
        phone: "972543118077",
        level: 2,
      },
    });
    expect(parseDeleteUserInput("0543118077 דנה לוי")).toEqual({
      name: "דנה לוי",
      phone: "972543118077",
    });
  });

  it("includes a concrete valid example on every add-user parse error message", () => {
    expect(ADD_NOT_ENOUGH_ARGS_MESSAGE).toContain(ADD_INPUT_EXAMPLE);
    expect(ADD_INVALID_LEVEL_MESSAGE).toContain("0 ל-3");
    expect(ADD_INVALID_LEVEL_MESSAGE).toContain(ADD_INPUT_EXAMPLE);
    expect(ADD_MISSING_PHONE_MESSAGE).toContain(ADD_INPUT_EXAMPLE);
  });

  it("leads every add-user parse error reply with the generic ADD_FORMAT_RETRY reminder", () => {
    // ADD_FORMAT_RETRY must actually reach the admin on every one of the four
    // granular failure reasons — not just exist as an unused constant.
    expect(ADD_PARSE_ERROR_MESSAGES.NOT_ENOUGH_ARGS).toBe(
      `${ADD_FORMAT_RETRY}\n${ADD_NOT_ENOUGH_ARGS_MESSAGE}`
    );
    expect(ADD_PARSE_ERROR_MESSAGES.INVALID_LEVEL).toBe(
      `${ADD_FORMAT_RETRY}\n${ADD_INVALID_LEVEL_MESSAGE}`
    );
    expect(ADD_PARSE_ERROR_MESSAGES.MISSING_PHONE).toBe(
      `${ADD_FORMAT_RETRY}\n${ADD_MISSING_PHONE_MESSAGE}`
    );
    expect(ADD_PARSE_ERROR_MESSAGES.MISSING_NAME).toBe(
      `${ADD_FORMAT_RETRY}\n${ADD_MISSING_NAME_MESSAGE}`
    );
    for (const message of Object.values(ADD_PARSE_ERROR_MESSAGES)) {
      expect(message.startsWith(ADD_FORMAT_RETRY)).toBe(true);
    }
  });
});

/**
 * The gap that let the add-user flow ship broken.
 *
 * Every other test in this file calls the parsers with the text the admin
 * typed. The WhatsApp pipeline does not: sanitizeInbound runs redactPii first,
 * which rewrites any phone number to "[PHONE_REDACTED]". So the parsers passed
 * in CI and returned MISSING_PHONE on every single real message. These tests
 * compose the two stages the way production does, and pin the contract that the
 * handlers must parse the pre-redaction text.
 */
describe("redaction boundary", () => {
  const raw = "ליאור, 0543118077, L1";

  it("destroys the phone number before the parser can see it", () => {
    expect(redactPii(raw)).toBe("ליאור, [PHONE_REDACTED], L1");
    expect(parseAddUserInput(redactPii(raw))).toEqual({
      success: false,
      reason: "MISSING_PHONE",
    });
  });

  it("parses the same message when the pre-redaction text is used", () => {
    expect(parseAddUserInput(raw)).toEqual({
      success: true,
      data: { name: "ליאור", phone: "972543118077", level: 1 },
    });
  });

  it("redacts every phone shape the parsers are expected to accept", () => {
    for (const input of [
      "יוסי כהן, 0501234567, 2",
      "דנה, +972541234567, 1",
      "דנה, 054-311-8077, 1",
      "דנה לוי 0543118077 3",
    ]) {
      expect(redactPii(input)).toContain("[PHONE_REDACTED]");
      expect(parseAddUserInput(redactPii(input))).toEqual({
        success: false,
        reason: "MISSING_PHONE",
      });
      expect(parseAddUserInput(input).success).toBe(true);
    }
  });

  it("breaks the delete flow the same way", () => {
    expect(parseDeleteUserInput(redactPii("ליאור 0543118077"))).toBeNull();
    expect(parseDeleteUserInput("ליאור 0543118077")).toEqual({
      name: "ליאור",
      phone: "972543118077",
    });
  });

  it("still masks the phone in text bound for history, logs, and the LLM", () => {
    // The fix must not have weakened redaction itself — only routed around it
    // for the one deterministic parser that needs the digits.
    expect(redactPii(raw)).not.toContain("0543118077");
  });
});

describe("matchesUserManagementHeuristic", () => {
  it("matches the required Hebrew trigger phrases", () => {
    expect(matchesUserManagementHeuristic("אפשר להוסיף תלמיד?")).toBe(true);
    expect(matchesUserManagementHeuristic("הוספת מנהלת")).toBe(true);
    expect(matchesUserManagementHeuristic("למחוק מישהו")).toBe(true);
    expect(matchesUserManagementHeuristic("מחיקת תלמידה")).toBe(true);
    expect(matchesUserManagementHeuristic("ניהול משתמשים")).toBe(true);
    expect(matchesUserManagementHeuristic("מה מזג האוויר")).toBe(false);
  });
});

describe("isUserManagementButtonId", () => {
  it("recognises only the three admin_action_* payloads", () => {
    expect(isUserManagementButtonId(ADMIN_ACTION_ADD_USER)).toBe(true);
    expect(isUserManagementButtonId(ADMIN_ACTION_LIST_USERS)).toBe(true);
    expect(isUserManagementButtonId("l0_daily_summary")).toBe(false);
    expect(isUserManagementButtonId(undefined)).toBe(false);
  });
});

describe("parseUserManagementMenuChoice", () => {
  it("maps typed 1/2/3 and button ids to add/delete/list", () => {
    expect(parseUserManagementMenuChoice("1")).toBe("add");
    expect(parseUserManagementMenuChoice("2.")).toBe("delete");
    expect(parseUserManagementMenuChoice("3")).toBe("list");
    expect(parseUserManagementMenuChoice("ביטול")).toBe("cancel");
    expect(parseUserManagementMenuChoice("hello")).toBeNull();
    expect(parseUserManagementMenuChoice("", ADMIN_ACTION_ADD_USER)).toBe("add");
    expect(parseUserManagementMenuChoice("\u200E1")).toBe("add");
  });
});

describe("chunkWhatsAppText", () => {
  it("keeps short text as a single chunk and splits long text on newlines", () => {
    expect(chunkWhatsAppText("short")).toEqual(["short"]);

    const lines = Array.from({ length: 80 }, (_, i) => `row-${i}-${"x".repeat(40)}`);
    const chunks = chunkWhatsAppText(lines.join("\n"), 200);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 200)).toBe(true);
    expect(chunks.join("\n")).toBe(lines.join("\n"));
  });

  it("never exceeds the WhatsApp 4096-character ceiling by default", () => {
    const text = "a".repeat(WHATSAPP_TEXT_CHAR_LIMIT + 50);
    const chunks = chunkWhatsAppText(text);
    expect(chunks.every((chunk) => chunk.length <= WHATSAPP_TEXT_CHAR_LIMIT)).toBe(true);
  });
});

describe("parseL0MenuChoice", () => {
  it("maps typed 1/2, titles, and button ids to daily/specific", () => {
    expect(parseL0MenuChoice("1")).toBe("daily");
    expect(parseL0MenuChoice("1.")).toBe("daily");
    expect(parseL0MenuChoice("2")).toBe("specific");
    expect(parseL0MenuChoice("2)")).toBe("specific");
    expect(parseL0MenuChoice("סיכום יומי")).toBe("daily");
    expect(parseL0MenuChoice("משתמש ספציפי")).toBe("specific");
    expect(parseL0MenuChoice("1. Daily summary")).toBe("daily");
    expect(parseL0MenuChoice("2. Specific user")).toBe("specific");
    expect(parseL0MenuChoice("", "l0_daily_summary")).toBe("daily");
    expect(parseL0MenuChoice("", "l0_specific_user")).toBe("specific");
  });

  it("treats bare cancel words as exit and ignores unrelated text", () => {
    expect(parseL0MenuChoice("ביטול")).toBe("cancel");
    expect(parseL0MenuChoice("cancel")).toBe("cancel");
    expect(parseL0MenuChoice("חזור")).toBe("cancel");
    expect(parseL0MenuChoice("מה מזג האוויר")).toBeNull();
    expect(parseL0MenuChoice("12")).toBeNull();
  });
});

describe("parseAnalyticalClassification", () => {
  it("accepts a well-formed classification in both directions", () => {
    expect(parseAnalyticalClassification('{"isAnalytical": true}')).toBe(true);
    expect(parseAnalyticalClassification('{"isAnalytical": false}')).toBe(false);
  });

  it("tolerates the prose a model wraps around its JSON", () => {
    expect(parseAnalyticalClassification('Sure!\n{"isAnalytical": true}\nHope that helps.')).toBe(
      true
    );
  });

  it("returns null for a malformed reply so the caller can fail open", () => {
    expect(parseAnalyticalClassification("not json")).toBeNull();
    expect(parseAnalyticalClassification('{"isAnalytical":')).toBeNull();
  });

  it("returns null rather than silently reading a missing field as false", () => {
    // This is the case the old `Boolean(parsed.isAnalytical)` cast got wrong: a
    // reply that parsed but carried no usable field became `false`, which sent
    // the message back to RAG document search — the exact reversion the
    // analytics handler exists to prevent. It must now reach the fail-open.
    expect(parseAnalyticalClassification("{}")).toBeNull();
    expect(parseAnalyticalClassification('{"isAnalytical": "yes"}')).toBeNull();
    expect(parseAnalyticalClassification('{"isAnalytical": 1}')).toBeNull();
    expect(parseAnalyticalClassification('{"analytical": true}')).toBeNull();
  });
});

/**
 * Characterization tests for processBaselineQuery's routing precedence.
 *
 * These pin the behaviour as it is today, ahead of the structural refactor, so
 * a move or merge that changes which branch answers a message fails here.
 * Everything below the orchestrator that does I/O is mocked: Redis session
 * values live in an in-memory map keyed exactly as production keys them, so
 * the real adminSession / adminAnalyticsSession logic runs against it.
 */
describe("processBaselineQuery routing (characterization)", () => {
  const PHONE = "972500000001";
  const ADMIN_SESSION_KEY = `admin:l0session:${PHONE}`;
  const ANALYTICS_KEY = `admin:analytics:${PHONE}`;
  /** Matches no chat-history, user-management, menu, exit, or distress pattern. */
  const NEUTRAL_QUERY = "מה שעות הפעילות של הצהרון?";

  const L0: UserContext = { userId: "user-l0", permissionLevel: 0, roleName: "Admin", displayName: "מנהלת" };
  const L1: UserContext = { userId: "user-l1", permissionLevel: 1, roleName: "Manager", displayName: "רכזת" };

  const RAG_RESULT: BaselineRagCoreResult = {
    answer: "תשובת RAG",
    retrievedChunks: [],
    dls: { score: 0, totalChunks: 0, unauthorizedChunks: 0, passed: true },
    latencyMs: 1,
  };

  const sessionStore = new Map<string, string>();
  const invoke = jest.fn();
  const generateText = jest.fn();

  function storeAdminSession(mode: string, invalidAttempts = 0): void {
    sessionStore.set(ADMIN_SESSION_KEY, JSON.stringify({ mode, updatedAt: 1, invalidAttempts }));
  }

  function storedAdminSession(): { mode: string; invalidAttempts: number } | null {
    const raw = sessionStore.get(ADMIN_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    sessionStore.clear();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    jest.mocked(getSessionValue).mockImplementation(async (key) => sessionStore.get(key) ?? null);
    jest.mocked(setSessionValue).mockImplementation(async (key, value) => {
      sessionStore.set(key, value);
    });
    jest.mocked(deleteSessionValue).mockImplementation(async (key) => {
      sessionStore.delete(key);
    });
    jest.mocked(expireSessionValue).mockResolvedValue(undefined);

    jest.mocked(getLiveToolRegistry).mockReturnValue({
      invoke,
      register: jest.fn(),
      listToolsForRole: jest.fn(),
    } as unknown as ToolRegistry);
    jest.mocked(getLlmAdapter).mockReturnValue({ generateText } as unknown as LlmAdapter);
    jest.mocked(deliverInteractiveMenu).mockResolvedValue("sent");
    jest.mocked(runBaselineRagCore).mockResolvedValue(RAG_RESULT);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("a user-management text reply does not fall through to RAG", () => {
    it.each([
      ["L0", L0],
      ["L1", L1],
    ])("%s: a malformed add-user reply is returned as text and RAG is never called", async (_tier, user) => {
      storeAdminSession("AWAITING_ADD_USER_DETAILS");

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: NEUTRAL_QUERY,
        commandText: NEUTRAL_QUERY,
        userContext: user,
        messageId: "wamid.um-text",
      });

      expect(result).toEqual({
        kind: "text",
        answer: ADD_PARSE_ERROR_MESSAGES.MISSING_PHONE,
        ragMetrics: null,
        intent: "CHAT_HISTORY",
      });
      expect(runBaselineRagCore).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
      // The failed attempt is counted and the prompt stays open.
      expect(storedAdminSession()).toMatchObject({ mode: "AWAITING_ADD_USER_DETAILS", invalidAttempts: 1 });
    });
  });

  describe("an empty L0 history result falls through to RAG", () => {
    it("routes an L0 non-history question with no session, button, or analytics mode to RAG", async () => {
      const priorMessages = [{ role: "user" as const, content: "שאלה קודמת" }];

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: NEUTRAL_QUERY,
        commandText: NEUTRAL_QUERY,
        userContext: L0,
        priorMessages,
        messageId: "wamid.l0-rag",
      });

      expect(result).toEqual({
        kind: "text",
        answer: RAG_RESULT.answer,
        ragMetrics: RAG_RESULT,
        intent: "RAG_INQUIRY",
      });
      expect(runBaselineRagCore).toHaveBeenCalledTimes(1);
      expect(runBaselineRagCore).toHaveBeenCalledWith({
        query: NEUTRAL_QUERY,
        userContext: L0,
        priorMessages,
        signal: undefined,
        senderId: PHONE,
      });
      // The analytics flag was consulted (and absent), so no classifier call.
      expect(getSessionValue).toHaveBeenCalledWith(ANALYTICS_KEY);
      expect(generateText).not.toHaveBeenCalled();
      expect(loadTodayStaffContext).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
      expect(sessionStore.size).toBe(0);
    });
  });

  describe("user management takes precedence over an analytics follow-up", () => {
    it("an open add-user prompt answers even while the admin is in analytics mode", async () => {
      storeAdminSession("AWAITING_ADD_USER_DETAILS");
      sessionStore.set(ANALYTICS_KEY, "1");

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: NEUTRAL_QUERY,
        commandText: NEUTRAL_QUERY,
        userContext: L0,
        messageId: "wamid.um-over-analytics",
      });

      expect(result).toEqual({
        kind: "text",
        answer: ADD_PARSE_ERROR_MESSAGES.MISSING_PHONE,
        ragMetrics: null,
        intent: "CHAT_HISTORY",
      });
      // The analytics flag is never read, refreshed, or cleared.
      expect(getSessionValue).not.toHaveBeenCalledWith(ANALYTICS_KEY);
      expect(expireSessionValue).not.toHaveBeenCalled();
      expect(sessionStore.get(ANALYTICS_KEY)).toBe("1");
      expect(generateText).not.toHaveBeenCalled();
      expect(loadTodayStaffContext).not.toHaveBeenCalled();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
    });

    it("a user-management request with no open session also wins over analytics mode", async () => {
      sessionStore.set(ANALYTICS_KEY, "1");

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: "ניהול משתמשים",
        commandText: "ניהול משתמשים",
        userContext: L0,
        messageId: "wamid.um-heuristic",
      });

      expect(result).toEqual({
        kind: "interactive_sent",
        answer: "",
        ragMetrics: null,
        intent: "CHAT_HISTORY",
        delivery: "sent",
      });
      expect(deliverInteractiveMenu).toHaveBeenCalledTimes(1);
      expect(deliverInteractiveMenu).toHaveBeenCalledWith(
        PHONE,
        { menu: "user_admin", level: 0 },
        { messageId: "wamid.um-heuristic", finalAttempt: false, signal: undefined }
      );
      expect(storedAdminSession()).toMatchObject({ mode: "AWAITING_USER_MANAGEMENT_CHOICE", invalidAttempts: 0 });
      expect(getSessionValue).not.toHaveBeenCalledWith(ANALYTICS_KEY);
      expect(sessionStore.get(ANALYTICS_KEY)).toBe("1");
      expect(generateText).not.toHaveBeenCalled();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
    });
  });

  describe("a handled analytics follow-up does not invoke RAG", () => {
    it("answers from today's chat history with the fast model and skips retrieval", async () => {
      const question = "כמה משתמשים שאלו על לוח הזמנים?";
      sessionStore.set(ANALYTICS_KEY, "1");
      jest.mocked(loadTodayStaffContext).mockResolvedValue({ rows: [], formatted: "נתוני היום לבדיקה" });
      generateText
        .mockResolvedValueOnce('{"isAnalytical": true}')
        .mockResolvedValueOnce("  שלושה משתמשים שאלו על כך.  ");

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: question,
        commandText: question,
        userContext: L0,
        messageId: "wamid.analytics",
      });

      expect(result).toEqual({
        kind: "text",
        answer: "שלושה משתמשים שאלו על כך.",
        ragMetrics: null,
        intent: "CHAT_HISTORY",
      });
      expect(runBaselineRagCore).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
      // One classifier call, then one grounded answer over the day's rows.
      expect(generateText).toHaveBeenCalledTimes(2);
      expect(loadTodayStaffContext).toHaveBeenCalledWith(0);
      const answerCall = generateText.mock.calls[1][0] as { messages: Array<{ role: string; content: string }> };
      expect(answerCall.messages[1].content).toContain("נתוני היום לבדיקה");
      expect(answerCall.messages[1].content).toContain(question);
      // The mode stays on and its inactivity window slides forward.
      expect(sessionStore.get(ANALYTICS_KEY)).toBe("1");
      expect(expireSessionValue).toHaveBeenCalledWith(ANALYTICS_KEY, 300);
      expect(escalateDistress).not.toHaveBeenCalled();
    });
  });

  describe("L0 history menu and L1 daily summary", () => {
    /** Matches the chat-history heuristic, and no menu, exit, or user-management pattern. */
    const HISTORY_REQUEST = "תן לי סיכום יומי";
    const L0_MENU_RETRY = "בחירה לא מזוהה. הקלד/י 1 לסיכום יומי, 2 למשתמש ספציפי, או ביטול ליציאה.";
    const L0_SPECIFIC_USER_PROMPT = "הקלד/י את שם המשתמש (כפי שמופיע במערכת) כדי לקבל את היסטוריית השיחה שלו להיום.";

    it("an L0 history request sends the L0 history menu", async () => {
      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: HISTORY_REQUEST,
        commandText: HISTORY_REQUEST,
        userContext: L0,
        messageId: "wamid-menu",
      });

      expect(result).toEqual({
        kind: "interactive_sent",
        answer: "",
        ragMetrics: null,
        intent: "CHAT_HISTORY",
        delivery: "sent",
      });
      expect(deliverInteractiveMenu).toHaveBeenCalledTimes(1);
      expect(deliverInteractiveMenu).toHaveBeenCalledWith(
        PHONE,
        { menu: "l0_history" },
        { messageId: "wamid-menu", finalAttempt: false, signal: undefined }
      );
      expect(storedAdminSession()).toMatchObject({ mode: "awaiting_menu_choice", invalidAttempts: 0 });
      expect(invoke).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
    });

    it("L0 in the history menu sending unrecognized text gets the retry message", async () => {
      storeAdminSession("awaiting_menu_choice");

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: NEUTRAL_QUERY,
        commandText: NEUTRAL_QUERY,
        userContext: L0,
        messageId: "wamid-retry",
      });

      expect(result).toEqual({ kind: "text", answer: L0_MENU_RETRY, ragMetrics: null, intent: "RAG_INQUIRY" });
      expect(storedAdminSession()).toMatchObject({ mode: "awaiting_menu_choice", invalidAttempts: 1 });
      // An open admin session skips the analytics check entirely.
      expect(getSessionValue).not.toHaveBeenCalledWith(ANALYTICS_KEY);
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
    });

    it("after three invalid attempts in the history menu, L0 gets the abandoned message", async () => {
      storeAdminSession("awaiting_menu_choice");
      const send = () =>
        processBaselineQuery({
          senderPhone: PHONE,
          query: NEUTRAL_QUERY,
          commandText: NEUTRAL_QUERY,
          userContext: L0,
          messageId: "wamid-invalid",
        });

      expect((await send()).answer).toBe(L0_MENU_RETRY);
      expect((await send()).answer).toBe(L0_MENU_RETRY);
      expect(storedAdminSession()).toMatchObject({ mode: "awaiting_menu_choice", invalidAttempts: 2 });

      const third = await send();

      expect(third).toEqual({
        kind: "text",
        answer: SESSION_ABANDONED_MESSAGE,
        ragMetrics: null,
        intent: "RAG_INQUIRY",
      });
      expect(storedAdminSession()).toBeNull();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a summary",
        { ok: true, data: { turnCount: 4, activeUsersCount: 2, transcript: "תמליל היום" } },
        "סיכום היום: 4 הודעות מ-2 משתמשים.\n\nנרטיב היום",
        1,
      ],
      ["a denial", { ok: false, code: "POLICY_DENIED" }, "פעולה זו זמינה למנהלים בלבד.", 0],
    ])(
      "the L0 daily-summary button returns %s and turns analytics mode on",
      async (_label, toolResult, expectedAnswer, llmCalls) => {
        storeAdminSession("awaiting_menu_choice", 1);
        invoke.mockResolvedValueOnce(toolResult);
        if (llmCalls > 0) generateText.mockResolvedValueOnce("  נרטיב היום  ");

        const result = await processBaselineQuery({
          senderPhone: PHONE,
          query: "",
          userContext: L0,
          buttonId: L0_BUTTON_DAILY,
          messageId: "wamid-daily",
        });

        expect(result).toEqual({ kind: "text", answer: expectedAnswer, ragMetrics: null, intent: "CHAT_HISTORY" });
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith(
          "get_staff_summary",
          { date: "today" },
          { userId: "user-l0", permissionLevel: 0, requestId: "wamid-daily" }
        );
        expect(generateText).toHaveBeenCalledTimes(llmCalls);
        // The menu session is cleared and analytics mode is on, whatever the tool returned.
        expect(storedAdminSession()).toBeNull();
        expect(sessionStore.get(ANALYTICS_KEY)).toBe("1");
        expect(setSessionValue).toHaveBeenCalledWith(ANALYTICS_KEY, "1", 300);
        expect(deliverInteractiveMenu).not.toHaveBeenCalled();
        expect(runBaselineRagCore).not.toHaveBeenCalled();
      }
    );

    it("the L0 specific-user button returns already_sent_prompt and opens the awaiting_user_name prompt", async () => {
      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: "",
        userContext: L0,
        buttonId: L0_BUTTON_SPECIFIC,
        messageId: "wamid-specific",
      });

      expect(result).toEqual({
        kind: "already_sent_prompt",
        answer: L0_SPECIFIC_USER_PROMPT,
        ragMetrics: null,
        intent: "CHAT_HISTORY",
      });
      expect(storedAdminSession()).toMatchObject({ mode: "awaiting_user_name", invalidAttempts: 0 });
      expect(sessionStore.has(ANALYTICS_KEY)).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
    });

    it("an L1 history request gets the daily staff summary", async () => {
      invoke.mockResolvedValueOnce({
        ok: true,
        data: { turnCount: 3, activeUsersCount: 1, transcript: "תמליל צוות" },
      });
      generateText.mockResolvedValueOnce("נרטיב צוות");

      const result = await processBaselineQuery({
        senderPhone: PHONE,
        query: HISTORY_REQUEST,
        commandText: HISTORY_REQUEST,
        userContext: L1,
        messageId: "wamid-l1",
      });

      expect(result).toEqual({
        kind: "text",
        answer: "סיכום היום: 3 הודעות מ-1 משתמשים.\n\nנרטיב צוות",
        ragMetrics: null,
        intent: "CHAT_HISTORY",
      });
      expect(invoke).toHaveBeenCalledWith(
        "get_staff_summary",
        { date: "today" },
        { userId: "user-l1", permissionLevel: 1, requestId: "wamid-l1" }
      );
      // L1 gets the staff-only (L2/L3) narrative prompt and no analytics mode.
      const summaryCall = generateText.mock.calls[0][0] as { messages: Array<{ role: string; content: string }> };
      expect(summaryCall.messages[0].content).toContain("L2 ו-L3");
      expect(summaryCall.messages[1].content).toBe("תמליל צוות");
      expect(sessionStore.has(ANALYTICS_KEY)).toBe(false);
      expect(getSessionValue).not.toHaveBeenCalledWith(ANALYTICS_KEY);
      expect(deliverInteractiveMenu).not.toHaveBeenCalled();
      expect(runBaselineRagCore).not.toHaveBeenCalled();
    });
  });
});
