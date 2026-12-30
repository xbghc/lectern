import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { normalizeChatRequest, buildVocabularyChatPrompt, readChatThreads, CHAT_STORAGE_KEY } from "../src/lib/vocabularyChat.ts";
import { setupSettingsLayout } from "../src/app/settingsLayout.ts";
import { streamVocabularyChat } from "../src/features/translation/translate.ts";
import { attachTranslatePort, type PortLike } from "../src/features/translation/background.ts";
import { bookkeepingSettled } from "../src/background/llmLog.ts";
import { DEFAULT_LLM, LEGACY_MINIMAX, type Snippet, type VocabularyChatRequest } from "../src/types.ts";
import { freshState, installStorage, memoryDriver, localStorage } from "../src/sync/storage.ts";

let data: Record<string, unknown> = {};
(globalThis as Record<string, unknown>).chrome = { storage: { local: {
  async get(keys: string | string[] | null) { return structuredClone(keys === null ? data : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, data[k]]))); },
  async set(values: Record<string, unknown>) { Object.assign(data, structuredClone(values)); },
  async remove(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
} } };
const originalFetch = globalThis.fetch;
after(async () => { await bookkeepingSettled(); globalThis.fetch = originalFetch; });
const word = { id: "word-1", text: "deliberate", kind: "word", translation: "深思熟虑的", context: "A deliberate choice.", contextNote: "描述经过考虑的决定", articleTitle: "Choices" } as Snippet;
const req: VocabularyChatRequest = { snippetIds: [word.id], question: "帮助我练习造句", history: [] };
beforeEach(async () => {
  await bookkeepingSettled();
  data = { snippets: [word], llm: { ...DEFAULT_LLM, ...LEGACY_MINIMAX, consentAt: 1, apiKey: "private-test-key" } };
});
test("vocabulary requests reject invalid selection and bound history and context", () => {
  assert.throws(() => normalizeChatRequest({ ...req, snippetIds: [] }));
  assert.throws(() => normalizeChatRequest({ ...req, snippetIds: ["a", "b", "c", "d"] }));
  assert.throws(() => normalizeChatRequest({ ...req, question: "x".repeat(1001) }));
  const normalized = normalizeChatRequest({ ...req, history: Array.from({ length: 20 }, (_, i) => ({ question: String(i), answer: "a".repeat(8000) })) });
  assert.equal(normalized.history.length, 6);
  assert.equal(normalized.history[0]!.question, "14");
  const prompt = JSON.parse(buildVocabularyChatPrompt(normalized, [{ ...word, context: "x".repeat(9000) }]));
  assert.equal(prompt.selectedWords[0].originalContext.length, 1800);
  assert.equal(prompt.history[0].answer.length, 2000);
  assert.equal(JSON.stringify(prompt).includes("private-test-key"), false);
});
test("no consent, deleted words and cancelled requests never contact the model", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("must not fetch"); };
  (data.llm as Record<string, unknown>).consentAt = null;
  const consent = await streamVocabularyChat(req, () => {}).done;
  assert.ok(!consent.ok && consent.needsConfig);
  (data.llm as Record<string, unknown>).consentAt = 1;
  const missing = await streamVocabularyChat({ ...req, snippetIds: ["missing"] }, () => {}).done;
  assert.ok(!missing.ok && /no longer exists/.test(missing.error));
  const handle = streamVocabularyChat(req, () => {}); handle.cancel();
  const cancelled = await handle.done;
  assert.ok(!cancelled.ok && /Canceled/.test(cancelled.error));
  assert.equal(calls, 0);
});
test("conversation streams real model text with stored word context and records usage without changing vocabulary", async () => {
  let sent = "";
  globalThis.fetch = async (_url, init) => {
    sent = String(init?.body);
    const event = (value: unknown) => `event: x\ndata: ${JSON.stringify(value)}\n\n`;
    return new Response(event({ type: "content_block_delta", delta: { type: "text_delta", text: "Use deliberate in a sentence." } }) +
      event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 8 } }));
  };
  const chunks: string[] = [];
  const response = await streamVocabularyChat(req, text => chunks.push(text)).done;
  assert.deepEqual(response, { ok: true, text: "Use deliberate in a sentence." });
  assert.ok(chunks.some(text => text.includes("deliberate")));
  assert.ok(sent.includes("A deliberate choice."));
  assert.equal(sent.includes("private-test-key"), false);
  assert.deepEqual(data.snippets, [word]);
  await bookkeepingSettled();
  assert.equal((data.llmUsage as { requests: number }).requests, 1);
});
test("disconnecting a vocabulary conversation port aborts the in-flight model request", async () => {
  let started!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  let aborted!: () => void;
  const requestAborted = new Promise<void>(resolve => { aborted = resolve; });
  globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => { aborted(); reject(new DOMException("cancelled", "AbortError")); }, { once: true });
    started();
  });
  let receive!: Parameters<PortLike["onMessage"]["addListener"]>[0];
  let disconnect!: () => void;
  const output: unknown[] = [];
  attachTranslatePort({ postMessage: message => output.push(message), disconnect: () => disconnect(),
    onMessage: { addListener: fn => { receive = fn; } }, onDisconnect: { addListener: fn => { disconnect = fn; } } });
  receive({ type: "vocab-chat", req });
  await requestStarted;
  disconnect();
  await requestAborted;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(output, [], "a closed page must not receive a late reply");
});
test("local conversation storage is bounded and never enters the synchronization outbox", async () => {
  const raw = [{ id: "chat", title: "Practice", snippetIds: [word.id], words: [word.text], draft: "draft", updatedTs: 1,
    messages: [{ role: "system", text: "untrusted role" }, { role: "assistant", text: "a".repeat(9000), incomplete: true }] }];
  const kept = readChatThreads(raw);
  assert.equal(kept[0]!.messages.length, 1);
  assert.equal(kept[0]!.messages[0]!.text.length, 6000);
  const driver = memoryDriver(freshState());
  installStorage(driver);
  try {
    await localStorage().set({ [CHAT_STORAGE_KEY]: kept });
    const state = await driver.read();
    assert.equal(state.outbox.length, 0);
    assert.deepEqual(state.data[CHAT_STORAGE_KEY], kept);
  } finally { installStorage(memoryDriver(freshState())); }
});

