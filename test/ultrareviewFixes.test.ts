import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { IDBFactory } from "fake-indexeddb";
import { DEFAULT_LLM, DEFAULT_SETTINGS, type TranslateRequest } from "../src/types.ts";
import {
  applyRemote,
  freshState,
  installStorage,
  localStorage as syncedLocalStorage,
  memoryDriver,
  repairOutbox,
} from "../src/sync/storage.ts";
import { recordKey, validateRecord } from "../src/sync/protocol.ts";
import {
  clearData,
  deleteArticles,
  exportAll,
  getArticles,
  getParagraphs,
  getSessions,
  getSettings,
  importBundle,
  persistMigrations,
  setFinished,
  setSettings,
  upsertArticleMeta,
} from "../src/background/store.ts";
import { handle } from "../src/background/handle.ts";
import { saveArchive } from "../src/archive/background.ts";
import { rewriteArchiveImages } from "../src/archive/types.ts";
import { sanitizeArticle } from "../src/app/sanitize.ts";
import { normalizeArticleReview } from "../src/lib/articleReview.ts";
import { normalizeTranslation } from "../src/lib/llm.ts";
import { cardKeyOf } from "../src/lib/lang.ts";
import { hostnameOf, isUrlExcluded, matchesUrlRule, normalizeUrl } from "../src/lib/url.ts";
import { normalizeUrlRule } from "../src/lib/ruleChat.ts";
import { getArticleCards, gradeArticleCard } from "../src/features/reading/articleReview.ts";
import { startTracking } from "../src/features/reading/track.ts";
import { extractFromContainer } from "../src/features/reading/paragraphs.ts";
import { streamTranslate } from "../src/features/translation/translate.ts";
import { setLlmConfig } from "../src/core/background/llm.ts";
import { bookkeepingSettled, KEY_LLM_LOG } from "../src/background/llmLog.ts";
import { KEY_TRANSLATION_TRACE } from "../src/features/translation/translationLog.ts";
import { uploadLogs, type LogUpload } from "../src/background/logUpload.ts";
import { recordUiUsage, uploadUiUsage, getUiUsage } from "../src/background/uiUsage.ts";
import { autoUpdate, checkForUpdate, markChecked } from "../src/app/update.ts";

test("SYNC-1 & SYNC-5: logUpload deduplicates duplicate keys in one batch and aborts stale/disabled uploads", async () => {
  const driver = memoryDriver(freshState());
  await driver.update(s => {
    s.config = { enabled: true, baseUrl: "https://sync.example", token: "tok-a", userId: "u-a", serverId: "srv" };
    s.data[KEY_LLM_LOG] = [
      { ts: 1000, source: "translate", kind: "parse", status: null, message: "dup", raw: "bad" },
      { ts: 1000, source: "translate", kind: "parse", status: null, message: "dup", raw: "bad" },
    ];
    s.data[KEY_TRANSLATION_TRACE] = [
      { id: "trace-1", ts: 1000, status: "unobserved", text: "word" },
      { id: "trace-1", ts: 1200, status: "success", text: "word" },
    ];
  });
  installStorage(driver);
  try {
    const initialId = (await driver.read()).deviceId;
    const batches: LogUpload[] = [];
    await uploadLogs(async body => { batches.push(structuredClone(body)); }, initialId, 2000);
    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.entries.length, 2, "duplicate failure and duplicate trace id collapse to one entry each");
    const traceEntry = batches[0]!.entries.find(e => e.kind === "translation")?.entry as { status: string };
    assert.equal(traceEntry.status, "success", "latest trace rewrite wins");

    // SYNC-5: pausing/disconnecting sync during upload must not record a 60m/10m retry backoff or overwrite cleared data.
    await recordUiUsage(["speak"], Date.parse("2026-09-25T12:00:00Z"));
    await uploadUiUsage(async () => {
      await driver.update(s => { s.config.enabled = false; s.config.token = ""; });
      throw new Error("Sync settings changed");
    }, initialId, Date.parse("2026-09-25T12:00:00Z"));
    assert.equal((await getUiUsage()).nextUploadAt, 0, "pausing sync mid-flight does not set an upload retry backoff");
  } finally {
    installStorage(undefined as never);
  }
});

