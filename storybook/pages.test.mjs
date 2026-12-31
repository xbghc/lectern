import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { compilePages } from '../.storybook/pages-plugin.mjs';

const pages = await compilePages();

test('compact reading controls keep filters, selection and book contents reachable', async () => {
  let close, confirmation = '';
  const dom = new JSDOM(pages.app.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"app",state:"populated",tab:"articles"}</script>'), {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.confirm = message => { confirmation = message; return false; };
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  try {
    await settle();
    const { document } = dom.window;
    assert.equal(document.getElementById('home-shelf'), null);
    assert.equal(document.getElementById('reading-queue-title'), null);
    assert.ok(document.querySelector('.workspace-bar #show-books'));
    assert.equal(document.getElementById('show-books').hidden, false);
    assert.equal(document.querySelectorAll('#articles .article-card').length, 1, 'unfinished articles follow the resume card without repeating it');
    assert.equal(document.getElementById('article-tools-toggle'), null);
    assert.equal(document.getElementById('add-article'), null);
    const tools = document.getElementById('workspace-search');
    tools.click(); await settle();
    assert.equal(tools.getAttribute('aria-expanded'), 'true');
    document.querySelector('#finish-filter [data-filter="done"]').click();
    assert.equal(document.querySelectorAll('#articles .article-card').length, 1);
    tools.click(); await settle();
    assert.equal(document.getElementById('article-tools').open, false);
    assert.equal(tools.dataset.filtered, 'true');
    assert.equal(document.querySelectorAll('#articles .article-card').length, 1, 'collapsing controls preserves an active filter');
    tools.click(); await settle();
    const manage = document.getElementById('manage-articles'); manage.click();
    assert.equal(manage.getAttribute('aria-label'), 'Done selecting');
    const select = document.querySelector('#articles input[type="checkbox"]'); select.checked = true;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.equal(document.getElementById('delete-articles').disabled, false);
    tools.click(); await settle();
    assert.equal(manage.getAttribute('aria-pressed'), 'false', 'closing controls exits bulk selection');
    document.getElementById('show-books').click(); await settle();
    assert.equal(document.getElementById('pane-books').hidden, false);
    assert.equal(document.getElementById('show-books').hidden, true);
    const importButton = document.getElementById('import-book');
    assert.equal(importButton.hidden, false, 'bookshelf always exposes its add action');
    importButton.click(); await settle();
    assert.match(document.getElementById('book-status').textContent, /Android app/);
    const book = document.querySelector('.book-card'), toc = book.querySelector('.book-toc');
    assert.equal(book.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '37');
    assert.equal(book.querySelector('.shelf-cover').textContent, '', 'fallback covers do not repeat the title');
    const summary = toc.querySelector('summary');
    assert.match(summary.getAttribute('aria-label'), /Contents of/); assert.ok(summary.title);
    summary.click(); await settle();
    assert.equal(toc.open, true); assert.ok(toc.querySelectorAll('.chapter-row a').length > 0);
    const remove = book.querySelector('.book-delete');
    assert.ok(remove.getAttribute('aria-label')); assert.ok(remove.title);
    remove.click(); assert.match(confirmation, /The Art of Deep Reading/);
    assert.equal(document.querySelectorAll('.book-card').length, 1, 'cancelled deletion preserves the book');
    document.getElementById('reading-back').click(); await settle();
    assert.equal(document.getElementById('pane-articles').hidden, false);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('Android vocabulary expands in place, keeps filters visible and updates the word review count', async () => {
  let close;
  const dom = new JSDOM(pages.app.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"app",state:"populated",tab:"words"}</script>'), {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  try {
    await settle();
    const { document, Event, chrome } = dom.window;
    const cards = () => [...document.querySelectorAll('#words details.app-word-disclosure')];
    const sentence = () => cards().find(card => card.querySelector('.title').textContent === 'Attention is a practice.');
    assert.equal(cards().length, 3);
    assert.ok(cards().every(card => !card.open));
    assert.equal(document.getElementById('due-badge').textContent, '2', 'article reviews are excluded from vocabulary count');
    assert.equal(document.querySelector('.phone-nav-link[aria-label="Settings"] span:last-child').textContent, 'Settings');
    sentence().querySelector('summary').click(); await settle();
    assert.equal(sentence().open, true);
    assert.equal(sentence().querySelector('.word-practice'), null, 'sentences have no AI word-practice action');
    const add = [...sentence().querySelectorAll('button')].find(button => button.textContent === 'Add to review');
    add.click(); await settle();
    assert.equal(sentence().open, true, 'saving preserves the expanded entry');
    assert.ok(sentence().querySelector('.pill.done'));
    assert.equal(document.getElementById('due-badge').textContent, '3');
    const remove = sentence().querySelector('.danger');
    remove.click();
    assert.equal((await chrome.runtime.sendMessage({ type: 'snippets:list' })).snippets.length, 3, 'first delete tap asks for confirmation');
    assert.match(remove.textContent, /review progress/);
    remove.click(); await settle();
    assert.equal(cards().length, 2);
    assert.equal(document.getElementById('due-badge').textContent, '2');
    assert.ok(cards().every(card => card.querySelector('a.word-practice')));
    const search = document.getElementById('words-search'), panel = document.getElementById('word-tools');
    assert.equal(panel.hidden, true); search.click(); assert.equal(panel.hidden, false);
    const query = document.getElementById('q-word'); query.value = 'no matching vocabulary'; query.dispatchEvent(new Event('input', { bubbles: true }));
    await settle(); search.click();
    assert.equal(panel.hidden, false, 'active search cannot be hidden');
    assert.equal(cards().length, 0);
    document.querySelector('#words .word-empty button').click(); await settle();
    assert.equal(query.value, ''); assert.equal(cards().length, 2);
    const kind = document.getElementById('kind-filter'); kind.value = 'phrase'; kind.dispatchEvent(new Event('change', { bubbles: true }));
    search.click();
    assert.equal(panel.hidden, false, 'active type filter cannot be hidden');
    assert.equal(cards().length, 1); assert.equal(cards()[0].querySelector('.title').textContent, 'mental model');
    kind.value = ''; kind.dispatchEvent(new Event('change', { bubbles: true })); search.click();
    assert.equal(panel.hidden, true);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('EPUB import stays available from the shelf toolbar and its empty state', async () => {
  for (const state of ['populated', 'empty']) {
    let close, picks = 0;
    const dom = new JSDOM(pages.app.replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__=${JSON.stringify({page:'app',state,tab:'articles'})}</script>`), {
      url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) {
        close = window.close.bind(window); window.structuredClone = structuredClone;
        window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
        window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        window.Native = { epubOpen() {}, epubPick(id) { picks++; window.__fsEpub.picked(id, '', ''); } };
      },
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 60));
    try {
      await settle();
      const { document } = dom.window, toolbar = document.getElementById('import-book');
      assert.equal(toolbar.hidden, true);
      document.getElementById('show-books').click(); await settle();
      assert.equal(toolbar.hidden, false);
      const trigger = state === 'empty' ? document.getElementById('import-book-empty') : toolbar;
      assert.equal(trigger.hidden, false); trigger.click(); await settle();
      assert.equal(picks, 1); assert.equal(toolbar.disabled, false);
      assert.equal(document.getElementById('book-status').textContent, '');
      document.getElementById('reading-back').click(); await settle();
      assert.equal(toolbar.hidden, true);
      assert.deepEqual(Array.from(dom.window.__previewErrors), []);
    } finally { close(); }
  }
});

const scenarios = [
  ['popup', 'populated', 'current', "Tracking focus"],
  ['popup', 'empty', 'current', "No focus sessions yet"],
  ['popup', 'error', 'current', "Article detection failed"],
  ['popup', 'populated', 'translation', "Text translation"],
  ['dashboard', 'populated', 'articles', "3 articles"],
  ['dashboard', 'empty', 'articles', "No reading history yet"],
  ['dashboard', 'populated', 'words', 'consolidate'],
  ['dashboard', 'populated', 'stats', "Longest session today"],
  ['app', 'populated', 'books', "The Art of Deep Reading"],
  ['dashboard', 'populated', 'review', "Show answer"],
  ['dashboard', 'populated', 'articleReview', 'Understanding the browser event loop'],
  ['dashboard', 'populated', 'classification', "AI: not an article"],
  ['dashboard', 'error', 'classification', "AI: classification failed"],
  ['app', 'populated', 'classification', "AI: not an article"],
  ['options', 'populated', 'articles', "Reading blocklist"],
  ['options', 'error', 'articles', "1 reading item (including 2 records) could not be uploaded and remain on this device"],
  ['appOptions', 'error', 'articles', "1 reading item (including 2 records) could not be uploaded and remain on this device"],
  ['sidepanel', 'populated', 'articles', 'consolidate'],
  ['app', 'populated', 'articles', "continue"],
  ['appOptions', 'populated', 'articles', "Settings"],
  ['app', 'populated', 'stats', "Last 30 days"],
  ['chat', 'populated', 'articles', "Put your reading into words."],
  ['chat', 'empty', 'articles', "No words to practice yet"],
  ['reader', 'populated', 'articles', 'Attention is a practice'],
  ['reader', 'populated', 'bookReader', "Introduction: Reading Faster, Remembering Less"],
  ['reader', 'loading', 'articles', "AI is checking"],
  ['reader', 'empty', 'articles', "Could not fetch this page"],
];
for (const [page, state, tab, expected] of scenarios) test(`${page}: ${state} / ${tab}`, async () => {
  const html = pages[page].replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__=${JSON.stringify({ page, state, tab })}</script>`);
  let closeWindow;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeWindow = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.scrollTo = () => {};
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  try {
    await new Promise(resolve => setTimeout(resolve, tab === 'classification' ? 450 : 100));
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
    dom.window.document.querySelectorAll("script").forEach(script => script.remove());
    assert.ok(dom.window.document.body.textContent.includes(expected), `missing ${expected}: ${dom.window.document.body.textContent.slice(0, 1200)}`);
    assert.equal(dom.window.localStorage.getItem('fs:update:auto'), 'off');
  } finally { closeWindow(); }
});

test('page bundles inline their assets and replace only the App platform boot', () => {
  assert.equal(Object.keys(pages).length, 8);
  for (const html of Object.values(pages)) {
    assert.ok(html.includes('connect-src'));
    assert.equal(/<script[^>]+src=/.test(html), false);
    assert.equal(/<link[^>]+rel="stylesheet"/.test(html), false);
    assert.ok(html.includes('data:font/woff2;base64,'));
  }
});

test('clearing records reports storage or messaging failures and permits retry without claiming success', async () => {
  const html = pages.appOptions.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"appOptions",state:"populated",tab:"articles"}</script>');
  let close;
  const dom = new JSDOM(html, { url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder; window.confirm = () => true;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  try {
    await settle();
    const { chrome, document } = dom.window, original = chrome.runtime.sendMessage;
    const button = document.getElementById('clear'), status = document.getElementById('data-status');
    const before = await original({ type: 'data:export' });
    chrome.runtime.sendMessage = message => message.type === 'data:clear' ? Promise.resolve({ ok: false, error: 'Resource storage is unavailable' }) : original(message);
    button.click(); await settle();
    assert.match(status.textContent, /Could not clear.*Resource storage is unavailable/);
    assert.equal(button.disabled, false);
    assert.equal((await original({ type: 'data:export' })).articles.length, before.articles.length);
    chrome.runtime.sendMessage = message => message.type === 'data:clear' ? Promise.reject(new Error('Message channel closed')) : original(message);
    button.click(); await settle();
    assert.match(status.textContent, /Could not clear.*Message channel closed/);
    assert.equal(button.disabled, false);
    chrome.runtime.sendMessage = original;
    button.click(); await settle();
    assert.equal(status.textContent, 'Cleared');
    assert.equal((await original({ type: 'data:export' })).articles.length, 0);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('sync settings keep secrets out of status, require a new token for a new address, and preserve local records on disconnect', async () => {
  const html = pages.options.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"options",state:"populated",tab:"articles"}</script>');
  let closeWindow;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeWindow = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  try {
    await settle();
    const { document, chrome } = dom.window;
    const token = document.getElementById('sync-token');
    assert.equal(token.value, '');
    assert.ok(document.getElementById('sync-summary').textContent.includes("Sync enabled"));
    const before = await chrome.runtime.sendMessage({ type: 'data:export' });
    document.getElementById('sync-url').value = 'https://other.example.com';
    document.getElementById('sync-test').click();
    await settle();
    assert.ok(document.getElementById('sync-feedback').textContent.includes("Re-enter your token"));
    assert.equal((await chrome.runtime.sendMessage({ type: 'sync:get' })).baseUrl, 'https://sync.example.com');
    document.getElementById('sync-url').value = 'https://sync.example.com';
    token.value = 'preview-secret-never-rendered';
    document.getElementById('sync-save').click();
    await settle();
    assert.equal(token.value, '');
    assert.equal(document.getElementById('sync-summary').textContent.includes('preview-secret-never-rendered'), false);
    document.getElementById('sync-pause').click();
    await settle();
    assert.equal(document.getElementById('sync-run').disabled, true);
    document.getElementById('sync-disconnect').click();
    await settle();
    const status = await chrome.runtime.sendMessage({ type: 'sync:get' });
    assert.equal(status.tokenSet, false);
    assert.equal(status.enabled, false);
    const after = await chrome.runtime.sendMessage({ type: 'data:export' });
    assert.equal(after.articles.length, before.articles.length);
    assert.equal(after.snippets.length, before.snippets.length);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { closeWindow(); }
});

test('options form tracks unsaved changes, keeps blacklists on reset, and only the extension page gets a section index', async () => {
  const open = (page, state = 'populated') => {
    const html = pages[page].replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__=${JSON.stringify({ page, state, tab: 'articles' })}</script>`);
    let closeWindow;
    const dom = new JSDOM(html, {
      url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) {
        closeWindow = window.close.bind(window);
        window.structuredClone = structuredClone;
        window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
        window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      },
    });
    return { dom, close: () => closeWindow() };
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));

  const app = open('appOptions');
  try {
    assert.equal(app.dom.window.document.getElementById('savebar').hidden, true, 'mobile savebar starts hidden on frame 0');
    assert.equal(app.dom.window.document.getElementById('save').disabled, true, 'mobile save starts disabled on frame 0');
    await settle();
    const { document, chrome, Event } = app.dom.window;
    assert.equal(document.querySelector('.section-nav'), null);
    assert.equal(document.getElementById('save-llm'), null);
    for (const id of ['sec-finish', 'sec-position', 'sec-review', 'sec-attention', 'sec-paragraph', 'sec-rule-chat']) {
      assert.equal(document.getElementById(id), null, `${id} is absent from Android settings`);
    }
    const appDefaults = await chrome.runtime.sendMessage({ type: 'settings:get' });
    assert.equal(appDefaults.finishRatio, .9);
    assert.equal(appDefaults.restorePositionEnabled, true);
    assert.equal(appDefaults.articleReviewEnabled, true);
    const type = (id, value) => { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); };
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    let modelTests = 0;
    chrome.runtime.sendMessage = msg => { if (msg.type === 'llm:test') modelTests++; return send(msg); };
    type('model', 'saved-from-global-button');
    type('apiKey', 'synthetic-unified-save-key');
    type('ctxChars', '850');
    assert.equal(document.getElementById('savebar').classList.contains('is-dirty'), true);
    assert.equal(document.getElementById('test-llm').disabled, false);
    assert.equal(document.getElementById('test-llm').textContent, 'Save changes and test');
    assert.equal(document.getElementById('model-advanced').open, false);
    assert.equal(document.getElementById('reset').closest('#savebar'), null);
    const leaving = new Event('beforeunload', { cancelable: true });
    app.dom.window.dispatchEvent(leaving);
    assert.equal(leaving.defaultPrevented, true);
    document.getElementById('save').click();
    await settle();
    assert.equal((await chrome.runtime.sendMessage({ type: 'llm:get' })).model, 'saved-from-global-button');
    assert.equal((await chrome.runtime.sendMessage({ type: 'settings:get' })).contextChars, 850);
    assert.equal((await chrome.runtime.sendMessage({ type: 'settings:get' })).finishRatio, .9);
    assert.equal(document.getElementById('apiKey').value, '');
    assert.equal(document.getElementById('savebar').classList.contains('is-dirty'), false);
    assert.equal(modelTests, 0, 'Saving does not make a model request');
    document.getElementById('test-llm').click();
    await settle();
    assert.equal(modelTests, 1);
    type('model', 'saved-and-tested-together');
    document.getElementById('test-llm').click();
    await settle();
    assert.equal((await chrome.runtime.sendMessage({ type: 'llm:get' })).model, 'saved-and-tested-together');
    assert.equal(modelTests, 2);
    assert.match(document.getElementById('llm-status').textContent, /Connected/);
    assert.equal(document.getElementById('save').disabled, true);
    document.getElementById('consent-revoke').click();await settle();
    type('model', 'saved-without-consent');
    document.getElementById('test-llm').click();await settle();
    assert.equal((await chrome.runtime.sendMessage({type:'llm:get'})).model,'saved-without-consent');
    assert.equal(modelTests,2,'Saving and testing must not bypass consent');
    assert.match(document.getElementById('llm-status').textContent,/sharing notice/);
    type('model','saved-when-consenting');
    assert.equal(document.getElementById('consent-agree').textContent,'Save changes and agree');
    document.getElementById('consent-agree').click();await settle();
    assert.equal((await chrome.runtime.sendMessage({type:'llm:get'})).model,'saved-when-consenting');
    assert.equal(modelTests,2);
    type('apiKey', 'unsaved-key');
    document.getElementById('revert').click();
    assert.equal(document.getElementById('apiKey').value, '');
    assert.equal(document.getElementById('savebar').classList.contains('is-dirty'), false);
    document.getElementById('reset').click();
    document.getElementById('save').click(); await settle();
    assert.equal((await chrome.runtime.sendMessage({ type: 'settings:get' })).finishRatio, .9, 'reset keeps the Android threshold');
    assert.deepEqual(Array.from(app.dom.window.__previewErrors), []);
  } finally { app.close(); }

  const { dom, close } = open('options');
  try {
    await settle();
    const { document, chrome, Event } = dom.window;
    const type = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
    const bar = document.getElementById('savebar');
    const status = document.getElementById('status');
    const revert = document.getElementById('revert');

    const links = [...document.querySelectorAll('.section-nav a')];
    assert.equal(links.length, document.querySelectorAll('body > fieldset').length);
    assert.ok(links.every(link => document.getElementById(link.getAttribute('href').slice(1))?.tagName === 'FIELDSET'));
    assert.deepEqual([...document.querySelectorAll('.section-nav p')].map(p => p.textContent), ["Connections", "Preferences", "Maintenance"]);

    // Model settings share the global Save and unsaved-change indicator.
    assert.equal(bar.classList.contains('is-dirty'), false);
    assert.equal(revert.hidden, true);
    type('model', 'another-model');
    assert.equal(bar.classList.contains('is-dirty'), true);
    assert.equal(status.textContent, "1 unsaved changes");

    const editJson = edit => {
      const value = JSON.parse(document.getElementById('advanced-json').value);
      edit(value); type('advanced-json', JSON.stringify(value, null, 2));
    };
    for (const id of ['finishRatio', 'idle', 'stall', 'ctxChars', 'maxTokens', 'timeout', 'sec-rule-chat']) {
      assert.equal(document.getElementById(id), null, `${id} is JSON-only or removed from extension settings`);
    }
    assert.ok(document.getElementById('thinking'), 'thinking toggle stays in extension Model connection');
    assert.ok(document.getElementById('thinkingEffort'), 'thinking effort stays in extension Model connection');
    editJson(value => { value.reading.finishRatio = .85; });
    type('excluded', 'https://example.com/search\nnews.example.com');
    assert.equal(bar.classList.contains('is-dirty'), true);
    assert.equal(status.textContent, "3 unsaved changes");
    assert.equal(revert.hidden, false);

    // 恢复默认只动开关和阈值，名单原样留着
    editJson(value => { value.reading.idleTimeoutMs = 45_000; });
    document.getElementById('reset').click();
    const defaults = JSON.parse(document.getElementById('advanced-json').value);
    assert.equal(defaults.reading.idleTimeoutMs, 30_000);
    assert.equal(defaults.reading.finishRatio, .8);
    assert.equal(document.getElementById('excluded').value, 'https://example.com/search\nnews.example.com');

    revert.click();
    assert.equal(bar.classList.contains('is-dirty'), false);
    assert.equal(document.getElementById('excluded').value.includes('news.example.com'), false);

    // Invalid JSON blocks every global save route before any model or preference writes.
    const saved = await chrome.runtime.sendMessage({ type: 'settings:get' });
    const savedModel = await chrome.runtime.sendMessage({ type: 'llm:get' });
    type('model', 'must-not-save-invalid-json');
    editJson(value => { value.reading.idleTimeoutMs = 100_000; value.reading.stallTimeoutMs = 90_000; });
    for (const id of ['save', 'test-llm', 'consent-agree']) assert.equal(document.getElementById(id).disabled, true);
    document.getElementById('save').click();
    document.getElementById('test-llm').click();
    document.getElementById('consent-agree').click();
    await settle();
    assert.deepEqual(await chrome.runtime.sendMessage({ type: 'settings:get' }), saved);
    assert.deepEqual(await chrome.runtime.sendMessage({ type: 'llm:get' }), savedModel);
    assert.equal(document.getElementById('advanced-json').getAttribute('aria-invalid'), 'true');
    assert.equal(document.getElementById('advanced-json').validity.customError, true);
    assert.match(document.getElementById('advanced-json-error').textContent, /stallTimeoutMs.*line \d+, column \d+/);
    assert.equal(status.classList.contains('error'), true);
    editJson(value => {
      value.reading.stallTimeoutMs = 200_000;
      value.reading.minSessionMs = 12_551;
      value.reading.finishRatio = .8571;
      value.model.timeoutMs = 18_501;
    });
    assert.equal(document.getElementById('advanced-json').hasAttribute('aria-invalid'), false);
    assert.equal(document.getElementById('advanced-json').validity.customError, false);

    document.getElementById('save').click();
    await settle();
    const applied = await chrome.runtime.sendMessage({ type: 'settings:get' });
    assert.equal(applied.stallTimeoutMs, 200_000);
    assert.equal(applied.minSessionMs, 12_551, 'native millisecond precision survives saving');
    assert.equal(applied.finishRatio, .8571, 'native ratio precision survives saving');
    assert.equal((await chrome.runtime.sendMessage({ type: 'llm:get' })).timeoutMs, 18_501);
    assert.equal(bar.classList.contains('is-dirty'), false);

    // Extension Model connection saves thinking & effort, and disables effort with a hover tooltip on unsupported models.
    const select = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
    select('thinking', 'enabled');
    select('thinkingEffort', 'low');
    assert.equal(bar.classList.contains('is-dirty'), true);
    document.getElementById('save').click();
    await settle();
    const withThinking = await chrome.runtime.sendMessage({ type: 'llm:get' });
    assert.equal(withThinking.thinking, 'enabled');
    assert.equal(withThinking.thinkingEffort, 'low');
    assert.equal(withThinking.timeoutMs, 18_501, 'saving thinking preserves Advanced JSON model budgets');
    type('model', 'MiniMax-M3');
    assert.equal(document.getElementById('thinkingEffort').disabled, true);
    assert.match(document.getElementById('thinkingEffort').title, /does not support configuring thinking effort/);
    revert.click();

    // Separate Q&A model toggle unfolds Q&A controls, reuses the configured provider key, and saves independently.
    const qaToggle = document.getElementById('qaEnabled');
    assert.equal(document.getElementById('qa-panel').hidden, true);
    assert.equal(document.getElementById('qa-model-advanced').querySelector('summary').textContent, 'Endpoint');
    qaToggle.checked = true;
    qaToggle.dispatchEvent(new Event('change', { bubbles: true }));
    assert.equal(document.getElementById('qa-panel').hidden, false);
    type('qa-model', 'qa-reasoning-model');
    select('qa-thinking', 'enabled');
    select('qa-thinkingEffort', 'high');
    document.getElementById('save').click();
    await settle();
    const dualSaved = await chrome.runtime.sendMessage({ type: 'llm:get' });
    assert.equal(dualSaved.qa.enabled, true);
    assert.equal(dualSaved.qa.model, 'qa-reasoning-model');
    assert.equal(dualSaved.qa.thinking, 'enabled');
    assert.equal(dualSaved.qa.thinkingEffort, 'high');
    assert.equal(dualSaved.qa.apiKey, '');
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }

  const empty = open('options', 'empty');
  try {
    await settle();
    const { document, chrome, Event } = empty.dom.window;
    const input = document.getElementById('advanced-json');
    const value = JSON.parse(input.value);
    value.model.maxTokens = 4096; value.model.timeoutMs = 12_345;
    input.value = JSON.stringify(value); input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('save').click(); await settle();
    const model = await chrome.runtime.sendMessage({ type: 'llm:get' });
    assert.equal(model.maxTokens, 4096, 'budgets can be saved before a provider is configured');
    assert.equal(model.timeoutMs, 12_345);
    assert.equal(model.provider, '');
    assert.equal(model.consentAt, null, 'saving JSON does not grant consent');
    assert.equal(model.apiKeySet, false);
    assert.equal(document.getElementById('savebar').classList.contains('is-dirty'), false);
    assert.deepEqual(Array.from(empty.dom.window.__previewErrors), []);
  } finally { empty.close(); }
});

test('sync section keeps its explanation behind the title button and its diagnostics behind a one-line verdict', async () => {
  const open = (page, state) => {
    const html = pages[page].replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__=${JSON.stringify({ page, state, tab: 'articles' })}</script>`);
    let closeWindow;
    const dom = new JSDOM(html, {
      url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) {
        closeWindow = window.close.bind(window);
        window.structuredClone = structuredClone;
        window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
        window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      },
    });
    return { dom, close: () => closeWindow() };
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));

  const healthy = open('options', 'populated');
  try {
    await settle();
    const { document, KeyboardEvent } = healthy.dom.window;
    const info = document.querySelector('#sync-settings legend button.info');
    const about = document.getElementById('sync-about');
    // The button's glyph is not part of the section's name.
    assert.equal(document.querySelector('.section-nav a[href="#sync-settings"]').textContent, "Device sync");
    assert.equal(about.hidden, true);
    info.click();
    assert.equal(about.hidden, false);
    assert.equal(info.getAttribute('aria-expanded'), 'true');
    about.querySelector('p').click();
    assert.equal(about.hidden, false);
    document.querySelector('h1').click();
    assert.equal(about.hidden, true);
    info.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(about.hidden, true);
    assert.equal(info.getAttribute('aria-expanded'), 'false');

    assert.equal(document.getElementById('sync-details').open, false);
    assert.match(document.getElementById('sync-summary').textContent, /^Sync enabled · Last sync: /);
    assert.equal(document.getElementById('sync-dot').dataset.tone, 'ok');
    assert.deepEqual([...document.querySelectorAll('#sync-facts dt')].map(dt => dt.textContent), ["Last successful sync", "Pending upload", "Account", "Server", "This device"]);
    // The answer to a button press stays beside the buttons, outside the collapsed panel.
    document.getElementById('sync-test').click();
    await settle();
    const feedback = document.getElementById('sync-feedback');
    assert.ok(feedback.textContent.includes("Connection successful"));
    assert.equal(feedback.closest('details'), null);
    assert.deepEqual(Array.from(healthy.dom.window.__previewErrors), []);
  } finally { healthy.close(); }

  const failing = open('options', 'error');
  try {
    await settle();
    const { document } = failing.dom.window;
    assert.equal(document.getElementById('sync-summary').textContent, "Sync enabled · Server temporarily unreachable (preview)");
    assert.equal(document.getElementById('sync-dot').dataset.tone, 'error');
    assert.deepEqual([...document.querySelectorAll('#sync-facts dt')].map(dt => dt.textContent).slice(0, 4), ["Error", "Last successful sync", "Pending upload", "Could not upload"]);
    assert.equal(document.querySelectorAll('#sync-facts li').length, 1);
    assert.ok(document.querySelector('#sync-facts li').textContent.startsWith("Legacy article"));
  } finally { failing.close(); }

  const app = open('appOptions', 'populated');
  try {
    await settle();
    const { document } = app.dom.window;
    assert.equal(document.querySelector('button.info'), null);
    assert.equal(document.getElementById('sync-about').hidden, false);
    assert.equal(document.getElementById('sync-settings').closest('details').querySelector('summary strong').textContent, "Device sync");
  } finally { app.close(); }
});

test('an article card unfolds into its own focus sessions, looked-up words and sync standing, on the extension and in the App', async () => {
  for (const page of ['dashboard', 'app']) {
    const html = pages[page].replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__=${JSON.stringify({ page, state: 'populated', tab: 'articles' })}</script>`);
    let closeWindow;
    const dom = new JSDOM(html, {
      url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) {
        closeWindow = window.close.bind(window);
        window.structuredClone = structuredClone;
        window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
        window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
        window.scrollTo = () => {};
        window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      },
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 60));
    try {
      await settle();
      const { document } = dom.window;
      const articleTools = document.getElementById("article-tools");
      if (articleTools) { articleTools.open = true; await settle(); }
      const toggle = index => document.querySelectorAll('#articles .article-card')[index].querySelector('button[aria-expanded]');
      assert.equal(document.querySelector('.material-detail'), null, page);
      for (const index of [0, 1, 2]) { toggle(index).click(); await settle(); }
      const details = [...document.querySelectorAll('.material-detail')];
      assert.equal(details.length, 3, page);
      assert.deepEqual([...details[0].querySelectorAll('h4')].map(h => h.textContent.split(' · ')[0]), ["Focus sessions", "Translations", "Sync"]);
      assert.ok(details[0].textContent.includes('consolidate'));
      assert.ok(details[0].querySelector('.sync-line').textContent.startsWith("Synced to the server"));
      assert.ok(details[1].textContent.includes("No saved translations for this article yet"));
      assert.ok(details[1].querySelector('.sync-line').textContent.includes("Focus sessions: 1, Paragraphs: 12"));
      assert.ok(details[2].querySelector('.sync-reason').textContent.includes('trackedWords'));
      // Survives the list being redrawn, and folds back.
      const search = document.getElementById('q-article');
      search.value = ''; search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.equal(document.querySelectorAll('.material-detail').length, 3, page);
      assert.equal(toggle(0).textContent, "Collapse");
      toggle(0).click();
      assert.equal(document.querySelectorAll('.material-detail').length, 2, page);
      assert.deepEqual(Array.from(dom.window.__previewErrors), []);
    } finally { closeWindow(); }
  }
});

test('popup focus and translation controls stay independent, and tab changes preserve the rule draft', async () => {
  const html = pages.popup.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"popup",state:"populated",tab:"current"}</script>');
  let close;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  try {
    await settle();
    const { document, chrome, KeyboardEvent } = dom.window;
    const settings = await chrome.runtime.sendMessage({ type: 'settings:get' });
    assert.equal(document.getElementById('tab-focus').getAttribute('aria-selected'), 'true');
    document.getElementById('tab-focus').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await settle();
    assert.equal(document.getElementById('tab-translation').getAttribute('aria-selected'), 'true');
    document.querySelector('[role=switch]').click();
    await settle();
    assert.equal(document.querySelector('[role=switch]').getAttribute('aria-checked'), 'false');
    const draft = document.querySelector('.rc-input');
    draft.value = "Stop tracking this site";
    document.getElementById('tab-focus').click();
    await settle();
    assert.ok(document.querySelector('.focus-current').classList.contains('is-active'));
    document.querySelector('.focus-control').click();
    await settle();
    assert.ok(document.querySelector('.current-state').textContent.includes("Paused on this page"));
    document.getElementById('tab-translation').click();
    await settle();
    assert.equal(document.querySelector('[role=switch]').getAttribute('aria-checked'), 'false');
    assert.equal(document.querySelector('.rc-input').value, "Stop tracking this site");
    assert.deepEqual(await chrome.runtime.sendMessage({ type: 'settings:get' }), settings);
    document.querySelector('[role=switch]').click();
    await settle();
    const scope = document.getElementById('translation-scope');
    scope.value = 'site'; scope.dispatchEvent(new dom.window.Event('change'));
    await settle();
    const changed = await chrome.runtime.sendMessage({ type: 'settings:get' });
    assert.ok(changed.translationAllowedUrls.includes('example.com'));
    assert.equal(changed.translateEnabled, settings.translateEnabled);
    document.getElementById('tab-focus').click();
    await settle();
    assert.ok(document.querySelector('.current-state').textContent.includes("Paused on this page"));
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('Android reading entry, local reader preferences and chapter navigation use the real controls', async () => {
  const html = pages.reader.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"reader",state:"populated",tab:"bookReader"}</script>');
  let close;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.scrollBy = window.scrollTo = () => {};
      window.matchMedia = query => ({ matches: query === '(max-width: 720px)', addEventListener() {}, removeEventListener() {} });
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  try {
    await settle();
    const { document, chrome } = dom.window;
    assert.equal(document.getElementById('reader-intro').open, true);
    document.getElementById('reader-intro-done').click();
    await settle();
    assert.equal((await chrome.storage.local.get('reader:gestures-shown'))['reader:gestures-shown'], true);
    assert.ok(document.querySelector('.atitle').textContent.includes("Introduction"));
    assert.equal(document.querySelectorAll('.reader-chapter').length, 2);
    assert.equal(document.querySelector('.reader-chapter[aria-current]').textContent.includes("Introduction"), true);
    assert.equal(document.body.classList.contains('chrome-hidden'), true);
    assert.equal(document.getElementById('reader-toolbar').inert, true);
    assert.ok(document.querySelector('#article .chapter-nav'));
    assert.equal(document.querySelector('#reader-contents .chapter-nav'), null);
    assert.match(document.querySelector('#article .chapter-nav').textContent, /Next chapter/);
    assert.equal(document.querySelector('#reader-progress button'), null);
    assert.equal(document.querySelector('#lectern-focusbar, #lectern-position, #lectern-finish'), null);
    document.getElementById('article').click();
    assert.equal(document.getElementById('reader-toolbar').inert, false);
    const before = await chrome.runtime.sendMessage({ type: 'settings:get' });
    assert.equal(document.getElementById('reader-font-settings').open, true);
    assert.equal(document.getElementById('reader-progress').closest('header').id, 'reader-toolbar');
    assert.equal(document.querySelectorAll('#reader-size-steps button').length, 7);
    assert.equal(document.documentElement.style.getPropertyValue('--reader-font-size'), '18px');
    document.getElementById('reader-font-larger').click();
    document.getElementById('reader-font-larger').click();
    document.getElementById('reader-font-smaller').click();
    assert.equal(document.documentElement.style.getPropertyValue('--reader-font-size'), '20px');
    document.querySelector('#reader-size-steps [data-size="18"]').click();
    assert.equal(document.documentElement.style.getPropertyValue('--reader-font-size'), '18px');
    for (let i = 0; i < 20; i++) document.getElementById('reader-font-larger').click();
    assert.equal(document.documentElement.style.getPropertyValue('--reader-font-size'), '24px');
    assert.equal(document.getElementById('reader-font-larger').disabled, true);
    for (let i = 0; i < 20; i++) document.getElementById('reader-font-smaller').click();
    assert.equal(document.documentElement.style.getPropertyValue('--reader-font-size'), '15px');
    assert.equal(document.getElementById('reader-font-smaller').disabled, true);
    document.querySelector('#reader-size-steps [data-size="18"]').click();
    const sepia = document.querySelector('button[data-reader-theme="sepia"]');
    assert.equal(document.body.dataset.readerEnglish, 'literata');
    assert.equal(document.body.dataset.readerChinese, 'wenkai');
    const sans = document.querySelector('button[data-reader-language="en"][data-reader-font="sans"]');
    sepia.click(); sans.click();
    assert.equal(document.body.dataset.readerTheme, 'sepia');
    assert.equal(document.body.dataset.readerEnglish, 'sans');
    assert.equal(document.body.dataset.readerChinese, 'wenkai');
    assert.equal(sepia.getAttribute('aria-pressed'), 'true');
    assert.equal(sans.getAttribute('aria-pressed'), 'true');
    await settle();
    assert.equal((await chrome.storage.local.get('reader:theme'))['reader:theme'], 'sepia');
    assert.equal((await chrome.storage.local.get('reader:font-english'))['reader:font-english'], 'sans');
    assert.equal((await chrome.storage.local.get('reader:font-chinese'))['reader:font-chinese'], 'wenkai');
    const set = chrome.storage.local.set;
    chrome.storage.local.set = async () => { throw new Error('Device storage full'); };
    document.querySelector('button[data-reader-theme="dark"]').click();
    await settle();
    assert.equal(document.body.dataset.readerTheme, 'dark');
    assert.match(document.getElementById('reader-font-status').textContent, /could not be saved/);
    chrome.storage.local.set = set;
    // The same setting can be chosen again to retry a failed save.
    document.querySelector('button[data-reader-theme="dark"]').click();
    await settle();
    assert.equal(document.getElementById('reader-font-status').textContent, '');
    assert.equal((await chrome.storage.local.get('reader:theme'))['reader:theme'], 'dark');
    document.getElementById('reader-font-close').click();
    assert.equal(document.getElementById('reader-font-settings').open, false);
    document.getElementById('article').click();
    document.getElementById('reader-more').click();
    assert.equal(document.getElementById('reader-font-settings').open, false);
    assert.deepEqual([...document.querySelectorAll('dialog[open]')].map(dialog => dialog.id), ['reader-tools'], 'tools replace the appearance modal');
    document.getElementById('reader-bookmark').click();
    await settle();
    assert.equal(document.documentElement.style.getPropertyValue('--reader-font-size'), '18px');
    assert.equal((await chrome.storage.local.get('reader:font-size'))['reader:font-size'], 18);
    assert.equal(document.getElementById('reader-bookmark').getAttribute('aria-pressed'), 'true');
    assert.equal(document.getElementById('bookmark-jump').hidden, false);
    assert.equal(document.getElementById('reader-bookmark').closest('dialog').id, 'reader-tools');
    document.getElementById('reader-tools-close').click();
    document.getElementById('article').click();
    document.getElementById('reader-toc').click();
    assert.equal(document.getElementById('reader-contents').open, true);
    document.getElementById('contents-close').click();
    assert.equal(document.getElementById('reader-contents').open, false);
    assert.equal(document.body.classList.contains('chrome-hidden'), true);
    document.getElementById('article').click();
    document.getElementById('reader-more').click();
    document.getElementById('reader-bookmark').click();
    await settle();
    assert.equal(document.getElementById('reader-bookmark').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await chrome.runtime.sendMessage({ type: 'settings:get' }), before);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('review undo restores both the visible card and its saved schedule, and failed ratings do not advance', async () => {
  const html = pages.app.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"app",state:"populated",tab:"review"}</script>');
  const dom = new JSDOM(html, { url:'https://preview.invalid/', runScripts:'dangerously', pretendToBeVisual:true,
    beforeParse(window) {
      window.structuredClone=structuredClone; window.TextEncoder=TextEncoder; window.TextDecoder=TextDecoder;
      window.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
    },
  });
  const settle=()=>new Promise(resolve=>setTimeout(resolve,50));
  try {
    await settle();
    const {document,chrome}=dom.window;
    const original=chrome.runtime.sendMessage.bind(chrome.runtime);
    const firstWord=document.querySelector('#review-area .word').textContent;
    const before=(await original({type:'review:due'})).cards.find(item=>item.card.key===firstWord).card;
    document.querySelector('#review-area .reveal').click();
    document.querySelectorAll('.grades button')[2].click();await settle();
    assert.equal(document.getElementById('review-undo').hidden,false);
    assert.notEqual(document.querySelector('#review-area .word')?.textContent,firstWord);
    document.getElementById('review-undo').click();await settle();
    assert.equal(document.querySelector('#review-area .word').textContent,firstWord);
    assert.equal(document.querySelectorAll('.grades button').length,4);
    assert.equal(document.getElementById('review-undo').hidden,true);
    assert.deepEqual((await original({type:'review:due'})).cards.find(item=>item.card.key===firstWord).card,before);
    chrome.runtime.sendMessage=msg=>msg.type==='review:grade'?Promise.resolve({ok:false,error:'Card removed elsewhere'}):original(msg);
    document.querySelectorAll('.grades button')[2].click();await settle();
    assert.equal(document.querySelector('#review-area .word').textContent,firstWord);
    assert.match(document.getElementById('review-area').textContent,/Card removed elsewhere/);
    document.querySelector('.seg[data-queue="articles"]').click();await settle();
    const articleBefore=(await original({type:'article:review-due'})).items[0];
    document.querySelector('#review-area .reveal').click();
    document.querySelectorAll('.grades button')[3].click();await settle();
    assert.equal(document.getElementById('review-undo').hidden,false);
    document.getElementById('review-undo').click();await settle();
    assert.deepEqual((await original({type:'article:review-due'})).items.find(item=>item.article.id===articleBefore.article.id).card,articleBefore.card);
    assert.equal(document.querySelectorAll('.grades button').length,4);
    assert.deepEqual(Array.from(dom.window.__previewErrors),[]);
  } finally { dom.window.close(); }
});

function chatPreview(state = 'populated') {
  const html = pages.chat.replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__={page:"chat",state:${JSON.stringify(state)},tab:"articles"}</script>`);
  let close;
  const dom = new JSDOM(html, { url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    },
  });
  return { dom, close };
}
const chatSettle = () => new Promise(resolve => setTimeout(resolve, 150));
test('vocabulary chat selects actual words, streams a reply and keeps history and drafts local', async () => {
  const { dom, close } = chatPreview();
  try {
    await chatSettle();
    const { document, chrome, Event, KeyboardEvent } = dom.window;
    const before = await chrome.runtime.sendMessage({ type: 'settings:get' });
    const snippets = await chrome.runtime.sendMessage({ type: 'snippets:list' });
    document.getElementById('chat-select').click(); await chatSettle();
    assert.equal(document.getElementById('chat-picker').open, true);
    const choices = document.querySelectorAll('.chat-word-option');
    choices[0].click();
    document.querySelector('.chat-word-option[aria-pressed=true]').click();
    assert.match(document.getElementById('picker-count').textContent, /at least/);
    document.getElementById('picker-close').click();
    const input = document.getElementById('chat-input');
    input.value = 'I consolidate my knowledge by explaining it.'; input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
    assert.equal(document.querySelectorAll('.chat-message').length, 0);
    document.getElementById('chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await chatSettle();
    assert.equal(document.querySelectorAll('.chat-message').length, 2);
    assert.match(document.querySelector('.is-assistant').textContent, /What helps you/);
    const saved = (await chrome.storage.local.get('vocabulary-chats'))['vocabulary-chats'];
    assert.equal(saved[0].snippetIds.length, 1);
    assert.equal(saved[0].messages[1].incomplete, undefined);
    input.value = 'draft remains'; input.dispatchEvent(new Event('input'));
    document.getElementById('chat-new').click(); await chatSettle();
    document.getElementById('chat-history').click();
    document.querySelector('.phone-chat-history-item').click();
    assert.equal(input.value, 'draft remains');
    assert.deepEqual(await chrome.runtime.sendMessage({ type: 'settings:get' }), before);
    assert.deepEqual(await chrome.runtime.sendMessage({ type: 'snippets:list' }), snippets);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});
test('failed or stopped vocabulary chat preserves input and marks partial answers incomplete', async () => {
  for (const state of ['loading', 'error']) {
    const { dom, close } = chatPreview(state);
    try {
      await chatSettle();
      const { document, Event, chrome } = dom.window;
      document.querySelector('#chat-starters button').click(); await chatSettle();
      if (state === 'loading') {
        const input = document.getElementById('chat-input');
        input.value = 'new draft'; input.dispatchEvent(new Event('input'));
        document.getElementById('chat-stop').click();
        assert.equal(input.value, 'new draft');
        assert.match(document.getElementById('chat-status').textContent, /stopped/);
      } else {
        assert.equal(document.getElementById('chat-config').hidden, false);
        assert.match(document.getElementById('chat-input').value, /role-play/);
      }
      await chatSettle();
      const saved = (await chrome.storage.local.get('vocabulary-chats'))['vocabulary-chats'];
      assert.equal(saved[0].messages[1].incomplete, true);
      assert.deepEqual(Array.from(dom.window.__previewErrors), []);
    } finally { close(); }
  }
});
test('vocabulary chat lifts composer and word picker above mobile IME without double-shrinking', async () => {
  const { dom, close } = chatPreview();
  try {
    await chatSettle();
    const { window } = dom;
    const { document, Event } = window;
    window.innerHeight = 844;
    const listeners = new Map();
    const vv = {
      height: 844,
      offsetTop: 0,
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener() {},
    };
    window.visualViewport = vv;
    window.dispatchEvent(new Event('resize'));
    assert.equal(document.body.style.height, '844px');
    assert.equal(document.body.classList.contains('keyboard-open'), false);

    // Android 15+ edge-to-edge host reports IME overlap even when WebView visualViewport stays full height.
    window.__fsHost.insets('24,0,0,0,320,524');
    assert.equal(document.body.style.height, '524px');
    assert.equal(document.body.style.top, '0px');
    assert.equal(document.body.style.bottom, 'auto');
    assert.equal(document.documentElement.style.getPropertyValue('--vv-bottom'), '320px');
    assert.equal(document.body.classList.contains('keyboard-open'), true);

    // When modern WebView also shrinks/pans visualViewport, composer height stays 524px rather than shrinking twice.
    vv.height = 524;
    vv.offsetTop = 120;
    window.dispatchEvent(new Event('resize'));
    assert.equal(document.body.style.height, '524px');
    assert.equal(document.body.style.top, '120px');
    assert.equal(document.documentElement.style.getPropertyValue('--vv-bottom'), '200px');

    // Closing keyboard restores full viewport height.
    vv.height = 844;
    vv.offsetTop = 0;
    window.__fsHost.insets('24,0,24,0,0,0');
    assert.equal(document.body.style.height, '844px');
    assert.equal(document.body.style.top, '0px');
    assert.equal(document.documentElement.style.getPropertyValue('--vv-bottom'), '0px');
    assert.equal(document.body.classList.contains('keyboard-open'), false);
    assert.deepEqual(Array.from(window.__previewErrors), []);
  } finally { close(); }
});

test('options form rejects invalid URL rules with query strings and normalizes valid IDN rules on save', async () => {
  const html = pages.options.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"options",state:"populated",tab:"articles"}</script>');
  let close;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.HTMLTextAreaElement.prototype.reportValidity = () => false;
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  try {
    await settle();
    const { document, Event, chrome } = dom.window;
    const excluded = document.getElementById('excluded');
    excluded.value = 'https://example.com/search?q=1';
    excluded.dispatchEvent(new Event('input'));
    document.getElementById('save').click();
    await settle();
    assert.equal(excluded.getAttribute('aria-invalid'), 'true');
    assert.match(document.getElementById('status').textContent, /Invalid rule in Reading blocklist/);

    excluded.value = 'münchen.de\nhttps://example.com./search/';
    excluded.dispatchEvent(new Event('input'));
    document.getElementById('save').click();
    await settle();
    assert.equal(excluded.getAttribute('aria-invalid'), null);
    const saved = await chrome.runtime.sendMessage({ type: 'settings:get' });
    assert.deepEqual(saved.articleExcludedUrls, ['xn--mnchen-3ya.de', 'https://example.com/search']);
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('Android home screen beforeBack closes dialogs and steps back through sub-panes to articles before exiting', async () => {
  const html = pages.app.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"app",state:"populated",tab:"review"}</script>');
  let close;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window); window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.Native = { version: () => '0.3.32' };
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); };
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  try {
    await settle();
    const { document, __fsHost } = dom.window;
    assert.equal(document.body.dataset.pane, 'review');
    assert.equal(__fsHost.beforeBack(), true, 'review steps back to words');
    assert.equal(document.body.dataset.pane, 'words');
    assert.equal(__fsHost.beforeBack(), true, 'words steps back to articles');
    assert.equal(document.body.dataset.pane, 'articles');

    document.getElementById('show-books').click();
    assert.equal(document.body.dataset.pane, 'books');
    assert.equal(__fsHost.beforeBack(), true, 'books steps back to articles');
    assert.equal(document.body.dataset.pane, 'articles');

    document.getElementById('article-dialog').showModal();
    assert.equal(document.getElementById('article-dialog').open, true);
    assert.equal(__fsHost.beforeBack(), true, 'open dialog closes first');
    assert.equal(document.getElementById('article-dialog').open, false);

    assert.equal(__fsHost.beforeBack(), false, 'root articles pane hands back to host finish()');
    await settle();
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('leaving Android settings with unsaved edits prompts once and suppresses duplicate beforeunload dialog', async () => {
  const html = pages.appOptions.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"appOptions",state:"populated",tab:"articles"}</script>');
  let close;
  let confirmCalls = 0;
  let allowConfirm = false;
  const navigations = [];
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.confirm = () => { confirmCalls++; return allowConfirm; };
      const origInfo = window.console.info.bind(window.console);
      window.console.info = (...args) => {
        if (args[0] === '[Storybook navigation]') navigations.push(args[1]);
        else origInfo(...args);
      };
    },
  });
  const settle = () => new Promise(resolve => setTimeout(resolve, 40));
  try {
    await settle();
    const { document, Event, __fsHost } = dom.window;
    const type = (id, value) => {
      const input = document.getElementById(id);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    type('ctxChars', '900');
    assert.equal(document.getElementById('savebar').classList.contains('is-dirty'), true);

    // 1. User cancels leaving via bottom navigation: 1 prompt, stays on page, beforeunload still active later.
    allowConfirm = false;
    document.querySelector('.phone-settings-nav a[href="index.html#articles"]').click();
    assert.equal(confirmCalls, 1);
    assert.deepEqual(navigations, []);

    // 2. User confirms leaving via bottom navigation: 1 prompt total, subsequent beforeunload does NOT preventDefault.
    allowConfirm = true;
    document.querySelector('.phone-settings-nav a[href="index.html#articles"]').click();
    assert.equal(confirmCalls, 2);
    assert.deepEqual(navigations, ['index.html#articles']);
    const unloadAfterNav = new Event('beforeunload', { cancelable: true });
    dom.window.dispatchEvent(unloadAfterNav);
    assert.equal(unloadAfterNav.defaultPrevented, false, 'beforeunload must not prompt a second time after user confirmed leaving');

    // 3. New edits re-arm the guard; confirming via Android Back also prompts only once.
    type('ctxChars', '950');
    confirmCalls = 0;
    allowConfirm = true;
    assert.equal(__fsHost.beforeBack(), false, 'host can proceed with goBack()');
    assert.equal(confirmCalls, 1);
    const unloadAfterBack = new Event('beforeunload', { cancelable: true });
    dom.window.dispatchEvent(unloadAfterBack);
    assert.equal(unloadAfterBack.defaultPrevented, false, 'beforeunload must not prompt a second time after Back confirmation');
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('Android top update banner downloads and installs directly in place, and Settings exposes cached/downloaded updates immediately', async () => {
  const release = {
    tag_name: 'v0.3.40',
    body: 'Direct update notes',
    assets: [{ name: 'lectern-v0.3.40.apk', browser_download_url: 'https://github.com/xbghc/lectern/releases/download/v0.3.40/lectern-v0.3.40.apk', size: 2097152 }],
  };
  const previewConfig = {
    page: 'app',
    state: 'populated',
    tab: 'articles',
    localStorage: {
      'fs:update:auto': 'on',
      'fs:update:install': 'off',
      'fs:update:last': String(Date.now()),
      'fs:update:found': JSON.stringify(release),
    },
  };
  let closeHome;
  let readyApk = '';
  let downloads = 0;
  let installs = 0;
  let failNextDownload = true;
  const navigations = [];
  const settle = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
  const seededHome = new JSDOM(pages.app.replace(
    '<!--PREVIEW_CONFIG-->',
    `<script>window.__PREVIEW__=${JSON.stringify(previewConfig)}</script>`,
  ), {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeHome = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const origInfo = window.console.info.bind(window.console);
      window.console.info = (...args) => {
        if (args[0] === '[Storybook navigation]') navigations.push(args[1]);
        else origInfo(...args);
      };
      window.Native = {
        version: () => '0.3.33',
        isDebugBuild: () => false,
        isMetered: () => true,
        canSilentUpdate: () => false,
        updateReady: () => readyApk,
        updateFailure: () => '',
        updateArm() {},
        updateDownload(_url, expectedBytes) {
          downloads++;
          setTimeout(() => {
            if (failNextDownload) {
              failNextDownload = false;
              window.__fsUpdate.error('Network interrupted');
              return;
            }
            window.__fsUpdate.progress(1048576, expectedBytes);
            readyApk = '0.3.40';
            window.__fsUpdate.done();
          }, 10);
        },
        updateInstall() { installs++; },
      };
    },
  });
  try {
    await settle();
    const { document } = seededHome.window;
    const bar = document.querySelector('.update-bar');
    assert.ok(bar, 'update banner appears on home screen');
    assert.equal(bar.querySelector('a'), null, 'update action is a direct button, not a settings link');
    const act = bar.querySelector('button.primary');
    assert.equal(act.textContent, 'Update');

    // First tap: simulated network failure offers Retry in-place without navigating to settings.
    act.click();
    await settle(40);
    assert.deepEqual(navigations, [], 'clicking Update never jumps to options.html#update');
    assert.equal(downloads, 1);
    assert.equal(installs, 0);
    assert.equal(act.textContent, 'Retry');
    assert.match(bar.textContent, /Update failed: Network interrupted/);

    // Second tap: downloads directly and launches Android installer.
    act.click();
    await settle(40);
    assert.equal(downloads, 2);
    assert.equal(installs, 1);
    assert.equal(act.textContent, 'Install');

    // Subsequent tap when already downloaded calls updateInstall() without re-downloading.
    act.click();
    await settle(20);
    assert.equal(downloads, 2);
    assert.equal(installs, 2);
    assert.deepEqual(Array.from(seededHome.window.__previewErrors), []);
  } finally { closeHome(); }

  // Settings Updates section immediately exposes Install when an update is already downloaded/cached.
  let closeOpts;
  let settingsInstalls = 0;
  const optsDom = new JSDOM(pages.appOptions.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"appOptions",state:"populated",tab:"articles"}</script>'), {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeOpts = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.Native = {
        version: () => '0.3.33',
        isDebugBuild: () => false,
        isMetered: () => false,
        canSilentUpdate: () => false,
        updateReady: () => '0.3.40',
        updateFailure: () => '',
        updateArm() {},
        updateDownload() {},
        updateInstall() { settingsInstalls++; },
      };
    },
  });
  try {
    await settle();
    const installBtn = [...optsDom.window.document.querySelectorAll('button')].find(b => b.textContent === 'Install');
    assert.ok(installBtn && !installBtn.hidden, 'Install button is immediately visible without clicking Check for updates first');
    installBtn.click();
    assert.equal(settingsInstalls, 1);
    assert.deepEqual(Array.from(optsDom.window.__previewErrors), []);
  } finally { closeOpts(); }
});

test('popup enables globally disabled translation directly in one click and workspace pending sync runs in place', async () => {
  let closePopup;
  const popupDom = new JSDOM(pages.popup.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"popup",state:"populated",tab:"translation"}</script>'), {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closePopup = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    await settle();
    const { document, chrome } = popupDom.window;
    document.getElementById('tab-translation').click();
    await settle();
    await chrome.runtime.sendMessage({ type: 'settings:set', settings: { translateEnabled: false } });
    // Trigger refresh by re-selecting Translate tab
    document.getElementById('tab-translation').click();
    await settle();
    assert.ok(document.querySelector('.feature-state').textContent.includes('Disabled in settings'));
    const toggle = document.querySelector('[role=switch]');
    assert.equal(toggle.disabled, false, 'switch remains directly usable when globally disabled');
    assert.ok([...document.querySelectorAll('.translation-shortcuts button')].some(b => b.textContent === 'Enable text translation'));

    // Single click turns on global translation AND enables translation on the current page.
    toggle.click();
    await settle();
    assert.equal((await chrome.runtime.sendMessage({ type: 'settings:get' })).translateEnabled, true);
    assert.equal(document.querySelector('[role=switch]').getAttribute('aria-checked'), 'true');
    assert.deepEqual(Array.from(popupDom.window.__previewErrors), []);
  } finally { closePopup(); }

  let closeDash;
  const dashDom = new JSDOM(pages.dashboard.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"dashboard",state:"populated",tab:"articles"}</script>'), {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeDash = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.scrollTo = () => {};
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    },
  });
  try {
    await settle(70);
    const { document, chrome } = dashDom.window;
    let syncRuns = 0;
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = msg => {
      if (msg.type === 'sync:run') syncRuns++;
      return origSend(msg);
    };
    document.querySelectorAll('#articles .article-card')[1].querySelector('button[aria-expanded]').click();
    await settle();
    const syncNow = [...document.querySelectorAll('.sync-line button')].find(b => b.textContent === 'Sync now');
    assert.ok(syncNow, 'pending article sync status offers inline Sync now button');
    syncNow.click();
    await settle();
    assert.equal(syncRuns, 1);
    assert.deepEqual(Array.from(dashDom.window.__previewErrors), []);
  } finally { closeDash(); }
});

test('mobile reader modal vocabulary sheet, CJK typography runs, auto-focused TOC and chapter-end card navigation work end-to-end', async () => {
  const openReader = tab => {
    const html = pages.reader.replace('<!--PREVIEW_CONFIG-->', `<script>window.__PREVIEW__=${JSON.stringify({ page: 'reader', state: 'populated', tab })}</script>`);
    let close;
    const dom = new JSDOM(html, {
      url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) {
        close = window.close.bind(window);
        window.structuredClone = structuredClone;
        window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
        window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
        window.scrollBy = window.scrollTo = () => {};
        window.Native = { speak() {}, stopSpeaking() {} };
        window.matchMedia = query => ({ matches: query === '(max-width: 720px)', addEventListener() {}, removeEventListener() {} });
        window.HTMLDialogElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
        window.HTMLDialogElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
      },
    });
    return { dom, close };
  };
  const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

  // 1. Book reader: chapter-end primary Next card, auto-focused active chapter in TOC, backdrop dismiss, and CJK script runs.
  const book = openReader('bookReader');
  try {
    await settle();
    const { document, MouseEvent } = book.dom.window;
    document.getElementById('reader-intro-done').click();
    await settle();

    const chapterNav = document.querySelector('#article nav.chapter-nav');
    assert.ok(chapterNav, 'chapter navigation uses semantic <nav>');
    assert.equal(chapterNav.getAttribute('aria-label'), 'Chapter navigation');
    const nextBtn = chapterNav.querySelector('.chapter-nav-next');
    assert.ok(nextBtn);
    assert.match(nextBtn.textContent, /Next chapter[\s\S]*Chapter 2: One Question at a Time/);

    const zhRuns = [...document.querySelectorAll('#article .body [data-reader-script="zh"]')].map(n => n.textContent);
    assert.ok(zhRuns.some(t => t.includes('阅读是一种练习。')));
    assert.ok(zhRuns.some(t => t.includes('学而时习之，不亦说乎？')));
    assert.ok(zhRuns.every(t => !t.includes('Read slowly')));

    document.getElementById('article').click();
    document.getElementById('reader-toc').click();
    const contents = document.getElementById('reader-contents');
    assert.equal(contents.open, true);
    const activeChapter = contents.querySelector('.reader-chapter[aria-current="page"]');
    assert.equal(document.activeElement, activeChapter, 'opening Contents focuses the current chapter');
    contents.getBoundingClientRect = () => new book.dom.window.DOMRect(0, 200, 390, 500);
    contents.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 180, clientY: 80 }));
    assert.equal(contents.open, false, 'backdrop tap outside Contents dismisses modal');
    assert.deepEqual(Array.from(book.dom.window.__previewErrors), []);
  } finally { book.close(); }

  // 2. Article reader: #sheet modal dialog accessibility, focus trap, downward drag-to-dismiss, Escape, and beforeBack.
  const article = openReader('articles');
  try {
    await settle();
    const { document, KeyboardEvent, MouseEvent, __fsHost } = article.dom.window;
    document.getElementById('reader-intro-done').click();
    await settle();

    document.getElementById('article').click();
    document.getElementById('reader-more').click();
    const wordsBtn = document.getElementById('words');
    assert.equal(wordsBtn.getAttribute('aria-haspopup'), 'dialog');
    wordsBtn.click();
    await settle();

    const sheet = document.getElementById('sheet');
    const backdrop = document.getElementById('sheet-backdrop');
    assert.equal(sheet.hidden, false);
    assert.equal(backdrop.hidden, false);
    assert.equal(sheet.getAttribute('role'), 'dialog');
    assert.equal(sheet.getAttribute('aria-modal'), 'true');
    assert.equal(wordsBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(document.getElementById('article').inert, true);
    assert.equal(document.getElementById('sheet-count').textContent, '3 records');

    const phonetic = sheet.querySelector('.ph');
    assert.ok(phonetic);
    assert.equal(phonetic.getAttribute('role'), 'button');
    assert.equal(phonetic.tabIndex, 0);

    // Tab and Shift+Tab trap focus strictly inside #sheet.
    const closeBtn = document.getElementById('sheet-close');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, closeBtn);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, phonetic);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, closeBtn);

    // Downward pointer drag on #sheet-head tracks --sheet-drag-y and dismisses at >= 32px.
    const header = document.getElementById('sheet-head');
    const pointer = (el, type, x, y) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(ev, { pointerId: { value: 1 }, isPrimary: { value: true } });
      el.dispatchEvent(ev);
    };
    pointer(header, 'pointerdown', 120, 400);
    pointer(header, 'pointermove', 120, 420);
    assert.equal(sheet.style.getPropertyValue('--sheet-drag-y'), '20px');
    assert.equal(sheet.hidden, false);
    pointer(header, 'pointermove', 120, 436);
    assert.equal(sheet.hidden, true);
    assert.equal(document.getElementById('article').inert, false);
    assert.equal(wordsBtn.getAttribute('aria-expanded'), 'false');

    // Escape and Android beforeBack both dismiss #sheet cleanly.
    document.getElementById('article').click();
    document.getElementById('reader-more').click();
    wordsBtn.click();
    await settle();
    assert.equal(sheet.hidden, false);
    assert.equal(__fsHost.beforeBack(), true);
    assert.equal(sheet.hidden, true);

    document.getElementById('article').click();
    document.getElementById('reader-more').click();
    wordsBtn.click();
    await settle();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(sheet.hidden, true);
    const articleMain = document.getElementById('article');
    articleMain.tabIndex = -1;
    articleMain.focus();
    assert.equal(article.dom.window.getComputedStyle(articleMain).outlineStyle, 'none', 'programmatic focus on #article never draws a viewport border');
    assert.deepEqual(Array.from(article.dom.window.__previewErrors), []);
  } finally { article.close(); }
});

