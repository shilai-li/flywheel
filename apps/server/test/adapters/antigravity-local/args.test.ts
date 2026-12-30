import { buildAntigravityArgs, buildAntigravityEnv, formatAntigravityStdin, shouldResumeAntigravity } from "../../../src/adapters/antigravity-local/args";

const WEB_ON = { web_search: true, web_fetch: true };
const WEB_OFF = { web_search: false, web_fetch: false };
const SESSION_ID = "11111111-2222-3333-4444-555555555555";

describe("buildAntigravityArgs", () => {
  it("denies shell and file writes when codeAccess is off", () => {
    const args = buildAntigravityArgs({ config: {}, webTools: WEB_ON, session: null, cwd: "/tmp/work", forceFreshSession: false, skillsDir: null, sharedDir: null, useGeminiApiKey: false });
    expect(args).toContain("--input-format");
    expect(args).toContain("--output-format");
    expect(args).toContain("--disable-slash-commands");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions?: { deny?: string[] }; trustedWorkspaces?: string[] };
    expect(settings.trustedWorkspaces).toEqual(["/tmp/work"]);
    expect(settings.permissions?.deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)"]));
  });

  it("allows shell and file writes when codeAccess is on", () => {
    const args = buildAntigravityArgs({ config: { codeAccess: true, model: "gemini-4-neon-high", effort: "high" }, webTools: WEB_ON, session: null, cwd: "/tmp/work", forceFreshSession: false, skillsDir: "/tmp/skills", sharedDir: "/tmp/shared", useGeminiApiKey: false });
    expect(args).toContain("--model");
    expect(args).toContain("gemini-4-neon-high");
    expect(args).toContain("--effort");
    expect(args).toContain("high");
    expect(args).toContain("--add-dir");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions?: { allow?: string[]; deny?: string[] } };
    expect(settings.permissions?.deny ?? []).not.toContain("command(*)");
    expect(settings.permissions?.allow).toEqual(["read_file(/tmp/skills)", "read_file(/tmp/shared)"]);
  });

  it("denies read_url when web_fetch is off and sets modelProvider when using GEMINI_API_KEY", () => {
    const args = buildAntigravityArgs({ config: { codeAccess: true }, webTools: WEB_OFF, session: null, cwd: "/tmp/work", forceFreshSession: false, skillsDir: null, sharedDir: null, useGeminiApiKey: true });
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!) as { permissions?: { deny?: string[] }; modelProvider?: string };
    expect(settings.permissions?.deny).toContain("read_url(*)");
    expect(settings.modelProvider).toBe("gemini");
  });

  it("passes --conversation only for a valid UUID in the same cwd", () => {
    expect(shouldResumeAntigravity({ id: SESSION_ID, cwd: "/tmp/work" }, "/tmp/work", false)).toBe(true);
    expect(shouldResumeAntigravity({ id: SESSION_ID, cwd: "/tmp/other" }, "/tmp/work", false)).toBe(false);
    expect(shouldResumeAntigravity({ id: "not-a-uuid", cwd: "/tmp/work" }, "/tmp/work", false)).toBe(false);
    expect(shouldResumeAntigravity({ id: SESSION_ID, cwd: "/tmp/work" }, "/tmp/work", true)).toBe(false);
  });

  it("drops denied extraArgs while preserving allowed ones", () => {
    const args = buildAntigravityArgs({ config: { extraArgs: ["--conversation", "bad", "--dangerously-skip-permissions", "--agent", "custom"] }, webTools: WEB_ON, session: null, cwd: "/tmp/work", forceFreshSession: false, skillsDir: null, sharedDir: null, useGeminiApiKey: false });
    expect(args).not.toContain("--conversation");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).toContain("--agent");
    expect(args).toContain("custom");
  });

  it("formats stdin as a stream-json user event", () => {
    const line = formatAntigravityStdin("hello world");
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({ event: "user", message: { content: "hello world" } });
  });

  it("strips parent GEMINI_API_KEY unless opted in or configured as instance key", () => {
    const env1 = buildAntigravityEnv({ PATH: "/usr/bin", GEMINI_API_KEY: "parent-key" }, {}, {});
    expect(env1.GEMINI_API_KEY).toBeUndefined();
    const env2 = buildAntigravityEnv({ PATH: "/usr/bin", GEMINI_API_KEY: "parent-key" }, {}, { useApiKeyFromEnvironment: true });
    expect(env2.GEMINI_API_KEY).toBe("parent-key");
    const env3 = buildAntigravityEnv({ PATH: "/usr/bin", FLYWHEEL_ANTIGRAVITY_API_KEY: "instance-key" }, {}, {});
    expect(env3.GEMINI_API_KEY).toBe("instance-key");
  });
});
