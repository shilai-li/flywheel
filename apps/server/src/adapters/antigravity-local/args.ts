import { homedir } from "node:os";
import { join } from "node:path";
import type { WebToolAccess } from "@hindsightai/shared";
import type { AdapterExecutionContext } from "../contract";
import { ANTIGRAVITY_DENIED_ARGS, filterExtraArgs } from "../extra-args";
import { resolveExecutable, resolveOnPath } from "../process";
import { childEnvironment } from "../spawn";

export interface AntigravityConfig {
  command?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  mode?: "accept-edits" | "auto" | "plan";
  /** Whether this agent may run commands and edit files. Off by default. */
  codeAccess?: boolean;
  /** Auto-approve every tool call with --dangerously-skip-permissions. */
  bypassPermissions?: boolean;
  /** Run commands inside the Antigravity terminal sandbox. */
  sandbox?: boolean;
  /** From a catalog role: tools the agent may not call. */
  toolsDenied?: string[];
  cwd?: string;
  useApiKeyFromEnvironment?: boolean;
  extraArgs?: string[];
}

export interface AntigravityBinaryOptions {
  home?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  platform?: NodeJS.Platform | undefined;
}

/**
 * `config.command` when set; else the default installer path `~/.local/bin/agy`; else `agy` on PATH.
 */
export function resolveAntigravityBinary(config: AntigravityConfig, options: AntigravityBinaryOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (config.command) return resolveOnPath(config.command, env, platform);
  const local = resolveExecutable(join(options.home ?? env.HOME ?? homedir(), ".local", "bin", "agy"), env, platform);
  if (local) return local;
  return resolveOnPath("agy", env, platform);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resume only a UUID conversation recorded in this cwd (or before cwds were recorded). */
export function shouldResumeAntigravity(session: AdapterExecutionContext["session"], cwd: string, forceFreshSession: boolean): boolean {
  return !forceFreshSession && session !== null && UUID.test(session.id) && (session.cwd === null || session.cwd === cwd);
}

/**
 * Per-session settings passed via `--settings` (never saved to disk).
 *
 * `trustedWorkspaces` trusts `cwd` so `<cwd>/.agents/mcp_config.json` loads in headless mode.
 * `toolPermission: "always-proceed"` prevents headless runs from soft-denying MCP tool calls, while
 * `permissions.deny` enforces `codeAccess`, `webTools`, and `lookback` because deny rules apply in every mode.
 */
export function buildAntigravitySettings(input: {
  cwd: string;
  config: AntigravityConfig;
  webTools: WebToolAccess;
  lookback?: boolean | undefined;
  skillsDir: string | null;
  sharedDir: string | null;
  useGeminiApiKey: boolean;
}): Record<string, unknown> {
  const deny: string[] = [];
  const allow: string[] = [];

  if (input.lookback) {
    deny.push("command(*)", "write_file(*)", "read_url(*)");
  } else {
    if (!input.config.codeAccess && !input.config.bypassPermissions) {
      deny.push("command(*)", "write_file(*)");
    }
    if (!input.webTools.web_fetch) {
      deny.push("read_url(*)");
    }
  }
  if (input.skillsDir) allow.push(`read_file(${input.skillsDir})`);
  if (input.sharedDir) allow.push(`read_file(${input.sharedDir})`);

  const permissions: Record<string, string[]> = {};
  if (allow.length > 0) permissions.allow = allow;
  if (deny.length > 0) permissions.deny = [...new Set(deny)];

  const settings: Record<string, unknown> = {
    toolPermission: "always-proceed",
    artifactReviewPolicy: "always-proceed",
    disableSlashCommands: true,
    trustedWorkspaces: [input.cwd],
  };
  if (Object.keys(permissions).length > 0) settings.permissions = permissions;
  if (input.useGeminiApiKey) settings.modelProvider = "gemini";
  return settings;
}

export function buildAntigravityArgs(input: {
  lookback?: boolean | undefined;
  config: AntigravityConfig;
  webTools: WebToolAccess;
  session: AdapterExecutionContext["session"];
  cwd: string;
  forceFreshSession: boolean;
  skillsDir: string | null;
  sharedDir: string | null;
  useGeminiApiKey: boolean;
}): string[] {
  const { config } = input;
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
  if (shouldResumeAntigravity(input.session, input.cwd, input.forceFreshSession)) {
    args.push("--conversation", input.session!.id);
  }
  if (config.mode) args.push("--mode", config.mode);
  if (config.model) args.push("--model", config.model);
  if (config.effort) args.push("--effort", config.effort);
  if (config.sandbox) args.push("--sandbox");
  if (config.bypassPermissions) args.push("--dangerously-skip-permissions");
  if (input.skillsDir) args.push("--add-dir", input.skillsDir);
  if (input.sharedDir) args.push("--add-dir", input.sharedDir);
  const settings = buildAntigravitySettings({
    cwd: input.cwd,
    config,
    webTools: input.webTools,
    lookback: input.lookback,
    skillsDir: input.skillsDir,
    sharedDir: input.sharedDir,
    useGeminiApiKey: input.useGeminiApiKey,
  });
  args.push("--settings", JSON.stringify(settings));
  args.push(...filterExtraArgs(config.extraArgs, ANTIGRAVITY_DENIED_ARGS));
  return args;
}

/** Formats one prompt for `agy --input-format stream-json`. */
export function formatAntigravityStdin(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

export function buildAntigravityEnv(parent: NodeJS.ProcessEnv, runEnv: Record<string, string>, config: AntigravityConfig): Record<string, string> {
  const env = childEnvironment({}, parent);
  const instanceKey = parent.FLYWHEEL_ANTIGRAVITY_API_KEY;
  if (instanceKey && config.useApiKeyFromEnvironment !== false) env.GEMINI_API_KEY = instanceKey;
  else if (config.useApiKeyFromEnvironment !== true) delete env.GEMINI_API_KEY;
  return { ...env, ...runEnv };
}
