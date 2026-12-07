import { DocumentLimitError, ingestDocument } from "@/lib/domain/ingestion/pipeline";
import {
  buildChunkMetadata,
  buildContextualHeader,
  buildParentChildRecords,
  chunkTextParentChild,
  detectSectionHeading,
  planParentChildChunks,
  resolveClassificationLevel,
  withContextualHeader,
} from "@/lib/domain/ingestion/chunking";
import { processDocumentIngestion } from "@/lib/domain/ingestion/whatsappDocument";
import {
  DocumentParseError,
  EXTRACTION_FAILED_MESSAGE,
  extractTextFromUpload,
  type DocumentParseCode,
} from "@/lib/domain/ingestion/parseIsolate";
import {
  UPLOAD_TOO_LARGE_MESSAGE,
  UPLOAD_UNSUPPORTED_MESSAGE,
} from "@/lib/domain/ingestion/uploadJob";
import { lookupUserByPhone } from "@/lib/security/auth";
import { downloadWhatsAppMedia, sendWhatsAppTextMessage } from "@/lib/domain/whatsapp/client";
import { insertDocumentWithChunks, type DocumentChunkRecord } from "@/lib/core/db";

// Only the network, registry and parser edges are replaced. Everything else in
// these modules stays real, so the pure tests below are unaffected.
jest.mock("@/lib/domain/ingestion/parseIsolate", () => ({
  ...jest.requireActual("@/lib/domain/ingestion/parseIsolate"),
  extractTextFromUpload: jest.fn(),
}));
jest.mock("@/lib/security/auth", () => ({
  ...jest.requireActual("@/lib/security/auth"),
  lookupUserByPhone: jest.fn(),
}));
jest.mock("@/lib/domain/whatsapp/client", () => ({
  ...jest.requireActual("@/lib/domain/whatsapp/client"),
  downloadWhatsAppMedia: jest.fn(),
  sendWhatsAppTextMessage: jest.fn(),
}));
jest.mock("@/lib/core/db", () => ({
  ...jest.requireActual("@/lib/core/db"),
  insertDocumentWithChunks: jest.fn(),
}));
jest.mock("@/lib/domain/whatsapp/dispatch", () => ({
  ...jest.requireActual("@/lib/domain/whatsapp/dispatch"),
  whatsAppOutboxEnabled: () => false,
}));

// The persistence layer serialises this payload verbatim, and the delete path
// (`metadata->>'document_id'`) plus the admin reports (`uploaded_by`) filter on
// these exact keys. Every ingestion path builds its metadata here, so this test
// pins the shape they all share.
describe("buildChunkMetadata", () => {
  const base = {
    documentId: "doc-1",
    filename: "handbook.pdf",
    mimeType: "application/pdf",
    uploadedByUserId: "user-7",
    classificationLevel: 2 as const,
    chunk: { index: 3, charStart: 100, charEnd: 250 },
  };

  it("emits the corpus-wide key contract", () => {
    expect(buildChunkMetadata(base)).toEqual({
      document_id: "doc-1",
      filename: "handbook.pdf",
      mime_type: "application/pdf",
      uploaded_by: "user-7",
      required_role: 2,
      chunk_index: 3,
      char_start: 100,
      char_end: 250,
    });
  });

  it("merges channel extras underneath the contract keys", () => {
    const meta = buildChunkMetadata({
      ...base,
      extra: { source: "whatsapp", wa_media_id: "media-9" },
    });
    expect(meta.source).toBe("whatsapp");
    expect(meta.wa_media_id).toBe("media-9");
    expect(meta.document_id).toBe("doc-1");
  });

  it("never lets an extra override a contract key", () => {
    const meta = buildChunkMetadata({
      ...base,
      extra: { document_id: "spoofed", uploaded_by: "spoofed" },
    });
    expect(meta.document_id).toBe("doc-1");
    expect(meta.uploaded_by).toBe("user-7");
  });
});

