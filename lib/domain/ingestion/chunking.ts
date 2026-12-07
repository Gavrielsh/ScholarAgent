// Text preparation for ingestion: semantic and parent/child chunking, section
// headings, the contextual header, chunk metadata and row assembly, and the
// corpus tier a WhatsApp caption resolves to. Shared by every ingestion path.

import { redactPii } from "@/lib/security/guardrails";
import { MANAGER_PERMISSION_LEVEL, type PermissionLevel } from "@/lib/security/auth";
import type { DocumentChunkRecord } from "@/lib/core/db";

// -------------------------------------------------------------------------
// Chunking
// -------------------------------------------------------------------------

export interface Chunk {
  index: number;
  text: string;
  charStart: number;
  charEnd: number;
  /**
   * Nearest section heading at or above this chunk, when the document has
   * detectable structure. Feeds the contextual header — see
   * `buildContextualHeader`.
   */
  section?: string | null;
}

export interface ChunkOptions {
  /** Target size in characters (semantic units are packed up to this budget). */
  chunkSize?: number;
  /** Overlap between consecutive chunks, in characters. */
  overlap?: number;
}

const DEFAULT_CHUNK_SIZE = 1500;
const DEFAULT_OVERLAP = 200;

/**
 * Parent/child ("small-to-big") chunk budgets.
 *
 * Children are embedded and searched: small enough that one embedding describes
 * one idea, which is what makes the dense leg precise. Parents are what the LLM
 * actually reads, so they carry enough surrounding text to be coherent. See
 * migrations/002_corpus_and_retrieval.sql.
 */
const PARENT_CHUNK_SIZE = 1400;
const PARENT_OVERLAP = 0;
const CHILD_CHUNK_SIZE = 400;
const CHILD_OVERLAP = 60;

// -------------------------------------------------------------------------
// Section headings and the contextual header
// -------------------------------------------------------------------------

/** Hebrew structural words that introduce a numbered division. */
const HE_SECTION_WORDS = "סעיף|פרק|נספח|תת-סעיף|חלק|פרק משנה";

const MARKDOWN_HEADING = /^#{1,6}\s+(.+?)\s*#*$/u;
const BOLD_ONLY_HEADING = /^(?:\*\*|__)(.+?)(?:\*\*|__)$/u;
const NUMBERED_HEADING = /^\d+(?:\.\d+)*[.)]?\s+\S/u;
const HE_WORD_HEADING = new RegExp(`^(?:${HE_SECTION_WORDS})\\s`, "u");
const ENDS_SENTENCE = /[.!?:;,׀־]$/u;

const MAX_HEADING_LENGTH = 120;

/**
 * Best-effort section-heading detector for a single line.
 *
 * Deliberately conservative: a false positive mislabels a chunk's section in
 * the contextual header, which is noise in the embedding, so a line has to look
 * structural rather than merely short. Returns the heading text, or null.
 *
 * Exported for the test that pins which shapes count.
 */
export function detectSectionHeading(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > MAX_HEADING_LENGTH) return null;

  const md = trimmed.match(MARKDOWN_HEADING);
  if (md?.[1]) return md[1].trim();

  const bold = trimmed.match(BOLD_ONLY_HEADING);
  if (bold?.[1] && !ENDS_SENTENCE.test(bold[1].trim())) return bold[1].trim();

  // "3.2 תקרת החזר" / "4) Travel budget" — a numbered division label.
  if (NUMBERED_HEADING.test(trimmed) && !ENDS_SENTENCE.test(trimmed)) return trimmed;

  // "סעיף 5 — נהלי דיווח"
  if (HE_WORD_HEADING.test(trimmed) && !ENDS_SENTENCE.test(trimmed)) return trimmed;

  return null;
}

/**
 * The contextual header prepended to every stored chunk body.
 *
 * It is part of `content`, not just of the embedding input, for two reasons:
 * `content_tsv` is a GENERATED column over `content` (migration 002), so the
 * lexical leg only sees the header if it is stored; and a retrieved chunk then
 * carries its own provenance into the LLM context instead of arriving as an
 * anonymous fragment.
 *
 * Hebrew is the user-facing language, so the header is Hebrew (see CLAUDE.md).
 */
export function buildContextualHeader(input: {
  filename: string;
  classificationLevel: PermissionLevel;
  section?: string | null;
}): string {
  const section = input.section?.trim();
  return (
    `[מסמך: ${input.filename} | רמת סיווג: L${input.classificationLevel}` +
    `${section ? ` | סעיף: ${section}` : ""}]\n`
  );
}

// Hebrew end punctuation + Latin sentence ends.
const SENTENCE_SPLIT = /(?<=[.!?\u05C0\u05BE])\s+/u;

