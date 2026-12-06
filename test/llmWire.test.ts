import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmError, callMessages, callMessagesStream } from "../src/lib/llm.ts";
import { DISABLED_THINKING_EFFORT_TITLE, UNSUPPORTED_EFFORT_TITLE, UNSUPPORTED_THINKING_TITLE, modelThinkingCapability, thinkingControlState } from "../src/lib/llmThinking.ts";
import { endpoint, requestBody, requestHeaders } from "../src/lib/llmWire.ts";
import type { LlmConfig } from "../src/types.ts";
import { DEFAULT_LLM, LEGACY_MINIMAX } from "../src/types.ts";

/*
 * 两套协议在线上的样子。Anthropic 那一路的行为由 llm.test.ts / stream.test.ts 里原有的用例守着，
 * 这里补的是：地址和请求头怎么按协议出、OpenAI 那套的请求体和响应怎么读。
 * 对面是假的——验的是我们发出去的东西和读回来的办法，不是哪家服务真会回什么。
 */
const OPENAI: LlmConfig = {
  ...DEFAULT_LLM, provider: "openai", protocol: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-x",
  apiKey: "sk-test", consentAt: 1, timeoutMs: 1_000,
};
const COMPAT: LlmConfig = { ...OPENAI, provider: "deepseek", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" };
const ANTHROPIC: LlmConfig = { ...OPENAI, provider: "anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-x" };
const MINIMAX: LlmConfig = { ...OPENAI, ...LEGACY_MINIMAX };

interface Sent { url: string; headers: Headers; body: Record<string, unknown> }
function capture(reply: () => Response): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return reply();
    }) as typeof fetch,
  };
}
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function sse(lines: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      if (i >= lines.length) return c.close();
      c.enqueue(enc.encode(lines[i++]!));
    },
  }), { status: 200 });
}
const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
const chunk = (content: string): string => data({ choices: [{ index: 0, delta: { content } }] });