describe("resolveClassificationLevel", () => {
  it("defaults to the manager tier when the caption carries no directive", () => {
    expect(resolveClassificationLevel(null, 0)).toBe(1);
    expect(resolveClassificationLevel("סיכום פעילות נובמבר", 0)).toBe(1);
  });

  it("honours an explicit directive in any of the accepted spellings", () => {
    expect(resolveClassificationLevel("#L3 חומרי הדרכה", 0)).toBe(3);
    expect(resolveClassificationLevel("level: 2", 0)).toBe(2);
    expect(resolveClassificationLevel("רמה 0", 0)).toBe(0);
  });

  it("never lets a sender classify above their own privilege", () => {
    // An L1 Manager asking for the admin-only tier is clamped back to L1.
    expect(resolveClassificationLevel("#L0", 1)).toBe(1);
    expect(resolveClassificationLevel(null, 1)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Contextual chunk enrichment + parent/child chunking (migration 004)
// ---------------------------------------------------------------------------

describe("detectSectionHeading", () => {
  it("recognises markdown headings and returns the text without the hashes", () => {
    expect(detectSectionHeading("## נהלי החזר הוצאות")).toBe("נהלי החזר הוצאות");
    expect(detectSectionHeading("# Travel Policy")).toBe("Travel Policy");
  });

  it("recognises a numbered division label", () => {
    expect(detectSectionHeading("3.2 תקרת החזר יומית")).toBe("3.2 תקרת החזר יומית");
    expect(detectSectionHeading("4) Travel budget")).toBe("4) Travel budget");
  });

  it("recognises the Hebrew structural words", () => {
    expect(detectSectionHeading("סעיף 5 — נהלי דיווח")).toBe("סעיף 5 — נהלי דיווח");
    expect(detectSectionHeading("נספח א הגדרות")).toBe("נספח א הגדרות");
  });

  it("recognises a bold-only line", () => {
    expect(detectSectionHeading("**הגדרות**")).toBe("הגדרות");
  });

  it("does not mistake an ordinary sentence for a heading", () => {
    // A false positive mislabels the section in the header, which is noise in
    // the embedding — so the detector has to stay conservative.
    expect(detectSectionHeading("המתנדב יגיש את הבקשה בתוך שבועיים.")).toBeNull();
    expect(detectSectionHeading("3.2 תקרת החזר יומית היא 50 ש\"ח.")).toBeNull();
    expect(detectSectionHeading("")).toBeNull();
  });

  it("rejects a line too long to be a heading", () => {
    expect(detectSectionHeading("1. " + "א".repeat(200))).toBeNull();
  });
});

describe("buildContextualHeader", () => {
  it("carries the filename and the classification tier", () => {
    expect(buildContextualHeader({ filename: "handbook.pdf", classificationLevel: 2 })).toBe(
      "[מסמך: handbook.pdf | רמת סיווג: L2]\n"
    );
  });

  it("adds the section only when there is one", () => {
    expect(
      buildContextualHeader({
        filename: "handbook.pdf",
        classificationLevel: 1,
        section: "נהלי החזר",
      })
    ).toBe("[מסמך: handbook.pdf | רמת סיווג: L1 | סעיף: נהלי החזר]\n");

    // A blank section must not leave a dangling separator.
    expect(
      buildContextualHeader({ filename: "f.txt", classificationLevel: 3, section: "   " })
    ).toBe("[מסמך: f.txt | רמת סיווג: L3]\n");
  });
});

describe("chunkTextParentChild", () => {
  // Long enough to produce several parents at the ~1,400-char budget.
  const section = (heading: string, n: number) =>
    `${heading}\n\n` +
    Array.from({ length: n }, (_, i) => `זו פסקה מספר ${i} בתוך ${heading} עם תוכן ממשי להדגמה.`)
      .join(" ");

  const doc = [section("## נהלי החזר הוצאות", 40), section("## בטיחות בפעילות", 40)].join("\n\n");

  it("produces children that are smaller than their parents", () => {
    const { parents, children } = chunkTextParentChild(doc);

    expect(parents.length).toBeGreaterThan(1);
    expect(children.length).toBeGreaterThan(parents.length);

    const maxParent = Math.max(...parents.map((p) => p.text.length));
    const maxChild = Math.max(...children.map((c) => c.text.length));
    expect(maxChild).toBeLessThan(maxParent);
    expect(maxChild).toBeLessThanOrEqual(400);
  });

  it("links every child to a parent that exists", () => {
    const { parents, children } = chunkTextParentChild(doc);

    for (const child of children) {
      expect(child.parentIndex).toBeGreaterThanOrEqual(0);
      expect(child.parentIndex).toBeLessThan(parents.length);
    }
  });

  it("numbers children contiguously from zero across all parents", () => {
    // chunk_index is part of the corpus metadata contract and the backfill
    // path derives a deterministic id from it, so it must not restart per parent.
    const { children } = chunkTextParentChild(doc);
    expect(children.map((c) => c.index)).toEqual(children.map((_, i) => i));
  });

  it("gives a child its parent's section when its own slice has no heading", () => {
    const { children } = chunkTextParentChild(doc);
    const labelled = children.filter((c) => typeof c.section === "string" && c.section.length > 0);

    expect(labelled.length).toBeGreaterThan(0);
    expect(
      labelled.some((c) => c.section === "נהלי החזר הוצאות" || c.section === "בטיחות בפעילות")
    ).toBe(true);
  });

  it("still yields one parent and one child for a short document", () => {
    const { parents, children } = chunkTextParentChild("שורה אחת קצרה בלבד.");

    expect(parents).toHaveLength(1);
    expect(children).toHaveLength(1);
    expect(children[0]!.parentIndex).toBe(0);
  });

  it("returns nothing for empty input rather than an empty-text chunk", () => {
    expect(chunkTextParentChild("   ")).toEqual({ parents: [], children: [] });
  });
});

describe("ingestDocument — chunk ceiling", () => {
  it("rejects an oversized document before any embedding or database call", async () => {
    // ~8,000 distinct sentences is far past the default 400 searchable chunks.
    // The rejection must happen before the network: no GEMINI_API_KEY is set
    // here, so reaching the embedder would fail with a different error.
    const text = Array.from(
      { length: 8_000 },
      (_, i) => `זהו משפט מספר ${i} במסמך הבדיקה הארוך מאוד של הארגון.`
    ).join(" ");

    const attempt = ingestDocument({
      filename: "huge.txt",
      mimeType: "text/plain",
      text,
      classificationLevel: 2,
      uploadedByUserId: "user-1",
      uploadedByPermissionLevel: 1,
    });

    await expect(attempt).rejects.toBeInstanceOf(DocumentLimitError);
    await expect(attempt).rejects.toMatchObject({ limit: 400 });
  });
});

/**
 * Reconciliation rebuilds a document with `planParentChildChunks` +
 * `buildParentChildRecords`. These pin that the rebuilt rows have the same shape
 * live ingestion writes: 1400/400 parent/child sizes, a contextual header on
 * every stored body, parents first with no embedding, children linked by index.
 */
describe("reconciled parent/child chunking", () => {
  const section = (heading: string, n: number) =>
    `${heading}\n\n` +
    Array.from({ length: n }, (_, i) => `זו פסקה מספר ${i} בתוך ${heading} עם תוכן ממשי להדגמה.`)
      .join(" ");
  const text = [section("## נהלי החזר הוצאות", 40), section("## בטיחות בפעילות", 40)].join("\n\n");

  const plan = planParentChildChunks({ text, filename: "policy.pdf", classificationLevel: 2 });
  const documentId = "11111111-1111-1111-1111-111111111111";
  const recordsFor = (extra?: Record<string, unknown>) =>
    buildParentChildRecords({
      ...plan,
      vectors: plan.children.map(() => new Array(768).fill(0.1)),
      documentId,
      filename: "policy.pdf",
      mimeType: "application/pdf",
      uploadedByUserId: "u1",
      classificationLevel: 2,
      extra,
    });

  it("uses the live parent/child budgets, not the flat 1500/200 chunker", () => {
    expect(plan.parents.length).toBeGreaterThan(1);
    expect(plan.children.length).toBeGreaterThan(plan.parents.length);
    expect(Math.max(...plan.children.map((c) => c.text.length))).toBeLessThanOrEqual(400);
    expect(Math.max(...plan.parents.map((p) => p.text.length))).toBeLessThanOrEqual(1400);
  });

  it("prefixes every parent and child body with the contextual header", () => {
    expect(plan.parentTexts).toHaveLength(plan.parents.length);
    expect(plan.childTexts).toHaveLength(plan.children.length);

    for (const body of [...plan.parentTexts, ...plan.childTexts]) {
      expect(body.startsWith("[מסמך: policy.pdf | רמת סיווג: L2")).toBe(true);
    }
    expect(plan.childTexts.some((t) => t.includes("| סעיף: נהלי החזר הוצאות]"))).toBe(true);
  });

  it("builds the header exactly as live ingestion does", () => {
    const child = plan.children[0]!;
    const ctx = { filename: "policy.pdf", classificationLevel: 2 as const };
    expect(plan.childTexts[0]).toBe(withContextualHeader(child, ctx));
    expect(plan.childTexts[0]).toBe(
      buildContextualHeader({ ...ctx, section: child.section }) + child.text
    );
  });

  it("redacts PII before chunking", () => {
    const redacted = planParentChildChunks({
      text: "צרו קשר במייל someone@example.org לפרטים נוספים על ההחזר.",
      filename: "f.txt",
      classificationLevel: 1,
    });
    expect(redacted.childTexts.join("\n")).not.toContain("someone@example.org");
  });

  it("emits parents first (no embedding), then children linked by parentIndex", () => {
    const records = recordsFor({ reconciled: true });
    expect(records).toHaveLength(plan.parents.length + plan.children.length);

    for (const row of records.slice(0, plan.parents.length)) {
      expect(row.isParent).toBe(true);
      expect(row.embedding).toBeNull();
      expect(row.metadata.is_parent).toBe(true);
    }
    records.slice(plan.parents.length).forEach((row, i) => {
      expect(row.isParent).toBe(false);
      expect(row.embedding).not.toBeNull();
      expect(row.parentIndex).toBe(plan.children[i]!.parentIndex);
      // parents occupy [0, parents.length), so the index points at a parent row.
      expect(records[row.parentIndex!]!.isParent).toBe(true);
      expect(row.metadata.is_parent).toBeUndefined();
    });
  });

  it("carries the shared metadata contract and the reconcile extras on every row", () => {
    for (const row of recordsFor({ reconciled: true, reconciled_from: "file:policy.pdf" })) {
      expect(row.metadata).toMatchObject({
        document_id: documentId,
        filename: "policy.pdf",
        uploaded_by: "u1",
        required_role: 2,
        reconciled: true,
        reconciled_from: "file:policy.pdf",
      });
    }
  });

  it("refuses a vector set that is not aligned with the children", () => {
    expect(() =>
      buildParentChildRecords({
        ...plan,
        vectors: [],
        documentId,
        filename: "policy.pdf",
        mimeType: "application/pdf",
        uploadedByUserId: "u1",
        classificationLevel: 2,
      })
    ).toThrow(/Embedding count mismatch/);
  });

  it("yields no children for blank text, so the reconciler reports it unresolvable", () => {
    const empty = planParentChildChunks({ text: "  ", filename: "x", classificationLevel: 3 });
    expect(empty.children).toHaveLength(0);
    expect(empty.parents).toHaveLength(0);
  });
});

/**
 * Characterization: which reply a WhatsApp sender gets for each parser failure.
 * The HTTP channel maps the same codes in httpUpload.test.ts. The two channels
 * differ on "mismatch" on purpose: WhatsApp echoes the parser's own message.
 */
describe("processDocumentIngestion — parse error replies", () => {
  const send = sendWhatsAppTextMessage as jest.MockedFunction<typeof sendWhatsAppTextMessage>;
  const extract = extractTextFromUpload as jest.MockedFunction<typeof extractTextFromUpload>;
  const lookup = lookupUserByPhone as jest.MockedFunction<typeof lookupUserByPhone>;
  const download = downloadWhatsAppMedia as jest.MockedFunction<typeof downloadWhatsAppMedia>;

  const event = {
    senderId: "972500000000",
    messageId: "wamid.parse-test",
    mediaId: "media-1",
    mimeType: "application/pdf",
    filename: "file.pdf",
    caption: null,
    sha256: null,
  };
  const ctx = () => ({ attempt: 1, maxAttempts: 3, signal: new AbortController().signal });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    lookup.mockResolvedValue({ userId: "u-1", permissionLevel: 0, roleName: "admin" });
    download.mockResolvedValue({
      bytes: new ArrayBuffer(4),
      mimeType: null,
      sizeBytes: 4,
      sha256: null,
    });
    send.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const cases: Array<[DocumentParseCode, string | "own-message"]> = [
    ["unsupported", UPLOAD_UNSUPPORTED_MESSAGE],
    ["mismatch", "own-message"],
    ["too-large", UPLOAD_TOO_LARGE_MESSAGE],
    ["output-cap", UPLOAD_TOO_LARGE_MESSAGE],
    ["zip-bomb", UPLOAD_TOO_LARGE_MESSAGE],
    ["timeout", EXTRACTION_FAILED_MESSAGE],
    ["oom", EXTRACTION_FAILED_MESSAGE],
    ["crashed", EXTRACTION_FAILED_MESSAGE],
    ["parse", EXTRACTION_FAILED_MESSAGE],
  ];

  it.each(cases)("answers %s with its fixed reply and does not retry", async (code, expected) => {
    const message = `parser said ${code}`;
    extract.mockRejectedValue(new DocumentParseError(code, message));

    await expect(processDocumentIngestion(event, ctx())).resolves.toBe("sent");

    // First send is the queued receipt; the last is the failure reply.
    const reply = send.mock.calls[send.mock.calls.length - 1]![0].body;
    expect(reply).toBe(expected === "own-message" ? message : expected);
  });

  it("rethrows a spawn failure on a non-final attempt so BullMQ retries", async () => {
    const err = new DocumentParseError("spawn", "Parser child failed to start (EAGAIN)");
    extract.mockRejectedValue(err);

    await expect(processDocumentIngestion(event, ctx())).rejects.toBe(err);
    // Only the receipt went out; no failure reply.
    expect(send).toHaveBeenCalledTimes(1);
  });
});
/**
 * WhatsApp and HTTP upload write the corpus through the same steps. These pin
 * what reaches `insertDocumentWithChunks` from each source: identical chunk
 * bodies, vectors, hierarchy and shared metadata, with only the source-specific
 * fields differing. The mock embedding provider keeps this off the network.
 */
describe("corpus writer parity — WhatsApp document vs HTTP upload", () => {
  const send = sendWhatsAppTextMessage as jest.MockedFunction<typeof sendWhatsAppTextMessage>;
  const extract = extractTextFromUpload as jest.MockedFunction<typeof extractTextFromUpload>;
  const lookup = lookupUserByPhone as jest.MockedFunction<typeof lookupUserByPhone>;
  const download = downloadWhatsAppMedia as jest.MockedFunction<typeof downloadWhatsAppMedia>;
  const insert = insertDocumentWithChunks as jest.MockedFunction<typeof insertDocumentWithChunks>;
  const ORIGINAL_PROVIDER = process.env.EMBEDDING_PROVIDER;

  const TEXT = [
    "# נוהל קליטת מתנדבים",
    "כל מתנדב חדש עובר שיחת היכרות עם רכזת ההכשרה לפני תחילת הפעילות.",
    "טלפון הרכזת הוא 050-1234567 ויש לפנות אליה בשעות הבוקר.",
    "## הכשרה",
    ...Array.from({ length: 30 }, (_, i) => `שלב ${i + 1} בהכשרה כולל תרגול מעשי ומשוב אישי מהרכזת.`),
  ].join("\n");

  const event = {
    senderId: "972500000001",
    messageId: "wamid.parity",
    mediaId: "media-parity",
    mimeType: "text/plain",
    filename: "volunteers.txt",
    caption: "#L2 נוהל",
    sha256: "event-sha",
  };
  const ctx = () => ({ attempt: 1, maxAttempts: 3, signal: new AbortController().signal });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    process.env.EMBEDDING_PROVIDER = "mock";
    lookup.mockResolvedValue({
      userId: "u-wa",
      permissionLevel: 1,
      roleName: "manager",
      organizationId: "org-1",
    } as Awaited<ReturnType<typeof lookupUserByPhone>>);
    download.mockResolvedValue({
      bytes: new ArrayBuffer(8),
      mimeType: null,
      sizeBytes: 2048,
      sha256: "media-sha",
    });
    extract.mockResolvedValue(TEXT);
    send.mockResolvedValue(undefined);
    insert.mockImplementation(async (input) => ({
      documentId: input.documentId,
      insertedChunkIds: input.chunks.map((_, i) => `chunk-${i}`),
      alreadyIngested: false,
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (ORIGINAL_PROVIDER === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = ORIGINAL_PROVIDER;
  });

  const SOURCE_KEYS = [
    "document_id",
    "source",
    "organization_id",
    "wa_media_id",
    "wa_message_id",
    "original_size_bytes",
    "uploaded_by",
  ];

  function shared(chunks: DocumentChunkRecord[]) {
    return chunks.map(({ metadata, ...rest }) => ({
      ...rest,
      metadata: Object.fromEntries(
        Object.entries(metadata).filter(([key]) => !SOURCE_KEYS.includes(key))
      ),
    }));
  }

  it("writes the same chunk bodies, vectors, hierarchy and shared metadata from both sources", async () => {
    await expect(processDocumentIngestion(event, ctx())).resolves.toBe("sent");
    const whatsapp = insert.mock.calls[0]![0];

    await ingestDocument({
      filename: event.filename,
      mimeType: event.mimeType,
      text: TEXT,
      classificationLevel: 2,
      uploadedByUserId: "u-http",
      uploadedByPermissionLevel: 1,
      source: "upload_api",
      extraMetadata: { original_size_bytes: 2048 },
    });
    const http = insert.mock.calls[1]![0];

    expect(whatsapp.chunks.length).toBeGreaterThan(2);
    expect(shared(whatsapp.chunks)).toEqual(shared(http.chunks));
    expect(whatsapp.embeddingIdentity).toBe(http.embeddingIdentity);
    expect(whatsapp.classificationLevel).toBe(http.classificationLevel);
    // PII is masked in the stored bodies on both paths.
    expect(whatsapp.chunks.some((c) => c.text.includes("050-1234567"))).toBe(false);
  });

  it("stores the WhatsApp provenance on the document row and every chunk", async () => {
    await processDocumentIngestion(event, ctx());
    const row = insert.mock.calls[0]![0];

    expect(row).toMatchObject({
      source: "whatsapp",
      filename: "volunteers.txt",
      mimeType: "text/plain",
      sizeBytes: 2048,
      sha256: "media-sha",
      externalMediaId: "media-parity",
      externalMessageId: "wamid.parity",
      uploadedByUserId: "u-wa",
      uploadedByPhone: "972500000001",
      classificationLevel: 2,
      writePermissionLevel: 1,
      documentMetadata: { organization_id: "org-1", uploaded_via: "whatsapp", caption: "#L2 נוהל" },
      embeddingIdentity: "mock:mock:768",
    });
    for (const chunk of row.chunks) {
      expect(chunk.metadata).toMatchObject({
        document_id: row.documentId,
        source: "whatsapp",
        organization_id: "org-1",
        wa_media_id: "media-parity",
        wa_message_id: "wamid.parity",
        original_size_bytes: 2048,
        uploaded_by: "u-wa",
      });
    }
    const replies = send.mock.calls.map((call) => call[0].body);
    expect(replies).toEqual(["המסמך התקבל ונכנס לתור עיבוד.", "המסמך עובד בהצלחה וזמין במערכת."]);
  });

  it("falls back to Meta's checksum when the download carries none", async () => {
    download.mockResolvedValue({ bytes: new ArrayBuffer(8), mimeType: null, sizeBytes: 9, sha256: null });
    await processDocumentIngestion(event, ctx());
    expect(insert.mock.calls[0]![0]).toMatchObject({ sha256: "event-sha", sizeBytes: 9 });
  });

  it("confirms success without a second write when the message was already ingested", async () => {
    insert.mockImplementation(async () => ({
      documentId: "existing-doc",
      insertedChunkIds: [],
      alreadyIngested: true,
    }));
    await expect(processDocumentIngestion(event, ctx())).resolves.toBe("sent");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.at(-1)![0].body).toBe("המסמך עובד בהצלחה וזמין במערכת.");
  });

  it("answers an oversized document with the too-large reply before embedding or writing", async () => {
    extract.mockResolvedValue(
      Array.from(
        { length: 8_000 },
        (_, i) => `זהו משפט מספר ${i} במסמך הבדיקה הארוך מאוד של הארגון.`
      ).join(" ")
    );

    await expect(processDocumentIngestion(event, ctx())).resolves.toBe("sent");

    expect(insert).not.toHaveBeenCalled();
    expect(send.mock.calls.at(-1)![0].body).toBe(UPLOAD_TOO_LARGE_MESSAGE);
    const warned = (console.warn as jest.Mock).mock.calls.map((call) => String(call[0]));
    expect(warned.some((line) => line.includes("document_ingestion_rejected") && line.includes("-chunk ceiling."))).toBe(true);
  });
});
