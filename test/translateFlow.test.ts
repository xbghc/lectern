import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { TranslateRequest } from "../src/types.ts";
import { bookkeepingSettled, getLlmLog, getLlmTimings } from "../src/background/llmLog.ts";
import { getUsage, setLlmConfig } from "../src/core/background/llm.ts";
import { updateLocalOnly } from "../src/background/store.ts";
import { handleAssist, streamAsk, streamTranslate, streamVocabularyChat, testConnection } from "../src/features/translation/translate.ts";
import { freshState, installStorage, memoryDriver, onLocalMutation } from "../src/sync/storage.ts";
import { LEGACY_MINIMAX } from "../src/types.ts";
import { judgeSelection } from "../src/lib/lang.ts";
import { getCards } from "../src/features/translation/vocab.ts";

/*
 * 后台翻译整条路：模型答完 → 存划词 → 回复 → 随后记账。盯的是诊断日志里量出来的那一秒——
 * 用量、耗时两笔落盘早先挡在回复前面——以及自动重发在日志里留下的痕迹。
 */

/** 内存 storage；`gate` 关着时，记账那几个键的写入悬着不落定，用来证明回复不等它们。 */
function fakeArea() {
  const data = new Map<string, unknown>();
  let release: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  return {
    data,
    hold() { gate = new Promise<void>((resolve) => { release = resolve; }); },
    open() { release?.(); gate = undefined; },
    async get(keys: string | string[] | null) {
      if (keys === null) return structuredClone(Object.fromEntries(data));
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) if (data.has(k)) out[k] = structuredClone(data.get(k));
      return out;
    },
    async set(items: Record<string, unknown>) {
      if (gate && Object.keys(items).some((k) => k === "llmUsage" || k === "llmTiming" || k === "llmLog")) await gate;
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(keys: string | string[]) { for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k); },
  };
}
let area = fakeArea();
(globalThis as Record<string, unknown>)["chrome"] = { storage: { get local() { return area; } } };

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
/** 依次给出这几条 SSE 流；用完了重复最后一条。 */
function serve(...texts: string[]): { calls: number } {
  const state = { calls: 0 };
  const enc = new TextEncoder();
  globalThis.fetch = (async () => {
    const text = texts[Math.min(state.calls++, texts.length - 1)]!;
    const evt = (o: unknown): string => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
    const chunks = [evt({ type: "message_start", message: { usage: { input_tokens: 0 } } })];
    for (let i = 0; i < text.length; i += 9) chunks.push(evt({ type: "content_block_delta", delta: { type: "text_delta", text: text.slice(i, i + 9) } }));
    chunks.push(evt({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 300, output_tokens: 80 } }));
    let i = 0;
    return new Response(new ReadableStream<Uint8Array>({ pull(c) { if (i >= chunks.length) c.close(); else c.enqueue(enc.encode(chunks[i++]!)); } }), { status: 200 });
  }) as typeof fetch;
  return state;
}

let n = 0;
/** 每条用例一个新词：翻译结果进内存缓存，同一个词第二次不发请求。 */
const req = (): TranslateRequest => ({ articleId: "https://a.com/p", url: "https://a.com/p", articleTitle: "T", text: `tightrope${++n}`, context: "on a tightrope", kind: "word", explainVocab: true });
const GOOD = `{"translation":"钢丝","phonetic":"/ˈtaɪtroʊp/","pos":"noun","lemma":"tightrope","context_note":"比喻保持平衡。","usage":"walk a tightrope。"}`;
const EMPTY = `{"translation":"","phonetic":"/ˈtaɪtroʊp/","pos":"noun","lemma":"tightrope","context_note":"比喻保持平衡。","usage":"walk a tightrope。"}`;

beforeEach(async () => {
  area.open(); // 上一条用例断言失败时闸门可能还关着，别让它把后面的全堵死
  await bookkeepingSettled();
  area = fakeArea();
  await setLlmConfig({ ...LEGACY_MINIMAX, apiKey: "k", consentAt: 1 });
});

test("文言整句保存翻译但不进复习队列，单字保留原字并生成卡片", async () => {
  const sentence = judgeSelection("學而時習之，不亦說乎？", { minSelectionChars: 2, maxAutoSelectionWords: 200 });
  serve(JSON.stringify({ translation: "学习后常常温习，不也很愉快吗？" }));
  const passage = await streamTranslate({ ...req(), text: sentence.text, kind: sentence.kind, context: sentence.text }, () => {}).done;
  assert.ok(passage.ok);
  assert.equal(passage.snippet.cardId, null);
  assert.equal((await getCards()).length, 0);
  serve(JSON.stringify({ translation: "愉快", lemma: "悦", phonetic: "yuè", pos: "形容词" }));
  const word = await streamTranslate({ ...req(), text: "說", kind: "word", context: sentence.text }, () => {}).done;
  assert.ok(word.ok);
  assert.equal(word.snippet.lemma, "說");
  assert.ok(word.snippet.cardId);
  assert.equal((await getCards())[0]!.key, "說");
});

