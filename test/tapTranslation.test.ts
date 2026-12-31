import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { textRangeAtPoint } from "../src/features/translation/tapTranslation.ts";
import { SelectionTranslator, paragraphContext } from "../src/features/translation/selection.ts";
import { DEFAULT_SETTINGS, type TranslateRequest } from "../src/types.ts";

const dom = new JSDOM("<!doctype html><body></body>", { url: "https://example.com" });
const realAttach = dom.window.Element.prototype.attachShadow;
dom.window.Element.prototype.attachShadow = function attachShadow(init: ShadowRootInit): ShadowRoot {
  return realAttach.call(this, { ...init, mode: "open" });
};
Object.assign(globalThis, { window: dom.window, document: dom.window.document, Node: dom.window.Node,
  Element: dom.window.Element, DOMRect: dom.window.DOMRect,
  chrome: { runtime: { getURL: (path: string) => `chrome-extension://test/${path}` } } });
// JSDOM 无排版引擎，用每字 10px 的行内布局模拟实际命中与空白。
const rect = new dom.window.DOMRect(0, 20, 100, 20);
dom.window.Range.prototype.getBoundingClientRect = () => rect;
dom.window.Range.prototype.getClientRects = function() {
  return [new dom.window.DOMRect(this.startOffset * 10, 20, 10, 20)] as unknown as DOMRectList;
};
let hitNode: Node;
(document as Document & { caretRangeFromPoint: (x: number, y: number) => Range }).caretRangeFromPoint = x => {
  const range = document.createRange();
  range.setStart(hitNode, Math.min(Math.floor(x / 10), hitNode.textContent!.length));
  range.collapse(true);
  return range;
};
let root: HTMLElement;
let translator: SelectionTranslator;
let requests: TranslateRequest[];
let signals: AbortSignal[];

beforeEach(() => {
  document.body.innerHTML = '<div id="article"><p>Hello <em>world</em>! Stay curious.</p><p>Next paragraph.</p><a href="#next">Link</a><button>Button</button><input value="Edit"></div><button id="outside">Outside</button>';
  root = document.getElementById("article")!;
  hitNode = root.querySelector("em")!.firstChild!;
  requests = [];
  signals = [];
  translator = new SelectionTranslator({
    tapRoot: root, articleId: "article", articleTitle: "Title", url: "https://example.com",
    settings: () => DEFAULT_SETTINGS, contextOf: paragraphContext,
    recognize: async () => ({ ok: false, error: "unused" }),
    translate: async (req, _partial, signal) => {
      requests.push(req);
      signals.push(signal);
      return new Promise(() => {});
    },
    ask: async () => ({ ok: true, text: "" }), warm: () => {}, openOptions: () => {},
  });
  translator.start();
});
afterEach(() => translator.stop());

function pointer(type: string, target: Element = hitNode.parentElement!, x = 15, extra: Record<string, unknown> = {}): void {
  const event = new dom.window.MouseEvent(type, { bubbles: true, clientX: x, clientY: 25, button: 0 });
  Object.defineProperties(event, Object.fromEntries(Object.entries({ pointerId: 1, isPrimary: true, pointerType: "touch", ...extra })
    .map(([key, value]) => [key, { value }])));
  target.dispatchEvent(event);
}
function tap(): void { pointer("pointerdown"); pointer("pointerup"); }

test("命中单词、跨内联标签的整句，并区分相邻句子与段落", () => {
  assert.equal(textRangeAtPoint(root, 15, 25, "word")?.toString(), "world");
  assert.equal(textRangeAtPoint(root, 15, 25, "sentence")?.toString(), "Hello world!");
  hitNode = root.querySelector("p")!.lastChild!;
  assert.equal(textRangeAtPoint(root, 35, 25, "sentence")?.toString(), "Stay curious.");
  hitNode = root.querySelectorAll("p")[1]!.firstChild!;
  assert.equal(textRangeAtPoint(root, 15, 25, "sentence")?.toString(), "Next paragraph.");
});

test("保留缩写撇号、连字符、跨内联节点的词，br 不拼成整句", () => {
  root.innerHTML = "<p>We can't re-<em>enter</em>.<br>Try again.</p>";
  hitNode = root.querySelector("p")!.firstChild!;
  assert.equal(textRangeAtPoint(root, 45, 25, "word")?.toString(), "can't");
  hitNode = root.querySelector("em")!.firstChild!;
  assert.equal(textRangeAtPoint(root, 15, 25, "word")?.toString(), "re-enter");
  hitNode = root.querySelector("p")!.lastChild!;
  assert.equal(textRangeAtPoint(root, 15, 25, "sentence")?.toString(), "Try again.");
});