test('mobile home workspace keeps paste-article reachable, search non-inert, filters 1-tap clearable, review origin-aware, and statistics keyboard-navigable', async () => {
  const html = pages.app.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"app",state:"populated",tab:"articles"}</script>');
  let close;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.scrollTo = () => {};
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); };
    },
  });
  const settle = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    await settle();
    const { document, Event, FocusEvent, KeyboardEvent } = dom.window;

    // 1. Paste URL action is reachable on non-empty Reading queue (without #add-article) and focuses #add-url immediately.
    assert.equal(document.getElementById('add-article'), null);
    const pasteBtn = document.getElementById('paste-article');
    assert.ok(pasteBtn);
    assert.equal(pasteBtn.hidden, false);
    pasteBtn.click();
    assert.equal(document.getElementById('article-dialog').open, true);
    assert.equal(document.activeElement, document.getElementById('add-url'));
    document.getElementById('close-add').click();
    assert.equal(document.getElementById('article-dialog').open, false);

    // 2. Continue Reading card surfaces metadata and descriptive aria-label while preserving "continue" button text.
    const continueCard = document.querySelector('.phone-continue');
    assert.ok(continueCard);
    assert.equal(continueCard.querySelector('.phone-continue-button').textContent, 'continue');
    assert.match(continueCard.querySelector('.phone-continue-button').getAttribute('aria-label'), /^Continue reading /);
    assert.match(continueCard.querySelector('.phone-continue-meta').textContent, /example\.com · Article · 40%/);

    // 3. Mobile article search never becomes inert while #article-tools is open, and exposes 1-tap #clear-article-filters.
    document.getElementById('workspace-search').click();
    await settle();
    const qArticle = document.getElementById('q-article');
    assert.equal(qArticle.hasAttribute('inert'), false);
    document.getElementById('search-box').dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    assert.equal(qArticle.hasAttribute('inert'), false, 'blurring empty #q-article while drawer is open must not set inert');
    document.querySelector('#finish-filter [data-filter="done"]').click();
    await settle();
    const clearArticleFilters = document.getElementById('clear-article-filters');
    assert.equal(clearArticleFilters.hidden, false);

    // 4. Opening Review from an article card remembers Reading origin and bridges to due vocabulary on completion.
    const reviewFromMenu = [...document.querySelectorAll('#articles .article-menu-body button')].find(b => b.textContent === 'Review');
    assert.ok(reviewFromMenu);
    reviewFromMenu.click();
    await settle();
    assert.equal(document.body.dataset.pane, 'review');
    assert.equal(document.getElementById('review-back-label').textContent, 'Back to reading');
    assert.ok(document.querySelector('#review-area .review-progress [role="progressbar"]'));
    document.querySelector('#review-area .reveal').click();
    document.querySelectorAll('#review-area .grades button')[2].click();
    await settle();
    assert.match(document.querySelector('#review-area .empty-state').textContent, /Article review complete/);
    assert.ok([...document.querySelectorAll('#review-area .empty-state button')].some(b => /Review 2 due words/.test(b.textContent)));
    document.getElementById('review-back').click();
    await settle();
    assert.equal(document.body.dataset.pane, 'articles');

    // Clear article filters in 1 tap and keep #q-article interactive and focused.
    qArticle.value = 'event';
    qArticle.dispatchEvent(new Event('input', { bubbles: true }));
    clearArticleFilters.click();
    assert.equal(qArticle.value, '');
    assert.equal(qArticle.hasAttribute('inert'), false);
    assert.equal(document.activeElement, qArticle);
    qArticle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(document.getElementById('article-tools').open, false);

    // 5. Vocabulary hides #paste-article, exposes 1-tap #clear-word-filters on non-empty match, and supports two-stage Escape.
    document.querySelector('.tab[data-tab="words"]').click();
    await settle();
    assert.equal(pasteBtn.hidden, true);
    document.getElementById('words-search').click();
    const kindFilter = document.getElementById('kind-filter');
    kindFilter.value = 'word';
    kindFilter.dispatchEvent(new Event('change', { bubbles: true }));
    const clearWordFilters = document.getElementById('clear-word-filters');
    assert.equal(clearWordFilters.hidden, false);
    document.getElementById('word-tools').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(kindFilter.value, '', 'first Escape clears active vocabulary filter');
    assert.equal(document.getElementById('word-tools').hidden, false);
    document.getElementById('word-tools').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(document.getElementById('word-tools').hidden, true, 'second Escape closes vocabulary search tools');

    // 6. Mobile Statistics supports keyboard scrubbing across date ranges and bars.
    document.querySelector('.tab[data-tab="articles"]').click();
    await settle();
    document.getElementById('reading-statistics').click();
    await settle(80);
    assert.equal(pasteBtn.hidden, true);
    const barsGroup = document.querySelector('#statistics .phone-stat-bars');
    assert.ok(barsGroup);
    barsGroup.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    const barButtons = document.querySelectorAll('#statistics .phone-stat-bars button');
    assert.equal(barButtons[5].getAttribute('aria-pressed'), 'true');
    assert.equal(document.activeElement, barButtons[5]);
    const rangesGroup = document.querySelector('#statistics .phone-stat-ranges');
    rangesGroup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    assert.equal(document.querySelector('#statistics .phone-stat-ranges button').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }
});

