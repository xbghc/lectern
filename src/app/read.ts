import "./boot.ts";
import { Readability } from "@mozilla/readability";
import type { Article, ReaderFetch, Snippet } from "../types.ts";
import { go, navigation, readerUrl, shim } from "./boot.ts";
import { hostHooks, inApp, native, systemBars } from "./native.ts";
import { focusCurrentChapter, setupReaderControls } from "./readerControls.ts";
import { bindSheetHandleDismiss, setupArticleSheet, setupReadingTools } from "./readerTools.ts";
import { decorateIcons } from "../ui/icons.ts";
import { bookProgress } from "../books/progress.ts";
import { startFullscreen, type FullscreenReading } from "./fullscreen.ts";
import { sanitizeArticle, stripDuplicateLeadingHeading } from "./sanitize.ts";
import { extractFromContainer } from "../features/reading/paragraphs.ts";
import { cancelRegion } from "../features/translation/screenshot.ts";
import { createPageHost } from "../core/page/host.ts";
import { readingPlugin } from "../features/reading/page.ts";
import { translationPlugin } from "../features/translation/page.ts";
import { formatEstimate } from "../lib/readingTime.ts";
import { fillMeta, stopSpeaking } from "../lib/speak.ts";
import { hostnameOf, normalizeUrl } from "../lib/url.ts";
import { reasonOf } from "../lib/reason.ts";
import { decodeWith, hasBom, pickCharset } from "../lib/charset.ts";
import { recordFetch } from "../background/appLog.ts";
import { READER_PREFIX, serialize } from "../background/store.ts";
import { assertDataIdentity, dataIdentity, localStorage } from "../sync/storage.ts";
import { onSyncUpdated } from "../lib/syncUpdated.ts";
import { loadArchivedArticle, hydrateArchiveImages } from "../archive/reader.ts";
import type { ArchiveManifest } from "../archive/types.ts";
import { getBook, hydrateBookImages } from "../books/local.ts";
import { chapterId, parseChapterId, type Book, type BookChapterContent } from "../books/types.ts";

/**
 * 阅读器：抓一篇网页的正文、洗干净、排成适合手机看的样子，然后把扩展在网页上做的
 * 那一整套（session、段落停留、划词翻译、读完角标、跳回上次位置）原样跑在这份正文上。
 *
 * 正文只抓一次，存在 `rh:<articleId>` 下：再次打开秒开、断网也能看。
 *
 * 书里的一章走的是同一条路，只是正文不从网上抓，导入那会儿就已经躺在同一个键下了
 * （见 books/import.ts）。往下的一切——段落、划词、读完角标、跳回上次位置——不区分两者。
 */

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** 存下来的正文。 */
interface CachedArticle {
  /** 用户给的地址（分享过来的、粘贴的），缓存按它查。 */
  url: string;
  /**
   * 跟完重定向之后的地址。文章记录按**它**归一化：分享出来的链接常带一跳
   * （短链、跳转页），电脑上的扩展看到的是落地之后的地址，两边要合到同一条记录就得用同一个。
   * `m.` 子域这类同文异址仍然合不到一起，只能认了。
   */
  finalUrl: string;
  title: string;
  /** 洗过的正文 HTML。 */
  html: string;
  savedTs: number;
  archiveManifest?: ArchiveManifest;
  /** 书里的一章。带着它的图片清单，打开时按清单从本机的资源库里取。 */
  book?: BookChapterContent["book"];
}

const cacheKey = (articleId: string): string => READER_PREFIX + articleId;

/** 抓网页时报的 UA，宿主没设的话就用这个。桌面版 UA 拿到的页面往往更完整。 */
const ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * 抓一页回来，解码、抽正文、洗干净。
 *
 * 成功失败都往诊断日志里记一条现场（编码是谁定的、掉了多少字节、抽出多长）：
 * 手机上没有控制台，不记的话出了岔子只剩界面上那一句话。
 */