test("空白、标点和正文外内容不触发点词", () => {
  assert.equal(textRangeAtPoint(root, 1000, 25, "word"), null);
  hitNode = root.querySelector("p")!.firstChild!;
  assert.equal(textRangeAtPoint(root, 55, 25, "word"), null);
  hitNode = root.querySelector("p")!.lastChild!;
  assert.equal(textRangeAtPoint(root, 5, 25, "word"), null);
  hitNode = document.getElementById("outside")!.firstChild!;
  assert.equal(textRangeAtPoint(root, 15, 25, "word"), null);
});

test("单击等待双击窗口后只请求单词，携带段落语境", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap();
  t.mock.timers.tick(149);
  assert.equal(requests.length, 0);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.text, "world");
  assert.equal(requests[0]!.kind, "word");
  assert.equal(requests[0]!.context, "Hello world! Stay curious.");
});

test("双击只请求当前句子，合成 mouseup / selectionchange 不重复翻译", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap();
  t.mock.timers.tick(100);
  tap();
  for (const type of ["mousedown", "mouseup", "click", "dblclick", "selectionchange"]) {
    hitNode.parentElement!.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true }));
  }
  t.mock.timers.tick(1000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.text, "Hello world!");
  assert.equal(requests[0]!.kind, "sentence", "短句也不能进词组复习队列");
  assert.equal(signals[0]!.aborted, false);
});

test("第二次落指后不抢先发单词请求", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap();
  t.mock.timers.tick(140);
  pointer("pointerdown");
  t.mock.timers.tick(100);
  assert.equal(requests.length, 0);
  pointer("pointerup");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.kind, "sentence");
});

test("明确点击单字母 I 也翻译", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  root.innerHTML = "<p>I agree.</p>";
  hitNode = root.querySelector("p")!.firstChild!;
  pointer("pointerdown", hitNode.parentElement!, 5);
  pointer("pointerup", hitNode.parentElement!, 5);
  t.mock.timers.tick(150);
  assert.equal(requests[0]!.text, "I");
});

test("点文言字只取单字；双击取跨内联标签的整句，保留繁体", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  root.innerHTML = "<p>學而<em>時習之</em>，不亦說乎？有朋自遠方來。</p>";
  hitNode = root.querySelector("em")!.firstChild!;
  tap();
  t.mock.timers.tick(150);
  assert.equal(requests[0]!.text, "習");
  assert.equal(requests[0]!.kind, "word");
  assert.equal(requests[0]!.context, "學而時習之，不亦說乎？有朋自遠方來。");
  translator.dismiss();
  tap(); t.mock.timers.tick(100); tap(); t.mock.timers.tick(1000);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.text, "學而時習之，不亦說乎？");
  assert.equal(requests[1]!.kind, "sentence");
});

test("中英混排不把汉字粘在英文单词上，扩展区汉字保持完整", () => {
  root.innerHTML = "<p>读React文档。𠮷字。</p>";
  hitNode = root.querySelector("p")!.firstChild!;
  assert.equal(textRangeAtPoint(root, 5, 25, "word")?.toString(), "读");
  assert.equal(textRangeAtPoint(root, 15, 25, "word")?.toString(), "React");
  assert.equal(textRangeAtPoint(root, 95, 25, "word")?.toString(), "𠮷");
  assert.equal(textRangeAtPoint(root, 65, 25, "sentence")?.toString(), "读React文档。");
});

test("桌面划选文言单字和整句都发起请求，并保留段落语境", t => {
  translator.stop();
  translator = new SelectionTranslator({
    articleId: "article", articleTitle: "论语", url: "https://example.com",
    settings: () => DEFAULT_SETTINGS, contextOf: paragraphContext,
    recognize: async () => ({ ok: false, error: "unused" }),
    translate: async req => { requests.push(req); return new Promise(() => {}); },
    ask: async () => ({ ok: true, text: "" }), warm: () => {}, openOptions: () => {},
  });
  translator.start();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  root.innerHTML = "<p>學而時習之，不亦說乎？</p>";
  const node = root.querySelector("p")!.firstChild!;
  for (const [start, end, expectedKind] of [[8, 9, "word"], [0, node.textContent!.length, "sentence"]] as const) {
    const range = document.createRange();
    range.setStart(node, start); range.setEnd(node, end);
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    document.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true, button: 0 }));
    t.mock.timers.tick(160);
    assert.equal(requests.at(-1)!.text, range.toString());
    assert.equal(requests.at(-1)!.kind, expectedKind);
    assert.equal(requests.at(-1)!.context, node.textContent);
  }
  assert.equal(requests.length, 2);
  window.getSelection()!.removeAllRanges();
});