test('mobile vocabulary chat empty-state recovery, auto-growing composer, sheet drag-dismiss and settings invalid-disclosure unfolding work end-to-end', async () => {
  // 1. Empty vocabulary chat disables dead composer/picker controls and offers direct "Back to reading" recovery.
  const navigations = [];
  const emptyHtml = pages.chat.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"chat",state:"empty",tab:"articles"}</script>');
  let closeEmpty;
  const emptyDom = new JSDOM(emptyHtml, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeEmpty = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const origInfo = window.console.info.bind(window.console);
      window.console.info = (...args) => {
        if (args[0] === '[Storybook navigation]') navigations.push(args[1]);
        else origInfo(...args);
      };
    },
  });
  try {
    await chatSettle();
    const { document } = emptyDom.window;
    assert.equal(document.getElementById('chat-select').disabled, true);
    assert.equal(document.getElementById('chat-input').disabled, true);
    assert.equal(document.getElementById('chat-starters').hidden, true);
    const backAction = document.querySelector('.phone-chat-welcome a.phone-chat-empty-action');
    assert.ok(backAction);
    assert.equal(backAction.textContent, 'Back to reading');
    backAction.click();
    assert.deepEqual(navigations, ['index.html#articles']);
    assert.deepEqual(Array.from(emptyDom.window.__previewErrors), []);
  } finally { closeEmpty(); }

  // 2. Populated vocabulary chat: auto-growing composer caps at 108px & resets on submit, and sheet dialogs dismiss via handle drag or backdrop tap.
  const { dom, close } = chatPreview('populated');
  try {
    await chatSettle();
    const { document, Event, MouseEvent } = dom.window;
    const input = document.getElementById('chat-input');
    let mockedScrollHeight = 140;
    Object.defineProperty(input, 'scrollHeight', { get: () => mockedScrollHeight, configurable: true });
    input.value = 'Line 1\nLine 2\nLine 3\nLine 4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    assert.equal(input.style.height, '108px');
    assert.equal(input.style.overflowY, 'auto');

    document.getElementById('chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(input.style.height, '', 'submitting message resets inline composer height');
    await chatSettle();

    // Word picker dismisses on downward drag of .sheet-handle.
    document.getElementById('chat-select').click();
    await chatSettle();
    const picker = document.getElementById('chat-picker');
    assert.equal(picker.open, true);
    const pickerHandle = picker.querySelector('.sheet-handle');
    const pointer = (el, type, x, y) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(ev, { pointerId: { value: 1 }, isPrimary: { value: true } });
      el.dispatchEvent(ev);
    };
    pointer(pickerHandle, 'pointerdown', 180, 300);
    pointer(pickerHandle, 'pointermove', 180, 340);
    assert.equal(picker.open, false, 'dragging .sheet-handle downward dismisses word picker');

    // History dialog marks active thread aria-current="true" and dismisses on backdrop tap outside bounds.
    document.getElementById('chat-history').click();
    const historyDialog = document.getElementById('chat-history-dialog');
    assert.equal(historyDialog.open, true);
    assert.ok(historyDialog.querySelector('.phone-chat-history-item[aria-current="true"]'));
    historyDialog.getBoundingClientRect = () => new dom.window.DOMRect(0, 260, 390, 500);
    pointer(historyDialog, 'pointerdown', 180, 100);
    historyDialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 180, clientY: 100 }));
    assert.equal(historyDialog.open, false, 'backdrop tap outside history sheet dismisses dialog');
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally { close(); }

  // 3. Mobile Settings unfolds collapsed disclosure sections when an inner or nested control fails validation.
  const optsHtml = pages.appOptions.replace('<!--PREVIEW_CONFIG-->', '<script>window.__PREVIEW__={page:"appOptions",state:"populated",tab:"articles"}</script>');
  let closeOpts;
  const optsDom = new JSDOM(optsHtml, {
    url: 'https://preview.invalid/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      closeOpts = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder; window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLTextAreaElement.prototype.reportValidity = () => false;
    },
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 40));
    const { document, Event } = optsDom.window;
    const excluded = document.getElementById('excluded');
    const blocklistSection = excluded.closest('details.settings-section');
    assert.equal(blocklistSection.open, false);
    excluded.value = 'https://example.com/search?bad=1';
    excluded.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('save').click();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(excluded.getAttribute('aria-invalid'), 'true');
    assert.equal(blocklistSection.open, true, 'saving an invalid rule automatically unfolds its collapsed settings-section');

    const baseUrl = document.getElementById('baseUrl');
    const modelAdvanced = document.getElementById('model-advanced');
    const modelSection = baseUrl.closest('details.settings-section');
    assert.equal(modelAdvanced.open, false);
    assert.equal(modelSection.open, false);
    baseUrl.dispatchEvent(new Event('invalid', { bubbles: false, cancelable: true }));
    assert.equal(modelAdvanced.open, true);
    assert.equal(modelSection.open, true, 'nested invalid control unfolds both inner and outer disclosures');
    const groupTitles = [...document.querySelectorAll('.settings-group-title')].map(n => n.textContent);
    assert.deepEqual(groupTitles, ['Connection & AI', 'Reading & translation', 'Data & app']);
    assert.deepEqual(Array.from(optsDom.window.__previewErrors), []);
  } finally { closeOpts(); }
});

