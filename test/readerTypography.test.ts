import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { prepareReaderTypography, readerFonts, ENGLISH_FONT_KEY, CHINESE_FONT_KEY } from '../src/app/readerTypography.ts';
import { focusCurrentChapter, setupReaderControls } from '../src/app/readerControls.ts';

test('font preferences migrate legacy values and validate each language independently', () => {
  assert.deepEqual(readerFonts({}), { english: 'literata', chinese: 'wenkai' });
  assert.deepEqual(readerFonts({ 'reader:font-family': 'serif' }), { english: 'serif', chinese: 'serif' });
  assert.deepEqual(readerFonts({ 'reader:font-family': 'kai' }), { english: 'serif', chinese: 'kai' });
  assert.deepEqual(readerFonts({ 'reader:font-family': 'sans' }), { english: 'sans', chinese: 'sans' });
  assert.deepEqual(readerFonts({ [ENGLISH_FONT_KEY]: 'mono', [CHINESE_FONT_KEY]: 'sans' }), { english: 'mono', chinese: 'sans' });
  assert.deepEqual(readerFonts({ [ENGLISH_FONT_KEY]: 'bad', [CHINESE_FONT_KEY]: 'kai' }), { english: 'literata', chinese: 'kai' });
  assert.deepEqual(readerFonts({ [ENGLISH_FONT_KEY]: 'literata', [CHINESE_FONT_KEY]: 'wenkai', 'reader:font-family': 'sans' }), { english: 'literata', chinese: 'wenkai' });
  assert.deepEqual(readerFonts({ [ENGLISH_FONT_KEY]: 'serif', [CHINESE_FONT_KEY]: 'serif' }), { english: 'serif', chinese: 'serif' });
});

test('mixed-script typography preserves text, inline markup, block identity and native selection', () => {
  const dom = new JSDOM('<article><p>Read <em>學而時習之</em>，React 文档。𠮷！</p><pre>代码 code</pre><p><a href="#next">下一章</a></p></article>');
  const root = dom.window.document.querySelector('article')!;
  const text = root.textContent, paragraph = root.querySelector('p');
  prepareReaderTypography(root);
  assert.equal(root.textContent, text);
  assert.equal(root.querySelector('p'), paragraph);
  assert.equal(root.querySelector('em > span')?.textContent, '學而時習之');
  assert.equal(root.querySelector('pre span'), null);
  assert.ok([...root.querySelectorAll('[data-reader-script]')].every(span => !/[A-Za-z]/.test(span.textContent!)));
  const markup = root.innerHTML;
  prepareReaderTypography(root);
  assert.equal(root.innerHTML, markup, 'preparation is idempotent');
  const range = dom.window.document.createRange(); range.selectNodeContents(paragraph!);
  const selection = dom.window.getSelection()!; selection.addRange(range);
  assert.equal(selection.toString(), 'Read 學而時習之，React 文档。𠮷！');
  dom.window.close();
});

test('CJK quotation marks, 2-em dashes and ellipses bind to Han runs while pure English punctuation stays untouched', () => {
  const dom = new JSDOM('<article><p id="zh">“学而时习之”——卡尔·萨根说……</p><p id="en">“Attention is a practice” — and it matters…</p><p id="mix">Read “Book”中文</p></article>');
  const root = dom.window.document.querySelector('article')!;
  prepareReaderTypography(root);
  const zhSpans = [...root.querySelectorAll('#zh [data-reader-script="zh"]')];
  assert.equal(zhSpans.length, 1, 'adjacent CJK quotes, dashes and ellipses stay in one unified CJK run');
  assert.equal(zhSpans[0]!.textContent, '“学而时习之”——卡尔·萨根说……');
  assert.equal(root.querySelectorAll('#en [data-reader-script="zh"]').length, 0, 'English quotes and dashes stay in Latin font');
  const mixSpans = [...root.querySelectorAll('#mix [data-reader-script="zh"]')];
  assert.deepEqual(mixSpans.map(s => s.textContent), ['中文']);
  dom.window.close();
});

