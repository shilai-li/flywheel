import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAntigravityLocalAdapter, parseAntigravityAuthMethod } from "../../../src/adapters/antigravity-local";
import { makeContext } from "../../../src/adapters/test-support";

const FAKE_AGY = fileURLToPath(new URL("./__fixtures__/fake-agy.mjs", import.meta.url));

describe("createAntigravityLocalAdapter", () => {
  it("extracts only the auth method from agy login --status", () => {
    expect(parseAntigravityAuthMethod("Signed in as alice@example.com (Google OAuth).")).toBe("Google OAuth");
    expect(parseAntigravityAuthMethod("Not signed in.")).toBeNull();
  });

  it("executes a run, writes workspace MCP config, and cleans it up afterward", async () => {
    const record = join(mkdtempSync(join(tmpdir(), "agy-record-")), "record.json");
    const adapter = createAntigravityLocalAdapter();
    const ctx = makeContext({
      config: { command: FAKE_AGY, model: "gemini-helium-high" },
      env: { FAKE_AGY_RECORD: record },
    });

    const result = await adapter.execute(ctx);
    expect(result.failureCode).toBeNull();
    expect(result.sessionId).toBe("11111111-2222-3333-4444-555555555555");
    expect(result.summary).toBe("Done now.\n");
    expect(ctx.sessions).toEqual([{ sessionId: "11111111-2222-3333-4444-555555555555", model: "gemini-helium-high" }]);

    const seen = JSON.parse(readFileSync(record, "utf8")) as { mcpConfig: string; stdin: string };
    const mcp = JSON.parse(seen.mcpConfig) as { mcpServers: Record<string, { command: string }> };
    expect(mcp.mcpServers.flywheel).toBeDefined();
    expect(JSON.parse(seen.stdin)).toEqual({ event: "user", message: { content: ctx.prompt } });
    // Temporary .agents/mcp_config.json is removed after the run.
    expect(existsSync(join(ctx.defaultCwd, ".agents", "mcp_config.json"))).toBe(false);
  });

  it("restores an existing workspace .agents/mcp_config.json after the run", async () => {
    const adapter = createAntigravityLocalAdapter();
    const ctx = makeContext({ config: { command: FAKE_AGY } });
    const agentsDir = join(ctx.defaultCwd, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    const prior = JSON.stringify({ mcpServers: { userServer: { command: "echo" } } });
    writeFileSync(join(agentsDir, "mcp_config.json"), prior, "utf8");

    const result = await adapter.execute(ctx);
    expect(result.failureCode).toBeNull();
    expect(readFileSync(join(agentsDir, "mcp_config.json"), "utf8")).toBe(prior);
  });

  it("falls back to a fresh session when a resumed conversation is stale", async () => {
    const adapter = createAntigravityLocalAdapter();
    const ctx = makeContext({
      config: { command: FAKE_AGY },
      session: { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", cwd: null },
      env: { FAKE_AGY_STALE_RESUME: "1" },
    });

    const result = await adapter.execute(ctx);
    expect(result.failureCode).toBeNull();
    expect(result.result.resumeAttempted).toBe(true);
    expect(result.result.resumeFallback).toBe(true);
  });

  it("tests environment with hello probe", async () => {
    const adapter = createAntigravityLocalAdapter();
    const report = await adapter.testEnvironment({ config: { command: FAKE_AGY }, timeoutMs: 5_000 });
    expect(report.status).toBe("pass");
    expect(report.checks.some((c) => c.code === "antigravity_hello_probe_passed")).toBe(true);
  });
});
