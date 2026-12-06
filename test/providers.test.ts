import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { CUSTOM_PROVIDER, PINNED, findProvider, searchProviders } from "../src/lib/providers.ts";
import { PROVIDERS } from "../src/lib/providers.generated.ts";
import { endpoint } from "../src/lib/llmWire.ts";
import { toPreset } from "../scripts/update-providers.ts";
import { setupProviderPicker } from "../src/options/providerPicker.ts";

/* 清单是 models.dev 的快照。这里守两件事：快照本身能用（重新生成之后也得过），和搜索、裁剪的规矩。 */

test("快照：两家协议的本家都在，地址和协议是对的", () => {
  assert.deepEqual([findProvider("openai")?.protocol, findProvider("openai")?.baseUrl], ["openai", "https://api.openai.com/v1"]);
  assert.deepEqual([findProvider("anthropic")?.protocol, findProvider("anthropic")?.baseUrl], ["anthropic", "https://api.anthropic.com/v1"]);
  assert.equal(endpoint(findProvider("openai")!), "https://api.openai.com/v1/chat/completions");
  assert.equal(endpoint(findProvider("anthropic")!), "https://api.anthropic.com/v1/messages");
});

test("快照：每一家都拼得出一个合法的请求地址，id 不重复，也没有谁占了「自定义」这个名字", () => {
  assert.ok(PROVIDERS.length > 100, `Only ${PROVIDERS.length} 家，像是没取全`);
  assert.equal(new Set(PROVIDERS.map((p) => p.id)).size, PROVIDERS.length);
  for (const p of PROVIDERS) {
    assert.ok(p.name && (p.protocol === "openai" || p.protocol === "anthropic"), p.id);
    assert.match(new URL(endpoint(p)).protocol, /^https?:$/, p.id);
    assert.equal(/[${}\s]/.test(p.baseUrl), false, `${p.id} 的地址里有占位符`);
    assert.notEqual(p.id, CUSTOM_PROVIDER);
  }
});

test("快照：置顶的几家都还在清单里（models.dev 改了 id 的话这里会先知道）", () => {
  for (const id of PINNED) assert.ok(findProvider(id), id);
});

test("搜索：空着时置顶的在前、其余按名字；有输入时按名字、id、中文别名、地址找，多个词都得命中", () => {
  const all = searchProviders("");
  assert.deepEqual(all.pinned.map((p) => p.id), [...PINNED]);
  assert.equal(all.pinned.length + all.others.length, PROVIDERS.length);
  assert.equal(all.others.some((p) => PINNED.includes(p.id)), false);

  assert.deepEqual(searchProviders("OPENAI").pinned.map((p) => p.id), ["openai"]);
  assert.deepEqual(searchProviders("智谱").pinned.map((p) => p.id), ["zhipuai"]);
  assert.deepEqual(searchProviders("通义").pinned.map((p) => p.id), ["alibaba-cn"]);
  assert.deepEqual(searchProviders("bigmodel.cn").pinned.map((p) => p.id), ["zhipuai"]);
  assert.deepEqual(searchProviders("minimax 国内").pinned.map((p) => p.id), ["minimax-cn"]);
  const none = searchProviders("这家肯定没有 zzzz");
  assert.equal(none.pinned.length + none.others.length, 0);
});

test("裁剪：协议认不出的、地址要按账号拼的不收；模型只留能出文字、没下线的，新的在前", () => {
  assert.equal(toPreset({ id: "amazon-bedrock", npm: "@ai-sdk/amazon-bedrock" }), null);
  assert.equal(toPreset({ id: "cf", npm: "@ai-sdk/openai-compatible", api: "https://api.cloudflare.com/accounts/${ACCOUNT_ID}/ai/v1" }), null);
  assert.equal(toPreset({ id: "x", npm: "@ai-sdk/openai-compatible" }), null, "没给地址又不在手补的表里");
  for (const api of ["https://api.example:bad", "http://api.example/v1", "http://192.168.1.2/v1", "https://user:pass@api.example/v1", "https://api.example/v1?q=x"]) {
    assert.equal(toPreset({ id: "unsafe", npm: "@ai-sdk/openai-compatible", api }), null, api);
  }
  assert.equal(toPreset({ id: "local", npm: "@ai-sdk/openai-compatible", api: "http://127.0.0.1:1234/v1" })?.baseUrl, "http://127.0.0.1:1234/v1");
  const p = toPreset({
    id: "acme", name: "Acme", npm: "@ai-sdk/openai-compatible", api: "https://api.acme.test/v1/", doc: "https://acme.test/docs",
    models: {
      old: { id: "old", release_date: "2024-01-01" },
      gone: { id: "gone", release_date: "2026-01-01", status: "deprecated" },
      image: { id: "image", release_date: "2026-02-01", modalities: { output: ["image"] } },
      fresh: { id: "fresh", release_date: "2026-03-01", modalities: { output: ["text"] } },
    },
  });
  assert.deepEqual(p, { id: "acme", name: "Acme", protocol: "openai", baseUrl: "https://api.acme.test/v1", doc: "https://acme.test/docs", models: ["fresh", "old"] });
  // 官方两家在 models.dev 里没有地址，靠脚本里手补的那张表
  assert.equal(toPreset({ id: "openai", npm: "@ai-sdk/openai" })?.baseUrl, "https://api.openai.com/v1");
  assert.equal(toPreset({ id: "anthropic", npm: "@ai-sdk/anthropic" })?.protocol, "anthropic");
});