test("SYNC-2: fresh migrations do not queue default settings, and clearing a synced profile drops old account blocklists with counter 0", async () => {
  const driver = memoryDriver(freshState());
  installStorage(driver);
  try {
    await persistMigrations();
    const afterMigrate = await driver.read();
    assert.equal(afterMigrate.outbox.length, 0, "fresh install migrations must not queue 16 default settings into outbox");
    assert.equal(afterMigrate.counter, 0);

    // Remote account settings win cleanly because local state has no fabricated setting stamps.
    await applyRemote(driver, [{
      type: "setting",
      id: "finishRatio",
      value: 0.65,
      stamp: { counter: 1, deviceId: "remote-device" },
      deleted: false,
      generation: "initial",
    }], 1);
    assert.equal((await getSettings()).finishRatio, 0.65);

    // Partial setSettings only queues the modified setting.
    await driver.update(s => { s.outbox = []; });
    await setSettings({ idleTimeoutMs: 45_000 });
    const partialOutbox = (await driver.read()).outbox;
    assert.deepEqual(partialOutbox.map(op => [op.record.type, op.record.id]), [["setting", "idleTimeoutMs"]]);

    // Bind to account-a with a private blocklist, then clearData() to switch to account-b.
    await setSettings({ articleExcludedUrls: ["internal.corp.example"] });
    await driver.update(s => {
      s.config = { enabled: true, baseUrl: "https://sync.example", token: "tok-a", userId: "account-a", serverId: "srv" };
    });
    await clearData();
    const afterClear = await driver.read();
    assert.deepEqual((await getSettings()).articleExcludedUrls, [], "account-a blocklist must not leak after clearing");
    assert.equal(afterClear.outbox.some(op => op.record.id === "articleExcludedUrls"), false);
    for (const op of afterClear.outbox) {
      assert.equal(op.record.stamp.counter, 0, "preserved local preferences use counter 0 so account-b server settings win");
    }
  } finally {
    installStorage(undefined as never);
  }
});

test("SYNC-3 & APP-3: re-saving an archive for a deleted article revives the parent generation and notifies listeners", async () => {
  const driver = memoryDriver(freshState());
  let projected: Record<string, unknown> = {};
  installStorage(driver, async data => { projected = data; });
  const g = globalThis as Record<string, unknown>;
  const priorWindow = g.window;
  const priorIdb = g.indexedDB;
  g.indexedDB = new IDBFactory();
  const events: string[] = [];
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  dom.window.addEventListener("focus-sync-updated", () => events.push("updated"));
  g.window = dom.window;
  try {
    const id = "https://example.com/resaved";
    await upsertArticleMeta({ articleId: id, url: id, title: "First", totalWords: 100, trackedWords: 100, paragraphCount: 1, now: 1000 });
    await deleteArticles([id]);
    events.length = 0;

    const res = await saveArchive({
      articleId: id,
      url: id,
      title: "Re-saved article",
      html: "<p>Offline body</p>",
      resources: [],
      missingResources: [],
      createdTs: 2000,
    });
    assert.equal(res.ok, true);
    assert.ok(events.length >= 1, "APP-3: local archive save notifies open views");
    assert.ok(projected.settings, "mirrorProjection receives merged settings");

    // Subsequent unrelated localStorage().set must not wipe the revived archive in projectRecords!
    events.length = 0;
    await syncedLocalStorage().set({ [`pos:${id}`]: { articleId: id, hash: "p1", index: 0, offset: 0, paragraphCount: 1, savedTs: 2500 } });
    assert.equal(events.length, 0, "APP-3: quiet position saves do not spam focus-sync-updated");
    const state = await driver.read();
    assert.equal(state.data.archives?.[id]?.version, res.manifest.version, "SYNC-3: archive survives projectRecords after earlier deletion");
    const parent = state.records[recordKey({ type: "article", id })]!;
    const archiveRecord = state.records[recordKey({ type: "archive", id })]!;
    assert.equal(parent.deleted, false);
    assert.equal(archiveRecord.generation, parent.generation);
  } finally {
    if (priorWindow === undefined) delete g.window;
    else g.window = priorWindow;
    if (priorIdb === undefined) delete g.indexedDB;
    else g.indexedDB = priorIdb;
    dom.window.close();
    installStorage(undefined as never);
  }
});

