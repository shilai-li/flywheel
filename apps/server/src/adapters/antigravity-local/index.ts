import type { EnvironmentCheck, RunBilling } from "@hindsightai/shared";
import { withChangedCharter } from "../charter";
import type { AdapterExecutionContext, AdapterModule } from "../contract";
import { failed, probeTimedOut, summarizeChecks } from "../contract";
import { writeAntigravityMcpConfig } from "../mcp-config";
import { execHarness, spawnWithStreams, type SpawnResult } from "../spawn";
import {
  buildAntigravityArgs,
  buildAntigravityEnv,
  formatAntigravityStdin,
  resolveAntigravityBinary,
  shouldResumeAntigravity,
  type AntigravityBinaryOptions,
  type AntigravityConfig,
} from "./args";
import { ANTIGRAVITY_DEFAULT_MODEL, ANTIGRAVITY_MODELS, antigravityModels } from "./models";
import { createAntigravityStreamParser, type AntigravityParseResult } from "./parse";

const run = execHarness;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

export interface AntigravityLocalOptions extends AntigravityBinaryOptions {
  /** detect()'s login probe deadline (default 15 s); tests shorten it. */
  probeTimeoutMs?: number | undefined;
}

/**
 * Extracts only the auth method from `agy login --status` (for example "Google OAuth" from
 * "Signed in as user@example.com (Google OAuth).") so personal email addresses never enter detection records.
 */
const isSignedInText = (text: string): boolean => /\bsigned in\b/i.test(text) && !/\bnot signed in\b/i.test(text);

export function parseAntigravityAuthMethod(output: string): string | null {
  if (!isSignedInText(output)) return null;
  const parens = /\(([^)]+)\)/.exec(output)?.[1]?.trim();
  if (parens) return parens;
  return "Google";
}

async function antigravityLoginStatus(
  path: string,
  timeoutMs: number,
  env: Record<string, string>,
): Promise<{ state: "ready" | "needs_login" | "unknown"; account: string | null; detail: string | null }> {
  try {
    const res = await run(path, ["login", "--status"], { timeout: timeoutMs, env });
    const text = [String(res.stdout), String(res.stderr)].filter((part) => part.trim()).join("\n");
    if (/\bnot (?:logged|signed) in\b/i.test(text)) return { state: "needs_login", account: null, detail: text.trim() };
    if (!isSignedInText(text)) return { state: "unknown", account: null, detail: null };
    return { state: "ready", account: parseAntigravityAuthMethod(text), detail: null };
  } catch (err) {
    const e = err as { killed?: boolean; signal?: string | null; stdout?: string; stderr?: string };
    if (e.killed || e.signal) return { state: "unknown", account: null, detail: null };
    const text = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim();
    return /\bnot (?:logged|signed) in\b|run .?agy login|authentication required/i.test(text) ? { state: "needs_login", account: null, detail: text } : { state: "unknown", account: null, detail: null };
  }
}

async function helloProbe(path: string, config: AntigravityConfig, timeoutMs: number, extraEnv: Record<string, string>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let out = "";
  const env = buildAntigravityEnv(process.env, extraEnv, config);
  const useGeminiApiKey = Boolean(env.GEMINI_API_KEY);
  const settings: Record<string, unknown> = {
    toolPermission: "always-proceed",
    artifactReviewPolicy: "always-proceed",
    disableSlashCommands: true,
    permissions: { deny: ["command(*)", "write_file(*)", "read_url(*)"] },
    ...(useGeminiApiKey ? { modelProvider: "gemini" } : {}),
  };
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--settings", JSON.stringify(settings)];
  if (config.model) args.push("--model", config.model);
  const r = await spawnWithStreams({
    command: path,
    args,
    stdin: formatAntigravityStdin("Respond with hello."),
    cwd: process.cwd(),
    env,
    signal: controller.signal,
    onStdout: async (c) => { out += c; },
    onStderr: async (c) => { out += c; },
    onSpawn: async () => {},
  });
  clearTimeout(timer);
  const parser = createAntigravityStreamParser(() => {}, config.model ?? null, useGeminiApiKey ? "api" : "subscription");
  parser.feed(out);
  parser.flush();
  const s = parser.result();
  if (!s.terminal && r.exitCode !== 0 && !r.aborted) s.failureCode = s.failureCode ?? "adapter_failed";
  return { ...s, timedOut: r.aborted, exitCode: r.exitCode };
}

const modelOf = (config: AntigravityConfig): string | null => (typeof config.model === "string" && config.model.length > 0 ? config.model : null);