test('mobile home renders cached snapshot synchronously on frame 0 without waiting for async backend loading', async () => {
  const snapshot = {
    v: 1,
    articles: [
      {
        id: 'https://example.com/instant-resume',
        url: 'https://example.com/instant-resume',
        title: 'Instant Resume Article',
        totalWords: 1200,
        trackedWords: 1000,
        wordsRead: 450,
        paragraphCount: 12,
        readParagraphCount: 5,
        sessionCount: 1,
        totalMs: 180000,
        maxSessionMs: 180000,
        firstSeenTs: 1000,
        lastSeenTs: 3000,
        reachedBottom: false,
        finished: false,
        finishedTs: null,
      },
      {
        id: 'https://example.com/instant-second',
        url: 'https://example.com/instant-second',
        title: 'Second Queued Article Ready Immediately',
        totalWords: 900,
        trackedWords: 900,
        wordsRead: 180,
        paragraphCount: 9,
        readParagraphCount: 2,
        sessionCount: 1,
        totalMs: 90000,
        maxSessionMs: 90000,
        firstSeenTs: 900,
        lastSeenTs: 2000,
        reachedBottom: false,
        finished: false,
        finishedTs: null,
      },
    ],
    speed: null,
    books: {},
    snippets: [
      {
        id: 'snap-word-1',
        text: 'ephemeral',
        kind: 'word',
        translation: '短暂的',
        context: 'An ephemeral loading spinner.',
        contextNote: '',
        usage: '',
        vocab: [],
        articleId: 'https://example.com/instant-resume',
        articleUrl: 'https://example.com/instant-resume',
        articleTitle: 'Instant Resume Article',
        createdTs: 2500,
        cardId: 'card-1',
      },
    ],
    dueWords: 4,
    dueArticles: 1,
  };
  const html = pages.app.replace(
    '<!--PREVIEW_CONFIG-->',
    `<script>window.__PREVIEW__={page:"app",state:"populated",tab:"articles",localStorage:{"lectern:home-snapshot:v1":${JSON.stringify(JSON.stringify(snapshot))}}}</script>`,
  );
  let close;
  const dom = new JSDOM(html, {
    url: 'https://preview.invalid/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      close = window.close.bind(window);
      window.structuredClone = structuredClone;
      window.TextEncoder = TextEncoder;
      window.TextDecoder = TextDecoder;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); };
    },
  });
  try {
    // Zero await / zero timer tick: inspect DOM synchronously right after script evaluation!
    const { document } = dom.window;
    assert.equal(document.getElementById('articles').textContent.includes('Loading…'), false, 'home never flashes Loading… when snapshot exists');
    assert.match(document.querySelector('#continue-reading .phone-continue h2').textContent, /Instant Resume Article/);
    assert.equal(document.querySelectorAll('#articles .article-card').length, 1);
    assert.match(document.querySelector('#articles .article-card .title').textContent, /Second Queued Article Ready Immediately/);
    assert.equal(document.getElementById('due-badge').textContent, '4');

    // Controls are immediately operable at t=0ms without waiting for async settle:
    document.getElementById('paste-article').click();
    assert.equal(document.getElementById('article-dialog').open, true);
    document.getElementById('close-add').click();

    document.querySelector('.tab[data-tab="words"]').click();
    assert.equal(document.getElementById('pane-words').hidden, false);
    assert.match(document.querySelector('#words .word-card .title').textContent, /ephemeral/);

    // Let background revalidation settle cleanly before tearing down JSDOM window.
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(Array.from(dom.window.__previewErrors), []);
  } finally {
    close();
  }
});
