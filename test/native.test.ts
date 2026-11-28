import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { captureVisible, recognizeNative, installNative, hostHooks, onHostVisibility, onHostInsets, visibleViewport, nativeFetch } from "../src/app/native.ts";
import { cleanOcrLines } from "../src/lib/ocrText.ts";

const g = globalThis as Record<string, unknown>;
const savedWindow = g["window"];
beforeEach(() => { g["window"] = {}; installNative(); });
afterEach(() => { if (savedWindow === undefined) delete g["window"]; else g["window"] = savedWindow; });

test("截图回调按 id 匹配，乱序、重复和未知回调不串线", async () => {
  const ids: string[] = [];
  window.Native = { captureStart(id) { assert.equal(this, window.Native); ids.push(id); } };
  const first = captureVisible(), second = captureVisible();
  window.__fsCapture!.done("unknown", "无关");
  window.__fsCapture!.done(ids[1]!, "第二帧");
  window.__fsCapture!.error(ids[1]!, "迟到错误");
  window.__fsCapture!.done(ids[0]!, "第一帧");
  assert.deepEqual(await Promise.all([first, second]), ["第一帧", "第二帧"]);
});

test("识别传 PNG，解析段界，并把 ML Kit 置信度换算给共用清洗器", async () => {
  window.Native = { ocrStart(id, png) {
    assert.equal(this, window.Native); assert.equal(png, "cG5n");
    window.__fsOcr!.done(id, JSON.stringify([
      { text: "First", confidence: 0.95 }, { text: "noise", confidence: 0.2 }, { text: "" }, { text: "Second" },
    ]));
  } };
  const lines = await recognizeNative("cG5n");
  assert.deepEqual(lines, [{ text: "First", confidence: 95 }, { text: "noise", confidence: 20 }, { text: "" }, { text: "Second" }]);
  assert.equal(cleanOcrLines(lines), "First\nSecond");
});

test("缺宿主或老宿主缺方法时拒绝截图和识别", async () => {
  for (const bridge of [undefined, {}]) {
    window.Native = bridge;
    await assert.rejects(captureVisible(), /Update the app to use screenshot translation/);
    await assert.rejects(recognizeNative("png"), /Update the app to use screenshot translation/);
  }
});

test("宿主失败回调和同步抛错都拒绝，之后仍能重试", async () => {
  window.Native = {
    captureStart(id) { window.__fsCapture!.error(id, "截图失败"); },
    ocrStart(id) { window.__fsOcr!.error(id, "识别失败"); },
  };
  await assert.rejects(captureVisible(), /截图失败/);
  await assert.rejects(recognizeNative("png"), /识别失败/);
  window.Native = {
    captureStart() { throw new Error("截图同步失败"); },
    ocrStart() { throw new Error("识别同步失败"); },
  };
  await assert.rejects(captureVisible(), /截图同步失败/);
  await assert.rejects(recognizeNative("png"), /识别同步失败/);
  window.Native = {
    captureStart(id) { window.__fsCapture!.done(id, "新截图"); },
    ocrStart(id) { window.__fsOcr!.done(id, "[]"); },
  };
  assert.equal(await captureVisible(), "新截图");
  assert.deepEqual(await recognizeNative("png"), []);
});

test("识别坏 JSON 或错误行结构都拒绝", async () => {
  for (const json of ["{", "null", "{}", '[null]', '[{"text":3}]', '[{"text":"hello","confidence":"高"}]']) {
    window.Native = { ocrStart(id) { window.__fsOcr!.done(id, json); } };
    await assert.rejects(recognizeNative("png"));
  }
});

test("宿主说「看不见了」：页面之外登记的先听到，再轮到页面自己那一格——阅读器当场结算，那时同步引擎得已经知道", () => {
  const heard: string[] = [];
  const prior = hostHooks.visibility;
  onHostVisibility((v) => heard.push(`engine:${v}`));
  // 阅读器会把这一格整个换掉；另外登记的不受影响
  hostHooks.visibility = (v) => heard.push(`page:${v}`);
  try {
    window.__fsHost!.visibility(false);
    window.__fsHost!.visibility(true);
    assert.deepEqual(heard, ["engine:false", "page:false", "engine:true", "page:true"]);
  } finally { hostHooks.visibility = prior; }
});

test("模型请求选择不会跟跳转的原生入口；旧宿主 fail closed，文章 GET 保持原行为", async () => {
  let ordinary = 0, safe = 0;
  window.Native = {
    httpAbort() {},
    httpStart(id) { ordinary++; window.__fsHttp!.head(id, 204, "", "{}"); window.__fsHttp!.end(id); },
    httpStartNoRedirect(id) { safe++; window.__fsHttp!.head(id, 204, "", "{}"); window.__fsHttp!.end(id); },
  };
  await nativeFetch("https://model.example/v1/messages", { method: "POST", redirect: "error" });
  await nativeFetch("https://article.example/");
  assert.deepEqual([ordinary, safe], [1, 1]);
  delete window.Native.httpStartNoRedirect;
  await assert.rejects(nativeFetch("https://model.example/v1/messages", { redirect: "error" }), /Update the app to send model requests securely/);
  assert.deepEqual([ordinary, safe], [1, 1], "绝不退回会跟跳转的旧宿主方法");
});

test("软键盘与安全区：兼容旧四元组，同时正确融合宿主 IME 高度与 visualViewport 且不重复扣减", () => {
  Object.assign(window, { innerHeight: 844, visualViewport: { height: 844, offsetTop: 0 } });
  let updates = 0;
  const off = onHostInsets(() => { updates++; });
  try {
    window.__fsHost!.insets("24,0,24,0");
    assert.equal(updates, 1);
    assert.deepEqual(visibleViewport(), { top: 0, height: 844, bottomInset: 0, keyboardOpen: false });

    // Android 15+ 旧版 WebView：visualViewport 不缩小，靠宿主量出的软键盘顶边抬起输入栏
    window.__fsHost!.insets("24,0,0,0,320,524");
    assert.equal(updates, 2);
    assert.deepEqual(visibleViewport(), { top: 0, height: 524, bottomInset: 320, keyboardOpen: true });

    // 新版 Chromium WebView：宿主与 visualViewport 同时报键盘，不得重复扣减成 204
    Object.assign(window, { visualViewport: { height: 524, offsetTop: 0 } });
    assert.deepEqual(visibleViewport(), { top: 0, height: 524, bottomInset: 320, keyboardOpen: true });

    // 聚焦瞬间若浏览器平移了 visualViewport，仍对齐屏幕上键盘上方的那 524px
    Object.assign(window, { visualViewport: { height: 524, offsetTop: 320 } });
    assert.deepEqual(visibleViewport(), { top: 320, height: 524, bottomInset: 0, keyboardOpen: true });

    // 软键盘收起后完整还原
    Object.assign(window, { visualViewport: { height: 844, offsetTop: 0 } });
    window.__fsHost!.insets("24,0,24,0,0,0");
    assert.deepEqual(visibleViewport(), { top: 0, height: 844, bottomInset: 0, keyboardOpen: false });
  } finally {
    off();
  }
});
