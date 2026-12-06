import type { LlmThinkingEffort, LlmThinkingMode } from "../types.ts";

export const THINKING_MODES: readonly LlmThinkingMode[] = ["default", "enabled", "disabled"];
export const THINKING_EFFORTS: readonly LlmThinkingEffort[] = ["default", "minimal", "low", "medium", "high", "max"];

export function normalizeThinkingMode(value: unknown): LlmThinkingMode {
  return value === "enabled" || value === "disabled" ? value : "default";
}

export function normalizeThinkingEffort(value: unknown): LlmThinkingEffort {
  return value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "max"
    ? value
    : "default";
}

export interface ModelThinkingCapability {
  /** 模型是否支持思考（推理）过程控制；纯非推理模型两者都不支持。 */
  supportsThinking: boolean;
  /** 模型是否支持选择思考强度档位；仅支持开关或固定推理深度的模型为 false。 */
  supportsEffort: boolean;
}

const NON_THINKING_PATTERNS: readonly RegExp[] = [
  /(?:^|[-_])(?:non[-_]reasoning|no[-_]thinking|embedding|reranker|whisper)(?:$|[-_.])/,
  /^deepseek-ocr(?:$|[-_])/,
  /^(?:openai[-_])?(?:gpt-3\.5|gpt-4(?:$|[-_o.])|chatgpt-4o)/,
  /^(?:anthropic[-_])?claude-(?:2|instant|3(?:[-.](?:0|5))?-(?:opus|sonnet|haiku)|3[-.]5(?:$|[-_]))/,
  /^deepseek-(?:coder|v2|v3(?:$|-(?!1|2)))/,
  /^qwen(?:1\.5|2(?:\.5)?(?:$|[-_])|-(?:turbo|vl|coder)(?:$|[-_])|3.*-(?:coder|instruct)(?:$|[-_]))/,
  /^(?:zai[-_])?glm-(?:3(?:$|[-_.])|4(?:v(?:$|[-_])|$|-(?![567](?:$|[-_v]))))/,
  /^(?:moonshot-v1|kimi-k2(?:$|-(?!thinking|[567](?:$|[-_]))))/,
  /^(?:gemini-(?:1(?:\.[05])?(?:$|[-_])|2\.0(?!.*thinking))|gemma-[23](?:$|[-_]))/,
  /^abab/,
];

const NO_EFFORT_PATTERNS: readonly RegExp[] = [
  /^o1-(?:mini|preview)(?:$|[-_])/,
  /^deepseek-(?:r1|reasoner|chat|v3[._-][12])(?:$|[-_])/,
  /^minimax-m(?:1|2(?:[._-]\d+)?|3(?![._-]1))(?:$|[-_])/,
  /^(?:zai[-_])?glm-(?:4[._-][567]v?|5(?:v|[._-]1|$|-(?![234](?:$|[-_]))))(?:$|[-_])/,
  /^kimi-k2(?:[-_]thinking|[._-][56])(?:$|[-_])/,
  /^(?:qwq|qvq)(?:$|[-_])|^qwen[-_]?3(?:$|[-_](?![89](?:$|[-_]))|(?:\.|p|_)[0-7](?:$|[-_]))/,
  /^gemini-2\.0.*thinking/,
];

/**
 * 判断某个模型名是否支持思考开关与思考强度档位。
 *
 * 模型名可能是聚合平台带命名空间的写法（如 `openai/gpt-4.1-mini`、`deepseek-ai/DeepSeek-V3.2:free`），
 * 先剥到基础模型名再匹配；未填模型名或未命中的新模型/自定义模型默认放开，避免误锁。
 */
export function modelThinkingCapability(model: string): ModelThinkingCapability {
  const raw = model.trim().toLowerCase();
  if (!raw) return { supportsThinking: true, supportsEffort: true };
  const base = raw.split("/").pop()!.split(":")[0]!;
  if (NON_THINKING_PATTERNS.some((re) => re.test(base))) {
    return { supportsThinking: false, supportsEffort: false };
  }
  if (!/reasoning|thinking|nemotron|r1/.test(raw) && /^(?:(?:meta-)?llama-[23](?:$|[-_.])|mistral-(?:nemo|small)(?:$|[-_.])|codestral(?:$|[-_.]))/.test(base)) {
    return { supportsThinking: false, supportsEffort: false };
  }
  if (NO_EFFORT_PATTERNS.some((re) => re.test(base))) {
    return { supportsThinking: true, supportsEffort: false };
  }
  return { supportsThinking: true, supportsEffort: true };
}

export interface ThinkingControlState {
  thinkingDisabled: boolean;
  thinkingTitle: string;
  effortDisabled: boolean;
  effortTitle: string;
}

export const UNSUPPORTED_THINKING_TITLE = "This model does not support thinking mode.";
export const UNSUPPORTED_EFFORT_TITLE = "This model does not support configuring thinking effort.";
export const DISABLED_THINKING_EFFORT_TITLE = "Thinking effort cannot be set while thinking is disabled.";

export function thinkingControlState(model: string, thinking: LlmThinkingMode): ThinkingControlState {
  const cap = modelThinkingCapability(model);
  if (!cap.supportsThinking) {
    return {
      thinkingDisabled: true,
      thinkingTitle: UNSUPPORTED_THINKING_TITLE,
      effortDisabled: true,
      effortTitle: UNSUPPORTED_EFFORT_TITLE,
    };
  }
  if (!cap.supportsEffort) {
    return {
      thinkingDisabled: false,
      thinkingTitle: "",
      effortDisabled: true,
      effortTitle: UNSUPPORTED_EFFORT_TITLE,
    };
  }
  if (thinking === "disabled") {
    return {
      thinkingDisabled: false,
      thinkingTitle: "",
      effortDisabled: true,
      effortTitle: DISABLED_THINKING_EFFORT_TITLE,
    };
  }
  return {
    thinkingDisabled: false,
    thinkingTitle: "",
    effortDisabled: false,
    effortTitle: "",
  };
}
