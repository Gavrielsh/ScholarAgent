/**
 * Hebrew normalization for the lexical leg.
 *
 * The stored chunk text is not rewritten. This string is what full-text
 * indexing and the query expression share: niqqud and cantillation come off,
 * geresh/gershayim and maqaf fold into the same tokens as their ASCII twins,
 * and one clitic (a second only after ו) is added beside the surface word.
 *
 * `simple` still does not stem plurals or verbs. Latin and digit runs are
 * copied through, so figures such as 4,500 and 03-5550199 stay one token.
 */

const HEBREW_LETTER_MIN = 0x05d0;
const HEBREW_LETTER_MAX = 0x05ea;
const PREFIXES = new Set(["ב", "ה", "ו", "כ", "ל", "מ", "ש"]);

/** Niqqud and cantillation. Maqaf (U+05BE), paseq, and sof pasuq are not in here. */
const NIQQUD_AND_CANTILLATION =
  /[\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]/g;

function isHebrewLetter(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code >= HEBREW_LETTER_MIN && code <= HEBREW_LETTER_MAX;
}

function isConnector(ch: string): boolean {
  return ch === "'" || ch === '"' || ch === "\u05F3" || ch === "\u05F4" || ch === "\u05BE" || ch === "-";
}

function readSpan(text: string, start: number): { span: string; end: number } {
  let end = start;
  while (end < text.length && isHebrewLetter(text[end] ?? "")) end += 1;
  while (end < text.length && isConnector(text[end] ?? "")) {
    const next = end + 1;
    if (next < text.length && isHebrewLetter(text[next] ?? "")) {
      end = next;
      while (end < text.length && isHebrewLetter(text[end] ?? "")) end += 1;
    } else {
      break;
    }
  }
  return { span: text.slice(start, end), end };
}

/** Extra clitics only. The surface word is not included. A second strip happens only after ו. */
function cliticStems(word: string): string[] {
  if (word.length < 4 || !PREFIXES.has(word[0] ?? "")) return [];
  if ([...word].some((ch) => !isHebrewLetter(ch))) return [];
  const rest = word.slice(1);
  if (rest.length < 3) return [];
  const stems = [rest];
  if (word[0] === "ו" && rest.length >= 4 && PREFIXES.has(rest[0] ?? "")) {
    const rest2 = rest.slice(1);
    if (rest2.length >= 3) stems.push(rest2);
  }
  return stems;
}

/** Geresh, gershayim, and ASCII quotes come off. Maqaf and a hyphen become a space. */
function foldSpan(span: string): string {
  return span.replace(/['"\u05F3\u05F4]/g, "").replace(/[\u05BE-]/g, " ");
}

function expandSpan(span: string): { full: string; surface: string; stems: string } {
  const normalized = foldSpan(span);
  const words = normalized.split(/\s+/).filter(Boolean);
  const surface: string[] = [];
  const stems: string[] = [];
  const full: string[] = [];
  for (const word of words) {
    surface.push(word);
    full.push(word);
    for (const stem of cliticStems(word)) {
      stems.push(stem);
      full.push(stem);
    }
  }
  return { full: full.join(" "), surface: surface.join(" "), stems: stems.join(" ") };
}

/**
 * Query and parity form. Surface tokens stay in place; stripped clitics are
 * inserted immediately after the word they came from.
 */
export function normalizeHebrewLexical(input: string): string {
  const text = input.replace(NIQQUD_AND_CANTILLATION, "").replace(/[\u05C0\u05C3]/g, " ");
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (!isHebrewLetter(text[i] ?? "")) {
      out += text[i];
      i += 1;
      continue;
    }
    const { span, end } = readSpan(text, i);
    out += expandSpan(span).full;
    i = end;
  }
  return out;
}

/**
 * Niqqud, geresh, gershayim, and maqaf only.
 *
 * `normalizeHebrewLexical` also inserts a clitic stem, including false stems
 * such as `לגה` from `מלגה`. A groundedness check must not treat that stem as
 * support, so callers that compare surface text use this fold instead.
 */
export function foldHebrewPunctuation(input: string): string {
  const text = input.replace(NIQQUD_AND_CANTILLATION, "").replace(/[\u05C0\u05C3]/g, " ");
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (!isHebrewLetter(text[i] ?? "")) {
      out += text[i];
      i += 1;
      continue;
    }
    const { span, end } = readSpan(text, i);
    out += foldSpan(span);
    i = end;
  }
  return out;
}
