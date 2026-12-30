import type { RunBilling, RunUsage } from "@hindsightai/shared";
import type { AdapterFailureCode } from "../contract";
import { parseResetTime, SETUP_REJECTED } from "../claude-local/parse";

export interface AntigravityParseResult {
  sessionId: string | null;
  model: string | null;
  usage: RunUsage | null;
  summary: string | null;
  isError: boolean;
  numTurns: number | null;
  failureCode: AdapterFailureCode | null;
  failureMessage: string | null;
  retryNotBefore: Date | null;
  terminal: Record<string, unknown> | null;
  /** JSON records parsed so far; zero after a non-zero exit means the CLI never started the stream. */
  records: number;
  contextTokens: number | null;
}

type Emit = (kind: "system" | "assistant" | "tool_use" | "tool_result" | "usage", data: Record<string, unknown>) => void;

export function classifyAntigravityFailure(text: string, status?: string): { code: AdapterFailureCode; retryNotBefore: Date | null } {
  if (status === "CANCELED" || status === "INTERRUPTED") return { code: "cancelled", retryNotBefore: null };
  const t = text.toLowerCase();
  if (/authentication required|not signed in|not logged in|please sign in|agy login|unauthorized|401|403|invalid api key|oauth/.test(t)) {
    return { code: "auth_required", retryNotBefore: null };
  }
  if (/quota|rate limit|rate_limit|resource_exhausted|429|usage limit|limit reached/.test(t)) {
    return { code: "provider_quota", retryNotBefore: parseResetTime(text) };
  }
  if (/overloaded|502|503|504|529|internal server error|temporarily unavailable|econnreset|etimedout|deadline exceeded/.test(t)) {
    return { code: "transient_upstream", retryNotBefore: null };
  }
  if (/invalid model selection|not recognized as a known model/.test(t) || SETUP_REJECTED.test(t)) {
    return { code: "setup_invalid", retryNotBefore: null };
  }
  return { code: "adapter_failed", retryNotBefore: null };
}

interface RawUsage {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function createAntigravityStreamParser(emit: Emit, fallbackModel: string | null = null, billing: RunBilling | null = null) {
  let buffer = "";
  const state: AntigravityParseResult = {
    sessionId: null,
    model: fallbackModel,
    usage: null,
    summary: null,
    isError: false,
    numTurns: null,
    failureCode: null,
    failureMessage: null,
    retryNotBefore: null,
    terminal: null,
    records: 0,
    contextTokens: null,
  };
  const emittedTools = new Set<string>();
  const textByStep = new Map<number, string>();

  function handle(record: Record<string, unknown>): void {
    state.records += 1;
    if (typeof record.conversation_id === "string" && record.conversation_id) {
      state.sessionId = record.conversation_id;
    }
    const event = record.event;

    if (event === "init" && record.init && typeof record.init === "object") {
      const init = record.init as { model?: unknown; tools?: unknown; permission_mode?: unknown };
      if (typeof init.model === "string" && init.model) state.model = init.model;
      emit("system", {
        subtype: "init",
        model: state.model,
        tools: Array.isArray(init.tools) ? init.tools.length : 0,
        permissionMode: typeof init.permission_mode === "string" ? init.permission_mode : null,
      });
      return;
    }

    if (event === "step_update" && record.step_update && typeof record.step_update === "object") {
      const step = record.step_update as {
        conversation_id?: unknown;
        step_index?: unknown;
        state?: unknown;
        step_type?: unknown;
        tool_name?: unknown;
        text_delta?: unknown;
        usage?: RawUsage;
        tool_info?: { name?: unknown; parameters?: unknown; output?: unknown; error?: { type?: unknown; message?: unknown } };
      };
      if (typeof step.conversation_id === "string" && step.conversation_id) state.sessionId = step.conversation_id;
      const stepIndex = typeof step.step_index === "number" ? step.step_index : -1;

      if (step.step_type === "agent_response") {
        if (typeof step.text_delta === "string" && step.text_delta) {
          const nextText = (textByStep.get(stepIndex) ?? "") + step.text_delta;
          textByStep.set(stepIndex, nextText);
          state.summary = nextText;
          emit("assistant", { text: step.text_delta });
        }
        if (step.usage && typeof step.usage === "object") {
          const ctx = num(step.usage.input_tokens) + num(step.usage.cache_read_tokens);
          if (ctx > 0) state.contextTokens = ctx;
        }
        return;
      }

      if (step.step_type === "tool" && step.tool_info && typeof step.tool_info === "object") {
        const toolId = stepIndex >= 0 ? String(stepIndex) : `tool-${state.records}`;
        const toolName = typeof step.tool_name === "string" && step.tool_name
          ? step.tool_name
          : typeof step.tool_info.name === "string"
            ? step.tool_info.name
            : "tool";
        if (!emittedTools.has(toolId)) {
          emittedTools.add(toolId);
          emit("tool_use", { tool: toolName, id: toolId, input: step.tool_info.parameters ?? {} });
        }
        if (step.state === "DONE") {
          const hasError = Boolean(step.tool_info.error);
          const content = hasError
            ? (typeof step.tool_info.error?.message === "string" ? step.tool_info.error.message : JSON.stringify(step.tool_info.error))
            : step.tool_info.output;
          emit("tool_result", { id: toolId, isError: hasError, content });
        }
      }
      return;
    }

    if (event === "result" && record.result && typeof record.result === "object") {
      const res = record.result as {
        conversation_id?: unknown;
        status?: unknown;
        response?: unknown;
        error?: unknown;
        duration_seconds?: unknown;
        num_turns?: unknown;
        usage?: RawUsage;
      };
      state.terminal = res as Record<string, unknown>;
      if (typeof res.conversation_id === "string" && res.conversation_id) state.sessionId = res.conversation_id;
      state.numTurns = typeof res.num_turns === "number" ? res.num_turns : null;
      if (typeof res.response === "string" && res.response) state.summary = res.response;

      const u = res.usage && typeof res.usage === "object" ? res.usage : null;
      const inputTokens = u ? num(u.input_tokens) : 0;
      const outputTokens = u ? num(u.output_tokens) : 0;
      const cachedInputTokens = u ? num(u.cache_read_tokens) : 0;
      if (u && (inputTokens > 0 || outputTokens > 0 || cachedInputTokens > 0)) {
        state.usage = {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          cacheWriteTokens: 0,
          model: state.model,
          provider: "google",
          billing,
        };
        emit("usage", {
          ...state.usage,
          durationMs: typeof res.duration_seconds === "number" ? Math.round(res.duration_seconds * 1000) : null,
          numTurns: state.numTurns,
        });
      }

      const status = typeof res.status === "string" ? res.status : "ERROR";
      if (status !== "SUCCESS") {
        state.isError = true;
        const message = typeof res.error === "string" && res.error ? res.error : `Antigravity ended with status ${status}`;
        const classified = classifyAntigravityFailure(message, status);
        state.failureCode = classified.code;
        state.failureMessage = message;
        state.retryNotBefore = classified.retryNotBefore;
      }
    }
  }

  return {
    feed(chunk: string): void {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        try {
          handle(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Ignore non-JSON or partial lines; raw logs keep them.
        }
      }
    },
    flush(): void {
      const line = buffer.trim();
      buffer = "";
      if (!line.startsWith("{")) return;
      try {
        handle(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore trailing non-JSON output.
      }
    },
    result(): AntigravityParseResult {
      return state;
    },
  };
}