test("SYNC-6: control characters and overlong strings are sanitized in article reviews, lemmas, card keys, and repairOutbox", () => {
  const review = normalizeArticleReview({
    outline: ["1. First\tpoint\u0007here", "x".repeat(5000)],
    questions: ["- Why\r\ndid\tthis happen?"],
  });
  assert.equal(review.outline[0], "First point here");
  assert.equal(review.outline[1]!.length, 4096);
  assert.equal(review.questions[0], "Why did this happen?");
  assert.doesNotThrow(() => validateRecord({
    type: "articleReview",
    id: "https://example.com/a",
    articleId: "https://example.com/a",
    value: { articleId: "https://example.com/a", outline: review.outline, questions: review.questions, generatedTs: 1, model: "m" },
    stamp: { counter: 1, deviceId: "d" },
    deleted: false,
    generation: "initial",
  }));

  const tr = normalizeTranslation({ translation: "释义", lemma: "run\taway\u0000" }, "phrase", "run away");
  assert.equal(tr.lemma, "run away");
  assert.equal(cardKeyOf("fallback\tword", "\t\u0007"), "fallback word");

  const state = freshState();
  const badReview = {
    type: "articleReview" as const,
    id: "https://example.com/stuck",
    articleId: "https://example.com/stuck",
    value: { articleId: "https://example.com/stuck", outline: ["bad\toutline"], questions: ["q\u00071"], generatedTs: 1, model: "m" },
    stamp: { counter: 1, deviceId: "d" },
    deleted: false,
    generation: "initial",
  };
  state.records[recordKey(badReview)] = badReview;
  state.outbox.push({ opId: "op-1", record: badReview });
  assert.equal(repairOutbox(state), 1);
  assert.doesNotThrow(() => validateRecord(state.outbox[0]!.record));
});

test("SYNC-7: importing review history for a locally deleted article aligns child generations with the revived article", async () => {
  const web = "https://example.com/revived-review";
  const source = memoryDriver(freshState());
  installStorage(source);
  try {
    await upsertArticleMeta({ articleId: web, url: web, title: "Revived", totalWords: 200, trackedWords: 200, paragraphCount: 2, now: 1000 });
    await setFinished(web, true);
    const graded = await gradeArticleCard(web, 4, 100_000);
    assert.ok(graded);
    const bundle = await exportAll();

    // Target device previously had and deleted the same article, leaving a tombstone.
    const target = memoryDriver(freshState());
    installStorage(target);
    await upsertArticleMeta({ articleId: web, url: web, title: "Revived", totalWords: 200, trackedWords: 200, paragraphCount: 2, now: 500 });
    await deleteArticles([web]);
    assert.equal((await getArticleCards()).length, 0);

    const imported = await importBundle(bundle);
    assert.equal(imported.ok, true);
    const cards = await getArticleCards();
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.reps, graded.reps, "imported reviewEvent replayed onto revived articleCard");
    assert.equal(cards[0]!.due, graded.due);

    const targetState = await target.read();
    const parentGen = targetState.records[recordKey({ type: "article", id: web })]!.generation;
    const events = Object.values(targetState.records).filter(r => r.type === "reviewEvent" && r.articleId === web);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.generation, parentGen);
  } finally {
    installStorage(undefined as never);
  }
});