function mergeAbbreviationFragments(parts: string[]): string[] {
  const out: string[] = [];
  for (const p of parts) {
    const cur = p.trim();
    if (!cur) continue;
    const glued =
      out.length > 0 &&
      cur.length <= 4 &&
      /^[\u0590-\u05FFA-Za-z\u05F4\u05F3.+-]+$/.test(cur);
    if (glued) {
      out[out.length - 1] = `${out[out.length - 1]} ${cur}`.trim();
    } else {
      out.push(cur);
    }
  }
  return out;
}

/** A sentence-like unit tagged with the section heading in force above it. */
interface SemanticUnit {
  text: string;
  section: string | null;
}

function splitIntoSemanticUnits(text: string): SemanticUnit[] {
  const paragraphs = text
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const units: SemanticUnit[] = [];
  let currentSection: string | null = null;

  // Body lines are rejoined with "\n" exactly as they arrived, so a document
  // with no detectable headings splits identically to before this change.
  const flushBody = (lines: string[]) => {
    const body = lines.join("\n").trim();
    if (!body) return;
    const rawParts = body.split(SENTENCE_SPLIT).map((s) => s.trim()).filter(Boolean);
    for (const part of mergeAbbreviationFragments(rawParts)) {
      units.push({ text: part, section: currentSection });
    }
  };

  for (const para of paragraphs) {
    let buffer: string[] = [];
    for (const line of para.split("\n")) {
      const heading = detectSectionHeading(line);
      if (heading === null) {
        buffer.push(line);
        continue;
      }
      // Everything buffered belongs to the PREVIOUS section, so flush before
      // the heading takes effect.
      flushBody(buffer);
      buffer = [];
      currentSection = heading;
      // The heading line stays in the corpus as content — dropping it would
      // lose text that is often the most searchable part of the document.
      units.push({ text: line.trim(), section: currentSection });
    }
    flushBody(buffer);
  }

  if (units.length > 0) return units;
  const whole = text.trim();
  return whole ? [{ text: whole, section: null }] : [];
}

/**
 * Semantic-ish chunking: paragraph → sentence-like units (Hebrew + Latin aware),
 * then packs units into a character budget with overlap.
 */