async function fetchAndExtract(url: string, identity: string): Promise<CachedArticle> {
  const started = Date.now();
  const log: ReaderFetch = {
    ts: started,
    url,
    finalUrl: null,
    status: null,
    contentType: null,
    charset: null,
    charsetFrom: null,
    bytes: null,
    bom: false,
    fellBack: false,
    replacementChars: null,
    title: null,
    chars: null,
    error: null,
    ms: 0,
  };
  try {
    const res = await fetch(url, { headers: { Accept: ACCEPT } });
    log.status = res.status;
    log.contentType = res.headers.get("content-type");
    if (!res.ok) throw new Error(`The page returned HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    log.bytes = bytes.length;
    log.bom = hasBom(bytes);
    const pick = pickCharset(log.contentType, bytes);
    log.charset = pick.charset;
    log.charsetFrom = pick.from;
    const decoded = decodeWith(bytes, pick.charset);
    log.fellBack = decoded.fellBack;
    log.replacementChars = decoded.replacementChars;
    // 宿主跟随重定向后把最终地址放在这个头里；相对链接要按它补全
    const finalUrl = res.headers.get("x-fs-final-url") || res.url || url;
    log.finalUrl = finalUrl;

    const doc = new DOMParser().parseFromString(decoded.text, "text/html");
    const base = doc.createElement("base");
    base.href = finalUrl;
    doc.head.prepend(base);
    const parsed = new Readability(doc.cloneNode(true) as Document).parse();
    const article: CachedArticle = {
      url,
      finalUrl,
      title: (parsed?.title || doc.title || url).replace(/\s+/g, " ").trim(),
      html: sanitizeArticle(parsed?.content || doc.body.innerHTML, finalUrl),
      savedTs: Date.now(),
    };
    log.title = article.title;
    log.chars = article.html.length;
    return article;
  } catch (err) {
    log.error = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    log.ms = Date.now() - started;
    // 不 await：这一条记不下来也不该拖住正文显示
    void recordFetch(log, identity);
  }
}

function showStatus(text: string, retry?: () => void, allowBack = false): void {
  const box = $("article");
  box.textContent = "";
  const p = el("p", "status", text);
  box.append(p);
  if (retry || allowBack) {
    const actions = el("div", "status-actions");
    const backBtn = el("button", "mini", "Back to library");
    backBtn.type = "button";
    backBtn.addEventListener("click", () => void leave());
    actions.append(backBtn);
    if (retry) {
      const btn = el("button", "mini status-retry", "Retry");
      btn.type = "button";
      btn.addEventListener("click", retry);
      actions.append(btn);
    }
    box.append(actions);
  }
}

/**
 * 阅读器页面上的功能插件：专注记录和划词翻译，各判各的。
 * 这里的内容都是用户自己挑来读的，翻译不看白名单（autoEnable）。
 */
function makePage(body: HTMLElement, tapRoot: HTMLElement, title: string, approvedArticle: boolean, onChange: () => void) {
  return createPageHost({
    reading: readingPlugin({ focus: "assume", approvedArticle, overlays: false, extract: () => extractFromContainer(body, title) }),
    translation: translationPlugin({ tapRoot, autoEnable: true, presentation: "sheet" }),
  }, { title: () => title, onChange });
}
let page: ReturnType<typeof makePage> | null = null;
let full: FullscreenReading | null = null;
let leaving = false;
let returnPane: string | null = null;
let bookContext: { book: Book; articleId: string; records: Article[] } | null = null;

/**
 * 手机包括原生宿主和窄屏预览；这里才隐藏系统栏并提供首次手势引导。
 * 720px 与 app.css 的手机断点一致。宽屏也保留沉浸式排版，但不操作系统栏或显示手势引导。
 */
function onPhone(): boolean {
  if (inApp()) return true;
  return window.matchMedia?.("(max-width: 720px)").matches ?? false;
}

// 后台发起的换页（读完角标的「回顾这篇」、浮层里的「去设置」）也要先结算最后一段
navigation.beforeLeave = async () => {
  page?.stop();
};

/** 返回键：把最后一段结算掉、等写入落盘，再让宿主回退，否则这一段阅读就丢了。 */
async function leave(): Promise<void> {
  if (leaving) return;
  leaving = true;
  page?.stop();
  // 系统栏不在这儿还：回退落到哪一页只有宿主知道（可能是书里的上一节，那就该接着全屏），
  // 所以放回系统栏统一由宿主的 onPageStarted 判断（见 MainActivity）
  await shim.flush();
  if (returnPane) { await go(`index.html#${returnPane}`); return; }
  const bridge = native();
  if (bridge?.navigateBack) bridge.navigateBack();
  else if (history.length > 1) history.back();
  else location.href = "index.html";
}

/** 顶栏第二行最左边那一格：网页显示域名，书显示书名和这是第几节。 */
let sourceLabel = "";

function renderMeta(url: string): void {
  const st = page?.state();
  const here = $<HTMLButtonElement>("translate-here");
  // 阅读器里翻译本来就开着（autoEnable），没有「本页启用」这回事：总开关关着时也不给——摆着只会让人以为坏了
  here.hidden = !st?.translateHere;
  here.disabled = st?.translateHere !== "available";
  // 截和词要等追踪器起来才有东西可做；在那之前点了没反应，和坏了分不出来
  $<HTMLButtonElement>("shot").disabled = !page || st?.screenshot !== "available";
  $<HTMLButtonElement>("words").disabled = !page;
  here.title = st?.translateHere === "on" ? "Text translation is enabled on this page" : "Enable text translation on this page";
  const parts = [sourceLabel || hostnameOf(url)];
  if (st?.tracked) {
    const tracked = st.trackedWords ?? 0;
    const read = st.wordsRead ?? 0;
    const pct = tracked > 0 ? Math.min(100, Math.round((read / tracked) * 100)) : 0;
    parts.push(`Read ${pct}%`);
    const progress = bookContext ? bookProgress(bookContext.book, [...bookContext.records.filter(a => a.id !== bookContext!.articleId), {
      id: bookContext.articleId, trackedWords: tracked, wordsRead: read,
      finished: bookContext.records.find(a => a.id === bookContext!.articleId)?.finished ?? false,
    }]) : pct;
    $("rprogress").textContent = `${progress}%`;
    $("rprogress").setAttribute("aria-label", bookContext ? "Book reading progress" : "Article reading progress");
    $("rprogress").setAttribute("aria-valuenow", String(progress));
    $("rprogress").title = `${bookContext ? "Book" : "Article"} progress · ${progress}%`;
    $("rprogress-fill").style.width = `${progress}%`;
    $("reader-progress").setAttribute("aria-valuenow", String(progress));
    const est = st.estimate;
    if (est && est.words > 0) parts.push("Remaining: " + formatEstimate(est.ms));
    else if (tracked > 0 && read >= tracked) parts.push("Finished");
    if (st.activeSince) parts.push("Tracking");
  } else if (st?.reason) {
    parts.push(st.reason);
  }
  $("rmeta").textContent = parts.join(" · ");
  $("rmeta").hidden = st?.tracked === true;
}

/* ==================== 本文生词 ==================== */

async function loadWords(articleId: string): Promise<Snippet[]> {
  const res = (await chrome.runtime.sendMessage({ type: "snippets:list", articleId })) as { snippets?: Snippet[] };
  return res?.snippets ?? [];
}

function makePhoneticAccessible(container: HTMLElement, word: string): void {
  const ph = container.querySelector<HTMLElement>(".ph");
  if (!ph) return;
  ph.setAttribute("role", "button");
  ph.tabIndex = 0;
  ph.setAttribute("aria-label", `Read ${word} aloud`);
  ph.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    ph.click();
  });
}