test("地址：OpenAI 协议接 /chat/completions；Anthropic 协议接 /messages，旧配置不带 /v1 的照旧补上", () => {
  assert.equal(endpoint(OPENAI), "https://api.openai.com/v1/chat/completions");
  assert.equal(endpoint(COMPAT), "https://api.deepseek.com/chat/completions");
  assert.equal(endpoint({ protocol: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4/" }), "https://open.bigmodel.cn/api/paas/v4/chat/completions");
  assert.equal(endpoint(ANTHROPIC), "https://api.anthropic.com/v1/messages");
  assert.equal(endpoint(MINIMAX), "https://api.minimaxi.com/anthropic/v1/messages");
  assert.equal(endpoint({ protocol: "anthropic", baseUrl: "https://api.minimax.io/anthropic/v1" }), "https://api.minimax.io/anthropic/v1/messages");
});

test("请求头：OpenAI 协议用 Bearer，Anthropic 协议用 x-api-key；直连浏览器的那个头只发给 Anthropic 自己", () => {
  assert.deepEqual(requestHeaders(OPENAI), { "content-type": "application/json", authorization: "Bearer sk-test" });
  assert.equal(requestHeaders(ANTHROPIC)["x-api-key"], "sk-test");
  assert.equal(requestHeaders(ANTHROPIC)["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal("authorization" in requestHeaders(ANTHROPIC), false);
  assert.equal("anthropic-dangerous-direct-browser-access" in requestHeaders(MINIMAX), false);
  assert.equal("anthropic-dangerous-direct-browser-access" in requestHeaders({ ...ANTHROPIC, baseUrl: "https://notanthropic.com/v1" }), false);
});

test("请求体：OpenAI 协议把 system 放进 messages；输出上限的参数名按域名分；流式时要用量", () => {
  assert.deepEqual(requestBody(OPENAI, "S", "U", false), {
    model: "gpt-x",
    messages: [{ role: "system", content: "S" }, { role: "user", content: "U" }],
    max_completion_tokens: 4096,
  });
  const compat = requestBody(COMPAT, "S", "U", true);
  assert.equal(compat.max_tokens, 4096);
  assert.equal("max_completion_tokens" in compat, false);
  assert.equal(compat.stream, true);
  assert.deepEqual(compat.stream_options, { include_usage: true });
  // Anthropic 协议的请求体和多提供商之前一字不差
  assert.deepEqual(requestBody(MINIMAX, "S", "U", true), {
    model: "MiniMax-M3-highspeed", max_tokens: 4096, system: "S", messages: [{ role: "user", content: "U" }], stream: true,
  });
});

test("模型思考能力判定：区分非推理模型、仅支持开关/固定思考的模型、以及可调强度的模型", () => {
  for (const model of ["gpt-4o", "gpt-4.1-mini", "openai/gpt-4.1-mini", "claude-3-5-sonnet-20241022", "deepseek-v3-0324", "qwen3-coder-plus", "qwen3-30b-a3b-instruct-2507", "glm-4-flash", "kimi-k2-0905", "gemini-2.0-flash", "meta-llama/Llama-3.3-70B-Instruct", "grok-4-1-fast-non-reasoning"]) {
    assert.deepEqual(modelThinkingCapability(model), { supportsThinking: false, supportsEffort: false }, model);
    const ui = thinkingControlState(model, "default");
    assert.equal(ui.thinkingDisabled, true, model);
    assert.equal(ui.thinkingTitle, UNSUPPORTED_THINKING_TITLE, model);
    assert.equal(ui.effortDisabled, true, model);
    assert.equal(ui.effortTitle, UNSUPPORTED_EFFORT_TITLE, model);
  }
  for (const model of ["deepseek-chat", "deepseek-r1", "deepseek-ai/DeepSeek-V3.2-TEE:free", "MiniMax-M3", "MiniMax-M3-highspeed", "MiniMax-M2.7", "glm-4.7", "glm-5", "glm-5.1", "kimi-k2.5", "kimi-k2-thinking", "qwen3-max", "qwen3.6-plus", "qwq-32b", "o1-mini"]) {
    assert.deepEqual(modelThinkingCapability(model), { supportsThinking: true, supportsEffort: false }, model);
    const ui = thinkingControlState(model, "enabled");
    assert.equal(ui.thinkingDisabled, false, model);
    assert.equal(ui.effortDisabled, true, model);
    assert.equal(ui.effortTitle, UNSUPPORTED_EFFORT_TITLE, model);
  }
  for (const model of ["gpt-5.6", "gpt-6.1-sol", "o3-mini", "claude-sonnet-4-5", "claude-sonnet-4-6", "claude-sonnet-5-5", "deepseek-v4-pro", "deepseek-flash", "MiniMax-M3.1-Flash-Preview", "MiniMax-M4", "glm-5.2", "glm-5.3", "kimi-k3", "qwen3.8-max", "gemini-3.8-flash", "custom-reasoning-model"]) {
    assert.deepEqual(modelThinkingCapability(model), { supportsThinking: true, supportsEffort: true }, model);
    assert.equal(thinkingControlState(model, "enabled").effortDisabled, false, model);
    const off = thinkingControlState(model, "disabled");
    assert.equal(off.effortDisabled, true, model);
    assert.equal(off.effortTitle, DISABLED_THINKING_EFFORT_TITLE, model);
  }
});

test("请求体思考参数：按服务商与协议下发开关与强度，不支持时自动省略", () => {
  // OpenAI 官方与通用兼容：reasoning_effort
  assert.equal(requestBody({ ...OPENAI, model: "gpt-5.6", thinking: "disabled" }, "S", "U", false).reasoning_effort, "none");
  assert.equal(requestBody({ ...OPENAI, model: "gpt-5.6", thinking: "enabled", thinkingEffort: "default" }, "S", "U", false).reasoning_effort, "medium");
  assert.equal(requestBody({ ...OPENAI, model: "gpt-5.6", thinking: "enabled", thinkingEffort: "max" }, "S", "U", false).reasoning_effort, "xhigh");
  assert.equal("reasoning_effort" in requestBody({ ...OPENAI, model: "gpt-4.1-mini", thinking: "enabled", thinkingEffort: "high" }, "S", "U", false), false);

  // Anthropic 新模型与 MiniMax：adaptive thinking + output_config.effort；老 Claude 4.5 / 3.7 走 budget_tokens 并抬高 max_tokens
  const claudeModern = requestBody({ ...ANTHROPIC, model: "claude-sonnet-5-5", thinking: "enabled", thinkingEffort: "high" }, "S", "U", false);
  assert.deepEqual(claudeModern.thinking, { type: "adaptive" });
  assert.deepEqual(claudeModern.output_config, { effort: "high" });
  assert.deepEqual(requestBody({ ...ANTHROPIC, model: "claude-sonnet-5-5", thinking: "disabled", thinkingEffort: "high" }, "S", "U", false).thinking, { type: "disabled" });
  const claudeLegacy = requestBody({ ...ANTHROPIC, model: "claude-sonnet-4-5", maxTokens: 4096, thinking: "enabled", thinkingEffort: "high" }, "S", "U", false);
  assert.deepEqual(claudeLegacy.thinking, { type: "enabled", budget_tokens: 4096 });
  assert.equal(claudeLegacy.max_tokens, 5120);
  const minimaxM3 = requestBody({ ...MINIMAX, thinking: "enabled", thinkingEffort: "high" }, "S", "U", false);
  assert.deepEqual(minimaxM3.thinking, { type: "adaptive" });
  assert.equal("output_config" in minimaxM3, false);

  // OpenRouter、DashScope、DeepSeek、智谱、Moonshot 各自的参数形状
  assert.deepEqual(requestBody({ ...OPENAI, baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-5.5", thinking: "enabled", thinkingEffort: "high" }, "S", "U", false).reasoning, { enabled: true, effort: "high" });
  assert.deepEqual(requestBody({ ...OPENAI, baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-5.5", thinking: "disabled" }, "S", "U", false).reasoning, { enabled: false });
  const qwen = requestBody({ ...OPENAI, baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen3.8-max", thinking: "enabled", thinkingEffort: "minimal" }, "S", "U", false);
  assert.equal(qwen.enable_thinking, true);
  assert.equal(qwen.reasoning_effort, "low");
  assert.equal(requestBody({ ...OPENAI, baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen3.6-plus", thinking: "disabled" }, "S", "U", false).enable_thinking, false);
  const dsChat = requestBody({ ...COMPAT, model: "deepseek-chat", thinking: "disabled", thinkingEffort: "high" }, "S", "U", false);
  assert.deepEqual(dsChat.thinking, { type: "disabled" });
  assert.equal("reasoning_effort" in dsChat, false);
  const dsV4 = requestBody({ ...COMPAT, model: "deepseek-v4-pro", thinking: "enabled", thinkingEffort: "high" }, "S", "U", false);
  assert.deepEqual(dsV4.thinking, { type: "enabled" });
  assert.equal(dsV4.reasoning_effort, "high");
  const glm = requestBody({ ...OPENAI, baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3", thinking: "enabled", thinkingEffort: "medium" }, "S", "U", false);
  assert.deepEqual(glm.thinking, { type: "enabled" });
  assert.equal(glm.reasoning_effort, "high");
  const kimi = requestBody({ ...OPENAI, baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k3", thinking: "enabled", thinkingEffort: "low" }, "S", "U", false);
  assert.equal(kimi.reasoning_effort, "low");
  assert.equal("thinking" in kimi, false, "Moonshot 接口不允许同时带 thinking 与 reasoning_effort");
});

test("OpenAI 非流式：发到 /chat/completions，读回文字、用量和结束原因", async () => {
  const { fetch, sent } = capture(() => json({
    choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
  }));
  const res = await callMessages(OPENAI, "S", "U", { fetch });
  assert.equal(sent[0]!.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(sent[0]!.headers.get("authorization"), "Bearer sk-test");
  assert.equal(sent[0]!.headers.get("x-api-key"), null);
  assert.deepEqual([res.text, res.usage, res.stopReason, res.truncated], ["你好", { inputTokens: 12, outputTokens: 3 }, "stop", false]);
});

test("OpenAI 非流式：finish_reason 是 length 就是被截断；content 是分块数组也读得出", async () => {
  const cut = await callMessages(COMPAT, "S", "U", { fetch: capture(() => json({ choices: [{ message: { content: "半句" }, finish_reason: "length" }] })).fetch });
  assert.deepEqual([cut.truncated, cut.stopReason], [true, "length"]);
  const parts = await callMessages(COMPAT, "S", "U", {
    fetch: capture(() => json({ choices: [{ message: { content: [{ type: "text", text: "甲" }, { type: "text", text: "乙" }] }, finish_reason: "stop" }] })).fetch,
  });
  assert.equal(parts.text, "甲乙");
});

test("OpenAI 非流式：内容审核拒答认成 refused；HTTP 200 里带着 error 的照实报错", async () => {
  await assert.rejects(
    callMessages(OPENAI, "S", "U", { fetch: capture(() => json({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }] })).fetch }),
    (e: unknown) => e instanceof LlmError && e.kind === "refused",
  );
  await assert.rejects(
    callMessages(OPENAI, "S", "U", { fetch: capture(() => json({ choices: [{ message: { content: null, refusal: "I can't help with that" }, finish_reason: "stop" }] })).fetch }),
    (e: unknown) => e instanceof LlmError && e.kind === "refused" && e.message.includes("can't help"),
  );
  await assert.rejects(
    callMessages(COMPAT, "S", "U", { fetch: capture(() => json({ error: { message: "No endpoints found", code: 404 } })).fetch }),
    (e: unknown) => e instanceof LlmError && e.kind === "http" && e.message.includes("No endpoints found"),
  );
  // 错误体走的是和 Anthropic 一样的那条路：401 带出原文
  await assert.rejects(
    callMessages(OPENAI, "S", "U", { fetch: capture(() => json({ error: { message: "Incorrect API key provided", type: "invalid_request_error" } }, 401)).fetch }),
    (e: unknown) => e instanceof LlmError && e.kind === "http" && e.status === 401 && e.message.includes("Incorrect API key"),
  );
});

test("OpenAI 流式：增量拼成全文，用量从收尾那一块取，[DONE] 之后正常结束", async () => {
  const seen: string[] = [];
  const { fetch, sent } = capture(() => sse([
    data({ choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }),
    chunk("你"), chunk("好"),
    data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    data({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 2 } }),
    "data: [DONE]\n\n",
  ]));
  const res = await callMessagesStream(OPENAI, "S", "U", { onDelta: (t) => seen.push(t) }, { fetch });
  assert.equal(sent[0]!.body.stream, true);
  assert.deepEqual(seen, ["你", "你好"]);
  assert.deepEqual([res.text, res.usage, res.stopReason, res.truncated], ["你好", { inputTokens: 20, outputTokens: 2 }, "stop", false]);
  assert.equal(res.stream?.messageStop, true);
});

test("OpenAI 流式：思考过程（reasoning_content）不算答案；分块边界切在 JSON 中间也拼得回来", async () => {
  const body = data({ choices: [{ delta: { reasoning_content: "让我想想" } }] }) + chunk("答案") + data({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
  const mid = Math.floor(body.length / 2);
  const res = await callMessagesStream(COMPAT, "S", "U", { onDelta: () => {} }, { fetch: capture(() => sse([body.slice(0, mid), body.slice(mid)])).fetch });
  assert.equal(res.text, "答案");
});

test("OpenAI 流式：没给 finish_reason 但等到了 [DONE] 算正常结束；两样都没有就是半路断了", async () => {
  const ok = await callMessagesStream(COMPAT, "S", "U", { onDelta: () => {} }, { fetch: capture(() => sse([chunk("完整"), "data: [DONE]\n\n"])).fetch });
  assert.deepEqual([ok.text, ok.stopReason], ["完整", "stop"]);
  await assert.rejects(
    callMessagesStream(COMPAT, "S", "U", { onDelta: () => {} }, { fetch: capture(() => sse([chunk("半截")])).fetch }),
    (e: unknown) => e instanceof LlmError && e.kind === "stream_interrupted" && e.raw?.text === "半截",
  );
});

test("OpenAI 流式：length 是截断；流里的 error 和 content_filter 各认各的", async () => {
  const cut = await callMessagesStream(COMPAT, "S", "U", { onDelta: () => {} }, {
    fetch: capture(() => sse([chunk("半句"), data({ choices: [{ delta: {}, finish_reason: "length" }] }), "data: [DONE]\n\n"])).fetch,
  });
  assert.equal(cut.truncated, true);
  await assert.rejects(
    callMessagesStream(COMPAT, "S", "U", { onDelta: () => {} }, { fetch: capture(() => sse([data({ error: { message: "Rate limit reached" } })])).fetch }),
    (e: unknown) => e instanceof LlmError && e.kind === "http" && e.message.includes("Rate limit"),
  );
  await assert.rejects(
    callMessagesStream(COMPAT, "S", "U", { onDelta: () => {} }, {
      fetch: capture(() => sse([chunk("开头"), data({ choices: [{ delta: {}, finish_reason: "content_filter" }] })])).fetch,
    }),
    (e: unknown) => e instanceof LlmError && e.kind === "refused",
  );
});

test("没选模型服务：不发请求，话里说的是去选，而不是去填 Key", async () => {
  let called = false;
  const fetchSpy = (async () => { called = true; return json({}); }) as unknown as typeof fetch;
  await assert.rejects(
    callMessages({ ...DEFAULT_LLM, apiKey: "k", consentAt: 1 }, "S", "U", { fetch: fetchSpy }),
    (e: unknown) => e instanceof LlmError && e.kind === "config" && e.message.includes("choose a provider"),
  );
  assert.equal(called, false);
});