test("滚动、拖动、长按、取消手势和多指触摸不触发翻译", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap(); document.dispatchEvent(new dom.window.Event("scroll"));
  t.mock.timers.tick(500);
  pointer("pointerdown"); pointer("pointermove", hitNode.parentElement!, 40); pointer("pointerup");
  pointer("pointerdown"); t.mock.timers.tick(600); pointer("pointerup");
  pointer("pointerdown"); pointer("pointercancel"); pointer("pointerup");
  pointer("pointerdown"); pointer("pointerdown", hitNode.parentElement!, 15, { isPrimary: false, pointerId: 2 }); pointer("pointerup");
  t.mock.timers.tick(1000);
  assert.equal(requests.length, 0);
});

test('native selection cancels pending taps and remains available for the context menu', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  tap();
  const range = document.createRange(); range.selectNodeContents(root.querySelector('p')!);
  const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  t.mock.timers.tick(1000);
  tap(); t.mock.timers.tick(1000);
  const context = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  root.dispatchEvent(context);
  assert.equal(context.defaultPrevented, false);
  assert.equal(requests.length, 0);
  assert.equal(selection.toString(), 'Hello world! Stay curious.');
  selection.removeAllRanges();
  tap(); t.mock.timers.tick(150);
  assert.equal(requests.length, 1, 'tap translation resumes after native selection ends');
});

test("链接、按钮、输入框和点击外部不会触发待处理翻译", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const target of root.querySelectorAll("a, button, input")) {
    pointer("pointerdown", target); pointer("pointerup", target);
    t.mock.timers.tick(500);
  }
  tap();
  document.getElementById("outside")!.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
  t.mock.timers.tick(500);
  assert.equal(requests.length, 0);
});

test("停止时取消单击等待、卸载监听，重新启动不叠加请求", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap(); translator.stop(); t.mock.timers.tick(500);
  tap(); t.mock.timers.tick(500);
  assert.equal(requests.length, 0);
  translator.start(); translator.start(); tap(); t.mock.timers.tick(150);
  assert.equal(requests.length, 1);
  translator.stop();
  assert.equal(signals[0]!.aborted, true);
});

/* ---- 浮层开着时，点浮层外面只关浮层 ---- */

const popover = (): Element | null => document.getElementById("lectern-popover");

test("浮层开着时点正文里的词：这一下只关浮层、不发请求；关掉之后再点才翻译", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap(); t.mock.timers.tick(1000);
  assert.ok(popover(), "点词出了浮层");
  tap(); t.mock.timers.tick(1000);
  assert.equal(popover(), null, "点在浮层外，浮层关掉");
  assert.equal(requests.length, 1, "关浮层的这一下不翻译");
  assert.equal(signals[0]!.aborted, true, "在途的请求一并掐掉");
  tap(); t.mock.timers.tick(150);
  assert.equal(requests.length, 2, "浮层关了，再点照常翻译");
});

test("浮层开着时点正文空白处、链接、按钮，也都只关浮层", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const targets: Array<[Element, number]> = [[hitNode.parentElement!, 1000], [root.querySelector("a")!, 15], [root.querySelector("button")!, 15]];
  for (const [target, x] of targets) {
    tap(); t.mock.timers.tick(1000);
    assert.ok(popover());
    pointer("pointerdown", target, x); pointer("pointerup", target, x);
    t.mock.timers.tick(1000);
    assert.equal(popover(), null, `点在 ${target.tagName} 上也要关浮层`);
  }
  assert.equal(requests.length, 3, "只有开浮层的那三下发了请求");
});

test("浮层开着时双击：第一下关浮层，紧跟着的第二下不算新的点词", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap(); t.mock.timers.tick(1000);
  tap(); t.mock.timers.tick(100); tap();
  t.mock.timers.tick(1000);
  assert.equal(popover(), null);
  assert.equal(requests.length, 1, "既不翻单词，也不翻整句");
});

