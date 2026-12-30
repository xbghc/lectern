import "./boot.ts";
import { go, navigation } from "./boot.ts";
import { hostHooks, onHostInsets, visibleViewport } from "./native.ts";
import { PORT_TRANSLATE, type AskTurn, type Snippet, type TranslatePortOut } from "../types.ts";
import { CHAT_STORAGE_KEY, readChatThreads, type ChatMessage, type VocabularyThread } from "../lib/vocabularyChat.ts";
import { createUiTracker, isUiEvent } from "../lib/uiUsage.ts";
import { reasonOf } from "../lib/reason.ts";
import { icon, decorateIcons } from "../ui/icons.ts";
import { el } from "../popup/dom.ts";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const input = $<HTMLTextAreaElement>("chat-input");
const send = $<HTMLButtonElement>("chat-send");
const main = $("chat-main");
const status = $("chat-status");
const picker = $<HTMLDialogElement>("chat-picker");
const history = $<HTMLDialogElement>("chat-history-dialog");
const tracker = createUiTracker(events => void chrome.runtime.sendMessage({ type: "ui:track", events }).catch(() => undefined));
let snippets: Snippet[] = [];
let threads: VocabularyThread[] = [];
let current: VocabularyThread;
let cancel: (() => void) | null = null;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let focusTimer: ReturnType<typeof setTimeout> | undefined;
let writes = Promise.resolve();
let ready = false;
let selected: string[] = [];
const say = (message: string): void => { status.textContent = message; };
const save = (): Promise<void> => {
  if (!ready) return writes;
  const snapshot = readChatThreads(threads.filter(t => t.messages.length || t.draft));
  writes = writes.then(() => chrome.storage.local.set({ [CHAT_STORAGE_KEY]: snapshot })).catch(() => { say("Could not save this conversation on your device. Try again later."); });
  return writes;
};
const MAX_COMPOSER_HEIGHT = 108;
function syncComposerHeight(): void {
  if (!input.value) {
    input.style.removeProperty("height");
    input.style.overflowY = "hidden";
    return;
  }
  input.style.height = "auto";
  const measured = input.scrollHeight;
  if (!measured) {
    input.style.removeProperty("height");
    input.style.overflowY = "hidden";
    return;
  }
  input.style.height = `${Math.min(measured, MAX_COMPOSER_HEIGHT)}px`;
  input.style.overflowY = measured > MAX_COMPOSER_HEIGHT ? "auto" : "hidden";
}
function controls(): void {
  const emptyVocab = ready && snippets.length === 0;
  const missing = current?.snippetIds.some(id => !snippets.some(s => s.id === id));
  input.disabled = !ready || emptyVocab;
  input.placeholder = emptyVocab
    ? "Save a word while reading to start practicing…"
    : "Try a sentence, or ask about a word…";
  send.disabled = !ready || !!cancel || !input.value.trim() || !current?.snippetIds.length || !!missing;
  $("chat-send").hidden = !!cancel; $("chat-stop").hidden = !cancel;
  $<HTMLButtonElement>("chat-select").disabled = !ready || !!cancel || emptyVocab;
  $<HTMLButtonElement>("chat-new").disabled = !ready || (emptyVocab && !current?.messages.length && !current?.draft);
  for (const button of $("chat-starters").querySelectorAll("button")) button.disabled = !!cancel || !current?.snippetIds.length || !!missing;
}
function scrollEnd(): void { main.scrollTop = main.scrollHeight; }
function appendMessage(message: ChatMessage): HTMLElement {
  const text = el("div", { class: "chat-message-body" }, [message.text || (message.incomplete ? "Thinking…" : "")]);
  const content = el("div", {}, [...(message.role === "assistant" ? [el("span", { class: "chat-author" }, ["Lectern"])] : []), text]);
  if (message.incomplete && message.text) content.append(el("small", { class: "chat-incomplete" }, ["Incomplete"]));
  $("chat-messages").append(el("div", { class: `chat-message is-${message.role}` }, [
    ...(message.role === "assistant" ? [el("span", { class: "chat-avatar" }, [icon("spark")])] : []), content,
  ]));
  return text;
}
function paint(): void {
  $("chat-words").replaceChildren(...current.words.map(word => el("span", {}, [word])));
  if (!current.words.length) $("chat-words").append(el("span", { class: "is-placeholder" }, [snippets.length ? "Choose words to practice" : "No saved words yet"]));
  const messages = $("chat-messages"); messages.replaceChildren();
  if (current.messages.length) current.messages.forEach(appendMessage);
  else {
    const welcome = el("div", { class: "phone-chat-welcome" }, [
      el("span", {}, [icon("chat")]),
      el("h2", {}, ["Put your reading into words."]),
      el("p", {}, [snippets.length ? "Bring context from your vocabulary. Practice a sentence or start a conversation." : "No words to practice yet. Translate and save a word while reading first."]),
    ]);
    if (ready && !snippets.length) {
      welcome.append(el("a", { href: "index.html#articles", class: "btn primary phone-chat-empty-action" }, ["Back to reading"]));
    }
    messages.append(welcome);
  }
  const starters = ready && !snippets.length
    ? []
    : current.messages.length
      ? [["Explain this word", "Explain how these words are used in their original context."], ["Practice another word", "Choose another selected word and ask me to write a sentence. Wait before giving the answer."]]
      : [["Role-play", "Start a role-play using these words. Ask me one question first."], ["Sentence practice", "Give me a sentence exercise using the selected words. Wait for my answer before giving feedback."], ["Explain in context", "Explain these words using the original passages I read."]];
  $("chat-starters").hidden = !starters.length;
  $("chat-starters").replaceChildren(...starters.map(([label, question]) => {
    const button = el("button", { type: "button" }, [label!, icon("arrow")]);
    button.onclick = () => start(question!); return button;
  }));
  input.value = current.draft;
  syncComposerHeight();
  if (current.snippetIds.some(id => !snippets.some(s => s.id === id))) {
    say(snippets.length
      ? "A word in this conversation was deleted. Choose another word to continue."
      : "No saved words remain. Save a word while reading to continue practicing.");
  }
  controls();
}
function newThread(ids = snippets.slice(0, 3).map(s => s.id)): void {
  cancel?.();
  current = { id: crypto.randomUUID(), title: "Vocabulary chat", snippetIds: ids,
    words: ids.map(id => snippets.find(s => s.id === id)!.text), messages: [], draft: "", updatedTs: Date.now() };
  // Empty "new conversation" taps must not evict actual history.
  threads = [current, ...threads.filter(t => t.messages.length || t.draft)].slice(0, 21);
  say(""); $("chat-config").hidden = true; paint(); scrollEnd(); void save();
}
function turns(): AskTurn[] {
  const result: AskTurn[] = [];
  for (let i = 1; i < current.messages.length; i++) {
    const before = current.messages[i - 1]!, after = current.messages[i]!;
    if (before.role === "user" && after.role === "assistant" && !after.incomplete) result.push({ question: before.text, answer: after.text });
  }
  return result.slice(-6);
}
function start(question: string): void {
  question = question.trim();
  if (!ready || cancel || !question || question.length > 1000 || !current.snippetIds.length) return;
  if (current.snippetIds.some(id => !snippets.some(s => s.id === id))) { say("Choose your practice words again."); return; }
  tracker.track("chat.send");
  const thread = current;
  const request = { snippetIds: [...thread.snippetIds], question, history: turns() };
  const reply: ChatMessage = { role: "assistant", text: "", incomplete: true };
  if (!thread.messages.length) thread.title = question.slice(0, 36);
  thread.messages.push({ role: "user", text: question }, reply); thread.messages = thread.messages.slice(-40);
  thread.draft = ""; thread.updatedTs = Date.now();
  threads = [thread, ...threads.filter(t => t !== thread)];
  input.value = ""; say(""); $("chat-config").hidden = true;
  paint(); const answer = $("chat-messages").lastElementChild!.querySelector<HTMLElement>(".chat-message-body")!;
  scrollEnd(); void save();
  let port: chrome.runtime.Port | undefined, settled = false;
  const finish = (error = "", needsConfig = false): void => {
    if (settled) return; settled = true; cancel = null;
    try { port?.disconnect(); } catch { /* already disconnected */ }
    if (!error) delete reply.incomplete;
    else {
      if (!thread.draft) thread.draft = question;
      input.value = thread.draft;
      if (!reply.text) reply.text = "No reply was generated.";
    }
    const pinned = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
    paint(); say(error); $("chat-config").hidden = !needsConfig;
    if (pinned) scrollEnd(); void save();
  };
  cancel = () => finish("Generation stopped. Edit your message and send it again."); controls();
  try {
    port = chrome.runtime.connect({ name: PORT_TRANSLATE });
    port.onMessage.addListener((message: TranslatePortOut) => {
      if (settled) return;
      if (message.type === "vocab-chat-partial") {
        const pinned = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
        reply.text = message.text.slice(0, 6000); answer.textContent = reply.text;
        if (pinned) scrollEnd();
      } else if (message.type === "vocab-chat-done") {
        if (message.res.ok) { reply.text = message.res.text; finish(); }
        else finish(message.res.error, message.res.needsConfig);
      }
    });
    port.onDisconnect.addListener(() => { if (!settled) finish("Connection interrupted. Check your model connection and try again."); });
    port.postMessage({ type: "vocab-chat", req: request });
  } catch (error) { finish(`Could not send: ${reasonOf(error)}`); }
}
function paintPicker(): void {
  const query = $<HTMLInputElement>("picker-search").value.trim().toLocaleLowerCase();
  const list = snippets.filter(s => `${s.text} ${s.translation}`.toLocaleLowerCase().includes(query));
  $("picker-list").replaceChildren(...list.map(s => {
    const checked = selected.includes(s.id);
    const button = el("button", { type: "button", class: "chat-word-option", "aria-pressed": String(checked) }, [
      el("span", {}, [el("strong", {}, [s.text]), el("small", {}, [s.translation])]), el("i", {}, checked ? [icon("check")] : []),
    ]);
    button.onclick = () => {
      if (checked && selected.length === 1) { $("picker-count").textContent = "Keep at least one word selected."; return; }
      if (!checked && selected.length >= 3) { $("picker-count").textContent = "Select up to three words at a time."; return; }
      selected = checked ? selected.filter(id => id !== s.id) : [...selected, s.id];
      paintPicker();
      [...$("picker-list").querySelectorAll("button")][list.findIndex(w => w.id === s.id)]?.focus({ preventScroll: true });
    };
    return button;
  }));
  if (!list.length) $("picker-list").textContent = snippets.length ? "No matching words." : "Your vocabulary is empty.";
  $("picker-count").textContent = `Selected: ${selected.length} / 3`;
}
function showHistory(): void {
  $("chat-history-list").replaceChildren(...threads.filter(t => t.messages.length || t.draft).map(t => {
    const row = el("div", { class: "chat-history-row" });
    const open = el("button", { type: "button", class: "phone-chat-history-item" }, [icon("chat"), el("div", {}, [el("h2", {}, [t.title]), el("p", {}, [t.words.join(" · ")]), el("small", {}, [new Date(t.updatedTs).toLocaleDateString("en-US")])]), icon("chevron")]);
    if (t === current) open.setAttribute("aria-current", "true");
    open.onclick = () => { cancel?.(); current = t; say(""); history.close(); paint(); scrollEnd(); };
    const remove = el("button", { type: "button", class: "mini danger", "aria-label": `Delete conversation: ${t.title}` }, ["Delete"]);
    remove.onclick = () => {
      if (!confirm(`Delete “${t.title}” and all its messages?`)) return;
      tracker.track("chat.delete");
      if (current === t) cancel?.();
      threads = threads.filter(item => item !== t);
      if (current === t) newThread();
      void save(); showHistory();
    };
    row.append(open, remove); return row;
  }));
  if (!$("chat-history-list").hasChildNodes()) $("chat-history-list").append(el("p", { class: "empty" }, ["No conversations yet. Start practicing with a word."]));
  if (!history.open) history.showModal();
}

