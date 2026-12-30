import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { setupArticleSheet, setupReadingTools } from '../src/app/readerTools.ts';

function harness() {
  const dom = new JSDOM(`<!doctype html><body>
    <button id="fallback">Reading controls</button><article id="article">Text</article>
    <dialog id="appearance"><button id="trigger">Tools</button></dialog>
    <dialog id="tools"><button id="handle">Close tools</button><h2 id="heading" tabindex="-1">Reading tools</h2><div id="content"><button id="action">Article vocabulary</button></div></dialog>
    <dialog id="help"><button id="help-close">Close help</button></dialog>
  </body>`);
  const doc = dom.window.document, host = dom.window;
  const byId = <T extends HTMLElement>(id: string): T => doc.getElementById(id) as T;
  const dialog = byId<HTMLDialogElement>('tools'), appearance = byId<HTMLDialogElement>('appearance');
  const help = byId<HTMLDialogElement>('help'), handle = byId<HTMLButtonElement>('handle');
  const trigger = byId<HTMLButtonElement>('trigger'), fallback = byId<HTMLButtonElement>('fallback');
  let top = 420, left = 0;
  Object.defineProperty(host, 'scrollY', { get: () => top });
  Object.defineProperty(host, 'scrollX', { get: () => left });
  host.scrollTo = ((options: ScrollToOptions) => { top = options.top ?? top; left = options.left ?? left; }) as typeof host.scrollTo;
  for (const item of [dialog, appearance, help]) {
    item.showModal = () => { item.open = true; };
    item.close = () => { item.open = false; queueMicrotask(() => item.dispatchEvent(new host.Event('close'))); };
  }
  dialog.getBoundingClientRect = () => new host.DOMRect(0, 400, 390, 400);
  appearance.showModal(); trigger.focus();
  const sheet = setupReadingTools({ dialog, handle, heading: byId('heading'), trigger, fallbackFocus: fallback,
    beforeOpen: () => appearance.close() });
  const click = (element: HTMLElement, x = 30, y = 430): MouseEvent => {
    const event = new host.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y });
    element.dispatchEvent(event); return event;
  };
  const pointer = (element: HTMLElement, type: string, x: number, y: number): Event => {
    const event = new host.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    element.dispatchEvent(event); return event;
  };
  return { dom, doc, host, byId, dialog, appearance, help, handle, trigger, fallback, sheet, click, pointer,
    scroll: (next: number) => { top = next; }, cleanup: () => { sheet.dispose(); dom.window.close(); } };
}

test('tools replace the appearance dialog and close to a usable focus target without moving the article', async () => {
  const h = harness();
  try {
    h.sheet.open();
    assert.equal(h.appearance.open, false);
    assert.equal(h.doc.querySelectorAll('dialog[open]').length, 1);
    assert.equal(h.doc.activeElement, h.byId('heading'));
    assert.equal(h.trigger.getAttribute('aria-expanded'), 'true');
    h.scroll(0); h.click(h.handle);
    assert.equal(h.dialog.open, false);
    assert.equal(h.host.scrollY, 420);
    assert.equal(h.doc.activeElement, h.fallback);
    assert.equal(h.trigger.getAttribute('aria-expanded'), 'false');
    await Promise.resolve();
    assert.equal(h.doc.activeElement, h.fallback);
  } finally { h.cleanup(); }
});

test('only backdrop clicks dismiss; blank sheet space, content taps and scrolling keep the sheet open', () => {
  const h = harness();
  try {
    h.sheet.open();
    h.click(h.dialog, 200, 550);
    h.click(h.byId('action'));
    h.byId('content').dispatchEvent(new h.host.Event('scroll', { bubbles: true }));
    h.pointer(h.byId('content'), 'pointerdown', 80, 550);
    h.pointer(h.byId('content'), 'pointermove', 80, 650);
    h.pointer(h.byId('content'), 'pointerup', 80, 650);
    assert.equal(h.dialog.open, true);
    h.click(h.dialog, 200, 350);
    assert.equal(h.dialog.open, false);
  } finally { h.cleanup(); }
});

