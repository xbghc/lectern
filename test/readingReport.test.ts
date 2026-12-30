import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { readingReport } from "../src/lib/readingReport.ts";
import { activityDays, recentActivity, type ActivitySession } from "../src/lib/activity.ts";
import { chapterId } from "../src/books/types.ts";
import type { Article, Session, Snippet } from "../src/types.ts";
import { renderMobileStatistics, resetMobileStatisticsState } from "../src/dashboard/mobileStatistics.ts";
const now = new Date(2026, 9, 27, 12).getTime();
const midnight = new Date(2026, 9, 27).getTime();
const session = (id: string, startTs: number, endTs: number, book = false): ActivitySession => ({ id, startTs, endTs,
  articleId: book ? chapterId("ab".repeat(32), 0) : "https://example.com/article", title: book ? "Chapter 1" : "Article", url: "" });

test("reading report splits midnight, deduplicates sessions and separates books from articles", () => {
  const article = session("article", midnight - 60_000, midnight + 120_000);
  const book = session("book", midnight + 120_000, midnight + 180_000, true);
  const report = readingReport([article, article, book], [], [], now, 7);
  assert.equal(report.totalMs, 240_000);
  assert.equal(report.articleMs, 180_000);
  assert.equal(report.bookMs, 60_000);
  assert.equal(report.groups[5]!.totalMs, 60_000);
  assert.equal(report.groups[6]!.totalMs, 180_000);
  assert.equal(report.readingDays, 2);
  assert.deepEqual(report.groups[6]!.titles, { articles: ["Article"], books: ["Chapter 1"] });
});
test("30 days includes older sessions and groups five local dates, while today clips future time", () => {
  const start = activityDays(now, 30)[0]!.startTs;
  const old = session("old", start + 1000, start + 2000);
  const future = session("live", now - 2000, now + 60_000);
  assert.equal(recentActivity([old as Session], now).length, 0);
  assert.equal(recentActivity([old as Session], now, 30).length, 1);
  const report = readingReport([old, future, session("bad", NaN, now)], [], [], now, 30);
  assert.equal(report.groups.length, 6);
  assert.equal(report.totalMs, 3000);
  assert.equal(report.groups[0]!.totalMs, 1000);
  assert.equal(readingReport([old, future], [], [], now, 1).totalMs, 2000);
});
test("summary uses completion dates, excludes EPUB chapters and deduplicates collected words", () => {
  const articles = [
    { id: "https://example.com/a", finished: true, finishedTs: midnight },
    { id: "https://example.com/b", finished: false, finishedTs: midnight },
    { id: chapterId("ab".repeat(32), 0), finished: true, finishedTs: midnight },
    { id: "https://example.com/c", finished: true, finishedTs: midnight - 1 },
  ] as Article[];
  const words = [{ text: "Word", kind: "word", createdTs: midnight }, { text: "word", kind: "word", createdTs: midnight },
    { text: "Sentence.", kind: "sentence", createdTs: midnight }, { text: "old", kind: "word", createdTs: midnight - 1 }] as Snippet[];
  const report = readingReport([], articles, words, now, 1);
  assert.deepEqual([report.completed, report.words, report.readingDays, report.totalMs], [1, 1, 0, 0]);
});