function applyPickerSelection(): void {
  current.snippetIds = [...selected];
  current.words = selected.map(id => snippets.find(s => s.id === id)!.text);
  picker.close();
  say("");
  paint();
  void save();
}
function dismissPicker(): void {
  if (selected.length && selected.every(id => snippets.some(s => s.id === id))) {
    applyPickerSelection();
  } else {
    picker.close();
  }
  $<HTMLButtonElement>("chat-select").focus({ preventScroll: true });
}
function closeHistory(): void {
  history.close();
  $<HTMLButtonElement>("chat-history").focus({ preventScroll: true });
}
const SHEET_DISMISS_DISTANCE = 32;
const SHEET_DRAG_SLOP = 6;
function bindSheetDialog(dialog: HTMLDialogElement, onDismiss: () => void): void {
  let pressOutside: boolean | null = null;
  let drag: { id: number; startX: number; startY: number; moved: boolean; onHandle: boolean; captureTarget: Element } | null = null;
  const reducedMotion = (): boolean => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const resetSheetTransform = (): void => {
    dialog.style.removeProperty("transform");
    dialog.style.removeProperty("transition");
  };
  const releaseDrag = (): void => {
    if (drag && drag.captureTarget.hasPointerCapture?.(drag.id)) {
      try { drag.captureTarget.releasePointerCapture(drag.id); } catch { /* released */ }
    }
    drag = null;
    resetSheetTransform();
  };
  const outside = (event: MouseEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    if (!rect.width && !rect.height) return true;
    return event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom;
  };
  dialog.addEventListener("pointerdown", (event: PointerEvent) => {
    pressOutside = event.target === dialog && outside(event);
    if (!dialog.open || (event.pointerType === "mouse" && event.button !== 0) || event.isPrimary === false) return;
    const target = event.target as Element | null;
    if (!target || target.closest("button, input, textarea, select, a")) return;
    const onHandle = Boolean(target.closest(".sheet-handle"));
    const onHeader = onHandle || Boolean(target.closest(".row.between"));
    if (!onHeader) return;
    const captureTarget = target.closest(".sheet-handle, .row.between") ?? dialog;
    drag = { id: event.pointerId ?? 0, startX: event.clientX, startY: event.clientY, moved: false, onHandle, captureTarget };
    captureTarget.setPointerCapture?.(drag.id);
  });
  dialog.addEventListener("pointermove", (event: PointerEvent) => {
    if (!drag || (event.pointerId ?? 0) !== drag.id) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.hypot(dx, dy) >= SHEET_DRAG_SLOP) drag.moved = true;
    if (drag.moved && dy > 0 && dy > Math.abs(dx) && !reducedMotion()) {
      dialog.style.transition = "none";
      dialog.style.transform = `translateY(${dy}px)`;
    }
    if (dy >= SHEET_DISMISS_DISTANCE && dy > Math.abs(dx)) {
      event.preventDefault();
      releaseDrag();
      onDismiss();
    }
  });
  dialog.addEventListener("pointerup", (event: PointerEvent) => {
    if (!drag || (event.pointerId ?? 0) !== drag.id) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    const tapHandle = drag.onHandle && !drag.moved;
    releaseDrag();
    if ((dy >= SHEET_DISMISS_DISTANCE && dy > Math.abs(dx)) || tapHandle) onDismiss();
  });
  dialog.addEventListener("pointercancel", (event: PointerEvent) => {
    if (drag && (event.pointerId ?? 0) === drag.id) releaseDrag();
  });
  let touchStart: { x: number; y: number } | null = null;
  dialog.addEventListener("touchstart", (event: TouchEvent) => {
    const target = event.target as Element | null;
    if (!dialog.open || !target || target.closest("button, input, textarea, select, a")) { touchStart = null; return; }
    if (!target.closest(".sheet-handle, .row.between") || !event.touches[0]) { touchStart = null; return; }
    touchStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
  }, { passive: true });
  dialog.addEventListener("touchmove", (event: TouchEvent) => {
    if (!touchStart || !event.touches[0]) return;
    const dx = event.touches[0].clientX - touchStart.x;
    const dy = event.touches[0].clientY - touchStart.y;
    if (dy > 0 && dy > Math.abs(dx) && !reducedMotion()) {
      dialog.style.transition = "none";
      dialog.style.transform = `translateY(${dy}px)`;
    }
    if (dy >= SHEET_DISMISS_DISTANCE && dy > Math.abs(dx)) {
      touchStart = null;
      resetSheetTransform();
      onDismiss();
    }
  }, { passive: true });
  dialog.addEventListener("touchend", () => { touchStart = null; resetSheetTransform(); }, { passive: true });
  dialog.addEventListener("touchcancel", () => { touchStart = null; resetSheetTransform(); }, { passive: true });
  dialog.addEventListener("close", resetSheetTransform);
  dialog.addEventListener("click", (event: MouseEvent) => {
    const startedOutside = pressOutside;
    pressOutside = null;
    if (event.target !== dialog || startedOutside === false) return;
    if (outside(event)) onDismiss();
  });
}

