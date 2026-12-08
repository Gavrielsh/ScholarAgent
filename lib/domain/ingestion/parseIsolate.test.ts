import fs from "node:fs";
import { crc32 } from "node:zlib";
import path from "node:path";

import mammoth from "mammoth";

import {
  assertDocxZipBudget,
  DocumentParseError,
  DOCX_MAX_ENTRIES,
  extractTextFromUpload,
  PARSE_MAX_INPUT_BYTES,
  PARSE_MAX_OUTPUT_CHARS,
  parserChildEnv,
  resolveParseChildScript,
  spawnParseChild,
} from "@/lib/domain/ingestion/parseIsolate";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PROBE = path.join(process.cwd(), "test", "fixtures", "parseProbe.mjs");

function minimalPdf(marker: string): Buffer {
  const stream = `BT /F1 24 Tf 20 100 Td (${marker}) Tj ET\n`;
  const objects = [
    "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
    "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n",
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n",
    `4 0 obj<</Length ${stream.length}>>stream\n${stream}endstream\nendobj\n`,
    "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(body.length);
    body += object;
  }
  const xrefAt = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n`;
  xref += "0000000000 65535 f \n";
  for (let index = 1; index < offsets.length; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body + xref);
}

function zipStore(files: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const checksum = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(20, 6);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localRecord = Buffer.concat([local, name, file.data]);
    locals.push(localRecord);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += localRecord.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

function minimalDocx(marker: string): Buffer {
  const document = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body><w:p><w:r><w:t>${marker}</w:t></w:r></w:p></w:body></w:document>`
  );
  const types = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`
  );
  const rels = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`
  );
  return zipStore([
    { name: "[Content_Types].xml", data: types },
    { name: "_rels/.rels", data: rels },
    { name: "word/document.xml", data: document },
  ]);
}