test("点浮层本身不关；正文外（顶栏这类）照旧按下就关", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  tap(); t.mock.timers.tick(1000);
  popover()!.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
  assert.ok(popover(), "按钮都在浮层里，点它不能关");
  document.getElementById("outside")!.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
  assert.equal(popover(), null);
});

test("轻点单字通过系统智能选词与内置分词识别连词，支持单字原地快切，且绝不触碰原生 selection", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  root.innerHTML = "<p>先帝中道<em>崩殂</em>，今天下三分，水之積也不厚，有贤良方正与贡举，落英繽紛。</p>";
  const fullP = root.querySelector("p")!;
  const firstText = fullP.firstChild!;
  const emText = fullP.querySelector("em")!.firstChild!;
  const restText = fullP.lastChild!;

  // 1. 点击「殂」（emText 下标 1 -> x=15）自动连词取「崩殂」并按 phrase 入队，同时保持原生 selection 为折叠/空
  hitNode = emText;
  pointer("pointerdown", emText.parentElement!, 15);
  pointer("pointerup", emText.parentElement!, 15);
  t.mock.timers.tick(150);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.text, "崩殂");
  assert.equal(requests[0]!.kind, "phrase");
  assert.equal(document.getSelection()!.isCollapsed, true, "点词不改动原生 selection");

  const hostBefore = popover();
  assert.ok(hostBefore?.shadowRoot);
  const chips = [...hostBefore!.shadowRoot!.querySelectorAll<HTMLButtonElement>(".unit-chip")];
  assert.deepEqual(chips.map(c => c.textContent), ["崩殂", "崩", "殂"]);

  // 2. 点击「殂」单字胶囊：不销毁浮层宿主，原地切到单字「殂」（kind="word"）
  chips[2]!.click();
  assert.equal(popover(), hostBefore, "原地切换单字不拆毁重建浮层宿主");
  assert.equal(signals[0]!.aborted, true, "上一条词组在途请求被中止");
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.text, "殂");
  assert.equal(requests[1]!.kind, "word");
  translator.dismiss();

  // 3. 古今跨界防粘连 + 正常双字词保留：「今天下」点「今」取「今」、点「天/下」取「天下」；「方正」保持连词；「也不」拆单字
  hitNode = restText; // "，今天下三分，水之積也不厚，有贤良方正与贡举，落英繽紛。"
  assert.equal(textRangeAtPoint(root, 15, 25, "word")?.toString(), "今");
  assert.equal(textRangeAtPoint(root, 25, 25, "word")?.toString(), "天下");
  assert.equal(textRangeAtPoint(root, 35, 25, "word")?.toString(), "天下");
  assert.equal(textRangeAtPoint(root, 105, 25, "word")?.toString(), "也");
  assert.equal(textRangeAtPoint(root, 115, 25, "word")?.toString(), "不");
  assert.equal(textRangeAtPoint(root, 175, 25, "word")?.toString(), "方正");
  assert.equal(textRangeAtPoint(root, 255, 25, "word")?.toString(), "繽紛");
  hitNode = firstText;
  assert.equal(textRangeAtPoint(root, 5, 25, "word")?.toString(), "先帝");

  // 4. 宿主注入 Native.suggestWord（Android TextClassifier）时，优先采纳系统模型识别出的词汇（如「贡举」）
  const win = dom.window as unknown as { Native?: { suggestWord?: (text: string, s: number, e: number) => string } };
  win.Native = {
    suggestWord: (line, s, e) => {
      const idx = line.indexOf("贡举");
      if (idx >= 0 && s >= idx && e <= idx + 2) return `${idx},${idx + 2}`;
      return `${s},${e}`;
    },
  };
  try {
    hitNode = restText;
    assert.equal(textRangeAtPoint(root, 205, 25, "word")?.toString(), "贡举");
  } finally {
    delete win.Native;
  }

  // 5. 原生拖选 selection 完全不被阅读器拦截或注入任何额外悬浮按钮
  const dragRange = document.createRange();
  dragRange.setStart(restText, 1);
  dragRange.setEnd(restText, 6);
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(dragRange);
  document.dispatchEvent(new dom.window.Event("selectionchange"));
  assert.equal(document.getElementById("lectern-selection-action"), null, "不注入任何选区悬浮按钮");
  assert.equal(requests.length, 2, "原生选区不触发请求");
  sel.removeAllRanges();
});