decorateIcons();
$("chat-form").addEventListener("submit", event => { event.preventDefault(); start(input.value); });
input.addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); start(input.value); } });
input.addEventListener("input", () => {
  const pinned = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
  syncComposerHeight();
  if (pinned && current?.messages.length) scrollEnd();
  if (!ready) return;
  current.draft = input.value;
  controls();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => void save(), 250);
});
$("chat-stop").onclick = () => cancel?.();
$("chat-new").onclick = () => { if (ready) newThread(); };
$("chat-history").onclick = () => { if (ready) showHistory(); };
$("history-close").onclick = closeHistory;
$("chat-select").onclick = async () => {
  if (!ready || cancel || !snippets.length) return;
  try {
    const fresh = await chrome.runtime.sendMessage({ type: "snippets:list" }) as { snippets: Snippet[] };
    snippets = fresh.snippets.filter(s => s.kind !== "sentence");
    if (!snippets.length) { paint(); return; }
    selected = current.snippetIds.filter(id => snippets.some(s => s.id === id));
    $<HTMLInputElement>("picker-search").value = ""; paintPicker(); picker.showModal();
  } catch (error) { say(`Could not load vocabulary: ${reasonOf(error)}`); }
};
$("picker-search").addEventListener("input", paintPicker);
$("picker-close").onclick = () => {
  if (!selected.length && snippets.length) { $("picker-count").textContent = "Select at least one word."; return; }
  applyPickerSelection();
  $<HTMLButtonElement>("chat-select").focus({ preventScroll: true });
};
bindSheetDialog(picker, dismissPicker);
bindSheetDialog(history, closeHistory);
document.addEventListener("click", event => {
  const name = (event.target as Element)?.closest<HTMLElement>("[data-track]")?.dataset.track;
  if (isUiEvent(name)) tracker.track(name);
}, true);
const leave = async (): Promise<void> => { cancel?.(); clearTimeout(draftTimer); clearTimeout(focusTimer); tracker.flush(); await save(); };
navigation.beforeLeave = leave;
window.addEventListener("pagehide", () => { void leave(); });
document.addEventListener("click", event => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = (event.target as Element | null)?.closest?.("a[href]");
  const href = link?.getAttribute("href");
  if (!href) return;
  event.preventDefault();
  void go(href);
});
hostHooks.visibility = visible => { if (!visible) { tracker.flush(); void save(); } };
hostHooks.beforeBack = () => {
  if (picker.open) { picker.close(); return true; }
  if (history.open) { history.close(); return true; }
  void go("index.html#words"); return true;
};
// Keep the composer and word picker above the mobile IME across WebView and browser viewport modes.
let lastViewportHeight = 0;
const viewport = (): void => {
  const pinned = main.scrollHeight - main.scrollTop - main.clientHeight < 80;
  const { top, height, bottomInset, keyboardOpen } = visibleViewport();
  if ((window.scrollX || window.scrollY) && typeof window.scrollTo === "function") {
    try { window.scrollTo(0, 0); } catch { /* non-scrolling host */ }
  }
  const root = document.documentElement.style;
  root.setProperty("--vv-top", `${top}px`);
  root.setProperty("--vv-height", `${height}px`);
  root.setProperty("--vv-bottom", `${bottomInset}px`);
  document.body.style.top = `${top}px`;
  document.body.style.height = `${height}px`;
  document.body.style.bottom = "auto";
  document.body.classList.toggle("keyboard-open", keyboardOpen);
  if (lastViewportHeight && height < lastViewportHeight && pinned && current?.messages.length) scrollEnd();
  lastViewportHeight = height;
};
const syncFocusViewport = (): void => {
  viewport();
  clearTimeout(focusTimer);
  focusTimer = setTimeout(viewport, 120);
};
window.visualViewport?.addEventListener("resize", viewport);
window.visualViewport?.addEventListener("scroll", viewport);
window.addEventListener("resize", viewport);
onHostInsets(viewport);
input.addEventListener("focus", syncFocusViewport);
$("picker-search").addEventListener("focus", syncFocusViewport);
viewport();

async function init(): Promise<void> {
  const [words, saved] = await Promise.all([
    chrome.runtime.sendMessage({ type: "snippets:list" }) as Promise<{ snippets: Snippet[] }>,
    chrome.storage.local.get(CHAT_STORAGE_KEY),
  ]);
  snippets = words.snippets.filter(s => s.kind !== "sentence");
  threads = readChatThreads(saved[CHAT_STORAGE_KEY]); ready = true; input.disabled = false;
  for (const thread of threads) for (const message of thread.messages) {
    if (message.incomplete && !message.text) message.text = "The previous reply was interrupted. You can send your message again.";
  }
  const id = new URLSearchParams(location.search).get("word");
  if (id && snippets.some(s => s.id === id)) newThread([id]);
  else if (threads[0]) { current = threads[0]; paint(); scrollEnd(); }
  else newThread();
}
void init().catch(error => {
  say(`Could not load vocabulary or conversations: ${reasonOf(error)}`);
  const retry = el("button", { type: "button", class: "mini" }, ["Retry"]);
  retry.onclick = () => location.reload(); status.append(retry);
});