test('a small or horizontal handle drag does not become a close click', () => {
  const h = harness();
  try {
    h.sheet.open();
    h.pointer(h.handle, 'pointerdown', 120, 420);
    h.pointer(h.handle, 'pointermove', 120, 440);
    h.pointer(h.handle, 'pointerup', 120, 440);
    assert.equal(h.click(h.handle).defaultPrevented, true);
    assert.equal(h.dialog.open, true);
    h.pointer(h.handle, 'pointerdown', 120, 420);
    h.pointer(h.handle, 'pointermove', 200, 460);
    h.pointer(h.handle, 'pointerup', 200, 460);
    h.click(h.handle);
    assert.equal(h.dialog.open, true);
    h.pointer(h.handle, 'pointerdown', 120, 420);
    h.pointer(h.handle, 'pointerup', 120, 420);
    h.click(h.handle);
    assert.equal(h.dialog.open, false, 'a fresh tap still closes normally');
  } finally { h.cleanup(); }
});

test('a downward handle drag closes at the threshold and consumes its click-through', () => {
  const h = harness();
  try {
    let articleClicks = 0;
    h.byId('article').addEventListener('click', () => { articleClicks++; });
    h.sheet.open();
    h.pointer(h.handle, 'pointerdown', 120, 420);
    h.pointer(h.handle, 'pointermove', 120, 451);
    assert.equal(h.dialog.open, true);
    h.pointer(h.handle, 'pointermove', 120, 452);
    assert.equal(h.dialog.open, false);
    assert.equal(h.click(h.byId('article')).defaultPrevented, true);
    assert.equal(articleClicks, 0);
    h.pointer(h.byId('article'), 'pointerdown', 10, 200);
    h.click(h.byId('article'));
    assert.equal(articleClicks, 1, 'the next intentional article tap is not swallowed');
  } finally { h.cleanup(); }
});

test('Escape cancellation and native close both restore the reading position and focus', async () => {
  const h = harness();
  try {
    h.sheet.open(); h.scroll(650);
    const cancel = new h.host.Event('cancel', { cancelable: true });
    h.dialog.dispatchEvent(cancel);
    assert.equal(cancel.defaultPrevented, true);
    assert.equal(h.dialog.open, false);
    assert.equal(h.host.scrollY, 420);
    await Promise.resolve();
    h.sheet.open(); h.scroll(100); h.dialog.close();
    await Promise.resolve();
    assert.equal(h.host.scrollY, 420);
    assert.equal(h.doc.activeElement, h.fallback);
  } finally { h.cleanup(); }
});

test('queued close events do not undo a bookmark jump or steal focus from the next modal', async () => {
  const h = harness();
  try {
    h.sheet.open();
    h.sheet.close({ restoreScroll: false });
    h.scroll(850);
    await Promise.resolve();
    assert.equal(h.host.scrollY, 850);
    h.sheet.open(); h.sheet.close();
    h.help.showModal(); h.byId('help-close').focus();
    await Promise.resolve();
    assert.equal(h.doc.activeElement, h.byId('help-close'));
    assert.equal(h.doc.querySelectorAll('dialog[open]').length, 1);
    assert.equal(h.host.scrollY, 850);
  } finally { h.cleanup(); }
});

test('an externally initiated handoff keeps the new modal in charge of focus', async () => {
  const h = harness();
  try {
    h.sheet.open(); h.dialog.close();
    h.help.showModal(); h.byId('help-close').focus();
    await Promise.resolve();
    assert.equal(h.doc.activeElement, h.byId('help-close'));
  } finally { h.cleanup(); }
});