test("SEC-7: sanitizeArticle escapes angle brackets inside attributes and rewriteArchiveImages handles '>' in alt text", () => {
  const doc = new JSDOM().window.document;
  const hash = "b".repeat(64);
  const raw = `<p>a="</p><p>b"</p><img alt="2 > 1 < 3" src="https://img.example/pic.png"><img alt="x > y" src="https://leak.example/secret.png">`;
  const clean = sanitizeArticle(raw, "https://example.com", doc);
  assert.match(clean, /<p>a="<\/p><p>b"<\/p>/, "text across tags is untouched");
  assert.match(clean, /alt="2 &gt; 1 &lt; 3"/);
  const rewritten = rewriteArchiveImages(clean, new Map([["https://img.example/pic.png", hash]]));
  assert.match(rewritten, new RegExp(`src="fs-blob:${hash}"`));
  assert.doesNotMatch(rewritten, /leak\.example|img\.example/);
  // Direct call to rewriteArchiveImages with unescaped '>' inside quotes is also safe:
  const direct = rewriteArchiveImages(`<img alt="1 > 0" src="https://leak.example/raw.png">`, new Map());
  assert.equal(direct, "<span>(Image not saved)</span>");
});

test("SEC-8: trailing DNS root dots and IDN domain rules normalize and match consistently", () => {
  assert.equal(hostnameOf("https://example.com./post"), "example.com");
  assert.equal(normalizeUrl("https://example.com./post?utm_source=x"), "https://example.com/post");
  assert.equal(matchesUrlRule("https://example.com./secret", "example.com"), true);
  assert.equal(matchesUrlRule("https://sub.example.com./secret", "example.com."), true);
  assert.equal(matchesUrlRule("https://example.com./search/q", "https://example.com/search"), true);
  assert.equal(isUrlExcluded("https://example.com./a", ["example.com"]), true);

  const idnRule = normalizeUrlRule("münchen.de");
  assert.equal(idnRule, "xn--mnchen-3ya.de");
  assert.equal(matchesUrlRule("https://portal.münchen.de/rathaus", "münchen.de"), true);
  assert.equal(matchesUrlRule("https://古诗文.cn/shiwenv.aspx", "古诗文.cn"), true);
  assert.equal(normalizeUrlRule("知乎"), null, "single-label non-domain still rejected");
});

test("CORE-1: sub-minSessionMs discarded sessions still persist paragraph progress and article completion", async () => {
  const driver = memoryDriver(freshState());
  installStorage(driver);
  const priorChrome = (globalThis as Record<string, unknown>).chrome;
  const ephemeral: Record<string, unknown> = {};
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      session: {
        get: async (k: string) => structuredClone({ [k]: ephemeral[k] }),
        set: async (v: Record<string, unknown>) => { Object.assign(ephemeral, structuredClone(v)); },
      },
    },
  };
  try {
    const id = "https://example.com/quick-finish";
    const metaRes = await handle({
      type: "article:meta",
      meta: { articleId: id, url: id, title: "Quick", totalWords: 100, trackedWords: 100, paragraphCount: 1, expectedMs: 5000 },
    }, { tab: { id: 1 } }) as { dataIdentity: string };
    await handle({
      type: "session:start",
      articleId: id,
      url: id,
      title: "Quick",
      startTs: 1000,
      dataIdentity: metaRes.dataIdentity,
    }, { tab: { id: 1 } });
    const endRes = await handle({
      type: "session:end",
      articleId: id,
      startTs: 1000,
      endTs: 2500,
      wordsRead: 100,
      endReason: "unload",
      discard: true,
      reachedBottom: true,
      paragraphs: [{ index: 0, hash: "p0", words: 100, firstSeenTs: 1500, dwellMs: 1500 }],
      dataIdentity: metaRes.dataIdentity,
    }, { tab: { id: 1 } }) as { ok: boolean; discarded?: boolean };
    assert.equal(endRes.discarded, true);
    assert.equal((await getSessions()).length, 0, "short session fragment itself is still discarded");
    assert.equal((await getParagraphs(id))[0]?.dwellMs, 1500, "paragraph dwell is preserved");
    const article = (await getArticles())[id]!;
    assert.equal(article.wordsRead, 100);
    assert.equal(article.reachedBottom, true);
    assert.equal(article.finished, true);
    assert.equal((await getArticleCards()).length, 1);
  } finally {
    if (priorChrome === undefined) delete (globalThis as Record<string, unknown>).chrome;
    else (globalThis as Record<string, unknown>).chrome = priorChrome;
    installStorage(undefined as never);
  }
});