test("同一文言字的不同语境分别翻译，同语境重复选中才命中缓存", async () => {
  const served = serve(JSON.stringify({ translation: "它" }), JSON.stringify({ translation: "到、往" }));
  const first = { ...req(), text: "之", context: "學而時習之。", kind: "word" as const };
  const second = { ...first, context: "吾欲之南海，何如？" };
  const a = await streamTranslate(first, () => {}).done;
  const b = await streamTranslate(second, () => {}).done;
  const again = await streamTranslate(second, () => {}).done;
  assert.ok(a.ok && b.ok && again.ok);
  assert.equal(a.snippet.translation, "它");
  assert.equal(b.snippet.translation, "到、往");
  assert.equal(b.snippet.context, second.context);
  assert.equal(again.cached, true);
  assert.equal(again.snippet.id, b.snippet.id);
  assert.equal(served.calls, 2);
});

test("模型答完、划词存好就回复；用量和耗时随后一笔记上，不让人等", async () => {
  serve(GOOD);
  area.hold();
  const reply = await Promise.race([streamTranslate(req(), () => {}).done, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000))]);
  assert.ok(reply, "记账的写入还悬着，回复就该到了");
  assert.ok(reply.ok && reply.snippet.translation === "钢丝");
  // 链路轨迹里这两格从此没有数：它们量的那两笔不在回复的路上了；存划词那一笔还在
  assert.ok(reply.diagnostics?.accountingMs === null && reply.diagnostics.diagnosticWriteMs === null && reply.diagnostics.snippetWriteMs !== null);
  assert.equal((await getUsage()).requests, 0);
  area.open();
  await bookkeepingSettled();
  const usage = await getUsage();
  assert.deepEqual([usage.requests, usage.inputTokens, usage.outputTokens, usage.errors], [1, 300, 80, 0]);
  const [t] = await getLlmTimings();
  assert.deepEqual([t!.source, t!.failedKind, t!.attempts, t!.outputTokens], ["translate", null, 1, 80]);
  assert.deepEqual(await getLlmLog(), []);
});

test("空译文自动重发成了：人看到的是成功，日志里留一条带 recovered 的现场，账只记一笔", async () => {
  const served = serve(EMPTY, GOOD);
  const reply = await streamTranslate(req(), () => {}).done;
  assert.ok(reply.ok && reply.snippet.translation === "钢丝");
  assert.equal(served.calls, 2);
  await bookkeepingSettled();
  const log = await getLlmLog();
  assert.equal(log.length, 1);
  assert.deepEqual([log[0]!.recovered, log[0]!.kind, log[0]!.raw], ["retry", "parse", EMPTY]);
  assert.match(log[0]!.message, /did not return a translation/);
  const timings = await getLlmTimings();
  assert.equal(timings.length, 1, "重发的那次不另占一格");
  assert.deepEqual([timings[0]!.failedKind, timings[0]!.attempts, timings[0]!.inputTokens, timings[0]!.outputTokens], [null, 2, 600, 160]);
  const usage = await getUsage();
  assert.deepEqual([usage.requests, usage.errors, usage.outputTokens], [1, 0, 160]);
});

test("两次都坏：照旧报错，但烧掉的 token 照实记——早先解析失败一律记成 0", async () => {
  serve(EMPTY);
  const reply = await streamTranslate(req(), () => {}).done;
  assert.ok(!reply.ok && /did not return a translation/.test(reply.error));
  await bookkeepingSettled();
  const usage = await getUsage();
  assert.deepEqual([usage.requests, usage.errors, usage.inputTokens, usage.outputTokens], [1, 1, 600, 160]);
  const [t] = await getLlmTimings();
  assert.deepEqual([t!.failedKind, t!.attempts, t!.outputTokens], ["parse", 2, 160]);
  const [f] = await getLlmLog();
  assert.equal(f!.recovered, undefined, "人真撞上的失败没有这个标记");
});