function zipWithDeclaredSizes(uncompressed: number, compressed: number): Uint8Array {
  const name = Buffer.from("word/document.xml");
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(compressed, 20);
  central.writeUInt32LE(uncompressed, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(0, 16);
  const bytes = Buffer.concat([central, eocd]);
  bytes[0] = 0x50;
  bytes[1] = 0x4b;
  return bytes;
}

describe("parse input budget", () => {
  it("decodes text in the parent", async () => {
    await expect(extractTextFromUpload(Buffer.from("fixture-text"), "text/plain")).resolves.toBe(
      "fixture-text"
    );
    await expect(
      extractTextFromUpload(Buffer.from("fixture-md"), "text/markdown; charset=utf-8")
    ).resolves.toBe("fixture-md");
    await expect(extractTextFromUpload(Buffer.from("fixture-csv"), "text/csv")).resolves.toBe(
      "fixture-csv"
    );
  });

  it("rejects an input above the cap before parsing", async () => {
    const previous = process.env.PARSE_MAX_INPUT_BYTES;
    process.env.PARSE_MAX_INPUT_BYTES = "8";
    try {
      await expect(extractTextFromUpload(Buffer.from("123456789"), "text/plain")).rejects.toMatchObject({
        name: "DocumentParseError",
        code: "too-large",
        retryable: false,
      });
    } finally {
      if (previous === undefined) delete process.env.PARSE_MAX_INPUT_BYTES;
      else process.env.PARSE_MAX_INPUT_BYTES = previous;
    }
  });

  it("rejects a PDF that does not start with the PDF header", async () => {
    await expect(extractTextFromUpload(Buffer.from("not-a-pdf"), "application/pdf")).rejects.toMatchObject({
      code: "mismatch",
      retryable: false,
    });
  });

  it("rejects a DOCX whose central directory declares an unsafe ratio", async () => {
    const bytes = zipWithDeclaredSizes(10_000, 10);
    expect(() => assertDocxZipBudget(bytes)).toThrow(DocumentParseError);
    await expect(extractTextFromUpload(bytes, DOCX_MIME)).rejects.toMatchObject({
      code: "zip-bomb",
      retryable: false,
    });
  });

  it("rejects a DOCX that declares too many entries", () => {
    const name = Buffer.from("a");
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(1, 20);
    central.writeUInt32LE(1, 24);
    central.writeUInt16LE(name.length, 28);
    name.copy(central, 46);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(DOCX_MAX_ENTRIES + 1, 10);
    eocd.writeUInt32LE(central.length, 12);
    expect(() => assertDocxZipBudget(Buffer.concat([central, eocd]))).toThrow(
      expect.objectContaining({ code: "zip-bomb" })
    );
  });
});

describe("isolated PDF and DOCX parsing", () => {
  it("returns the PDF marker from the child parser", async () => {
    // pdfjs cannot be imported under Jest's vm. The child is a plain Node
    // process, which is also how production parses.
    const text = await extractTextFromUpload(minimalPdf("fixture-pdf"), "application/pdf");
    expect(text).toContain("fixture-pdf");
  });

  it("returns the same DOCX text as the in-process parser", async () => {
    const bytes = minimalDocx("fixture-docx");
    const expected = (await mammoth.extractRawText({ buffer: bytes })).value ?? "";
    expect(expected).toContain("fixture-docx");
    await expect(extractTextFromUpload(bytes, DOCX_MIME)).resolves.toBe(expected);
  });

  it("treats an output past the cap as a user error", async () => {
    const previous = process.env.PARSE_MAX_OUTPUT_CHARS;
    process.env.PARSE_MAX_OUTPUT_CHARS = "4";
    try {
      await expect(extractTextFromUpload(minimalPdf("fixture-pdf"), "application/pdf")).rejects.toMatchObject({
        code: "output-cap",
        retryable: false,
      });
    } finally {
      if (previous === undefined) delete process.env.PARSE_MAX_OUTPUT_CHARS;
      else process.env.PARSE_MAX_OUTPUT_CHARS = previous;
    }
  });

  it("kills a hanging parse and keeps the parent event loop running", async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 30);
    try {
      await expect(
        spawnParseChild({
          bytes: Buffer.from("x"),
          mimeType: "application/pdf",
          scriptPath: PROBE,
          scriptArgs: ["hang"],
          timeoutMs: 400,
          killGraceMs: 200,
        })
      ).rejects.toMatchObject({ code: "timeout", retryable: false });
      expect(ticks).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(timer);
    }
  });

  it("lets a memory blow-up kill only the child", async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 20);
    try {
      await expect(
        spawnParseChild({
          bytes: Buffer.from("x"),
          mimeType: "application/pdf",
          scriptPath: PROBE,
          scriptArgs: ["oom"],
          timeoutMs: 15_000,
          maxOldSpaceMb: 32,
        })
      ).rejects.toMatchObject({ code: "oom", retryable: false });
      expect(ticks).toBeGreaterThanOrEqual(1);
    } finally {
      clearInterval(timer);
    }
  });

  it("starts the child with no application secrets", async () => {
    const names = [
      "DATABASE_URL",
      "REDIS_URL",
      "REDIS_PASSWORD",
      "WHATSAPP_ACCESS_TOKEN",
      "GEMINI_API_KEY",
      "ANTHROPIC_API_KEY",
      "NODE_OPTIONS",
    ] as const;
    const previous = new Map(names.map((name) => [name, process.env[name]]));
    process.env.DATABASE_URL = "synthetic-database-url";
    process.env.REDIS_URL = "redis://synthetic";
    process.env.REDIS_PASSWORD = "synthetic-redis";
    process.env.WHATSAPP_ACCESS_TOKEN = "synthetic-token";
    process.env.GEMINI_API_KEY = "synthetic-gemini";
    process.env.ANTHROPIC_API_KEY = "synthetic-anthropic";
    process.env.NODE_OPTIONS = "--require ./synthetic";
    try {
      const listed = await spawnParseChild({
        bytes: Buffer.from("x"),
        mimeType: "application/pdf",
        scriptPath: path.join(process.cwd(), "lib", "domain", "ingestion", "parseChild.mjs"),
        scriptArgs: ["--probe-env"],
        timeoutMs: 5_000,
      });
      const keys = listed.split("\n").filter(Boolean);
      for (const name of names) expect(keys).not.toContain(name);
      const allowed = new Set([
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "TEMP",
        "TMP",
        "WINDIR",
        "LANG",
        "LC_ALL",
      ]);
      for (const key of keys) expect(allowed.has(key.toUpperCase())).toBe(true);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = value;
}

describe("resolveParseChildScript", () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousScript = process.env.PARSE_CHILD_SCRIPT;
  const hang = path.join(process.cwd(), "scripts", "ops", "recovery", "hang-parse.mjs");
  const outside = path.join(process.cwd(), "lib", "domain", "ingestion", "parseChild.mjs");

  afterEach(() => {
    setNodeEnv(previousNodeEnv);
    if (previousScript === undefined) delete process.env.PARSE_CHILD_SCRIPT;
    else process.env.PARSE_CHILD_SCRIPT = previousScript;
  });

  it("ignores PARSE_CHILD_SCRIPT in production", () => {
    setNodeEnv("production");
    process.env.PARSE_CHILD_SCRIPT = hang;
    expect(resolveParseChildScript()).toBe(
      path.join(process.cwd(), "lib", "domain", "ingestion", "parseChild.mjs")
    );
  });

  it("rejects a script whose real path is outside scripts/ops/recovery", () => {
    setNodeEnv("test");
    process.env.PARSE_CHILD_SCRIPT = outside;
    expect(() => resolveParseChildScript()).toThrow(DocumentParseError);
  });

  it("accepts a script that stays inside scripts/ops/recovery", () => {
    setNodeEnv("test");
    process.env.PARSE_CHILD_SCRIPT = hang;
    expect(resolveParseChildScript()).toBe(fs.realpathSync(hang));
  });

  it("uses an explicit script path unchanged", () => {
    setNodeEnv("test");
    process.env.PARSE_CHILD_SCRIPT = hang;
    expect(resolveParseChildScript(outside)).toBe(outside);
  });
});

// parseChild.mjs must not import the application, so it keeps its own copies of
// the caps and the env allow-list. These tests read its source to keep the two
// sides from drifting apart.
describe("parseChild.mjs parity with parseIsolate.ts", () => {
  const childSource = fs.readFileSync(
    path.join(process.cwd(), "lib", "domain", "ingestion", "parseChild.mjs"),
    "utf8"
  );

  function childNumericConstant(name: string): number {
    const match = childSource.match(new RegExp(`^const ${name} = ([0-9_*\\s]+);`, "m"));
    if (!match) throw new Error(`${name} not found in parseChild.mjs`);
    return match[1]
      .split("*")
      .map((factor) => Number(factor.replace(/_/g, "").trim()))
      .reduce((product, factor) => product * factor, 1);
  }

  function childKeepEnv(): Set<string> {
    const match = childSource.match(/const KEEP_ENV = new Set\(\[([\s\S]*?)\]\);/);
    if (!match) throw new Error("KEEP_ENV not found in parseChild.mjs");
    return new Set([...match[1].matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]));
  }

  it("uses the same input-byte ceiling", () => {
    expect(childNumericConstant("HARD_MAX_INPUT_BYTES")).toBe(PARSE_MAX_INPUT_BYTES);
  });

  it("uses the same output-character ceiling", () => {
    expect(childNumericConstant("HARD_MAX_OUTPUT_CHARS")).toBe(PARSE_MAX_OUTPUT_CHARS);
  });

  it("keeps every variable the parent passes to the child", () => {
    const keep = childKeepEnv();
    const passed = Object.keys(parserChildEnv());
    expect(passed.length).toBeGreaterThan(0);
    for (const name of passed) expect(keep.has(name.toUpperCase())).toBe(true);
  });
});
