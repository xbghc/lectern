import { quantity } from "../ui/text.ts";
import "./boot.ts";
import "../dashboard/index.ts";
import { readerUrl } from "./boot.ts";
import { reasonOf } from "../lib/reason.ts";
import { autoUpdate, downloadAndInstall, formatMb, skipVersion } from "./update.ts";
import { hostHooks, native } from "./native.ts";
import { localStorage } from "../sync/storage.ts";
import { ARCHIVES_KEY, type ArchiveManifest } from "../archive/types.ts";
import { cachedBlob } from "../archive/cache.ts";
import { hostnameOf } from "../lib/url.ts";
import type { Article } from "../types.ts";
import { formatDuration } from "../lib/stats.ts";
import { importEpub } from "../books/import.ts";
import { coverUrl, deleteBook, getBook, importHash, listBooks, localSink, saveBook } from "../books/local.ts";
import { canOpenBooks, openEpub, pickEpub } from "../books/native.ts";
import { bookProgress, resumeChapter } from "../books/progress.ts";
import { chapterId, type Book } from "../books/types.ts";
import { icon, iconButton } from "../ui/icons.ts";

/**
 * App 首页 = 扩展的 dashboard（文章 / 复习 / 生词本），外加一个"文章从哪来"的入口：
 * 粘贴地址，或者从别的 App 分享过来（宿主把分享的文本放在 ?share= 里）。
 */

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** 从一段文本里挑出第一个网址：分享过来的往往是"标题 + 链接"。 */
function pickUrl(text: string): string | null {
  const m = /https?:\/\/[^\s<>"']+/i.exec(text);
  return m ? m[0].replace(/[),.;!?]+$/, "") : null;
}

const hint = $("add-hint");

// Saved articles need an entry even before their first reading session exists.
const savedSection = document.createElement("details");
savedSection.open = true;
savedSection.hidden = true;
savedSection.className = "blacklist-section";
const savedSummary = document.createElement("summary");
savedSummary.textContent = "Saved";
const savedList = document.createElement("div");
savedList.className = "list";
savedSection.append(savedSummary, savedList);
document.getElementById("articles")?.after(savedSection);
let archiveRender = 0;
async function renderSavedArticles(): Promise<void> {
  const turn = ++archiveRender;
  const data = await localStorage().get(ARCHIVES_KEY);
  const archives = Object.values((data[ARCHIVES_KEY] ?? {}) as Record<string, ArchiveManifest>)
    .sort((a, b) => b.createdTs - a.createdTs);
  const availabilities = await Promise.all(
    archives.map(archive => cachedBlob(archive.htmlHash).then(Boolean, () => false)),
  );
  if (typeof document === "undefined" || !document?.body || turn !== archiveRender) return;
  const fragment = document.createDocumentFragment();
  for (let idx = 0; idx < archives.length; idx++) {
    const archive = archives[idx]!;
    const available = availabilities[idx]!;
    const item = document.createElement("div");
    item.className = "card";
    const row = document.createElement("div");
    row.className = "row1";
    const title = document.createElement("div");
    title.className = "title";
    const link = document.createElement("a");
    link.href = readerUrl(archive.url);
    link.textContent = archive.title || archive.url;
    title.append(link);
    const meta = document.createElement("p");
    meta.className = "muted small";
    meta.textContent = `${hostnameOf(archive.url)} · ${available ? "Text downloaded" : "Open to download text and images"}`;
    if (archive.missingResources?.length) meta.textContent += ` · ${archive.missingResources.length} resources were not saved`;
    const remove = iconButton("trash", `Delete “${archive.title || archive.url}”`);
    remove.addEventListener("click", () => {
      if (!confirm(`Delete “${archive.title || archive.url}” with its archive, reading history and review? Vocabulary and word cards will be kept. Deletion syncs to other devices.`)) return;
      remove.disabled = true;
      void chrome.runtime.sendMessage({ type: "articles:delete", articleIds: [archive.articleId] }).then(async (result: { ok?: boolean; error?: string }) => {
        if (!result?.ok) throw new Error(result?.error || "Could not delete");
        await renderSavedArticles();
      }).catch((err: unknown) => {
        // 另起一行说：以前写进了 meta，那行「域名 · 正文已下载」就此被错误盖掉，再也回不来
        remove.disabled = false;
        problem.textContent = `Could not delete: ${reasonOf(err)}`;
        problem.hidden = false;
      });
    });
    const problem = document.createElement("p");
    problem.className = "card-error small";
    problem.setAttribute("role", "status");
    problem.hidden = true;
    row.append(title, remove);
    item.append(row, meta, problem);
    fragment.append(item);
  }
  if (turn !== archiveRender) return;
  savedList.replaceChildren(fragment);
  savedSection.hidden = archives.length === 0;
  savedSummary.textContent = `Saved · ${archives.length}`;
}
void renderSavedArticles();
window.addEventListener("focus-sync-updated", () => { void renderSavedArticles(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[ARCHIVES_KEY]) void renderSavedArticles();
});

