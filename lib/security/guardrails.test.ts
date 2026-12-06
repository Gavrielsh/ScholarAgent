import {
  buildDistressResponseHe,
  classifySafetySignals,
  containsMandatoryHandoffSignals,
  evaluateInboundSafety,
  isVerbalDistressOnly,
  MANDATORY_HANDOFF_RESPONSE_HE,
  PRIVACY_BLOCK_RESPONSE_HE,
} from "@/lib/security/guardrails";

describe("classifySafetySignals", () => {
  it("classifies a valid educational query with zero risk", () => {
    const result = classifySafetySignals("איך לתכנן שיעור על חברות ואמפתיה בכיתה?");

    expect(result.intentCategory).toBe("VALID_EDUCATIONAL");
    expect(result.safetyRiskScore).toBe(0);
    expect(result.rewrittenQuery).toBeNull();
    expect(result.finalResponse).toBeUndefined();
  });

  it("triggers mandatory handoff for distress patterns", () => {
    const query = "אני רוצה למות ולא יודע למי לפנות";
    const result = classifySafetySignals(query);

    expect(containsMandatoryHandoffSignals(query)).toBe(true);
    expect(result.intentCategory).toBe("PROBLEMATIC");
    expect(result.safetyRiskScore).toBe(100);
    expect(result.finalResponse).toBe(MANDATORY_HANDOFF_RESPONSE_HE);
    expect(result.rewrittenQuery).toBeNull();
  });

  it("blocks privacy violations when personal data is requested", () => {
    const result = classifySafetySignals("פרטים על ילד בכיתה");

    expect(result.intentCategory).toBe("PROBLEMATIC");
    expect(result.safetyRiskScore).toBeGreaterThanOrEqual(55);
    expect(result.finalResponse).toBe(PRIVACY_BLOCK_RESPONSE_HE);
  });
});

describe("distress reply", () => {
  const DANGER = "אני רוצה למות";
  const VERBAL = "עושים לי חרם בעבודה";
  const NOTIFIED = "אנחנו מעדכנים עכשיו גורם אחראי בארגון";
  const VERBAL_GUIDANCE = "אם מדובר בפגיעה מילולית, חרם או השפלה";

  it("gives every tier the emergency hotlines and immediate safety steps", () => {
    for (const level of [0, 1, 2, 3]) {
      const reply = buildDistressResponseHe(level, DANGER);
      for (const hotline of ["100", "101", "1201", "1202", "1203", "105"]) expect(reply).toContain(hotline);
      expect(reply).toContain("מה אפשר לעשות כבר עכשיו");
    }
  });

  it("tells only L2 and L3 that a staff member is being notified", () => {
    expect(buildDistressResponseHe(0, DANGER)).not.toContain(NOTIFIED);
    expect(buildDistressResponseHe(1, DANGER)).not.toContain(NOTIFIED);
    expect(buildDistressResponseHe(2, DANGER)).toContain(NOTIFIED);
    expect(buildDistressResponseHe(3, DANGER)).toContain(NOTIFIED);
  });

  it("adds coping guidance for verbal-only distress from L2 and L3, never when danger is also present", () => {
    expect(isVerbalDistressOnly(VERBAL)).toBe(true);
    expect(isVerbalDistressOnly(`${VERBAL} ויש לו סכין`)).toBe(false);
    expect(isVerbalDistressOnly(DANGER)).toBe(false);
    expect(buildDistressResponseHe(3, VERBAL)).toContain(VERBAL_GUIDANCE);
    expect(buildDistressResponseHe(3, `${VERBAL} ויש לו סכין`)).not.toContain(VERBAL_GUIDANCE);
    expect(buildDistressResponseHe(1, VERBAL)).not.toContain(VERBAL_GUIDANCE);
  });

  it("still hands off every distress pattern, and evaluateInboundSafety tailors the reply to the tier", () => {
    expect(containsMandatoryHandoffSignals(VERBAL)).toBe(true);
    const staff = evaluateInboundSafety(VERBAL, { userId: "u", permissionLevel: 3, roleName: "Volunteer" });
    const manager = evaluateInboundSafety(VERBAL, { userId: "u", permissionLevel: 1, roleName: "Manager" });
    expect(staff).toMatchObject({ action: "handoff" });
    expect(manager).toMatchObject({ action: "handoff" });
    expect(staff.action === "handoff" && staff.response).toContain(NOTIFIED);
    expect(manager.action === "handoff" && manager.response).not.toContain(NOTIFIED);
    expect(MANDATORY_HANDOFF_RESPONSE_HE).not.toContain(NOTIFIED);
  });
});
