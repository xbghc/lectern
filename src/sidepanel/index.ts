import type { Snippet } from "../types.ts";
import { normalizeUrl, hostnameOf } from "../lib/url.ts";
import { fillMeta } from "../lib/speak.ts";
import { onSyncUpdated } from "../lib/syncUpdated.ts";
import { decorateIcons, icon } from "../ui/icons.ts";
import { quantity } from "../ui/text.ts";

/**
 * 侧边栏：只显示**当前标签页这篇文章**的划词，边读边回看。
 * 跟随标签页切换与页内导航；完整的生词本和复习在 dashboard 里。
 */

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
decorateIcons();

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderEmpty(list: HTMLElement, message: string): void {
  const wrap = el("div", "sp-empty-wrap");
  const badge = el("div", "sp-empty-icon");
  badge.append(icon("words"));
  wrap.append(badge, el("div", "empty", message));
  list.append(wrap);
}

async function currentTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function render(): Promise<void> {
  const list = $("list");
  try { await paint(list); }
  catch (err) {
    // 后台刚醒或刚重启时会拒掉请求；不接的话这一栏就是一片空白
    list.textContent = "";
    const count = document.getElementById("sp-count");
    if (count) count.hidden = true;
    renderEmpty(list, `Could not load: ${err instanceof Error ? err.message : String(err)}\nSelect Refresh below to try again.`);
  }
}

async function paint(list: HTMLElement): Promise<void> {
  const tab = await currentTab();
  list.textContent = "";
  const count = document.getElementById("sp-count");

  const url = tab?.url;
  if (!url || !/^https?:/.test(url)) {
    $("where").textContent = "";
    if (count) count.hidden = true;
    renderEmpty(list, "The current tab is not a web page.");
    return;
  }

  const articleId = normalizeUrl(url);
  $("where").textContent = tab.title || hostnameOf(url);

  const res = (await chrome.runtime.sendMessage({ type: "snippets:list", articleId })) as {
    snippets: Snippet[];
  };
  const snippets = res?.snippets ?? [];

  if (count) {
    count.hidden = snippets.length === 0;
    count.textContent = quantity(snippets.length, "record");
  }

  if (snippets.length === 0) {
    renderEmpty(list, "No translations in this article yet.\nEnable translation and select text in the article to look it up.");
    return;
  }

  for (const s of snippets) {
    const item = el("div", "item");
    const head = el("div", "item-head");
    head.append(el("span", "t", s.text));
    const meta = el("span", "m");
    if (fillMeta(meta, { phonetic: s.phonetic, pos: s.pos, word: s.text })) head.append(meta);
    if (s.cardId) head.append(el("span", "sp-status", "In review"));
    item.append(head, el("div", "tr", s.translation));
    if (s.context) item.append(el("blockquote", "ctx", s.context));
    if (s.contextNote) item.append(el("div", "n", s.contextNote));
    if (s.usage) item.append(el("div", "u", s.usage));
    if (s.vocab.length > 0) {
      const box = el("div", "vocab");
      for (const v of s.vocab) {
        const one = el("div", "v");
        const vHead = el("div");
        vHead.append(el("span", "vw", v.word));
        const m = el("span", "vm");
        if (fillMeta(m, { phonetic: v.phonetic, pos: v.pos, word: v.word })) vHead.append(m);
        one.append(vHead, el("div", "vd", v.meaning));
        if (v.note) one.append(el("div", "vn", v.note));
        box.append(one);
      }
      item.append(box);
    }
    list.append(item);
  }
}

$("refresh").addEventListener("click", async () => {
  // 内容没变的时候刷新什么也看不出来；按钮灰一下，至少知道点到了
  const button = $<HTMLButtonElement>("refresh");
  button.disabled = true;
  try { await render(); } finally { button.disabled = false; }
});
$("open-dash").addEventListener("click", () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html#words") });
});

// 跟随当前标签：切换标签、页内跳转、以及后台写入新划词后都要刷新
chrome.tabs.onActivated.addListener(() => void render());
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (info.url && tab.active) void render();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes["snippets"]) void render();
});
onSyncUpdated(() => void render());

void render();