export function createAntigravityLocalAdapter(options: AntigravityLocalOptions = {}): AdapterModule {
  const binary = (config: AntigravityConfig) => resolveAntigravityBinary(config, options);
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  function promptFor(ctx: AdapterExecutionContext, resumed: boolean): string {
    if (!resumed) return ctx.systemPrompt ? `${ctx.systemPrompt}\n\n${ctx.prompt}` : ctx.prompt;
    const resumePrompt = ctx.resumePrompt ?? ctx.prompt;
    return ctx.session?.systemPromptChanged ? withChangedCharter(ctx.systemPrompt, resumePrompt) : resumePrompt;
  }

  async function runOnce(
    ctx: AdapterExecutionContext,
    config: AntigravityConfig,
    path: string,
    cwd: string,
    forceFreshSession: boolean,
    env: Record<string, string>,
    billing: RunBilling,
  ): Promise<{ r: SpawnResult; s: AntigravityParseResult }> {
    const parser = createAntigravityStreamParser((kind, data) => void ctx.onEvent(kind, data), modelOf(config), billing);
    let sessionAnnounced = false;
    const resumed = shouldResumeAntigravity(ctx.session, cwd, forceFreshSession);
    const r = await spawnWithStreams({
      command: path,
      args: buildAntigravityArgs({
        lookback: ctx.env.FLYWHEEL_LOOKBACK_RUN === "1",
        config,
        webTools: ctx.webTools,
        session: ctx.session,
        cwd,
        forceFreshSession,
        skillsDir: ctx.skillsDir,
        sharedDir: ctx.sharedDir,
        useGeminiApiKey: billing === "api",
      }),
      stdin: formatAntigravityStdin(promptFor(ctx, resumed)),
      cwd,
      env,
      signal: ctx.signal,
      graceMs: 5_000,
      onStdout: async (chunk) => {
        await ctx.onLog("stdout", chunk);
        parser.feed(chunk);
        const s = parser.result();
        if (s.sessionId && !sessionAnnounced) {
          sessionAnnounced = true;
          await ctx.onSession(s.sessionId, s.model);
        }
      },
      onStderr: (chunk) => ctx.onLog("stderr", chunk),
      onSpawn: (pid) => ctx.onProcessStarted(pid),
    });
    parser.flush();
    const s = parser.result();
    if (s.sessionId && !sessionAnnounced) await ctx.onSession(s.sessionId, s.model);
    return { r, s };
  }

  return {
    kind: "antigravity_local",
    label: "Antigravity",
    description: "Runs the agy CLI on this machine with your existing login.",
    drivers: ["local"],
    coding: true,
    skillFiles: true,
    binary: "agy",
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    apiKeyEnv: "GEMINI_API_KEY",
    async detect(config = {}) {
      const path = binary(config as AntigravityConfig);
      if (!path) return { status: "missing", path: null, version: null, account: null, detail: null };
      let version: string | null = null;
      try {
        version = (await run(path, ["--version"], { timeout: 10_000 })).stdout.trim();
      } catch {
        version = null;
      }
      const env = buildAntigravityEnv(process.env, {}, config as AntigravityConfig);
      if (env.GEMINI_API_KEY) return { status: "ready", path, version, account: "API key", detail: null };
      const login = await antigravityLoginStatus(path, probeTimeoutMs, env);
      if (login.state === "unknown") return { status: "unknown", path, version, account: null, ...probeTimedOut(probeTimeoutMs) };
      if (login.state === "needs_login") return { status: "needs_login", path, version, account: null, detail: login.detail };
      return { status: "ready", path, version, account: login.account, detail: null };
    },
    isConfigured(config) {
      return binary(config as AntigravityConfig) !== null;
    },
    defaultModel: ANTIGRAVITY_DEFAULT_MODEL,
    async listModels(config) {
      return antigravityModels(binary(config as AntigravityConfig));
    },
    getConfigSchema(models = ANTIGRAVITY_MODELS) {
      return [
        { key: "model", label: "Model", type: "select", options: models.map((m) => ({ label: m.id, value: m.id })), hint: "A model slug from `agy models`; empty uses the CLI's default." },
        { key: "mode", label: "Mode", type: "select", options: [{ label: "Default", value: "" }, { label: "Accept edits", value: "accept-edits" }, { label: "Auto", value: "auto" }, { label: "Plan only", value: "plan" }] },
        { key: "codeAccess", label: "Can change code", type: "toggle", default: false, hint: "Run commands and edit files. Off by default: a shell can reach anything this machine can." },
        { key: "effort", label: "Effort", type: "select", options: ["low", "medium", "high", "xhigh", "max"].map((e) => ({ label: e, value: e })) },
        { key: "sandbox", label: "Run commands in sandbox", type: "toggle", default: false, hint: "Restricts terminal commands with OS containment when available." },
        { key: "bypassPermissions", label: "Bypass all permission checks", type: "toggle", default: false, hint: "Passes --dangerously-skip-permissions to agy." },
        { key: "cwd", label: "Working directory", type: "text", hint: "Where the agent runs; its files live here." },
        { key: "useApiKeyFromEnvironment", label: "Use the server's Gemini API key", type: "toggle", default: Boolean(process.env.FLYWHEEL_ANTIGRAVITY_API_KEY), hint: "Uses the Gemini key saved during setup, or GEMINI_API_KEY from the server environment." },
      ];
    },
    async detectModel(config) {
      return modelOf(config as AntigravityConfig);
    },
    async execute(ctx) {
      const config = ctx.config as AntigravityConfig;
      const path = binary(config);
      if (!path) return failed("configuration", "The agy CLI is not installed (not in the harness config, not at ~/.local/bin/agy, not on PATH)");
      const cwd = typeof config.cwd === "string" && config.cwd ? config.cwd : ctx.defaultCwd;
      const env = buildAntigravityEnv(process.env, ctx.env, config);
      const billing: RunBilling = env.GEMINI_API_KEY ? "api" : "subscription";
      const mcpConfig = await writeAntigravityMcpConfig(cwd, ctx.mcp, ctx.roleMcp ?? {});
      try {
        const resumed = shouldResumeAntigravity(ctx.session, cwd, ctx.forceFreshSession);
        let attempt = await runOnce(ctx, config, path, cwd, ctx.forceFreshSession, env, billing);
        let resumeFallback = false;
        if (resumed && !ctx.signal.aborted && !attempt.r.spawnError && attempt.r.exitCode !== 0 && attempt.s.records === 0) {
          resumeFallback = true;
          await ctx.onEvent("adapter", { phase: "resume_fallback", sessionId: ctx.session!.id, exitCode: attempt.r.exitCode });
          attempt = await runOnce(ctx, config, path, cwd, true, env, billing);
        }
        const { r, s } = attempt;
        if (r.spawnError) return failed("adapter_failed", r.spawnError);
        if (ctx.signal.aborted) return failed("cancelled", "Cancelled", { signal: r.signal, sessionId: s.sessionId, usage: s.usage, costCents: null });
        const base = {
          exitCode: r.exitCode,
          signal: r.signal,
          usage: s.usage,
          costCents: null,
          summary: s.summary,
          sessionId: s.sessionId,
          result: { terminal: s.terminal, numTurns: s.numTurns, model: s.model, resumeAttempted: resumed, resumeFallback, contextTokens: s.contextTokens },
        };
        const abnormalExit = (r.exitCode !== null && r.exitCode !== 0) || (r.exitCode === null && !s.terminal);
        if (s.isError || abnormalExit) {
          const code = s.failureCode ?? "adapter_failed";
          const message = s.failureMessage ?? (s.terminal ? `agy exited with code ${r.exitCode ?? r.signal} after reporting its result` : `agy exited with code ${r.exitCode ?? r.signal}`);
          return { ...base, failureCode: code, failureMessage: message, retryNotBefore: s.retryNotBefore };
        }
        return { ...base, failureCode: null, failureMessage: null, retryNotBefore: null };
      } finally {
        await mcpConfig.cleanup();
      }
    },
    async testEnvironment({ config, timeoutMs, env = {} }) {
      const path = binary(config as AntigravityConfig);
      if (!path) return summarizeChecks("antigravity_local", [{ code: "antigravity_command_unresolvable", level: "error", message: "The agy CLI is not installed or not on PATH.", hint: "Install Antigravity CLI, then sign in with `agy login`." }]);
      const checks: EnvironmentCheck[] = [{ code: "antigravity_command_resolvable", level: "info", message: `Found ${path}` }];
      const s = await helloProbe(path, config as AntigravityConfig, timeoutMs, env);
      if (s.timedOut) checks.push({ code: "antigravity_hello_probe_timed_out", level: "error", message: `No answer within ${Math.round(timeoutMs / 1000)}s.` });
      else if (s.failureCode === "auth_required") checks.push({ code: "antigravity_login_required", level: "error", message: "Antigravity is not signed in.", hint: "Run `agy login` in a terminal, then test again." });
      else if (s.failureCode === "provider_quota") checks.push({ code: "antigravity_usage_limited", level: "warn", message: s.failureMessage ?? "Usage limit reached." });
      else if (s.isError || s.failureCode || !s.terminal) checks.push({ code: "antigravity_hello_probe_failed", level: "error", message: s.failureMessage ?? "The probe failed." });
      else checks.push({ code: "antigravity_hello_probe_passed", level: "info", message: `Signed in; model ${s.model ?? "default"}.` });
      return summarizeChecks("antigravity_local", checks);
    },
  };
}