test("mobile statistics supports keyboard navigation, sub-minute totals, clean 30-day ticks, and zero-data recovery", async () => {
  const dom = new JSDOM('<!doctype html><html><body class="dash app"><button id="reading-back" type="button">Back</button><div id="statistics"></div></body></html>');
  const g = globalThis as Record<string, unknown>;
  g["document"] = dom.window.document;
  g["window"] = dom.window;

  const realNow = Date.now();
  const tenDaysAgo = realNow - 10 * 86_400_000;
  let sessions: ActivitySession[] = [
    session("older-article", tenDaysAgo - 180_000, tenDaysAgo),
    session("older-book", tenDaysAgo, tenDaysAgo + 60_000, true),
  ];

  g["chrome"] = {
    runtime: {
      sendMessage: async (msg: { type: string }) => {
        if (msg.type === "stats:activity") return { sessions };
        if (msg.type === "articles:list") return { articles: [] };
        if (msg.type === "snippets:list") return { snippets: [] };
        return {};
      },
    },
  };

  try {
    resetMobileStatisticsState();
    const root = dom.window.document.getElementById("statistics")!;
    await renderMobileStatistics(root);

    // Last 7 days has 0 reading, while 10 days ago has sessions: zero-data empty state offers 1-tap jump to Last 30 days.
    assert.match(root.textContent!, /No focused reading recorded in the last 7 days/);
    const jump30 = [...root.querySelectorAll("button")].find(b => b.textContent === "View last 30 days");
    assert.ok(jump30, "offers 1-tap View last 30 days recovery when older sessions exist");
    jump30.click();

    // Now on Last 30 days: 6 bars, clean date ticks without misleading 'onward', and 75%/25% breakdown.
    const bars30 = [...root.querySelectorAll<HTMLButtonElement>(".phone-stat-bars button")];
    assert.equal(bars30.length, 6);
    assert.equal(bars30.some(b => b.textContent?.includes("onward")), false);
    assert.match(root.querySelector(".phone-stat-legend")!.textContent!, /75%.*25%/);

    // Keyboard ArrowLeft on bars scrubs backward and updates active bar & focus.
    const barsGroup = root.querySelector<HTMLElement>(".phone-stat-bars")!;
    barsGroup.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    const activeAfterLeft = root.querySelectorAll<HTMLButtonElement>(".phone-stat-bars button");
    assert.equal(activeAfterLeft[4]!.getAttribute("aria-pressed"), "true");
    assert.equal(dom.window.document.activeElement, activeAfterLeft[4]);

    // Keyboard Home on date range switches to Today; sub-minute session renders fractional minutes instead of 0 min.
    sessions = [session("sub-minute", realNow - 48_000, realNow)];
    await renderMobileStatistics(root);
    const rangeGroup = root.querySelector<HTMLElement>(".phone-stat-ranges")!;
    rangeGroup.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    assert.equal(root.querySelector('.phone-stat-ranges button')!.getAttribute("aria-pressed"), "true");
    assert.equal(root.querySelector(".phone-stat-total")!.textContent, "0.8 min");
    assert.match(root.querySelector(".phone-stat-summary")!.textContent!, /1 sessionFocus sessions/);
  } finally {
    dom.window.close();
  }
});

test("mobile continue-reading card preserves continue label while surfacing source, progress, and time remaining", async () => {
  const dom = new JSDOM('<!doctype html><html><body class="dash app"><div id="continue-reading"></div></body></html>');
  const g = globalThis as Record<string, unknown>;
  g["document"] = dom.window.document;
  g["window"] = dom.window;
  try {
    const { renderReadingHome } = await import("../src/dashboard/overview.ts");
    const article = {
      id: "https://example.com/deep-work",
      url: "https://example.com/deep-work",
      title: "Deep Work in Practice",
      finished: false,
      trackedWords: 1000,
      totalWords: 1000,
      wordsRead: 400,
      totalMs: 120_000,
      readingMs: 120_000,
      sessionCount: 1,
      lastSeenTs: Date.now(),
    } as Article;
    await renderReadingHome([article], { words: 2000, ms: 600_000, sessions: 3, windowDays: 30, updatedTs: Date.now() }, () => undefined, {});
    const card = dom.window.document.querySelector(".phone-continue")!;
    assert.ok(card);
    const btn = card.querySelector(".phone-continue-button")!;
    assert.equal(btn.textContent, "continue");
    assert.match(btn.getAttribute("aria-label")!, /^Continue reading “Deep Work in Practice” \(40%\)$/);
    assert.match(card.querySelector(".phone-continue-meta")!.textContent!, /example\.com · Article · 40% · About 3 min left/);
  } finally {
    dom.window.close();
  }
});