test('table of contents auto-scrolls and focuses the active chapter, and bookmarks work via doc.defaultView', async () => {
  const dom = new JSDOM(readFileSync(new URL('../src/app/read.html', import.meta.url), 'utf8'));
  const doc = dom.window.document;
  const root = doc.createElement('div'); root.className = 'body'; root.innerHTML = '<p>Chapter 40 text.</p>';
  doc.getElementById('article')!.replaceChildren(root);
  let scrolledTo = 0;
  dom.window.scrollBy = ((opts: ScrollToOptions) => { scrolledTo += opts.top ?? 0; }) as typeof dom.window.scrollBy;
  dom.window.scrollTo = ((opts: ScrollToOptions) => { scrolledTo = opts.top ?? 0; }) as typeof dom.window.scrollTo;
  const tools = doc.getElementById('reader-tools') as HTMLDialogElement;
  tools.close = () => { tools.open = false; };
  const chapters = Array.from({ length: 50 }, (_, index) => ({ index, title: `Chapter ${index + 1}`, words: 1200 }));
  const book = { id: 'b'.repeat(64), title: 'Long Book', author: 'Author', fileName: 'long.epub', addedTs: 1, chapters, resources: [], missingResources: 0 };
  const g = globalThis as Record<string, unknown>, previous = g.chrome, previousDoc = g.document;
  let saved: Record<string, unknown> = {};
  g.document = doc;
  g.chrome = {
    storage: {
      local: {
        get: async () => saved,
        set: async (next: Record<string, unknown>) => { saved = { ...saved, ...next }; },
        remove: async (k: string) => { delete saved[k]; },
      },
    },
    runtime: { sendMessage: async () => ({}) },
  };
  try {
    await setupReaderControls({ articleId: 'book-ch-39', body: root, book, chapter: 39, openChapter: () => undefined });
    const contentsDialog = doc.getElementById('reader-contents') as HTMLDialogElement;
    const list = doc.getElementById('chapter-list')!;
    const current = contentsDialog.querySelector<HTMLElement>('.reader-chapter[aria-current="page"]')!;
    assert.ok(current.textContent?.includes('Chapter 40'));

    // Geometric fallback scrolls #chapter-list when scrollIntoView is absent (e.g. JSDOM), and focuses Chapter 40.
    Object.defineProperty(list, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(current, 'offsetTop', { value: 1950, configurable: true });
    Object.defineProperty(current, 'offsetHeight', { value: 50, configurable: true });
    focusCurrentChapter(contentsDialog);
    assert.equal(list.scrollTop, 1825);
    assert.equal(doc.activeElement, current);

    // Native scrollIntoView is preferred when available.
    let scrollOpts: unknown = null;
    current.scrollIntoView = (opts?: unknown) => { scrollOpts = opts; };
    focusCurrentChapter(contentsDialog);
    assert.deepEqual(scrollOpts, { block: 'center', behavior: 'instant' });

    // Bookmark add and jump use doc.defaultView without relying on global window.
    doc.getElementById('reader-bookmark')!.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.getElementById('reader-bookmark')!.getAttribute('aria-pressed'), 'true');
    doc.getElementById('bookmark-jump')!.click();
    assert.equal(typeof scrolledTo, 'number');
  } finally {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
    g.chrome = previous;
    g.document = previousDoc;
  }
});

test('reader controls save both languages without changing the other selection', async () => {
  const dom = new JSDOM(readFileSync(new URL('../src/app/read.html', import.meta.url), 'utf8'));
  const doc = dom.window.document;
  const root = doc.createElement('div'); root.className = 'body'; root.innerHTML = '<p>Read 中文.</p>';
  doc.getElementById('article')!.replaceChildren(root);
  dom.window.scrollBy = () => undefined;
  const g = globalThis as Record<string, unknown>, previous = g.chrome;
  let saved: Record<string, unknown> = { 'reader:font-family': 'kai' };
  g.chrome = { storage: { local: { get: async () => saved, set: async (next: Record<string, unknown>) => { saved = { ...saved, ...next }; } } }, runtime: { sendMessage: async () => ({}) } };
  try {
    await setupReaderControls({ articleId: 'test', body: root, book: null, chapter: null, openChapter: () => undefined });
    assert.equal(doc.body.dataset.readerChinese, 'kai');
    doc.querySelector<HTMLButtonElement>('[data-reader-language=en][data-reader-font=mono]')!.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.body.dataset.readerEnglish, 'mono');
    assert.equal(doc.body.dataset.readerChinese, 'kai');
    assert.equal(saved[ENGLISH_FONT_KEY], 'mono'); assert.equal(saved[CHINESE_FONT_KEY], 'kai');
    doc.querySelector<HTMLButtonElement>('[data-reader-language=zh][data-reader-font=sans]')!.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(saved[ENGLISH_FONT_KEY], 'mono'); assert.equal(saved[CHINESE_FONT_KEY], 'sans');
    assert.equal(doc.querySelectorAll('.reader-fonts [aria-pressed=true]').length, 2);
    doc.querySelector<HTMLButtonElement>('[data-reader-language=en][data-reader-font=literata]')!.click();
    doc.querySelector<HTMLButtonElement>('[data-reader-language=zh][data-reader-font=wenkai]')!.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(saved[ENGLISH_FONT_KEY], 'literata'); assert.equal(saved[CHINESE_FONT_KEY], 'wenkai');
    assert.equal(doc.body.dataset.readerEnglish, 'literata'); assert.equal(doc.body.dataset.readerChinese, 'wenkai');
  } finally { dom.window.dispatchEvent(new dom.window.Event('pagehide')); dom.window.close(); g.chrome = previous; }
});