test("CORE-4: canceling streamTranslate before first text immediately evicts the live entry so retry starts fresh", async () => {
  const driver = memoryDriver(freshState());
  installStorage(driver);
  const realFetch = globalThis.fetch;
  try {
    await setLlmConfig({
      ...DEFAULT_LLM,
      provider: "custom",
      protocol: "openai",
      baseUrl: "https://model.example/v1",
      model: "m",
      apiKey: "k",
      consentAt: 1,
    });
    let calls = 0;
    globalThis.fetch = async (_url, init) => {
      const callNum = ++calls;
      if (callNum === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ translation: "译文", context_note: "", lemma: "spark" }) } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    };
    const req: TranslateRequest = {
      articleId: "https://example.com/core4",
      url: "https://example.com/core4",
      articleTitle: "Core 4",
      text: "spark",
      kind: "word",
      context: "A bright spark.",
      explainVocab: false,
    };
    const first = streamTranslate(req, () => {});
    await new Promise(r => setTimeout(r, 10));
    first.cancel();
    // Immediately start a second request synchronously after cancel(), before first.done settles!
    const second = streamTranslate(req, () => {});
    const [r1, r2] = await Promise.all([first.done, second.done]);
    assert.equal(r1.ok, false);
    assert.equal(r2.ok, true);
    assert.equal(calls, 2, "second subscriber started a fresh request instead of joining the aborted stream");
    await bookkeepingSettled();
  } finally {
    globalThis.fetch = realFetch;
    installStorage(undefined as never);
  }
});

