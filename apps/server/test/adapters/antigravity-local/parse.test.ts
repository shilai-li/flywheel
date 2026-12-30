import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseAntigravityModelsOutput } from "../../../src/adapters/antigravity-local/models";
import { classifyAntigravityFailure, createAntigravityStreamParser } from "../../../src/adapters/antigravity-local/parse";

const STREAM = readFileSync(fileURLToPath(new URL("./__fixtures__/stream.jsonl", import.meta.url)), "utf8");

describe("createAntigravityStreamParser", () => {
  it("parses init, tool steps, assistant deltas, and result usage", () => {
    const events: { kind: string; data: Record<string, unknown> }[] = [];
    const parser = createAntigravityStreamParser((kind, data) => events.push({ kind, data }), null, "subscription");
    parser.feed(STREAM);
    parser.flush();
    const result = parser.result();

    expect(result.sessionId).toBe("11111111-2222-3333-4444-555555555555");
    expect(result.model).toBe("gemini-helium-high");
    expect(result.summary).toBe("Done now.\n");
    expect(result.isError).toBe(false);
    expect(result.numTurns).toBe(1);
    expect(result.contextTokens).toBe(1500);
    expect(result.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 20,
      cachedInputTokens: 300,
      cacheWriteTokens: 0,
      model: "gemini-helium-high",
      provider: "google",
      billing: "subscription",
    });
    expect(events.map((e) => e.kind)).toEqual(["system", "tool_use", "tool_result", "assistant", "assistant", "usage"]);
  });

  it("classifies auth, quota, setup, and cancelled failures", () => {
    expect(classifyAntigravityFailure("authentication required: run agy login").code).toBe("auth_required");
    expect(classifyAntigravityFailure("429 quota exceeded").code).toBe("provider_quota");
    expect(classifyAntigravityFailure('invalid model selection (--model "bad"): model bad is not recognized as a known model').code).toBe("setup_invalid");
    expect(classifyAntigravityFailure("stopped", "CANCELED").code).toBe("cancelled");
  });

  it("parses agy models output with spinner carriage returns", () => {
    const out = "\r⠋ Fetching available models...\rgemini-4-neon-high            Gemini Neon (High)\ngemini-helium-high            Gemini Helium (High)\n";
    expect(parseAntigravityModelsOutput(out)).toEqual([
      { id: "gemini-4-neon-high", detail: "Gemini Neon (High)" },
      { id: "gemini-helium-high", detail: "Gemini Helium (High)" },
    ]);
  });
});
