import { prepareLexicalQuery } from "@/lib/core/db";
import { foldHebrewPunctuation, normalizeHebrewLexical } from "@/lib/core/hebrewLexical";

describe("normalizeHebrewLexical", () => {
  it("keeps the surface form and strips one clitic when three letters remain", () => {
    expect(normalizeHebrewLexical("המלגה")).toBe("המלגה מלגה");
    expect(normalizeHebrewLexical("במלגה")).toBe("במלגה מלגה");
    expect(normalizeHebrewLexical("למלגה")).toBe("למלגה מלגה");
    expect(normalizeHebrewLexical("והמלגה")).toBe("והמלגה המלגה מלגה");
  });

  it("accepts a false stem and still keeps the surface word", () => {
    expect(normalizeHebrewLexical("מלגה")).toBe("מלגה לגה");
    expect(normalizeHebrewLexical("שלום")).toBe("שלום לום");
  });

  it("does not strip a word whose remainder would be shorter than three letters", () => {
    expect(normalizeHebrewLexical("בן")).toBe("בן");
    expect(normalizeHebrewLexical("הבן")).toBe("הבן");
    expect(normalizeHebrewLexical("כלב")).toBe("כלב");
    expect(normalizeHebrewLexical("הבית")).toBe("הבית בית");
  });

  it("does not stem plural endings", () => {
    // ילדים stays ילדים. מלגות loses only the leading מ, not the ות ending.
    expect(normalizeHebrewLexical("ילדים")).toBe("ילדים");
    expect(normalizeHebrewLexical("מלגות")).toBe("מלגות לגות");
    expect(normalizeHebrewLexical("מלגות").split(" ")).not.toContain("מלגה");
  });

  it("strips niqqud and cantillation", () => {
    expect(normalizeHebrewLexical("מַלְגָה")).toBe("מלגה לגה");
    expect(normalizeHebrewLexical("מ\u0591לגה")).toBe("מלגה לגה");
  });

  it("folds geresh and gershayim into the unpunctuated token", () => {
    expect(normalizeHebrewLexical("דו״ח")).toBe("דוח");
    expect(normalizeHebrewLexical('דו"ח')).toBe("דוח");
    expect(normalizeHebrewLexical("דוח")).toBe("דוח");
    expect(normalizeHebrewLexical("ג׳ונס")).toBe("גונס");
    expect(normalizeHebrewLexical("ג'ונס")).toBe("גונס");
  });

  it("treats maqaf, a Hebrew hyphen, and a space as the same split", () => {
    expect(normalizeHebrewLexical("תל־אביב")).toBe("תל אביב");
    expect(normalizeHebrewLexical("תל-אביב")).toBe("תל אביב");
    expect(normalizeHebrewLexical("תל אביב")).toBe("תל אביב");
  });

  it("leaves Latin, figures, and English apostrophes on the existing path", () => {
    expect(normalizeHebrewLexical("מלגה scholarship 4,500")).toBe("מלגה לגה scholarship 4,500");
    expect(normalizeHebrewLexical("מוקד 03-5550199")).toBe("מוקד וקד 03-5550199");
    expect(normalizeHebrewLexical("בתאריך 2026-11-18")).toBe("בתאריך תאריך 2026-11-18");
    expect(normalizeHebrewLexical("don't")).toBe("don't");
    expect(normalizeHebrewLexical("scholarships")).toBe("scholarships");
    expect(normalizeHebrewLexical("budget or travel and expenses not frozen")).toBe(
      "budget or travel and expenses not frozen"
    );
  });

  it("folds punctuation without the clitic stem the lexical form inserts", () => {
    expect(foldHebrewPunctuation("דו״ח")).toBe("דוח");
    expect(foldHebrewPunctuation('דו"ח')).toBe("דוח");
    expect(foldHebrewPunctuation("דוח")).toBe("דוח");
    expect(foldHebrewPunctuation("מַלְגָה")).toBe("מלגה");
    expect(foldHebrewPunctuation("תל־אביב")).toBe("תל אביב");
    expect(foldHebrewPunctuation("מלגה")).toBe("מלגה");
    expect(foldHebrewPunctuation("המלגה")).toBe("המלגה");
    expect(foldHebrewPunctuation("מלגה scholarship 4,500")).toBe("מלגה scholarship 4,500");
    expect(foldHebrewPunctuation("03-5550199")).toBe("03-5550199");
  });

  it("feeds the lexical expression both the surface token and the stripped clitic", () => {
    expect(prepareLexicalQuery("המלגה")).toBe("המלגה OR מלגה");
    expect(prepareLexicalQuery("מלגה scholarship 4,500")).toBe("מלגה OR לגה OR scholarship OR 4,500");
  });
});