function stripHomeParams(...names: string[]): void {
  const params = new URLSearchParams(location.search);
  let changed = false;
  for (const name of names) {
    if (params.has(name)) {
      params.delete(name);
      changed = true;
    }
  }
  if (!changed) return;
  const query = params.toString();
  history.replaceState(null, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
}

hostHooks.beforeBack = () => {
  const openDialog = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (openDialog) {
    if (typeof openDialog.close === "function") openDialog.close();
    else openDialog.removeAttribute("open");
    return true;
  }
  const pane = document.body.dataset.pane;
  if (pane === "review") {
    $<HTMLElement>("review-back")?.click();
    return true;
  }
  if (pane === "books" || pane === "stats") {
    $<HTMLElement>("reading-back")?.click();
    return true;
  }
  if (pane === "words") {
    document.querySelector<HTMLElement>('.tab[data-tab="articles"]')?.click();
    return true;
  }
  const openMenu = document.querySelector<HTMLDetailsElement>(".article-menu[open]");
  if (openMenu) {
    openMenu.open = false;
    return true;
  }
  if ($<HTMLButtonElement>("manage-articles")?.getAttribute("aria-pressed") === "true") {
    $("manage-articles").click();
    return true;
  }
  return false;
};

const addUrlInput = $<HTMLInputElement>("add-url");
addUrlInput.addEventListener("input", () => {
  hint.hidden = true;
  addUrlInput.removeAttribute("aria-invalid");
});

$("add").addEventListener("submit", (e) => {
  e.preventDefault();
  const url = pickUrl(addUrlInput.value);
  if (!url) {
    hint.hidden = false;
    hint.textContent = "Enter a valid URL starting with http:// or https://.";
    addUrlInput.setAttribute("aria-invalid", "true");
    addUrlInput.focus();
    return;
  }
  location.href = readerUrl(url) + "&from=articles";
});

const shared = new URLSearchParams(location.search).get("share");
if (shared) {
  const url = pickUrl(shared);
  if (url) location.replace(readerUrl(url));
  else {
    stripHomeParams("share");
    hint.hidden = false;
    hint.textContent = "The shared content does not contain a URL.";
    const dialog = $<HTMLDialogElement>("article-dialog");
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    addUrlInput.focus();
  }
}

/* ==================== 书架 ==================== */

/*
 * 书和文章摆在同一个分栏里：读完一章和读完一篇文章是同一件事，只是书多一层目录。
 * 章的阅读记录、划词、复习都由下面那一层自己管，这儿只负责"哪本书、第几节、读到哪了"。
 */

const bookSection = $("book-section");
const bookStatus = $("book-status");
const bookList = $("book-list");
/** 封面的临时地址，重画前逐个回收。 */
let coverUrls: string[] = [];
let openBookId = new URLSearchParams(location.search).get("book") ?? "";
const openTocs = new Set<string>(openBookId ? [openBookId] : []);
let pendingScrollBookId = openBookId;
if (openBookId) {
  stripHomeParams("book");
  $("show-books").click();
}
let importing = false;

const say = (text: string): void => { bookStatus.textContent = text; };

function chapterRow(book: Book, index: number, title: string, words: number, done: boolean, current: boolean, record?: Article): HTMLElement {
  const item = document.createElement("div");
  item.className = "card chapter-row";
  const link = document.createElement("a");
  link.href = readerUrl(chapterId(book.id, index)) + "&from=books";
  link.textContent = `${index + 1}. ${title}`;
  if (current) link.setAttribute("aria-current", "location");
  const meta = document.createElement("span");
  meta.className = "muted small";
  const partialPct = !done && record && record.trackedWords > 0 && record.wordsRead > 0
    ? Math.round(Math.min(1, record.wordsRead / record.trackedWords) * 100)
    : 0;
  meta.textContent = `${quantity(words, "word")}${done ? " · Finished" : partialPct > 0 ? ` · ${partialPct}%` : current ? " · Current" : ""}`;
  item.append(link, meta);
  return item;
}

/**
 * 书架可能同时被画两遍（开页那一次，加上一次同步完成的通知）。封面是 blob: 地址，谁画的谁负责作废：
 * 以前两轮共用一个数组，后一轮一上来就把前一轮刚建的地址作废了，前一轮要是后画完，封面全是破图。
 */
let bookRender = 0;
let booksPainted = false;
async function renderBooks(): Promise<void> {
  const turn = ++bookRender;
  const urls: string[] = [];
  const [books, res] = await Promise.all([
    listBooks(),
    chrome.runtime.sendMessage({ type: "articles:list" }) as Promise<{ articles?: Article[] }>,
  ]);
  const covers = await Promise.all(books.map(b => coverUrl(b)));
  if (typeof document === "undefined" || !document?.body || turn !== bookRender) return;
  const finished = new Set((res.articles ?? []).filter(a => a.finished).map(a => a.id));
  const records = new Map((res.articles ?? []).map(a => [a.id, a]));

  const fragment = document.createDocumentFragment();
  for (let bIdx = 0; bIdx < books.length; bIdx++) {
    const book = books[bIdx]!;
    const done = new Set(book.chapters.filter(c => finished.has(chapterId(book.id, c.index))).map(c => c.index));
    const card = document.createElement("div");
    card.className = "card book-card";
    card.dataset.bookId = book.id;

    const row = document.createElement("div");
    row.className = "row1";
    const cover = covers[bIdx];
    if (cover) urls.push(cover);
    const resumeIdx = resumeChapter(book, res.articles ?? []);
    const target = chapterId(book.id, resumeIdx);
    const progress = bookProgress(book, res.articles ?? []);
    const coverNode = (): HTMLElement => {
      const box = document.createElement("div"); box.className = "shelf-cover";
      if (cover) { const img = document.createElement("img"); img.src = cover; img.alt = ""; box.append(img); }
      else { box.classList.add("shelf-cover-placeholder"); box.append(icon("book")); }
      return box;
    };
    const coverLink = document.createElement("a"); coverLink.className = "shelf-cover-link";
    coverLink.href = readerUrl(target) + "&from=books"; coverLink.setAttribute("aria-label", `Read “${book.title}”`);
    coverLink.append(coverNode()); row.append(coverLink);
    const title = document.createElement("div");
    title.className = "title";
    const open = document.createElement("a");
    open.href = readerUrl(target) + "&from=books";
    open.textContent = book.title;
    title.append(open);
    const info = document.createElement("div"); info.className = "book-info";
    info.append(title);
    row.append(info);
    if (book.author) {
      const author = document.createElement("p"); author.className = "book-author"; author.textContent = book.author;
      info.append(author);
    }
    const progressRow = document.createElement("div"); progressRow.className = "book-reading-progress";
    const bar = document.createElement("div"); bar.className = "progress";
    bar.setAttribute("role", "progressbar"); bar.setAttribute("aria-label", `Reading progress for “${book.title}”`);
    bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100"); bar.setAttribute("aria-valuenow", String(progress));
    const fillProgress = document.createElement("i"); fillProgress.style.width = `${progress}%`; bar.append(fillProgress);
    const progressText = document.createElement("span"); progressText.textContent = `${progress}%`; progressText.setAttribute("aria-hidden", "true");
    progressRow.append(bar, progressText);
    info.append(progressRow);

    const words = book.chapters.reduce((n, c) => n + c.words, 0);
    // 读了多久、读了多少，从每一节的记录现算，书本身不存进度
    const tracked = book.chapters.flatMap(c => records.get(chapterId(book.id, c.index)) ?? []);
    const read = tracked.reduce((n, a) => n + a.wordsRead, 0);
    const ms = tracked.reduce((n, a) => n + a.totalMs, 0);
    const briefMeta = document.createElement("p");
    briefMeta.className = "book-brief-meta";
    briefMeta.textContent = [
      quantity(book.chapters.length, "chapter"),
      `${words.toLocaleString("en-US")} words`,
      ms > 0 ? formatDuration(ms) : "Not started",
    ].join(" · ");
    info.append(briefMeta);

    const sub = document.createElement("div");
    sub.className = "sub";
    for (const part of [`${quantity(book.chapters.length, "chapter")}`, `${words.toLocaleString("en-US")} words`,
      ms > 0 ? `Read ${read.toLocaleString("en-US")} words · ${formatDuration(ms)}` : "Not read yet",
      book.missingResources > 0 ? `${book.missingResources} images were not saved` : ""]) {
      if (part) sub.append(Object.assign(document.createElement("span"), { textContent: part }));
    }

    const toc = document.createElement("details");
    toc.className = "book-toc";
    const summary = document.createElement("summary");
    summary.className = "icon-btn"; summary.title = "Contents";
    summary.setAttribute("aria-label", `Contents of “${book.title}”`); summary.append(icon("list"));
    const chapters = document.createElement("div");
    chapters.className = "list";
    toc.append(summary, sub, chapters);
    // 一本书上千节的话，展开时才画：书架本身不该为没人看的目录卡住
    const fill = (): void => {
      if (chapters.childElementCount > 0) return;
      const list = document.createDocumentFragment();
      for (const c of book.chapters) {
        list.append(chapterRow(book, c.index, c.title, c.words, done.has(c.index), c.index === resumeIdx, records.get(chapterId(book.id, c.index))));
      }
      chapters.append(list);
    };
    toc.addEventListener("toggle", () => {
      if (toc.open) { openTocs.add(book.id); fill(); }
      else openTocs.delete(book.id);
    });
    if (openTocs.has(book.id)) { toc.open = true; fill(); }

    const remove = iconButton("trash", `Delete “${book.title}”`, "icon-btn book-delete");
    remove.addEventListener("click", () => {
      if (!confirm(`Delete “${book.title}”? Its text, images and chapter reading records will be removed. Vocabulary and word cards will be kept.`)) return;
      remove.disabled = true;
      void deleteBook(book.id)
        .then(() => { openTocs.delete(book.id); return renderBooks(); })
        .catch((err: unknown) => {
          // Keep failures next to the book that could not be deleted.
          remove.disabled = false;
          problem.textContent = `Could not delete: ${reasonOf(err)}`;
          problem.hidden = false;
        });
    });
    const problem = document.createElement("p");
    problem.className = "card-error small";
    problem.setAttribute("role", "status");
    problem.hidden = true;

    const actions = document.createElement("div"); actions.className = "book-actions";
    actions.append(toc, remove);
    card.append(row, actions, problem);
    fragment.append(card);
  }
  if (turn !== bookRender) { for (const url of urls) URL.revokeObjectURL(url); return; }
  booksPainted = true;
  bookList.replaceChildren(fragment);
  for (const url of coverUrls) URL.revokeObjectURL(url);
  coverUrls = urls;
  bookSection.hidden = books.length === 0;
  $("book-empty").hidden = books.length > 0;
  if (pendingScrollBookId && !$("pane-books").hidden) {
    const targetCard = [...bookList.querySelectorAll<HTMLElement>(".book-card")].find(c => c.dataset.bookId === pendingScrollBookId);
    if (targetCard) {
      targetCard.scrollIntoView?.({ block: "nearest" });
      pendingScrollBookId = "";
    }
  }
}

/**
 * 导入一个 EPUB。`uri` 来自系统的"用别的应用打开"，没有就自己弹文件选择器。
 *
 * 同一个文件再导一次不会重来一遍：书的 id 就是文件内容的哈希，已经在书架上的直接打开，
 * 上次读到哪还在哪。
 */
async function importBook(uri?: string): Promise<void> {
  if (importing) return;
  $("show-books").click();
  if (!canOpenBooks()) {
    say(native() ? "Update the app to import books." : "Import EPUB is available in the Android app.");
    return;
  }
  importing = true;
  $<HTMLButtonElement>("import-book").disabled = true;
  $<HTMLButtonElement>("import-book-empty").disabled = true;
  try {
    say("Opening file…");
    const picked = uri ? { uri, name: "" } : await pickEpub();
    if (!picked) { say(""); return; }
    const handle = await openEpub(picked.uri);
    try {
      const existing = await getBook(handle.hash);
      const hasCover = existing?.coverHash ? !!await cachedBlob(existing.coverHash).catch(() => undefined) : false;
      const imported = existing && hasCover ? existing : await importEpub(
        { names: handle.names, bytes: handle.bytes },
        handle.hash,
        picked.name || existing?.fileName || "Untitled book.epub",
        {
          parse: (text, mime) => new DOMParser().parseFromString(text, mime),
          doc: document,
          hash: importHash,
          sink: localSink(),
          onProgress: (done, total) => say(`Importing…${done}/${quantity(total, "chapter")}`),
        },
      );
      const book = imported === existing ? existing : await saveBook(imported);
      openBookId = book.id;
      openTocs.add(book.id);
      pendingScrollBookId = book.id;
      await renderBooks();
      say(existing ? !hasCover && book.coverHash ? `Cover restored for “${book.title}”` : `“${book.title}” is already on your bookshelf` : `“${book.title}” imported: ${quantity(book.chapters.length, "chapter")}`);
    } finally {
      handle.close();
    }
  } catch (err) {
    say(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    importing = false;
    $<HTMLButtonElement>("import-book").disabled = false;
    $<HTMLButtonElement>("import-book-empty").disabled = false;
  }
}

$("import-book").hidden = document.body.dataset.pane !== "books";
$("import-book").addEventListener("click", () => void importBook());
if (canOpenBooks()) {
  $("import-book-empty").hidden = false;
  $("book-open-hint").hidden = true;
  $("import-book-empty").addEventListener("click", () => void importBook());
}
const ensureBooksRendered = (): void => {
  if (!booksPainted) void renderBooks();
};
$("show-books")?.addEventListener("click", ensureBooksRendered);
window.addEventListener("hashchange", () => {
  if (!$("pane-books").hidden) ensureBooksRendered();
});
if (!$("pane-books").hidden || openBookId) {
  void renderBooks();
} else {
  setTimeout(ensureBooksRendered, 240);
}
window.addEventListener("focus-sync-updated", () => {
  if (!$("pane-books").hidden || booksPainted) void renderBooks();
});

// 从文件管理器里点开一个 EPUB：宿主把 content:// 地址放在 ?epub= 里送过来
const sharedBook = new URLSearchParams(location.search).get("epub");
if (sharedBook) {
  stripHomeParams("epub");
  void importBook(sharedBook);
}

/*
 * 开 App 时的自动更新（详见 update.ts 的 autoUpdate）：问一次有没有新版本（一天最多一次），
 * 在不计费的网络上悄悄下好，人离开 App 之后由宿主装上——Android 12 起可以不弹确认框。
 *
 * 页面上只挂一条能划掉的横幅，不弹窗：来这儿是为了读文章，「有新版本」永远不比手头这篇要紧。
 * 横幅有三种说法，对应三种处境：
 * - 下好了、会自己装：说一声就够了，给一个「现在就装」；
 * - 下好了、但得人点（系统太老、没授权过、系统拒绝过静默）：给「安装」；
 * - 没下（设置里关了、在计费网络上、老宿主）：点「更新」当场下载并调起安装，不必绕去设置页再点一次。
 */
void (async () => {
  const step = await autoUpdate();
  if (!step) return;
  const version = step.do === "ready" ? step.version : step.update.version;
  const bar = document.createElement("div");
  bar.className = "update-bar";
  const text = document.createElement("span");
  const act = document.createElement("button");
  act.type = "button";
  act.className = "mini primary";
  const no = document.createElement("button");
  no.type = "button";
  no.className = "mini";
  no.textContent = "Dismiss";
  if (step.do === "ready") {
    text.textContent = step.silent ? `New version ${version} downloaded; it will install after you leave the app` : `New version ${version} downloaded`;
    act.textContent = step.silent ? "Install now" : "Install";
    act.addEventListener("click", () => {
      native()?.updateInstall?.();
    });
  } else {
    const { update } = step;
    text.textContent = `New version available: ${version}`;
    act.textContent = "Update";
    act.addEventListener("click", () => {
      void (async () => {
        act.disabled = true;
        no.disabled = true;
        text.textContent = `Downloading ${version}…`;
        try {
          await downloadAndInstall(update, (received, total) => {
            text.textContent = total
              ? `Downloading ${version} (${formatMb(received)} / ${formatMb(total)})…`
              : `Downloading ${version} (${formatMb(received)})…`;
          });
          text.textContent = `New version ${version} downloaded. Follow Android's prompts to install.`;
          act.textContent = "Install";
        } catch (err) {
          text.textContent = `Update failed: ${reasonOf(err)}`;
          act.textContent = "Retry";
        } finally {
          act.disabled = false;
          no.disabled = false;
        }
      })();
    });
  }
  no.addEventListener("click", () => {
    // 只跳过这一个版本；下一个照常提示。已经武装的也一并撤销——「不用了」说的就是别装
    skipVersion(version);
    native()?.updateArm?.("");
    bar.remove();
  });
  bar.append(text, act, no);
  document.querySelector("header")?.after(bar);
})();