export function chunkText(rawText: string, options: ChunkOptions = {}): Chunk[] {
  const text = redactPii(rawText).replace(/\r\n/g, "\n").trim();
  if (!text) return [];

  const chunkSize = Math.max(200, options.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const overlap = Math.max(0, Math.min(options.overlap ?? DEFAULT_OVERLAP, chunkSize - 1));

  // Non-empty by construction: `text` is trimmed and non-empty above, and
  // splitIntoSemanticUnits falls back to the whole text when it finds no units.
  const units = splitIntoSemanticUnits(text);

  const chunks: Chunk[] = [];
  let index = 0;
  let virtualCursor = 0;
  let current = "";
  // The section of the first unit packed into `current` — a chunk is labelled
  // by where it starts, not by a heading it happens to run into.
  let currentSection: string | null = null;

  const pushChunk = (body: string, section: string | null) => {
    const slice = body.trim();
    if (!slice) return;
    chunks.push({
      index,
      text: slice,
      charStart: virtualCursor,
      charEnd: virtualCursor + slice.length,
      section,
    });
    index += 1;
    virtualCursor += Math.max(1, slice.length - overlap);
  };

  for (const unit of units) {
    const candidate = current ? `${current}\n\n${unit.text}` : unit.text;
    if (candidate.length <= chunkSize) {
      if (!current) currentSection = unit.section;
      current = candidate;
      continue;
    }

    if (current.trim()) {
      pushChunk(current, currentSection);
      current = unit.text;
      currentSection = unit.section;
      continue;
    }

    // Single unit larger than budget — hard window with overlap on raw characters.
    for (let o = 0; o < unit.text.length; o += Math.max(1, chunkSize - overlap)) {
      const part = unit.text.slice(o, o + chunkSize);
      pushChunk(part, unit.section);
    }
    current = "";
    currentSection = null;
  }

  if (current.trim()) {
    pushChunk(current, currentSection);
  }

  return chunks;
}

// -------------------------------------------------------------------------
// Parent / child chunking
// -------------------------------------------------------------------------

/** A child chunk plus the index of the parent whose text contains it. */
export interface ChildChunk extends Chunk {
  parentIndex: number;
}

export interface ParentChildChunks {
  /** ~1,400 chars. Stored with is_parent = true and embedding = NULL. */
  parents: Chunk[];
  /** ~400 chars. Embedded and searched; each links to parents[parentIndex]. */
  children: ChildChunk[];
}

/**
 * Splits text into large parent chunks and the small child chunks that index
 * them ("small-to-big" retrieval).
 *
 * Both levels come from the same `chunkText` so the Hebrew/Latin sentence logic
 * and the heading detection are not duplicated, and a child inherits its
 * parent's section when its own slice contains no heading.
 *
 * A parent with exactly one child is normal for short documents; the retrieval
 * path handles it without a special case.
 */
export function chunkTextParentChild(
  rawText: string,
  options: ChunkOptions = {}
): ParentChildChunks {
  const parents = chunkText(rawText, {
    chunkSize: options.chunkSize ?? PARENT_CHUNK_SIZE,
    overlap: options.overlap ?? PARENT_OVERLAP,
  });

  const children: ChildChunk[] = [];
  let childIndex = 0;

  parents.forEach((parent, parentIndex) => {
    // Re-chunking the parent's own text keeps every child a substring-by-content
    // of exactly one parent, which is what makes parent resolution unambiguous.
    const slices = chunkText(parent.text, {
      chunkSize: CHILD_CHUNK_SIZE,
      overlap: CHILD_OVERLAP,
    });

    // chunkText redacts and trims; a parent whose body survives as a single
    // short slice still yields one child, never zero.
    const effective = slices.length > 0 ? slices : [parent];

    for (const slice of effective) {
      children.push({
        ...slice,
        index: childIndex,
        section: slice.section ?? parent.section ?? null,
        parentIndex,
      });
      childIndex += 1;
    }
  });

  return { parents, children };
}

// -------------------------------------------------------------------------
// Chunk metadata
// -------------------------------------------------------------------------

/**
 * The metadata contract for a knowledge_base row.
 *
 * Every ingestion path (HTTP upload, WhatsApp document, reconciliation) builds
 * its chunk metadata here so the JSONB shape stays identical. Downstream code
 * depends on specific keys — `hardDeleteKnowledgeChunksByDocumentId` filters on
 * `document_id`, and the admin reports read `uploaded_by` — so a path that
 * spelled one of them differently would silently opt its own rows out of those
 * operations.
 *
 * This function is the only place those key names are written. The persistence
 * layer takes the finished payload and serialises it verbatim, so call this
 * rather than assembling the object at a call site.
 */
export interface ChunkMetadataInput {
  documentId: string;
  filename: string;
  mimeType: string;
  uploadedByUserId: string;
  classificationLevel: PermissionLevel;
  chunk: Pick<Chunk, "index" | "charStart" | "charEnd"> & { section?: string | null };
  /** Channel-specific extras (media id, sender phone, original byte size…). */
  extra?: Record<string, unknown>;
  /** True for the large parent row (is_parent = true, embedding NULL). */
  isParent?: boolean;
}

export function buildChunkMetadata(input: ChunkMetadataInput): Record<string, unknown> {
  const section = input.chunk.section?.trim();
  return {
    ...(input.extra ?? {}),
    document_id: input.documentId,
    filename: input.filename,
    mime_type: input.mimeType,
    uploaded_by: input.uploadedByUserId,
    // Mirrors classification_level so consumers can filter in SQL without joining.
    required_role: input.classificationLevel,
    chunk_index: input.chunk.index,
    char_start: input.chunk.charStart,
    char_end: input.chunk.charEnd,
    // Both keys are added only when they apply, so the metadata of a document
    // ingested without sections or parents keeps the exact shape it had before
    // parent/child chunking existed.
    ...(section ? { section } : {}),
    ...(input.isParent ? { is_parent: true } : {}),
  };
}

/**
 * The text that is both embedded and stored for a chunk: contextual header
 * (document, classification level, section) followed by the chunk body.
 *
 * One definition shared by every ingestion path — HTTP upload, WhatsApp
 * document and reconciliation — so a reconciled document is retrieved exactly
 * like a freshly ingested one.
 */
export function withContextualHeader(
  chunk: Pick<Chunk, "text" | "section">,
  context: { filename: string; classificationLevel: PermissionLevel }
): string {
  return (
    buildContextualHeader({
      filename: context.filename,
      classificationLevel: context.classificationLevel,
      section: chunk.section,
    }) + chunk.text
  );
}

export interface ParentChildPlan {
  parents: Chunk[];
  children: ChildChunk[];
  /** Header-prefixed parent bodies, index-aligned with `parents`. */
  parentTexts: string[];
  /** Header-prefixed child bodies, index-aligned with `children`. */
  childTexts: string[];
}

/**
 * redactPii → small-to-big chunking → contextual header, in the order every
 * ingestion path applies them. `childTexts` is what gets embedded; both arrays
 * are what gets stored. Used by reconciliation so a repaired document is built
 * by exactly the same steps as a freshly ingested one.
 */
export function planParentChildChunks(input: {
  text: string;
  filename: string;
  classificationLevel: PermissionLevel;
  chunkOptions?: ChunkOptions;
}): ParentChildPlan {
  const { parents, children } = chunkTextParentChild(
    redactPii(input.text),
    input.chunkOptions
  );
  const headerContext = {
    filename: input.filename,
    classificationLevel: input.classificationLevel,
  };
  return {
    parents,
    children,
    parentTexts: parents.map((chunk) => withContextualHeader(chunk, headerContext)),
    childTexts: children.map((chunk) => withContextualHeader(chunk, headerContext)),
  };
}

export interface ParentChildRecordsInput {
  parents: readonly Chunk[];
  children: readonly ChildChunk[];
  /** Header-prefixed parent bodies, index-aligned with `parents`. */
  parentTexts: readonly string[];
  /** Header-prefixed child bodies, index-aligned with `children`. */
  childTexts: readonly string[];
  /** One embedding per CHILD, index-aligned with `children`. Parents get none. */
  vectors: readonly number[][];
  documentId: string;
  filename: string;
  mimeType: string;
  uploadedByUserId: string;
  classificationLevel: PermissionLevel;
  /** Channel-specific metadata merged into every row (see `buildChunkMetadata`). */
  extra?: Record<string, unknown>;
}

/**
 * Assembles the rows `insertDocumentWithChunks` and `backfillDocumentChunks`
 * persist: every parent first (embedding NULL), then every child carrying the
 * `parentIndex` of its parent within this same array.
 *
 * Parents must precede children — the self-referencing FK needs the parent row
 * inserted first, and `parentIndex` indexes into the returned array, so a
 * parent's position equals its index in `parents`.
 */
export function buildParentChildRecords(input: ParentChildRecordsInput): DocumentChunkRecord[] {
  if (input.vectors.length !== input.children.length) {
    throw new Error(
      `Embedding count mismatch: got ${input.vectors.length}, expected ${input.children.length}.`
    );
  }

  const metadataFor = (chunk: Chunk, isParent: boolean) =>
    buildChunkMetadata({
      documentId: input.documentId,
      filename: input.filename,
      mimeType: input.mimeType,
      uploadedByUserId: input.uploadedByUserId,
      classificationLevel: input.classificationLevel,
      chunk,
      ...(isParent ? { isParent: true } : {}),
      extra: input.extra,
    });

  return [
    ...input.parents.map(
      (chunk, i): DocumentChunkRecord => ({
        text: input.parentTexts[i]!,
        chunkIndex: chunk.index,
        metadata: metadataFor(chunk, true),
        embedding: null,
        isParent: true,
      })
    ),
    ...input.children.map(
      (chunk, i): DocumentChunkRecord => ({
        text: input.childTexts[i]!,
        chunkIndex: chunk.index,
        metadata: metadataFor(chunk, false),
        embedding: input.vectors[i]!,
        isParent: false,
        parentIndex: chunk.parentIndex,
      })
    ),
  ];
}

// -------------------------------------------------------------------------
// Classification level
// -------------------------------------------------------------------------

/**
 * Default corpus tier for a document that arrives without a level directive.
 *
 * L1 means "visible to L0 and L1 only" under the RLS rule
 * (`classification_level >= user permission level`). Defaulting to the most
 * restrictive useful tier is the safe direction to be wrong in: widening a
 * document later is an UPDATE, whereas un-leaking one is not possible.
 */
const DEFAULT_CLASSIFICATION_LEVEL: PermissionLevel = MANAGER_PERMISSION_LEVEL;

/** `#L3`, `level: 2`, `רמה 0` — all forms an admin might reasonably type. */
const CLASSIFICATION_DIRECTIVE = /(?:#\s*l|level|רמה)\s*[:=]?\s*([0-3])\b/i;

/**
 * Resolves the corpus tier for this document.
 *
 * The clamp is the security-relevant half: `Math.max` against the sender's own
 * level means an L1 Manager cannot publish at L0, which would create content
 * they are themselves able to write but not retrieve, and would let a Manager
 * seed the admin-only tier.
 */
export function resolveClassificationLevel(
  caption: string | null,
  senderLevel: PermissionLevel
): PermissionLevel {
  const match = caption?.match(CLASSIFICATION_DIRECTIVE);
  const requested = match ? (Number.parseInt(match[1], 10) as PermissionLevel) : DEFAULT_CLASSIFICATION_LEVEL;
  return Math.max(requested, senderLevel) as PermissionLevel;
}