test('article vocabulary sheet traps focus, isolates background, supports handle/header drag-dismiss and Escape', () => {
  const dom = new JSDOM(`<!doctype html><body>
    <button id="fallback">Show reading tools</button>
    <main id="article"><p>Article text <a id="article-link" href="#">link</a></p></main>
    <dialog id="tools"><button id="words" aria-expanded="false">Article vocabulary</button></dialog>
    <div id="sheet-backdrop" hidden></div>
    <section id="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" tabindex="-1" hidden>
      <div id="sheet-handle" class="sheet-handle" aria-hidden="true"><span></span></div>
      <div id="sheet-head" class="sheet-head">
        <h2 id="sheet-title" tabindex="-1">Words from this article</h2>
        <button id="sheet-close" type="button">Close</button>
      </div>
      <div id="sheet-list"><span id="ph-1" class="ph" role="button" tabindex="0">Read aloud</span></div>
    </section>
  </body>`);
  const doc = dom.window.document, host = dom.window;
  const byId = <T extends HTMLElement>(id: string): T => doc.getElementById(id) as T;
  let top = 360, left = 0, closedCalls = 0;
  Object.defineProperty(host, 'scrollY', { get: () => top });
  Object.defineProperty(host, 'scrollX', { get: () => left });
  host.scrollTo = ((options: ScrollToOptions) => { top = options.top ?? top; left = options.left ?? left; }) as typeof host.scrollTo;

  const sheetEl = byId('sheet'), backdrop = byId('sheet-backdrop');
  const handle = byId('sheet-handle'), header = byId('sheet-head');
  const closeBtn = byId<HTMLButtonElement>('sheet-close'), heading = byId('sheet-title');
  const trigger = byId<HTMLButtonElement>('words'), fallback = byId<HTMLButtonElement>('fallback');
  const article = byId('article'), ph = byId('ph-1');

  const pointer = (element: HTMLElement, type: string, x: number, y: number): Event => {
    const event = new host.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    element.dispatchEvent(event);
    return event;
  };
  const click = (element: HTMLElement, x = 20, y = 20): MouseEvent => {
    const event = new host.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y });
    element.dispatchEvent(event);
    return event;
  };

  const controller = setupArticleSheet({
    sheet: sheetEl, backdrop, handle, header, closeButton: closeBtn, heading,
    trigger, fallbackFocus: fallback, inertTargets: [article, fallback],
    onClose: () => { closedCalls++; },
  });

  try {
    controller.open();
    assert.equal(sheetEl.hidden, false);
    assert.equal(backdrop.hidden, false);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.equal(article.inert, true);
    assert.equal(fallback.inert, true);
    assert.equal(doc.activeElement, heading);

    // Tab cycles strictly within #sheet controls (#sheet-close <-> #ph-1).
    const tab = (shiftKey = false) => {
      const ev = new host.KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
      doc.dispatchEvent(ev);
      return ev;
    };
    assert.equal(tab(false).defaultPrevented, true);
    assert.equal(doc.activeElement, closeBtn);
    assert.equal(tab(true).defaultPrevented, true);
    assert.equal(doc.activeElement, ph);
    assert.equal(tab(false).defaultPrevented, true);
    assert.equal(doc.activeElement, closeBtn);

    // Escape closes, restores inert, scroll position, and focus.
    top = 120;
    const esc = new host.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    doc.dispatchEvent(esc);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(sheetEl.hidden, true);
    assert.equal(backdrop.hidden, true);
    assert.equal(article.inert, false);
    assert.equal(fallback.inert, false);
    assert.equal(host.scrollY, 360);
    assert.equal(doc.activeElement, fallback);
    assert.equal(closedCalls, 1);

    // Header downward drag tracks --sheet-drag-y, dismisses at 32px, and consumes click-through.
    let articleClicks = 0;
    article.addEventListener('click', () => { articleClicks++; });
    controller.open();
    pointer(header, 'pointerdown', 100, 500);
    pointer(header, 'pointermove', 100, 520);
    assert.equal(sheetEl.style.getPropertyValue('--sheet-drag-y'), '20px');
    assert.equal(sheetEl.hidden, false);
    pointer(header, 'pointermove', 100, 532);
    assert.equal(sheetEl.hidden, true);
    assert.equal(sheetEl.style.getPropertyValue('--sheet-drag-y'), '');
    assert.equal(click(article).defaultPrevented, true);
    assert.equal(articleClicks, 0);

    // Clicking #sheet-close inside #sheet-head works cleanly without header pointer capture interference.
    controller.open();
    pointer(closeBtn, 'pointerdown', 340, 500);
    pointer(closeBtn, 'pointerup', 340, 500);
    click(closeBtn, 340, 500);
    assert.equal(sheetEl.hidden, true);

    // Tapping .sheet-handle and swiping backdrop also dismiss.
    controller.open();
    pointer(handle, 'pointerdown', 180, 480);
    pointer(handle, 'pointerup', 180, 480);
    click(handle, 180, 480);
    assert.equal(sheetEl.hidden, true);

    controller.open();
    const touchStart = new host.Event('touchstart', { bubbles: true });
    Object.defineProperty(touchStart, 'touches', { value: [{ identifier: 0, clientY: 200 }] });
    backdrop.dispatchEvent(touchStart);
    const touchMove = new host.Event('touchmove', { bubbles: true });
    Object.defineProperty(touchMove, 'touches', { value: [{ identifier: 0, clientY: 235 }] });
    backdrop.dispatchEvent(touchMove);
    assert.equal(sheetEl.hidden, true);
  } finally {
    controller.dispose();
    dom.window.close();
  }
});