test("下拉选择器：点开列表顶部自带搜索框，支持键鼠筛选直选、Esc 取消与无结果回退自定义端点", () => {
  const dom = new JSDOM(readFileSync(new URL("../src/options/options.html", import.meta.url), "utf8"));
  const doc = dom.window.document;
  const g = globalThis as Record<string, unknown>;
  const previous = Object.fromEntries(["window", "document", "Event", "KeyboardEvent", "MouseEvent"].map((k) => [k, g[k]]));
  Object.assign(g, {
    window: dom.window,
    document: doc,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
  });
  try {
    assert.equal(doc.querySelector(".provider-search-options"), null, "不再使用折叠在下拉框下方的独立搜索块");
    const trigger = doc.getElementById("provider-trigger") as HTMLButtonElement;
    const triggerValue = doc.getElementById("provider-trigger-value")!;
    const menu = doc.getElementById("provider-menu")!;
    const search = doc.getElementById("provider-search") as HTMLInputElement;
    const listbox = doc.getElementById("provider-listbox")!;
    assert.equal(menu.firstElementChild?.contains(search), true, "搜索框位于展开列表面板顶部");
    assert.equal(menu.lastElementChild, listbox, "选项列表紧跟在顶部搜索栏下方");

    const picker = setupProviderPicker({
      search,
      list: doc.getElementById("provider") as HTMLSelectElement,
      protocol: doc.getElementById("protocol") as HTMLSelectElement,
      baseUrl: doc.getElementById("baseUrl") as HTMLInputElement,
      model: doc.getElementById("model") as HTMLInputElement,
      models: doc.getElementById("model-list") as HTMLDataListElement,
      doc: doc.getElementById("provider-doc") as HTMLAnchorElement,
      apiKey: doc.getElementById("apiKey") as HTMLInputElement,
    });
    picker.show({ provider: "", protocol: "openai", baseUrl: "", model: "" });
    assert.equal(menu.hidden, true);
    assert.equal(triggerValue.textContent, "Choose a provider");
    assert.equal(triggerValue.classList.contains("is-placeholder"), true);

    // 点击触发器展开面板并自动聚焦顶部搜索框
    trigger.click();
    assert.equal(menu.hidden, false);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(doc.activeElement, search);

    // 输入中文别名筛选并按回车直选第一项
    search.value = "智谱";
    search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const zhipuOpts = [...listbox.querySelectorAll<HTMLElement>("[role=option]")];
    assert.deepEqual(zhipuOpts.map((o) => o.dataset.value), ["zhipuai", "custom"]);
    assert.equal(zhipuOpts[0]!.classList.contains("is-active"), true);
    search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(menu.hidden, true);
    assert.equal(picker.provider(), "zhipuai");
    assert.equal(triggerValue.textContent, findProvider("zhipuai")!.name);
    assert.equal(triggerValue.classList.contains("is-placeholder"), false);

    // 再次展开时清空上次搜索词，高亮已选项；输入无匹配词后按 Esc 不改动已选服务商
    trigger.click();
    assert.equal(search.value, "");
    assert.equal(listbox.querySelector(".provider-option.is-active")?.getAttribute("data-value"), "zhipuai");
    search.value = "不存在的服务商zzzz";
    search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(listbox.querySelector(".provider-empty")?.textContent, "No matching providers");
    const fallbackOpts = [...listbox.querySelectorAll<HTMLElement>("[role=option]")];
    assert.deepEqual(fallbackOpts.map((o) => o.dataset.value), ["custom"]);
    search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(menu.hidden, true);
    assert.equal(picker.provider(), "zhipuai");

    // 展开后用方向键切换到下一项并点击外部区域关闭
    trigger.click();
    search.value = "openai";
    search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    search.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const activeAfterDown = listbox.querySelector<HTMLElement>(".provider-option.is-active");
    assert.notEqual(activeAfterDown?.dataset.value, "openai");
    doc.querySelector("h1")!.click();
    assert.equal(menu.hidden, true);
  } finally {
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
  }
});