test("mobile home workspace exposes paste-article with direct URL focus, updates words in place, clears non-empty filters, and bridges review queues", async () => {
  const html = readFileSync(new URL("../src/app/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "https://app.test/index.html" });
  const g = globalThis as Record<string, unknown>;
  g["document"] = dom.window.document;
  g["window"] = dom.window;
  g["location"] = dom.window.location;

  const doc = dom.window.document;
  let dueWordsCount = 1;
  let dueArticlesCount = 1;
  const articles: Article[] = [
    {
      id: "https://example.com/unfinished",
      url: "https://example.com/unfinished",
      title: "Unfinished Essay",
      finished: false,
      reachedBottom: false,
      trackedWords: 1000,
      totalWords: 1000,
      wordsRead: 300,
      paragraphCount: 10,
      readParagraphCount: 3,
      sessionCount: 1,
      totalMs: 60_000,
      maxSessionMs: 60_000,
      firstSeenTs: 1,
      lastSeenTs: 20,
      finishedTs: null,
    },
    {
      id: "https://example.com/finished",
      url: "https://example.com/finished",
      title: "Finished Essay",
      finished: true,
      reachedBottom: true,
      trackedWords: 800,
      totalWords: 800,
      wordsRead: 800,
      paragraphCount: 8,
      readParagraphCount: 8,
      sessionCount: 2,
      totalMs: 180_000,
      maxSessionMs: 100_000,
      firstSeenTs: 1,
      lastSeenTs: 10,
      finishedTs: 10,
    },
  ];
  const snippets: Snippet[] = [
    {
      id: "s-1",
      articleId: articles[0]!.id,
      url: articles[0]!.url,
      articleTitle: articles[0]!.title,
      text: "epistemic",
      kind: "word",
      context: "Epistemic humility matters.",
      createdTs: 10,
      translation: "认知的",
      contextNote: "",
      pos: "adj.",
      phonetic: "/ˌepɪˈstemɪk/",
      lemma: "epistemic",
      usage: null,
      vocab: [],
      cardId: "c-1",
    },
    {
      id: "s-2",
      articleId: articles[0]!.id,
      url: articles[0]!.url,
      articleTitle: articles[0]!.title,
      text: "Attention shapes memory.",
      kind: "sentence",
      context: "Attention shapes memory.",
      createdTs: 20,
      translation: "注意力塑造记忆。",
      contextNote: "",
      pos: null,
      phonetic: null,
      lemma: null,
      usage: null,
      vocab: [],
      cardId: null,
    },
  ];

  let snippetsListCalls = 0;
  g["chrome"] = {
    storage: { local: { get: async () => ({}) } },
    runtime: {
      sendMessage: async (msg: { type: string; id?: string; articleId?: string }) => {
        if (msg.type === "articles:list") return { articles, speed: null };
        if (msg.type === "snippets:list") { snippetsListCalls++; return { snippets }; }
        if (msg.type === "snippet:enqueue") { dueWordsCount++; return { ok: true, card: { id: "c-2" } }; }
        if (msg.type === "review:stats") return { dueNow: dueWordsCount, total: 2, newCount: 1, learningCount: 0, reviewCount: 1, forecast: [dueWordsCount, 0, 0, 0, 0, 0, 0] };
        if (msg.type === "review:due") return { cards: [], stats: { dueNow: 0, total: 2, newCount: 0, learningCount: 0, reviewCount: 2, forecast: [0, 0, 0, 0, 0, 0, 0] } };
        if (msg.type === "article:review-due") {
          return {
            items: msg.articleId ? [] : [],
            stats: { dueNow: dueArticlesCount, total: 1, newCount: 1, learningCount: 0, reviewCount: 0, forecast: [dueArticlesCount, 0, 0, 0, 0, 0, 0] },
          };
        }
        if (msg.type === "article:review-state") return { finished: true, hasText: true, hasReview: false, card: null };
        return { ok: true };
      },
    },
  };

  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    await import("../src/dashboard/index.ts");
    await tick();
    await tick();

    // 1. Reachability: #add-article stays null on app, while #paste-article opens dialog and focuses #add-url directly.
    assert.equal(doc.getElementById("add-article"), null);
    const pasteBtn = doc.getElementById("paste-article") as HTMLButtonElement;
    assert.ok(pasteBtn);
    assert.equal(pasteBtn.hidden, false);
    pasteBtn.click();
    assert.equal(doc.getElementById("article-dialog")!.hasAttribute("open"), true);
    assert.equal(doc.activeElement, doc.getElementById("add-url"));
    (doc.getElementById("close-add") as HTMLButtonElement).click();
    assert.equal(doc.getElementById("article-dialog")!.hasAttribute("open"), false);

    // 2. Vocabulary in-place enqueue & 1-tap non-empty filter clearing + two-stage Escape.
    (doc.querySelector('.tab[data-tab="words"]') as HTMLButtonElement).click();
    await tick();
    assert.equal(pasteBtn.hidden, true, "paste-article hides outside Reading pane");
    const callsBeforeEnqueue = snippetsListCalls;
    const disclosuresBefore = [...doc.querySelectorAll<HTMLDetailsElement>("#words details.app-word-disclosure")];
    assert.equal(disclosuresBefore.length, 2);
    const sentenceNode = disclosuresBefore.find(d => d.querySelector(".title")?.textContent === "Attention shapes memory.")!;
    sentenceNode.open = true;
    const enqueueBtn = [...sentenceNode.querySelectorAll("button")].find(b => b.textContent === "Add to review")!;
    enqueueBtn.click();
    await tick();
    assert.equal(snippetsListCalls, callsBeforeEnqueue, "in-place enqueue does not reload entire vocabulary list");
    assert.equal(
      [...doc.querySelectorAll<HTMLDetailsElement>("#words details.app-word-disclosure")].find(d => d.querySelector(".title")?.textContent === "Attention shapes memory."),
      sentenceNode,
      "DOM node identity preserved without scroll/layout wipe",
    );
    assert.equal(sentenceNode.querySelector(".pill.done")?.textContent, "In review");
    assert.equal(doc.getElementById("due-badge")!.textContent, "2");

    // Non-empty filter exposes #clear-word-filters and two-stage Escape.
    (doc.getElementById("words-search") as HTMLButtonElement).click();
    const kindSelect = doc.getElementById("kind-filter") as HTMLSelectElement;
    kindSelect.value = "word";
    kindSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    const clearWordsBtn = doc.getElementById("clear-word-filters") as HTMLButtonElement;
    assert.equal(clearWordsBtn.hidden, false, "1-tap Clear filters shown when filtered results > 0");
    clearWordsBtn.click();
    assert.equal(kindSelect.value, "");
    assert.equal(clearWordsBtn.hidden, true);
    doc.getElementById("word-tools")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(doc.getElementById("word-tools")!.hidden, true);

    // 3. Article search stays non-inert on focusout & Clear filters while #article-tools is open, and review remembers origin.
    (doc.querySelector('.tab[data-tab="articles"]') as HTMLButtonElement).click();
    await tick();
    (doc.getElementById("workspace-search") as HTMLButtonElement).click();
    const qArticle = doc.getElementById("q-article") as HTMLInputElement;
    assert.equal(qArticle.hasAttribute("inert"), false);
    doc.getElementById("search-box")!.dispatchEvent(new dom.window.FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    assert.equal(qArticle.hasAttribute("inert"), false, "#q-article never becomes inert on focusout while #article-tools is open");
    qArticle.value = "Finished";
    qArticle.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    (doc.querySelector('#finish-filter [data-filter="done"]') as HTMLButtonElement).click();
    const clearArticleBtn = doc.getElementById("clear-article-filters") as HTMLButtonElement;
    assert.equal(clearArticleBtn.hidden, false);
    assert.equal(clearArticleBtn.parentElement?.id, "article-filter-bar");
    clearArticleBtn.click();
    assert.equal(qArticle.value, "");
    assert.equal(qArticle.hasAttribute("inert"), false, "#q-article stays non-inert and focused after clearing filters");
    assert.equal(doc.activeElement, qArticle);
    (doc.querySelector('#finish-filter [data-filter="done"]') as HTMLButtonElement).click();
    assert.equal(doc.getElementById("clear-article-filters")!.hidden, false);
    const reviewFromArticle = [...doc.querySelectorAll<HTMLButtonElement>("#articles .article-menu-body button")].find(b => b.textContent === "Review")!;
    reviewFromArticle.click();
    await tick();
    await tick();
    assert.equal(doc.body.dataset.pane, "review");
    assert.equal(doc.getElementById("review-back-label")!.textContent, "Back to reading");
    assert.ok(doc.querySelector("#review-area .empty-state"), "article review empty/no-card state renders actionable .empty-state");
    (doc.getElementById("review-back") as HTMLButtonElement).click();
    await tick();
    await tick();
    assert.equal(doc.body.dataset.pane, "articles", "returns to Reading when review was launched from an article card");
  } finally {
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    dom.window.close();
  }
});