test("独立问答模型：翻译走主模型，追问、生词对话与复习讲解走问答模型，测试连接同时校验两端", async () => {
  await setLlmConfig({
    provider: "openai",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-5.4-mini",
    apiKey: "sk-trans",
    thinking: "disabled",
    consentAt: 1,
    qa: {
      enabled: true,
      provider: "anthropic",
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      model: "claude-sonnet-5-5",
      apiKey: "sk-qa",
      thinking: "enabled",
      thinkingEffort: "high",
    },
  });

  const calls: Array<{ url: string; model: unknown; auth: string | null; xKey: string | null; body: Record<string, unknown> }> = [];
  const enc = new TextEncoder();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, model: body.model, auth: headers.get("authorization"), xKey: headers.get("x-api-key"), body });
    if (url.endsWith("/chat/completions")) {
      if (body.stream) {
        const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: GOOD }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
        return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(sse)); c.close(); } }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: GOOD }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
    }
    if (body.stream) {
      const sse = [
        `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12 } } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "问答模型的详细解答" } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } })}\n\n`,
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join("");
      return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(sse)); c.close(); } }), { status: 200 });
    }
    return new Response(JSON.stringify({ content: [{ type: "text", text: "好的" }], stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 4 } }), { status: 200 });
  }) as typeof fetch;

  // 1. 划词翻译走 OpenAI 翻译模型（关闭思考）
  const tr = await streamTranslate(req(), () => {}).done;
  assert.ok(tr.ok);
  assert.equal(calls[0]!.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0]!.model, "gpt-5.4-mini");
  assert.equal(calls[0]!.auth, "Bearer sk-trans");
  assert.equal(calls[0]!.body.reasoning_effort, "none");

  // 2. 浮层追问走 Anthropic 问答模型（开启 adaptive thinking + high 强度）
  const ask = await streamAsk({
    text: "tightrope",
    kind: "word",
    translation: "钢丝",
    contextNote: "比喻保持平衡。",
    context: "on a tightrope",
    articleTitle: "T",
    question: "这里有什么修辞效果？",
    history: [],
  }, () => {}).done;
  assert.ok(ask.ok && ask.text === "问答模型的详细解答");
  assert.equal(calls[1]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[1]!.model, "claude-sonnet-5-5");
  assert.equal(calls[1]!.xKey, "sk-qa");
  assert.deepEqual(calls[1]!.body.thinking, { type: "adaptive" });
  assert.deepEqual(calls[1]!.body.output_config, { effort: "high" });

  // 3. 生词对话走问答模型
  const chat = await streamVocabularyChat({
    snippetIds: [tr.snippet.id],
    question: "帮我造个句",
    history: [],
  }, () => {}).done;
  assert.ok(chat.ok);
  assert.equal(calls[2]!.model, "claude-sonnet-5-5");
  assert.equal(calls[2]!.xKey, "sk-qa");

  // 4. 复习卡片讲解/出题走问答模型
  const assistRes = await handleAssist("explain", {
    key: "tightrope",
    translation: "钢丝",
    originalText: "on a tightrope",
    context: "on a tightrope",
    articleTitle: "T",
  });
  assert.ok(assistRes.ok && assistRes.text === "好的");
  assert.equal(calls[3]!.model, "claude-sonnet-5-5");
  assert.equal(calls[3]!.xKey, "sk-qa");

  // 5. 测试连接同时验证翻译模型与问答模型
  const tested = await testConnection();
  assert.equal(tested.ok, true);
  assert.match(tested.model!, /Translation: gpt-5\.4-mini.*Q&A: claude-sonnet-5-5/);
  assert.equal(calls[4]!.model, "gpt-5.4-mini");
  assert.equal(calls[5]!.model, "claude-sonnet-5-5");
  await bookkeepingSettled();
});

test("有状态库时：记账走本机专用的直写，不进 outbox、不催同步；只有划词那一笔照常排同步", async () => {
  const driver = memoryDriver(freshState());
  installStorage(driver);
  let mutations = 0;
  onLocalMutation(() => { mutations++; });
  try {
    await setLlmConfig({ ...LEGACY_MINIMAX, apiKey: "k", consentAt: 1 });
    await driver.update((s) => { s.outbox = []; });
    mutations = 0;
    serve(GOOD);
    const reply = await streamTranslate(req(), () => {}).done;
    assert.ok(reply.ok);
    const afterSnippet = mutations;
    assert.ok(afterSnippet >= 1, "划词是会同步的数据");
    await bookkeepingSettled();
    assert.equal(mutations, afterSnippet, "用量、耗时落盘不催同步");
    const state = await driver.read();
    assert.equal((state.data["llmUsage"] as { requests: number }).requests, 1);
    assert.equal((state.data["llmTiming"] as unknown[]).length, 1);
    assert.ok(state.outbox.length >= 1 && state.outbox.every((op) => op.record.type === "snippet" || op.record.type === "card"), JSON.stringify(state.outbox.map((op) => op.record.type)));
    // 白名单之外的键不给直写：那样改出来的东西进不了 outbox，别的设备永远看不到
    await assert.rejects(updateLocalOnly(["snippets"], () => ({ snippets: [] })), /not a device-local storage key/);
  } finally {
    onLocalMutation(() => {});
    installStorage(undefined as never);
  }
});