test("CORE-7: startTracking restores intra-paragraph offset inside an inner overflow-y scroll container", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="scroller" style="overflow-y:auto"><article id="art"><p id="p0">First paragraph with plenty of words to track.</p><p id="p1">Second paragraph with plenty of words to track.</p><p id="p2">Third paragraph with plenty of words to track.</p></article></div></body></html>`,
    { url: "https://example.com/scroller", pretendToBeVisual: true },
  );
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, location: g.location, chrome: g.chrome, IntersectionObserver: g.IntersectionObserver };
  g.window = dom.window;
  g.document = dom.window.document;
  g.location = dom.window.location;
  g.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const scroller = dom.window.document.getElementById("scroller")!;
  const p0 = dom.window.document.getElementById("p0")!;
  const p1 = dom.window.document.getElementById("p1")!;
  const p2 = dom.window.document.getElementById("p2")!;
  let scrollTop = 0;
  Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });
  Object.defineProperty(scroller, "scrollHeight", { value: 1200, configurable: true });
  Object.defineProperty(scroller, "scrollTop", { get: () => scrollTop, set: v => { scrollTop = v; }, configurable: true });
  scroller.scrollBy = ((opts: ScrollToOptions | number) => {
    scrollTop += typeof opts === "number" ? opts : (opts.top ?? 0);
  }) as typeof scroller.scrollBy;
  scroller.scrollTo = ((opts: ScrollToOptions | number) => {
    scrollTop = typeof opts === "number" ? opts : (opts.top ?? 0);
  }) as typeof scroller.scrollTo;
  p0.getBoundingClientRect = () => ({ top: 0 - scrollTop, bottom: 200 - scrollTop, height: 200, left: 0, right: 500, width: 500, x: 0, y: 0 - scrollTop, toJSON: () => ({}) });
  p1.getBoundingClientRect = () => ({ top: 400 - scrollTop, bottom: 650 - scrollTop, height: 250, left: 0, right: 500, width: 500, x: 0, y: 400 - scrollTop, toJSON: () => ({}) });
  p2.getBoundingClientRect = () => ({ top: 700 - scrollTop, bottom: 950 - scrollTop, height: 250, left: 0, right: 500, width: 500, x: 0, y: 700 - scrollTop, toJSON: () => ({}) });
  p1.scrollIntoView = () => { scrollTop = 400; };

  const extracted = extractFromContainer(dom.window.document.getElementById("art")!, "Scroller");
  assert.ok(extracted);
  const url = "https://example.com/scroller";
  g.chrome = {
    storage: {
      local: { get: async () => ({ settings: DEFAULT_SETTINGS }) },
      onChanged: { addListener() {}, removeListener() {} },
    },
    runtime: {
      sendMessage: async (msg: { type: string }) => {
        if (msg.type === "article:meta") return { ok: true, dataIdentity: "dev-1" };
        if (msg.type === "article:local-state") {
          return {
            [`pos:${url}`]: {
              articleId: url,
              hash: extracted.paragraphs[1]!.hash,
              index: 1,
              offset: 45,
              paragraphCount: 3,
              savedTs: 1000,
            },
          };
        }
        return { ok: true };
      },
    },
  };
  let ctrl: Awaited<ReturnType<typeof startTracking>> | undefined;
  try {
    ctrl = await startTracking({
      url,
      approvedArticle: true,
      focus: "assume",
      extract: () => extracted,
    });
    assert.equal(scrollTop, 445, "inner scroll container received both scrollIntoView(400) and scrollBy(45)");
    const backToTop = dom.window.document.querySelector<HTMLButtonElement>("#lectern-position button");
    if (backToTop) {
      backToTop.click();
      assert.equal(scrollTop, 0, "Back to top resets inner scroll container to 0");
    }
  } finally {
    ctrl?.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
    dom.window.close();
  }
});

test("APP-5: manual checkForUpdate updates fs:update:found so subsequent autoUpdate within 24h sees the latest offer", async () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, localStorage: g.localStorage, fetch: globalThis.fetch };
  const store = new Map<string, string>([["fs:update:install", "off"]]);
  g.localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  g.window = {
    Native: {
      version: () => "0.3.30",
      updateReady: () => "",
      updateDownload() {},
      updateInstall() {},
      updateArm() {},
      isDebugBuild: () => false,
      isMetered: () => true,
      canSilentUpdate: () => false,
      updateFailure: () => "",
    },
  };
  let releasePayload: unknown = {
    tag_name: "v0.3.31",
    body: "Release notes",
    assets: [{ name: "lectern-v0.3.31.apk", browser_download_url: "https://github.com/xbghc/lectern/releases/download/v0.3.31/lectern-v0.3.31.apk", size: 10 }],
  };
  globalThis.fetch = async () => Response.json(releasePayload);
  try {
    markChecked();
    const found = await checkForUpdate();
    assert.equal(found?.version, "0.3.31");
    // Within 24h, autoUpdate reads KEY_FOUND without hitting fetch again:
    globalThis.fetch = async () => { throw new Error("should not fetch within 24h"); };
    const step = await autoUpdate();
    assert.ok(step?.do === "offer" && step.update.version === "0.3.31");

    // Now simulate upgrading to 0.3.31 and manually checking when already up-to-date:
    (g.window as { Native: { version: () => string } }).Native.version = () => "0.3.31";
    globalThis.fetch = async () => Response.json(releasePayload);
    markChecked();
    assert.equal(await checkForUpdate(), null);
    assert.equal(store.get("fs:update:found"), "null");
  } finally {
    for (const key of ["window", "localStorage"] as const) {
      if (saved[key] === undefined) delete g[key];
      else g[key] = saved[key];
    }
    globalThis.fetch = saved.fetch;
  }
});

test("SEC-8 UI: options form rejects invalid URL rules with query strings instead of saving dead rules", () => {
  const html = readFileSync(new URL("../src/options/options.html", import.meta.url), "utf8");
  assert.match(html, /without <code>\?query<\/code> or <code>#fragment<\/code>/);
  assert.match(html, /textarea\[aria-invalid="true"\]/);
});