function renderWords(list: Snippet[]): void {
  const box = $("sheet-list");
  const countEl = document.getElementById("sheet-count");
  if (countEl) {
    countEl.textContent = list.length > 0 ? `${list.length} ${list.length === 1 ? "record" : "records"}` : "";
    countEl.hidden = list.length === 0;
  }
  box.textContent = "";
  if (list.length === 0) {
    box.append(el("div", "empty", "No translations for this article yet. Tap a word to explain it, or double-tap to explain the sentence."));
    return;
  }
  for (const s of list) {
    const item = el("div", "item");
    const head = el("div", "item-head");
    head.append(el("span", "t", s.text));
    const meta = el("span", "m");
    if (fillMeta(meta, { phonetic: s.phonetic, pos: s.pos, word: s.text })) {
      makePhoneticAccessible(meta, s.text);
      head.append(meta);
    }
    item.append(head);
    item.append(el("div", "tr", s.translation));
    if (s.context && s.context !== s.text) {
      item.append(el("blockquote", "ctx", s.context));
    }
    if (s.contextNote) item.append(el("div", "n", s.contextNote));
    if (s.usage) item.append(el("div", "u", s.usage));
    if (s.vocab.length > 0) {
      const vocab = el("div", "vocab");
      for (const v of s.vocab) {
        const one = el("div", "v");
        const vHead = el("div");
        vHead.append(el("span", "vw", v.word));
        const m = el("span", "vm");
        if (fillMeta(m, { phonetic: v.phonetic, pos: v.pos, word: v.word })) {
          makePhoneticAccessible(m, v.word);
          vHead.append(m);
        }
        one.append(vHead, el("div", "vd", v.meaning));
        if (v.note) one.append(el("div", "vn", v.note));
        vocab.append(one);
      }
      item.append(vocab);
    }
    box.append(item);
  }
}