test("mobile settings layout unfolds enclosing disclosure sections when a hidden control reports invalid", async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <a class="settings-back" href="dashboard.html">Back</a>
    <h1>Preferences</h1>
    <p class="muted small">Privacy overview</p>
    <fieldset id="sec-llm"><legend>Model connection</legend>
      <input id="apiKey" type="password" />
      <details id="model-advanced" class="model-advanced"><summary>Advanced</summary><input id="baseUrl" type="text" /></details>
    </fieldset>
    <fieldset id="sec-article-blacklist"><legend>Reading blocklist</legend><textarea id="excluded"></textarea></fieldset>
    <fieldset id="sec-translation-allowlist"><legend>Translation allowlist</legend><textarea id="translationAllowed"></textarea></fieldset>
    <div id="savebar"><button id="save" type="button">Save</button><span id="status"></span></div>
  </body></html>`, { url: "https://app.invalid/options.html", pretendToBeVisual: true });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevNode = globalThis.Node;
  const scrolled: string[] = [];
  for (const id of ["baseUrl", "excluded", "translationAllowed"]) {
    (dom.window.document.getElementById(id) as HTMLElement).scrollIntoView = function () { scrolled.push(this.id); };
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Node: dom.window.Node,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
  });
  try {
    setupSettingsLayout();
    const doc = dom.window.document;
    const sections = [...doc.querySelectorAll<HTMLDetailsElement>("details.settings-section")];
    assert.equal(sections.length, 3);
    assert.ok(sections.every(s => !s.open), "all sections start collapsed without hash");

    // 1. HTML5 invalid event inside a collapsed section opens it synchronously before reportValidity finishes.
    const excluded = doc.getElementById("excluded") as HTMLTextAreaElement;
    const blocklistSection = excluded.closest("details.settings-section") as HTMLDetailsElement;
    excluded.dispatchEvent(new dom.window.Event("invalid", { bubbles: false, cancelable: true }));
    assert.equal(blocklistSection.open, true, "capture-phase invalid listener opens collapsed settings-section");
    assert.ok(scrolled.includes("excluded"));

    // 2. Nested disclosure (e.g. #baseUrl inside #model-advanced inside Model connection) opens all ancestor <details>.
    const baseUrl = doc.getElementById("baseUrl") as HTMLInputElement;
    const advanced = doc.getElementById("model-advanced") as HTMLDetailsElement;
    const modelSection = baseUrl.closest("details.settings-section") as HTMLDetailsElement;
    assert.equal(advanced.open, false);
    assert.equal(modelSection.open, false);
    baseUrl.dispatchEvent(new dom.window.Event("invalid", { bubbles: false, cancelable: true }));
    assert.equal(advanced.open, true, "inner details opens");
    assert.equal(modelSection.open, true, "outer settings-section opens");
    assert.ok(scrolled.includes("baseUrl"));

    // 3. Programmatic aria-invalid="true" fallback also opens a collapsed section when reportValidity is suppressed.
    const allowlist = doc.getElementById("translationAllowed") as HTMLTextAreaElement;
    const allowlistSection = allowlist.closest("details.settings-section") as HTMLDetailsElement;
    assert.equal(allowlistSection.open, false);
    allowlist.setAttribute("aria-invalid", "true");
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(allowlistSection.open, true, "aria-invalid fallback opens collapsed settings-section");
    assert.ok(scrolled.includes("translationAllowed"));
  } finally {
    Object.assign(globalThis, { window: prevWindow, document: prevDocument, location: prevLocation, Node: prevNode, requestAnimationFrame: prevRAF });
    dom.window.close();
  }
});

test("app.css eliminates sub-11px mobile text sizes and preserves 360px statistics bar layout", () => {
  const css = readFileSync(new URL("../src/app/app.css", import.meta.url), "utf8");
  const sub11Matches = [...css.matchAll(/font(?:-size)?\s*:\s*(?:[0-9]{3}\s+)?(9|10(?:\.5)?)px\b/g)];
  assert.deepEqual(sub11Matches.map(m => m[0]), [], "no 9px, 10px, or 10.5px font declarations remain in app.css");
  assert.match(css, /body\.app\s+\.phone-stat-bars\s+button[\s\S]*?min-width:\s*0/, "7-day statistics bars do not inherit 48px min-width overflow");
  const reducedMotion = css.split("@media (prefers-reduced-motion: reduce)").at(-1) ?? "";
  assert.match(reducedMotion, /\.phone-chat-composer\s+\.primary:not\(:disabled\):active\s*\{\s*transform:\s*none;\s*\}/, "reduced motion matches active send button specificity");
  assert.doesNotMatch(reducedMotion, /settings-about\s*>\s*summary::after[^{]*\{[^}]*transform:\s*none/, "reduced motion preserves static chevron rotation on settings-privacy and settings-about");
});
