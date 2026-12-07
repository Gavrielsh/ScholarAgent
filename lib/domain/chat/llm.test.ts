/**
 * Fast-model environment defaults. A blank or whitespace-only variable must
 * fall back to the default model rather than send an empty model name.
 *
 * CLAUDE_FAST_MODEL is read once at module load, so each case loads llm.ts in
 * an isolated module registry after setting the environment.
 */

type LlmModule = typeof import("@/lib/domain/chat/llm");

const ENV_KEYS = ["LLM_PROVIDER", "LLM_FAST_MODEL", "CLAUDE_FAST_MODEL", "GEMINI_FAST_MODEL"] as const;
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function loadLlm(): Promise<LlmModule> {
  let mod: LlmModule | undefined;
  await jest.isolateModulesAsync(async () => {
    mod = await import("@/lib/domain/chat/llm");
  });
  return mod!;
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  delete process.env.LLM_FAST_MODEL;
});

afterEach(() => {
  for (const key of ENV_KEYS) setEnv(key, saved[key]);
});

describe("fast-model environment defaults", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace-only", "   "],
  ])("CLAUDE_FAST_MODEL %s falls back to the default", async (_label, value) => {
    setEnv("CLAUDE_FAST_MODEL", value);
    process.env.LLM_PROVIDER = "claude";
    const llm = await loadLlm();
    expect(llm.CLAUDE_FAST_MODEL).toBe("claude-haiku-4-5");
    expect(llm.resolveFastModel()).toBe("claude-haiku-4-5");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace-only", "   "],
  ])("GEMINI_FAST_MODEL %s falls back to the default", async (_label, value) => {
    setEnv("GEMINI_FAST_MODEL", value);
    process.env.LLM_PROVIDER = "gemini";
    const llm = await loadLlm();
    expect(llm.resolveFastModel()).toBe("gemini-3.5-flash");
  });

  it("returns a set value trimmed for both variables", async () => {
    process.env.CLAUDE_FAST_MODEL = "  claude-custom-fast  ";
    process.env.GEMINI_FAST_MODEL = "  gemini-custom-fast  ";

    process.env.LLM_PROVIDER = "claude";
    const claude = await loadLlm();
    expect(claude.CLAUDE_FAST_MODEL).toBe("claude-custom-fast");
    expect(claude.resolveFastModel()).toBe("claude-custom-fast");

    process.env.LLM_PROVIDER = "gemini";
    const gemini = await loadLlm();
    expect(gemini.resolveFastModel()).toBe("gemini-custom-fast");
  });
});