/* ==================== 启动 ==================== */

async function main(): Promise<void> {
  decorateIcons();
  const params = new URLSearchParams(location.search);
  const from = params.get("from"); returnPane = from && ["articles", "books"].includes(from) ? from : null;
  const contents = $<HTMLDialogElement>("reader-contents");
  const tools = $<HTMLDialogElement>("reader-tools");
  const fontDialog = $<HTMLDialogElement>("reader-font-settings");
  const intro = $<HTMLDialogElement>("reader-intro");
  let closeArticleSheet = (): void => undefined;
  const toolsSheet = setupReadingTools({
    dialog: tools, handle: $<HTMLButtonElement>("reader-tools-close"), heading: $("reader-tools-title"),
    trigger: $<HTMLButtonElement>("reader-more"), fallbackFocus: $("reader-toggle"),
    beforeOpen: () => {
      closeArticleSheet();
      full?.hide();
      for (const dialog of [contents, intro]) if (dialog.open) dialog.close();
    },
  });
  const fontHandleDismiss = bindSheetHandleDismiss({
    surfaces: [$("reader-font-close")],
    tapTargets: [$("reader-font-close")],
    sheet: fontDialog.querySelector<HTMLElement>(".reader-settings-panel") ?? undefined,
    isOpen: () => fontDialog.open,
    onDismiss: () => full?.hide(),
  });
  const closeOnBackdrop = (dialog: HTMLDialogElement) => (event: MouseEvent): void => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) dialog.close();
  };
  contents.addEventListener("click", closeOnBackdrop(contents));
  intro.addEventListener("click", closeOnBackdrop(intro));
  const showReaderDialog = (dialog: HTMLDialogElement): void => {
    closeArticleSheet();
    toolsSheet.close();
    full?.hide();
    for (const other of [contents, intro]) if (other !== dialog && other.open) other.close();
    if (!dialog.open) dialog.showModal();
    if (dialog === contents) focusCurrentChapter(contents);
  };
  $("reader-toc").addEventListener("click", () => showReaderDialog(contents));
  $("reader-more").addEventListener("click", toolsSheet.open);
  $("contents-close").addEventListener("click", () => contents.close());
  contents.addEventListener("close", () => full?.hide());
  $("reader-intro-done").addEventListener("click", () => intro.close());
  $("reader-gesture-help").addEventListener("click", () => { $("reader-intro-done").textContent = "Continue reading"; showReaderDialog(intro); });
  intro.addEventListener("close", () => {
    full?.hide();
    void chrome.storage.local.set({ 'reader:gestures-shown': true }).catch(() => undefined);
  });
  const url = params.get("u")?.trim() ?? "";
  $("back").addEventListener("click", () => void leave());
  $("shot").addEventListener("click", () => { toolsSheet.close(); requestAnimationFrame(() => requestAnimationFrame(() => page?.get("translation")?.screenshot())); });
  // 全屏先进：正文还在抓的时候系统栏就该让开，不必等正文回来才挪一次位置
  full = startFullscreen({
    body: document.body,
    bar: document.querySelector<HTMLElement>(".rbar")!,
    panel: fontDialog,
    article: $("article"),
    toggle: $<HTMLButtonElement>("reader-toggle"),
    host: window,
    systemBars: onPhone() ? systemBars() : undefined,
  });
  $("translate-here").addEventListener("click", () => { page?.get("translation")?.translateHere(); renderMeta(url); });

  /* 本文生词那张单子的开合。返回键要先问它，所以在 beforeBack 之前就备好。 */
  const articleSheet = setupArticleSheet({
    sheet: $("sheet"),
    backdrop: $("sheet-backdrop"),
    handle: $("sheet-handle"),
    header: $("sheet-head"),
    closeButton: $<HTMLButtonElement>("sheet-close"),
    heading: $("sheet-title"),
    trigger: $<HTMLButtonElement>("words"),
    fallbackFocus: $("reader-toggle"),
    inertTargets: [$("article"), $("reader-toggle")],
    beforeOpen: () => {
      toolsSheet.close();
      full?.hide();
      for (const dialog of [contents, intro]) if (dialog.open) dialog.close();
    },
    onClose: () => {
      stopSpeaking();
      full?.hide();
    },
  });
  closeArticleSheet = articleSheet.close;
  window.addEventListener("pagehide", () => {
    stopSpeaking();
    toolsSheet.dispose();
    fontHandleDismiss.dispose();
    articleSheet.dispose();
  }, { once: true });

  hostHooks.beforeBack = () => {
    if (cancelRegion()) return true;
    if (page?.get("translation")?.dismiss()) return true;
    if (intro.open) { intro.close(); return true; }
    if (tools.open) { toolsSheet.close(); return true; }
    if (contents.open) { contents.close(); return true; }
    // 单子开着时先收单子：手机上"返回"关掉的是最上面那一层，不是整个页面
    if (articleSheet.isOpen()) {
      articleSheet.close();
      return true;
    }
    if (full?.shown()) { full.hide(); return true; }
    void leave();
    return true;
  };

  /** 这一页是书里的一章还是一个网址。 */
  const chapter = parseChapterId(url);
  if (!/^https?:\/\//i.test(url) && !chapter) {
    $("rtitle").textContent = "No article";
    showStatus("Invalid URL. Paste a page URL on the home screen, or share a page from your browser to Lectern.", undefined, true);
    return;
  }
  $("rmeta").textContent = hostnameOf(url);

  // 缓存按用户给的地址查：抓之前还不知道它会跳到哪
  const identity = await dataIdentity();
  const key = cacheKey(normalizeUrl(url));
  const saveCached = (content: CachedArticle): Promise<void> => serialize(async () => {
    await assertDataIdentity(identity);
    await localStorage().set({ [key]: content });
  });
  const refresh = params.get("refresh") === "1";
  let cached = (await localStorage().get(key))[key] as CachedArticle | undefined;
  let book: Book | null = null;
  if (chapter) {
    // 书的正文导入时就存好了，这儿不联网也不重抓：找不到只能是这本书被删了或没导完
    book = await getBook(chapter.bookId);
    if (!cached?.book || !book) {
      $("rtitle").textContent = "This chapter is not on your device";
      showStatus("The book was not fully imported or has been deleted. Import the EPUB again from your bookshelf to continue.", undefined, true);
      return;
    }
    sourceLabel = `${book.title} · Chapter ${chapter.index + 1}/${book.chapters.length}`;
    $("rmeta").textContent = sourceLabel;
  }
  let archiveError: unknown;
  let archived = false;
  let refetchFailure = "";
  try {
    const saved = chapter ? null : await loadArchivedArticle(url, identity);
    if (saved) {
      cached = saved;
      archived = true;
      await saveCached(cached);
    }
  } catch (err) {
    archiveError = err;
    // Keep the last downloaded version readable while a newer version is unavailable.
    archived = !!cached?.archiveManifest;
  }
  await assertDataIdentity(identity);
  if (archiveError && !cached) {
    $("rtitle").textContent = hostnameOf(url);
    showStatus(`This article is archived but has not been downloaded to this device: ${archiveError instanceof Error ? archiveError.message : String(archiveError)}`, () => location.reload());
    return;
  }
  if (!chapter && !archived && !archiveError && (!cached || refresh)) {
    $("rtitle").textContent = hostnameOf(url);
    showStatus(refresh ? "Fetching the article again…" : "Fetching article…");
    try {
      cached = await fetchAndExtract(url, identity);
      await saveCached(cached);
    } catch (err) {
      const msg = reasonOf(err);
      if (refresh && cached) {
        // 「重新抓取」没抓到不该连原来那份也看不了：上次下载的还在库里，接着显示它，把失败写在文章顶上
        refetchFailure = msg;
      } else {
        $("rtitle").textContent = hostnameOf(url);
        showStatus(
          inApp() ? `Could not fetch this page: ${msg}` : `Could not fetch this page: ${msg} (Cross-origin requests may be blocked in a browser preview. Try the installed app.)`,
          // 不带 refresh=1 重来：带着它的话，有缓存也不会用
          () => location.replace(readerUrl(url)),
        );
        return;
      }
    }
  }
  await assertDataIdentity(identity);
  if (!cached) return;

  // 老缓存（没有 finalUrl 的）退回用户给的地址
  const pageUrl = cached.finalUrl || url;
  const articleId = normalizeUrl(pageUrl);
  document.title = cached.title;
  $("rtitle").textContent = cached.title;
  const box = $("article");
  const heading = el("h1", "atitle", cached.title);
  const byline = $("reader-source");
  byline.replaceChildren();
  if (book) {
    byline.append(el("span", "reader-source-primary", book.title));
    if (book.author) byline.append(el("span", "reader-source-meta", book.author));
  } else {
    const link = el("a", "reader-source-primary", hostnameOf(pageUrl));
    link.href = pageUrl;
    byline.append(link);
  }
  byline.append(el("span", "reader-source-meta", new Date(cached.savedTs).toLocaleDateString("en-US")));
  // 洗过的 HTML，见 sanitize.ts；正文来自任意网站，这一步不能省
  box.innerHTML = "";
  if (refetchFailure) {
    const note = el("p", "notice", `Could not refresh the article: ${refetchFailure}. Showing the last downloaded version below.`);
    const again = el("button", "mini", "Try again");
    again.addEventListener("click", () => location.replace(readerUrl(url) + "&refresh=1"));
    const dismiss = el("button", "mini", "Dismiss");
    dismiss.addEventListener("click", () => note.remove());
    note.append(el("br"), again, dismiss);
    box.append(note);
  }
  box.append(heading);
  const body = el("div", "body");
  body.innerHTML = sanitizeArticle(cached.html, pageUrl, document, !!cached.archiveManifest || !!cached.book);
  stripDuplicateLeadingHeading(body, cached.title);
  const remoteImages = !cached.archiveManifest && !cached.book;
  for (const [index, img] of [...body.querySelectorAll("img")].entries()) {
    img.decoding = "async";
    if (remoteImages && index >= 2 && !img.hasAttribute("loading")) img.loading = "lazy";
  }
  let pageDisposed = false;
  window.addEventListener("pagehide", () => { pageDisposed = true; }, { once: true });
  const attachRelease = (release: () => void): void => {
    if (pageDisposed) {
      release();
      return;
    }
    window.addEventListener("pagehide", release, { once: true });
  };
  if (cached.book) {
    const resources = await hydrateBookImages(body, cached.book.resources);
    attachRelease(resources.release);
  }
  if (cached.archiveManifest) {
    const status = el("span", "reader-source-status", "Saved article · Preparing images…");
    byline.append(status);
    void hydrateArchiveImages(body, cached.archiveManifest, identity).then((resources) => {
      attachRelease(resources.release);
      if (pageDisposed) return;
      status.textContent = resources.missing > 0
        ? `Saved article · ${resources.missing} resources have not been saved or downloaded`
        : "Saved article · Available offline";
      if (archiveError) status.textContent += " · Showing the previously downloaded version";
    }).catch(() => {
      if (!pageDisposed) status.textContent = "Saved article · Some images could not be loaded";
    });
  }
  box.append(body);

  /* 章末提供翻章入口；它随正文滚动，不占用阅读中的屏幕底部。 */
  if (book && chapter) {
    const current = book;
    const records = await chrome.runtime.sendMessage({ type: "articles:list" }) as { articles?: Article[] };
    bookContext = { book, articleId, records: records.articles ?? [] };
    const nav = el("nav", "chapter-nav");
    nav.setAttribute("aria-label", "Chapter navigation");
    const openAt = (to: number): void => {
      void go(readerUrl(chapterId(current.id, to)) + (returnPane ? `&from=${returnPane}` : ""));
    };
    const nextChapter = chapter.index + 1 < current.chapters.length ? current.chapters[chapter.index + 1] : undefined;
    if (nextChapter) {
      const nextBtn = el("button", "mini chapter-nav-next");
      nextBtn.type = "button";
      const copy = el("span", "chapter-nav-copy");
      copy.append(el("span", "chapter-nav-kicker", "Next chapter"), el("span", "visually-hidden", " · "), el("span", "chapter-nav-title", nextChapter.title));
      const arrow = el("span", "chapter-nav-arrow", "›");
      arrow.setAttribute("aria-hidden", "true");
      nextBtn.append(copy, arrow);
      nextBtn.addEventListener("click", () => openAt(nextChapter.index));
      nav.append(nextBtn);
    }
    const secondary = el("div", "chapter-nav-row");
    if (chapter.index > 0) {
      const prevChapter = current.chapters[chapter.index - 1];
      const prevBtn = el("button", "mini chapter-nav-secondary", "‹ Previous chapter");
      prevBtn.type = "button";
      if (prevChapter?.title) prevBtn.title = `Previous chapter · ${prevChapter.title}`;
      prevBtn.addEventListener("click", () => openAt(chapter.index - 1));
      secondary.append(prevBtn);
    }
    const toc = el("button", "mini chapter-nav-secondary", "Contents");
    toc.type = "button";
    toc.setAttribute("aria-haspopup", "dialog");
    toc.setAttribute("aria-controls", "reader-contents");
    toc.addEventListener("click", () => showReaderDialog(contents));
    secondary.append(toc);
    nav.append(secondary);
    box.append(nav);
  }

  await setupReaderControls({ articleId, body, book, chapter: chapter?.index ?? null,
    openChapter: id => void go(readerUrl(id) + (returnPane ? `&from=${returnPane}` : "")), closeTools: toolsSheet.close });
  if (onPhone()) {
    const saved = await chrome.storage.local.get('reader:gestures-shown').catch(() => ({ 'reader:gestures-shown': true }));
    if (!saved['reader:gestures-shown'] && document.visibilityState !== 'hidden') intro.showModal();
  }
  await assertDataIdentity(identity);
  const title = cached.title;
  page = makePage(body, box, title, !!cached.archiveManifest || !!cached.book, () => renderMeta(pageUrl));
  page.start(pageUrl);
  hostHooks.visibility = (v) => page?.get("reading")?.setVisible(v);
  renderMeta(pageUrl);
  setInterval(() => renderMeta(pageUrl), 2_000);

  /* ---- 本文生词 ---- */
  const badge = $("words-n");
  const refreshCount = async (): Promise<Snippet[]> => {
    const list = await loadWords(articleId);
    badge.textContent = list.length > 0 ? String(list.length) : "";
    return list;
  };
  void refreshCount();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes["snippets"]) void refreshCount();
  });
  onSyncUpdated(() => { void refreshCount(); });
  $("words").addEventListener("click", async () => {
    toolsSheet.close();
    try { renderWords(await refreshCount()); }
    catch (err) {
      const box = $("sheet-list");
      box.textContent = "";
      box.append(el("div", "empty", `Could not load words for this article: ${reasonOf(err)}. Close this panel and open Article vocabulary to retry.`));
    }
    articleSheet.open();
    $("sheet-list").scrollTop = 0;
  });
  // 书的正文来自本机的文件，没有"重抓"这回事
  $("refetch").hidden = !!chapter;
  $("refetch").addEventListener("click", () => {
    toolsSheet.close();
    void (async () => {
      page?.stop();
      await shim.flush();
      location.replace(readerUrl(url) + "&refresh=1");
    })();
  });
}

void main().catch((err: unknown) => {
  showStatus(`Reader error: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
});
