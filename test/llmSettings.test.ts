import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { DEFAULT_LLM, DEFAULT_SETTINGS, type LlmConfig, type LlmConfigPatch } from "../src/types.ts";
import { freshState, installStorage, memoryDriver } from "../src/sync/storage.ts";
import { getLlmConfig, getQaLlmConfig, redactLlmConfig, setLlmConfig } from "../src/core/background/llm.ts";

test("设置页与后台共同保护原 Key 和同意状态：保存失败不测试，旧无效地址仍可撤回同意，多家提供商来回切换无需重配", async () => {
  const dom = new JSDOM(readFileSync(new URL("../src/options/options.html", import.meta.url), "utf8"), { url: "https://extension.example/options.html" });
  const doc = dom.window.document;
  // 与模型无关的同步表单不启动轮询。
  doc.getElementById("sync-settings")?.remove();
  const g = globalThis as Record<string, unknown>;
  const previous = Object.fromEntries(["window", "document", "Event", "location", "chrome"].map(k => [k, g[k]]));
  Object.assign(g, { window: dom.window, document: doc, Event: dom.window.Event, location: dom.window.location });
  const initial = { ...DEFAULT_LLM, provider: "custom", protocol: "openai", baseUrl: "https://model.example/v1", model: "test", apiKey: "synthetic-ui-key" };
  const driver = memoryDriver(freshState({ llm: initial }));
  installStorage(driver);
  let saves = 0, tests = 0;
  let failSave: false | "reply" | "throw" = false;
  g["chrome"] = { runtime: { sendMessage: async (m: { type: string; config: LlmConfigPatch }) => {
    switch (m.type) {
      case "settings:get": return DEFAULT_SETTINGS;
      case "llm:get": {
        const cfg = await getLlmConfig();
        return redactLlmConfig(cfg);
      }
      case "llm:set":
        saves++;
        if (failSave === "throw") throw new Error("synthetic transport failure");
        if (failSave === "reply") return { ok: false, error: "synthetic save failure" };
        await setLlmConfig(m.config);
        return { ok: true };
      case "llm:usage": return { requests: 0 };
      case "llm:test": tests++; return { ok: true, model: "test" };
      case "llm:log": return { failures: [], timings: [], translations: [], fetches: [], errors: [], usage: { days: {} } };
      default: return {};
    }
  } } };
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  const input = (id: string, value: string) => { (doc.getElementById(id) as HTMLInputElement).value = value; doc.getElementById(id)!.dispatchEvent(new dom.window.Event("input")); };
  const save = async () => { (doc.getElementById("save") as HTMLButtonElement).click(); await tick(); };
  const consent = async (action: "agree" | "revoke") => {
    (doc.getElementById(`consent-${action}`) as HTMLButtonElement).click();
    await tick();
  };
  const assertConsent = (expected: boolean) => {
    assert.equal(doc.getElementById("consent")!.hidden, expected);
    assert.equal(doc.getElementById("consent-state")!.hidden, !expected);
  };
  try {
    assert.equal(doc.getElementById("savebar")!.hidden, true, "首屏未加载完设置前隐藏保存栏，避免闪烁");
    await import("../src/options/form.ts");
    assert.equal(doc.getElementById("savebar")!.hidden, true, "异步读取返回前保持隐藏保存栏");
    await tick();
    assert.equal((doc.getElementById("apiKey") as HTMLInputElement).value, "", "原密钥不回显到设置页");
    input("baseUrl", "HTTPS://MODEL.EXAMPLE:443/v2");
    await save();
    assert.equal(saves, 1);
    assert.equal((await getLlmConfig()).apiKey, initial.apiKey);
    input("baseUrl", "https://model.example:8443/v2");
    await save();
    assert.equal(saves, 1);
    assert.match(doc.getElementById("llm-status")!.textContent!, /The endpoint changed/);
    input("apiKey", initial.apiKey); // 模拟自动回填/过时 UI 带回旧值，后台仍必须拒绝继承。
    await save();
    assert.equal((await getLlmConfig()).apiKey, "");
    input("apiKey", "synthetic-ui-new-key");
    await save();
    assert.equal((await getLlmConfig()).apiKey, "synthetic-ui-new-key");
    input("baseUrl", "http://model.example/v2");
    const beforeInvalid = saves;
    await save();
    assert.equal(saves, beforeInvalid);
    assert.match(doc.getElementById("llm-status")!.textContent!, /HTTPS/);
    const beforeFailure = await driver.read();
    input("baseUrl", "https://model.example:8443/v3");
    failSave = "reply";
    await save();
    assert.match(doc.getElementById("llm-status")!.textContent!, /Could not save: synthetic save failure/);
    assert.deepEqual(await driver.read(), beforeFailure);
    failSave = "throw";
    await save();
    assert.match(doc.getElementById("llm-status")!.textContent!, /Could not save: synthetic transport failure/);
    assert.deepEqual(await driver.read(), beforeFailure);
    assert.equal(tests, 0, "未同意和保存失败都不能触发测试请求");

    // 带着模型草稿同意时，先保存选中的连接；保存失败不得授予同意。
    assertConsent(false);
    for (const failure of ["reply", "throw"] as const) {
      failSave = failure;
      await consent("agree");
      assert.match(doc.getElementById("llm-status")!.textContent!, /Could not save: synthetic/);
      assertConsent(false);
      assert.deepEqual(await driver.read(), beforeFailure);
    }
    // 没有草稿时只改变同意状态，失败同样不能乐观地改变页面。
    (doc.getElementById("revert") as HTMLButtonElement).click();
    for (const failure of ["reply", "throw"] as const) {
      failSave = failure;
      await consent("agree");
      assert.match(doc.getElementById("llm-status")!.textContent!, /Could not save consent: synthetic/);
      assertConsent(false);
      assert.deepEqual(await driver.read(), beforeFailure);
    }
    failSave = false;
    await consent("agree");
    assertConsent(true);
    assert.ok((await getLlmConfig()).consentAt);
    const agreed = await driver.read();
    input("model", "unsaved-model-after-consent");
    for (const failure of ["reply", "throw"] as const) {
      failSave = failure;
      await save();
      assert.match(doc.getElementById("llm-status")!.textContent!, /Could not save: synthetic/);
      assertConsent(true);
      assert.deepEqual(await driver.read(), agreed);
      await consent("revoke");
      assert.match(doc.getElementById("llm-status")!.textContent!, /Could not withdraw consent: synthetic/);
      assertConsent(true);
      assert.deepEqual(await driver.read(), agreed);
    }
    assert.equal(tests, 0, "已经同意时保存失败也不能触发测试请求");
    failSave = false;
    (doc.getElementById("revert") as HTMLButtonElement).click();
    // 模拟升级前存下的公网 HTTP 和不可解析地址；撤回不得连带保存表单里的其它内容。
    for (const baseUrl of ["http://model.example/v1", "not a URL"]) {
      await driver.update(s => { s.data.llm = { ...initial, consentAt: 1, baseUrl }; });
      const previousConfig = await getLlmConfig();
      await consent("revoke");
      assertConsent(false);
      assert.deepEqual(await getLlmConfig(), { ...previousConfig, consentAt: null });
      assert.equal(doc.getElementById("llm-status")!.textContent, "");
      await consent("agree");
      assert.match(doc.getElementById("llm-status")!.textContent!, /Could not save consent/);
      assertConsent(false);
      assert.equal((await getLlmConfig()).consentAt, null, "无效地址不能重新启用");
      // 下一轮先恢复有效配置，在设置页上重新进入已同意状态。
      await driver.update(s => { s.data.llm = initial; });
      await consent("agree");
      assertConsent(true);
    }
    assert.equal(tests, 0, "同意/撤回本身不发送模型请求");

    // 多提供商切换：先配置 DeepSeek，再切换到 OpenAI 使用，之后切回 DeepSeek 可直接保存使用，无需重新填 Key 和模型
    const selectProvider = (id: string) => {
      const sel = doc.getElementById("provider") as HTMLSelectElement;
      sel.value = id;
      sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    };
    selectProvider("deepseek");
    assert.equal((doc.getElementById("apiKey") as HTMLInputElement).placeholder, "Not configured");
    input("model", "deepseek-chat");
    const thinkingSelect = doc.getElementById("thinking") as HTMLSelectElement;
    const effortSelect = doc.getElementById("thinkingEffort") as HTMLSelectElement;
    assert.equal(thinkingSelect.disabled, false, "deepseek-chat 支持开启或关闭思考");
    assert.equal(effortSelect.disabled, true, "deepseek-chat 不支持选择思考强度时禁用下拉框");
    assert.match(effortSelect.title, /does not support configuring thinking effort/);
    assert.equal(doc.getElementById("thinking-effort-wrap")!.title, effortSelect.title, "外层包裹同步悬停提示，确保禁用态下也能显示说明");
    thinkingSelect.value = "disabled";
    thinkingSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    input("apiKey", "sk-deepseek-key");
    await save();
    assert.equal((await getLlmConfig()).provider, "deepseek");
    assert.equal((await getLlmConfig()).model, "deepseek-chat");
    assert.equal((await getLlmConfig()).apiKey, "sk-deepseek-key");
    assert.equal((await getLlmConfig()).thinking, "disabled");
    assert.equal((await getLlmConfig()).thinkingEffort, "default");

    // 切换到还没配过的 OpenAI：必须填 OpenAI 的 Key，不能把 DeepSeek 的 Key 或思考设置带过去
    selectProvider("openai");
    assert.equal((doc.getElementById("model") as HTMLInputElement).value, "");
    assert.equal((doc.getElementById("apiKey") as HTMLInputElement).placeholder, "Not configured");
    assert.equal(thinkingSelect.value, "default");
    assert.equal(effortSelect.value, "default");
    input("model", "gpt-4.1-mini");
    assert.equal(thinkingSelect.disabled, true, "纯非推理模型禁用思考开关");
    assert.match(thinkingSelect.title, /does not support thinking mode/);
    assert.equal(effortSelect.disabled, true, "纯非推理模型禁用思考强度");
    assert.match(effortSelect.title, /does not support configuring thinking effort/);
    const savesBeforeMissingKey = saves;
    await save();
    assert.equal(saves, savesBeforeMissingKey, "切到未配置的新提供商时不填 Key 不能直接沿用上一家的 Key");
    assert.match(doc.getElementById("llm-status")!.textContent!, /The endpoint changed/);
    input("model", "gpt-5.6");
    assert.equal(thinkingSelect.disabled, false);
    assert.equal(effortSelect.disabled, false);
    assert.equal(effortSelect.title, "");
    thinkingSelect.value = "enabled";
    thinkingSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    effortSelect.value = "high";
    effortSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    // 切到关闭思考时强度禁用并附悬停说明，再切回开启时恢复刚选的强度
    thinkingSelect.value = "disabled";
    thinkingSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(effortSelect.disabled, true);
    assert.match(effortSelect.title, /while thinking is disabled/);
    thinkingSelect.value = "enabled";
    thinkingSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(effortSelect.disabled, false);
    assert.equal(effortSelect.value, "high");
    input("apiKey", "sk-openai-key");
    await save();
    assert.equal((await getLlmConfig()).provider, "openai");
    assert.equal((await getLlmConfig()).model, "gpt-5.6");
    assert.equal((await getLlmConfig()).apiKey, "sk-openai-key");
    assert.equal((await getLlmConfig()).thinking, "enabled");
    assert.equal((await getLlmConfig()).thinkingEffort, "high");

    // 使用一段时间后再切回 DeepSeek：模型、地址、思考设置自动带出，Key 显示已配置，直接点保存即可恢复使用
    selectProvider("deepseek");
    assert.equal((doc.getElementById("model") as HTMLInputElement).value, "deepseek-chat");
    assert.equal((doc.getElementById("baseUrl") as HTMLInputElement).value, "https://api.deepseek.com");
    assert.equal(thinkingSelect.value, "disabled");
    assert.equal(effortSelect.disabled, true);
    assert.equal((doc.getElementById("apiKey") as HTMLInputElement).value, "");
    assert.equal((doc.getElementById("apiKey") as HTMLInputElement).placeholder, "Configured; leave blank to keep it");
    await save();
    const backToDeepseek = await getLlmConfig();
    assert.equal(backToDeepseek.provider, "deepseek");
    assert.equal(backToDeepseek.baseUrl, "https://api.deepseek.com");
    assert.equal(backToDeepseek.model, "deepseek-chat");
    assert.equal(backToDeepseek.apiKey, "sk-deepseek-key");
    assert.equal(backToDeepseek.thinking, "disabled");
    assert.equal(backToDeepseek.thinkingEffort, "default");

    // 再切回 OpenAI 同样自动带出思考开启与 high 强度
    selectProvider("openai");
    assert.equal((doc.getElementById("model") as HTMLInputElement).value, "gpt-5.6");
    assert.equal((doc.getElementById("baseUrl") as HTMLInputElement).value, "https://api.openai.com/v1");
    assert.equal(thinkingSelect.value, "enabled");
    assert.equal(effortSelect.disabled, false);
    assert.equal(effortSelect.value, "high");
    assert.equal((doc.getElementById("apiKey") as HTMLInputElement).placeholder, "Configured; leave blank to keep it");
    await save();
    const backToOpenai = await getLlmConfig();
    assert.equal(backToOpenai.provider, "openai");
    assert.equal(backToOpenai.model, "gpt-5.6");
    assert.equal(backToOpenai.apiKey, "sk-openai-key");
    assert.equal(backToOpenai.thinking, "enabled");
    assert.equal(backToOpenai.thinkingEffort, "high");
    assert.equal((await getQaLlmConfig()).model, "gpt-5.6", "未开启独立问答模型时默认沿用翻译模型");

    // 启用独立问答模型：默认自动选中当前服务商并可复用其已配 Key，且模型与思考设置互不覆盖
    const qaEnabled = doc.getElementById("qaEnabled") as HTMLInputElement;
    const qaPanel = doc.getElementById("qa-panel")!;
    const qaProvider = doc.getElementById("qa-provider") as HTMLSelectElement;
    const qaApiKey = doc.getElementById("qa-apiKey") as HTMLInputElement;
    const qaThinking = doc.getElementById("qa-thinking") as HTMLSelectElement;
    const qaEffort = doc.getElementById("qa-thinkingEffort") as HTMLSelectElement;
    assert.equal(qaPanel.hidden, true);
    qaEnabled.checked = true;
    qaEnabled.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(qaPanel.hidden, false);
    assert.equal(qaProvider.value, "openai", "首次打开独立问答配置时自动选中当前服务商");
    assert.match(qaApiKey.placeholder, /leave blank to reuse it/);
    input("qa-model", "MiniMax-M3");
    assert.equal(qaEffort.disabled, true, "问答模型同样按模型能力禁用不支持的思考强度");
    assert.match(qaEffort.title, /does not support configuring thinking effort/);
    input("qa-model", "o3-mini");
    assert.equal(qaEffort.disabled, false);
    qaThinking.value = "enabled";
    qaThinking.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    qaEffort.value = "max";
    qaEffort.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    // 同时把翻译模型改成关闭思考的轻量档位，验证同一服务商下两份模型与思考参数各自独立、共享同一把 Key
    thinkingSelect.value = "disabled";
    thinkingSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await save();
    const primarySaved = await getLlmConfig();
    const qaResolved = await getQaLlmConfig();
    assert.equal(primarySaved.provider, "openai");
    assert.equal(primarySaved.model, "gpt-5.6");
    assert.equal(primarySaved.thinking, "disabled");
    assert.equal(qaResolved.provider, "openai");
    assert.equal(qaResolved.model, "o3-mini");
    assert.equal(qaResolved.apiKey, "sk-openai-key", "同一服务商留空 Key 自动复用已保存的 Key");
    assert.equal(qaResolved.thinking, "enabled");
    assert.equal(qaResolved.thinkingEffort, "max");
    assert.equal(redactLlmConfig(primarySaved).qa.apiKey, "", "问答模型密钥同样不回显");
    assert.equal(redactLlmConfig(primarySaved).qa.apiKeySet, true);

    // 问答切到尚未配过 Key 的不同服务商（Anthropic）：必须填新 Key，绝不沿用 OpenAI 的 Key
    qaProvider.value = "anthropic";
    qaProvider.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(qaApiKey.placeholder, "Not configured");
    input("qa-model", "claude-sonnet-5-5");
    const beforeMissingQaKey = saves;
    await save();
    assert.equal(saves, beforeMissingQaKey, "问答切换到不同服务商时不填 Key 不能通过保存");
    assert.match(doc.getElementById("llm-status")!.textContent!, /Q&A provider/);
    input("qa-apiKey", "sk-ant-qa-key");
    qaThinking.value = "enabled";
    qaThinking.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    qaEffort.value = "high";
    qaEffort.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await save();
    const crossProviderQa = await getQaLlmConfig();
    assert.equal((await getLlmConfig()).provider, "openai");
    assert.equal(crossProviderQa.provider, "anthropic");
    assert.equal(crossProviderQa.protocol, "anthropic");
    assert.equal(crossProviderQa.model, "claude-sonnet-5-5");
    assert.equal(crossProviderQa.apiKey, "sk-ant-qa-key");
    assert.equal(crossProviderQa.thinking, "enabled");
    assert.equal(crossProviderQa.thinkingEffort, "high");

    // 关闭独立问答模型后回退到翻译模型，再打开时原先存下的问答配置仍在
    qaEnabled.checked = false;
    qaEnabled.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(qaPanel.hidden, true);
    await save();
    assert.equal((await getQaLlmConfig()).provider, "openai");
    assert.equal((await getQaLlmConfig()).model, "gpt-5.6");
    assert.equal((await getLlmConfig()).qa?.model, "claude-sonnet-5-5", "关闭开关保留已存的问答模型配置以便日后重新启用");
  } finally {
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete g[key]; else g[key] = value;
    }
  }
});
