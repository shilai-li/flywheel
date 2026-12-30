import type { HarnessModel } from "@hindsightai/shared";
import { execHarness } from "../spawn";

/**
 * Bundled models for Antigravity CLI. `antigravityModels()` refreshes this list from `agy models` when the CLI
 * answers.
 */
export const ANTIGRAVITY_MODELS: HarnessModel[] = [
  { id: "gemini-4-neon-high", detail: "Gemini Neon (High)" },
  { id: "gemini-4-neon-medium", detail: "Gemini Neon (Medium)" },
  { id: "gemini-4-neon-low", detail: "Gemini Neon (Low)" },
  { id: "gemini-4-neon-xhigh", detail: "Gemini Neon (XHigh)" },
  { id: "gemini-helium-high", detail: "Gemini Helium (High)" },
  { id: "gemini-helium-medium", detail: "Gemini Helium (Medium)" },
  { id: "gemini-helium-low", detail: "Gemini Helium (Low)" },
  { id: "gemini-helium-xhigh", detail: "Gemini Helium (XHigh)" },
  { id: "gemini-4-carbon-high", detail: "Gemini Carbon (High)" },
  { id: "gemini-4-carbon-medium", detail: "Gemini Carbon (Medium)" },
  { id: "gemini-4-carbon-low", detail: "Gemini Carbon (Low)" },
  { id: "gemini-4-hydrogen-high", detail: "Gemini Hydrogen (High)" },
  { id: "gemini-pro-orchestrator-neon", detail: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", detail: "Orchestrator (Carbon)" },
];

/** Available on all Antigravity plans, including free and starter tiers. */
export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-helium-high";

/** Parses `agy models` lines such as `gemini-4-neon-high            Gemini Neon (High)`. */
export function parseAntigravityModelsOutput(stdout: string): HarnessModel[] {
  const seen = new Map<string, string>();
  // Strip terminal spinner frames written with carriage returns before the table.
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.split("\r").at(-1)?.trim() ?? "";
    if (!line || line.startsWith("Fetching ")) continue;
    const match = /^([a-z0-9][a-z0-9._-]{1,79})\s{2,}(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1]!;
    const detail = match[2]!.trim().slice(0, 200);
    if (!seen.has(id)) seen.set(id, detail);
  }
  return Array.from(seen, ([id, detail]) => ({ id, detail }));
}

export async function antigravityModels(binaryPath: string | null, timeoutMs = 8_000): Promise<HarnessModel[]> {
  if (!binaryPath) return ANTIGRAVITY_MODELS;
  try {
    const res = await execHarness(binaryPath, ["models"], { timeout: timeoutMs });
    const parsed = parseAntigravityModelsOutput(res.stdout);
    if (parsed.length > 0) return parsed;
  } catch {
    // Fall back to the bundled list when the CLI is offline or timed out.
  }
  return ANTIGRAVITY_MODELS;
}
