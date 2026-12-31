import "./sync.ts";
import { resolveReadingSettings } from "../features/reading/settings.ts";
import type {
  ExportBundle,
  ImportOutcome,
  LlmConfig,
  LlmConfigPatch,
  LlmLogBundle,
  LlmThinkingEffort,
  LlmThinkingMode,
  LlmUsage,
  PublicLlmProviderConfig,
  PublicLlmQaConfig,
  Settings,
} from "../types.ts";
import { DEFAULT_LLM, DEFAULT_QA_LLM, DEFAULT_SETTINGS, MAX_AUTO_WORDS } from "../types.ts";
import { saveTextFile } from "../lib/download.ts";
import { SOURCE_LABEL, appLogLine, formatTokPerSec, providerSpeedLine, summarizeProviderSpeed, timingLine } from "../lib/llmStats.ts";
import { summarizeUiUsage } from "../lib/uiUsage.ts";
import { followStoredList, normalizeUrlRule } from "../lib/ruleChat.ts";
import { ruleChatBox } from "../popup/ruleChat.ts";
import { setupProviderPicker } from "./providerPicker.ts";
import { normalizeThinkingEffort, normalizeThinkingMode, thinkingControlState } from "../lib/llmThinking.ts";
import { normalizeLlmBaseUrl, sameLlmOrigin } from "../lib/llmUrl.ts";
import { AdvancedPreferencesEditor } from "./advancedEditor.ts";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const fields = {
  idle: $<HTMLInputElement>("idle"),
  stall: $<HTMLInputElement>("stall"),
  maxQuiet: $<HTMLInputElement>("maxQuiet"),
  minSession: $<HTMLInputElement>("minSession"),
  dwell: $<HTMLInputElement>("dwell"),
  readFraction: $<HTMLInputElement>("readFraction"),
  episodeGap: $<HTMLInputElement>("episodeGap"),
  excluded: $<HTMLTextAreaElement>("excluded"),
  translationAllowed: $<HTMLTextAreaElement>("translationAllowed"),
  translateEnabled: $<HTMLInputElement>("translateEnabled"),
  restorePositionEnabled: $<HTMLInputElement>("restorePositionEnabled"),
  articleReviewEnabled: $<HTMLInputElement>("articleReviewEnabled"),
  focusBarEnabled: $<HTMLInputElement>("focusBarEnabled"),
  minSel: $<HTMLInputElement>("minSel"),
  maxAuto: $<HTMLInputElement>("maxAuto"),
  ctxChars: $<HTMLInputElement>("ctxChars"),
  explainVocab: $<HTMLInputElement>("explainVocab"),
  finishRatio: $<HTMLInputElement>("finishRatio"),
};
const llmFields = {
  apiKey: $<HTMLInputElement>("apiKey"),
  model: $<HTMLInputElement>("model"),
  thinking: $<HTMLSelectElement>("thinking"),
  thinkingEffort: $<HTMLSelectElement>("thinkingEffort"),
  baseUrl: $<HTMLInputElement>("baseUrl"),
  protocol: $<HTMLSelectElement>("protocol"),
  maxTokens: $<HTMLInputElement>("maxTokens"),
  timeout: $<HTMLInputElement>("timeout"),
};
const qaEnabledBox = $<HTMLInputElement>("qaEnabled");
const qaPanel = $("qa-panel");
const qaFields = {
  apiKey: $<HTMLInputElement>("qa-apiKey"),
  model: $<HTMLInputElement>("qa-model"),
  thinking: $<HTMLSelectElement>("qa-thinking"),
  thinkingEffort: $<HTMLSelectElement>("qa-thinkingEffort"),
  baseUrl: $<HTMLInputElement>("qa-baseUrl"),
  protocol: $<HTMLSelectElement>("qa-protocol"),
};
const status = $("status");
const dataStatus = $("data-status");
let advancedEditor: AdvancedPreferencesEditor | null = null;

/** Called only by the extension entry point; Android retains its existing controls. */
export function enableAdvancedPreferences(): HTMLFieldSetElement {
  advancedEditor ??= new AdvancedPreferencesEditor(() => {
    leaveConfirmed = false;
    renderStatus();
  });
  if (baseline) advancedEditor.setSettings(baseline);
  if (savedLlm) advancedEditor.setModel(savedLlm as LlmConfig);
  renderStatus();
  return advancedEditor.section;
}

function fill(s: Settings): void {
  s = { ...s, ...resolveReadingSettings(s) };
  fields.idle.value = String(Math.round(s.idleTimeoutMs / 1000));
  fields.stall.value = String(Math.round(s.stallTimeoutMs / 1000));
  fields.maxQuiet.value = String(Math.round(s.maxQuietMs / 1000));
  fields.minSession.value = String(Math.round(s.minSessionMs / 1000));
  fields.dwell.value = String(s.paragraphDwellMs);
  fields.readFraction.value = String(Math.round(s.readFraction * 100));
  fields.episodeGap.value = String(Math.round(s.episodeGapMs / 60_000));
  fields.excluded.value = s.articleExcludedUrls.join("\n");
  fields.translationAllowed.value = s.translationAllowedUrls.join("\n");
  fields.translateEnabled.checked = s.translateEnabled;
  fields.restorePositionEnabled.checked = s.restorePositionEnabled;
  fields.articleReviewEnabled.checked = s.articleReviewEnabled;
  fields.focusBarEnabled.checked = s.focusBarEnabled;
  fields.minSel.value = String(s.minSelectionChars);
  fields.maxAuto.value = String(s.maxAutoSelectionWords);
  fields.ctxChars.value = String(s.contextChars);
  fields.explainVocab.checked = s.explainVocab;
  fields.finishRatio.value = String(Math.round(s.finishRatio * 100));
  advancedEditor?.setSettings(s);
}

/** 读表单并夹到合法区间；非法输入退回默认值而不是写入 NaN。 */
function collect(): Settings {
  const num = (input: HTMLInputElement, fallback: number, min: number, max: number): number => {
    const v = Number(input.value);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
  };
  const collected: Settings = {
    idleTimeoutMs: num(fields.idle, 30, 5, 600) * 1000,
    stallTimeoutMs: num(fields.stall, 90, 10, 1800) * 1000,
    maxQuietMs: num(fields.maxQuiet, 300, 0, 1800) * 1000,
    minSessionMs: num(fields.minSession, 3, 0, 120) * 1000,
    paragraphDwellMs: num(fields.dwell, 1000, 100, 10_000),
    readFraction: num(fields.readFraction, 50, 10, 100) / 100,
    episodeGapMs: num(fields.episodeGap, 5, 0, 120) * 60_000,
    excludedDomains: [],
    translationAllowedUrls: fields.translationAllowed.value.split("\n").map(line => line.trim()).filter(Boolean),
    articleExcludedUrls: fields.excluded.value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    translateEnabled: fields.translateEnabled.checked,
    restorePositionEnabled: fields.restorePositionEnabled.checked,
    articleReviewEnabled: fields.articleReviewEnabled.checked,
    focusBarEnabled: fields.focusBarEnabled.checked,
    minSelectionChars: num(fields.minSel, 2, 1, 20),
    maxAutoSelectionWords: num(fields.maxAuto, DEFAULT_SETTINGS.maxAutoSelectionWords, 3, MAX_AUTO_WORDS),
    contextChars: num(fields.ctxChars, 600, 0, 2000),
    explainVocab: fields.explainVocab.checked,
    finishRatio: num(fields.finishRatio, 80, 10, 100) / 100,
  };
  const effective = { ...collected, ...advancedEditor?.settings() };
  return { ...effective, ...resolveReadingSettings(effective) };
}

/*
 * 「保存」统一保存阅读偏好和模型配置；设备同步仍由独立的连接操作管理。
 * baseline 是上次读到或存下的值，经 collect() 走一遍再记——和表单比的时候两边是同一种夹法，
 * 不会因为毫秒和秒来回取整就平白显示「有修改」。
 */
const saveBar = $("savebar");
const revertBtn = $<HTMLButtonElement>("revert");
let baseline: Settings | null = null;
let llmBaseline: Record<string, string> | null = null;
type LoadedLlm = Omit<LlmConfig, "qa"> & {
  apiKeySet?: boolean;
  providers?: Record<string, PublicLlmProviderConfig>;
  qa?: Partial<Omit<PublicLlmQaConfig, "apiKey">> & { apiKey?: string };
};
let savedLlm: LoadedLlm | null = null;
let saving = false;
let testing = false;
let flashing: { msg: string; error: boolean } | null = null;
let statusTimer: number | null = null;
let leaveConfirmed = false;

function preferencesReady(): boolean {
  return !!baseline && !!llmBaseline && (!advancedEditor || advancedEditor.ready);
}

function changedCount(): number {
  if (!baseline) return 0;
  const now = collect();
  const base = baseline;
  return (Object.keys(now) as (keyof Settings)[]).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(base[k])).length + llmChangedCount() + (advancedEditor?.error ? 1 : 0);
}

const QA_DRAFT_KEYS = ["qaProvider", "qaApiKey", "qaModel", "qaThinking", "qaThinkingEffort", "qaBaseUrl", "qaProtocol"] as const;

function llmDraft(buildingBaseline = false): Record<string, string> {
  const draft: Record<string, string> = {
    provider: picker.provider(),
    ...Object.fromEntries(Object.entries(llmFields).map(([key, input]) => [key, input.value.trim()])),
    qaEnabled: String(qaEnabledBox.checked),
    qaProvider: qaPicker.provider(),
    qaApiKey: qaFields.apiKey.value.trim(),
    qaModel: qaFields.model.value.trim(),
    qaThinking: qaFields.thinking.value.trim(),
    qaThinkingEffort: qaFields.thinkingEffort.value.trim(),
    qaBaseUrl: qaFields.baseUrl.value.trim(),
    qaProtocol: qaFields.protocol.value.trim(),
  };
  if (!buildingBaseline && !qaEnabledBox.checked && llmBaseline) {
    for (const key of QA_DRAFT_KEYS) draft[key] = llmBaseline[key] ?? "";
  }
  const advanced = advancedEditor?.model();
  if (advanced?.maxTokens !== undefined) draft.maxTokens = String(advanced.maxTokens);
  if (advanced?.timeoutMs !== undefined) draft.timeout = String(advanced.timeoutMs / 1000);
  return draft;
}
function llmChangedCount(): number {
  if (!llmBaseline) return 0;
  const draft = llmDraft();
  return Object.keys(draft).filter(key => draft[key] !== llmBaseline![key]).length;
}

/** App 的设置页要在离开前问一声（见 app/options.ts）：一旦确认离开，紧接着触发的 beforeunload 不再二次弹窗。 */
export const hasUnsavedChanges = (): boolean => changedCount() > 0;

export function confirmLeaveWithoutSaving(): boolean {
  if (changedCount() === 0 || leaveConfirmed) return true;
  leaveConfirmed = confirm("You have unsaved changes. Leave without saving?");
  return leaveConfirmed;
}

/** 状态栏一处两用：刚发生的事（存好了、填错了）优先，没有就报还有几项没保存。 */
function renderStatus(): void {
  const ready = preferencesReady();
  const changed = changedCount();
  saveBar.hidden = changed === 0 && !saving && !flashing;
  saveBar.classList.toggle("is-dirty", changed > 0);
  revertBtn.hidden = changed === 0;
  status.classList.toggle("error", !!advancedEditor?.error || (flashing?.error ?? false));
  status.textContent = advancedEditor?.error ? "Fix the Advanced JSON errors before saving." : flashing ? flashing.msg : changed > 0 ? `${changed} unsaved changes` : "";
  $<HTMLButtonElement>("save").disabled = saving || testing || !ready || changed === 0 || !!advancedEditor?.error;
  revertBtn.disabled = saving || testing;
  $<HTMLButtonElement>("reset").disabled = saving || testing || !ready;
  const test = $<HTMLButtonElement>("test-llm");
  test.disabled = saving || testing || !ready || !!advancedEditor?.error;
  test.textContent = testing ? "Testing connection…" : saving ? "Saving…" : changed > 0 ? "Save changes and test" : "Test connection";
  test.title = changed > 0 ? "Save all changes, then test the model connection" : "Test the saved model connection";
  $("consent-agree").textContent = changed > 0 ? "Save changes and agree" : "Agree and start";
  $<HTMLButtonElement>("consent-agree").disabled = saving || testing || !ready || !!advancedEditor?.error;
  $("model-save-state").textContent = llmChangedCount() > 0 ? "Model changes have not been saved." : savedLlm?.provider ? "Model settings saved on this device." : "";
}

function flash(msg: string, error = false): void {
  flashing = { msg, error };
  if (statusTimer !== null) window.clearTimeout(statusTimer);
  // 报错多留一会儿：它往往要人滚回去改
  statusTimer = window.setTimeout(() => {
    flashing = null;
    renderStatus();
  }, error ? 6000 : 2500);
  renderStatus();
}

/** stall 和 idle 是一对，错也是一对的错：两个框一起标红，气泡挂在要改大的那个上。 */
function markThresholds(error: string): void {
  fields.stall.setCustomValidity(error);
  for (const input of [fields.idle, fields.stall]) {
    if (error) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }
}

function markRuleField(box: HTMLTextAreaElement, error: string): void {
  box.setCustomValidity(error);
  if (error) box.setAttribute("aria-invalid", "true");
  else box.removeAttribute("aria-invalid");
}

function clearRuleErrors(): void {
  markRuleField(fields.excluded, "");
  markRuleField(fields.translationAllowed, "");
}

function load(s: Settings): void {
  leaveConfirmed = false;
  fill(s);
  baseline = collect();
  renderStatus();
}

for (const input of Object.values(fields)) {
  input.addEventListener("input", () => {
    leaveConfirmed = false;
    markThresholds("");
    clearRuleErrors();
    renderStatus();
  });
}

// 标签页一关，没保存的修改就没了，而且没有任何动静——问一声；App 侧已经确认过离开时不再重复拦第二次
window.addEventListener("beforeunload", (e) => {
  if (leaveConfirmed || changedCount() === 0) return;
  e.preventDefault();
  // Chrome 119 之前只认 returnValue
  e.returnValue = true;
});
window.addEventListener("pageshow", () => {
  leaveConfirmed = false;
});

async function saveChanges(): Promise<boolean> {
  if (saving || testing || !preferencesReady()) return false;
  if (advancedEditor && !advancedEditor.validate(true)) {
    flash("Fix the Advanced JSON errors before saving.", true);
    return false;
  }
  const next = collect();
  if (next.stallTimeoutMs <= next.idleTimeoutMs) {
    const msg = "The stall timeout must be longer than the idle timeout.";
    // 保存条可能离这两个框一千多像素：把错报在框上，浏览器会自己滚过去
    markThresholds(msg);
    fields.stall.reportValidity();
    flash(msg, true);
    return false;
  }
  clearRuleErrors();
  for (const [key, box, label] of [
    ["articleExcludedUrls", fields.excluded, "Reading blocklist"],
    ["translationAllowedUrls", fields.translationAllowed, "Translation allowlist"],
  ] as const) {
    const normalized: string[] = [];
    for (const raw of next[key]) {
      const rule = normalizeUrlRule(raw);
      if (!rule) {
        const msg = `Invalid rule in ${label}: "${raw}". Enter a domain (such as example.com) or a full http(s) URL without ?query or #fragment.`;
        markRuleField(box, msg);
        box.reportValidity();
        flash(msg, true);
        return false;
      }
      if (!normalized.includes(rule)) normalized.push(rule);
    }
    next[key] = normalized;
  }
  let model: LlmConfigPatch | null = null;
  try { if (llmChangedCount() > 0) model = collectLlm(); }
  catch (err) {
    const message = err instanceof Error ? err.message : "Check the model settings.";
    llmStatus.textContent = message;
    flash(message, true);
    const section = llmFields.apiKey.closest("details");
    if (section) section.open = true;
    return false;
  }
  saving = true;
  const modelSection = llmFields.apiKey.closest("fieldset")!;
  const preferenceControls = Object.values(fields).map(input => ({ input, disabled: input.disabled }));
  for (const { input } of preferenceControls) input.disabled = true;
  modelSection.disabled = true;
  advancedEditor?.setBusy(true);
  renderStatus();
  try {
    if (model) await saveLlm(model);
    const result = await chrome.runtime.sendMessage({ type: "settings:set", settings: next });
    if (result?.ok === false) throw new Error(result.error ?? "Unknown error");
    load(next);
    flash("Saved. Changes apply to open pages immediately.");
    return true;
  } catch (err) {
    const message = `Could not save: ${err instanceof Error ? err.message : "Unknown error"}`;
    if (model) llmStatus.textContent = message;
    flash(message, true);
    return false;
  } finally {
    saving = false;
    modelSection.disabled = false;
    advancedEditor?.setBusy(false);
    for (const { input, disabled } of preferenceControls) input.disabled = disabled;
    renderStatus();
  }
}
$("save").addEventListener("click", () => void saveChanges());

/*
 * 「用一句话改名单」。确认之后写进去的是存储里的名单；这里的两个名单框和「上次保存的值」跟着改。
 * 框里有没保存的手改，就在手改上套同样的改动——不冲掉，也不替人按保存。
 */
const lines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter(Boolean);
$("rule-chat").append(ruleChatBox({
  placeholder: "For example: stop tracking Reddit and X; enable translation on GitHub",
  onApplied: async (applied) => {
    const stored = (await chrome.runtime.sendMessage({ type: "settings:get" })) as Settings;
    const boxes = [["articleExcludedUrls", fields.excluded], ["translationAllowedUrls", fields.translationAllowed]] as const;
    for (const [key, box] of boxes) {
      const mine = applied.filter((c) => c.list === key);
      if (mine.length === 0) continue;
      box.value = followStoredList(lines(box.value), baseline?.[key], stored[key], mine).join("\n");
      if (baseline) baseline = { ...baseline, [key]: stored[key] };
    }
    renderStatus();
  },
}));

revertBtn.addEventListener("click", () => {
  if (!baseline) return;
  markThresholds("");
  clearRuleErrors();
  if (savedLlm) fillLlm(savedLlm);
  load(baseline);
  flash("Restored the last saved settings");
});

$("reset").addEventListener("click", () => {
  leaveConfirmed = false;
  // 两份名单是用户自己攒的数据，不是「参数」：恢复默认只动开关和阈值，不把名单清空
  const kept = collect();
  fill({
    ...DEFAULT_SETTINGS,
    articleExcludedUrls: kept.articleExcludedUrls,
    translationAllowedUrls: kept.translationAllowedUrls,
  });
  markThresholds("");
  flash(changedCount() > 0 ? "Defaults restored; lists were kept. Save to apply." : "Already using the defaults");
});

$("export").addEventListener("click", async () => {
  const bundle = (await chrome.runtime.sendMessage({ type: "data:export" })) as ExportBundle;
  // 用 <a download> 而不是 downloads API，省掉一个权限声明；安卓里由宿主接管，见 lib/download.ts
  const note = saveTextFile(
    `lectern-${new Date().toISOString().slice(0, 10)}.json`,
    "application/json",
    JSON.stringify(bundle, null, 2),
    $<HTMLAnchorElement>("download"),
  );
  dataStatus.textContent = `Exported ${bundle.sessions.length} sessions / ${bundle.articles.length} articles${note ? ", " + note : ""}`;
});

$("import").addEventListener("click", () => $<HTMLInputElement>("import-file").click());
$<HTMLInputElement>("import-file").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  dataStatus.textContent = "Merging…";
  try {
    const raw: unknown = JSON.parse(await file.text());
    const res = (await chrome.runtime.sendMessage({ type: "data:import", bundle: raw })) as ImportOutcome;
    dataStatus.textContent = res.ok ? res.message : `Import failed: ${res.error}`;
  } catch (err) {
    dataStatus.textContent = `Could not load: ${err instanceof Error ? err.message : String(err)}`;
  }
  // 清掉选择，同一个文件才能再选一次
  input.value = "";
});

const clearButton = $<HTMLButtonElement>("clear");
clearButton.addEventListener("click", async () => {
  if (clearButton.disabled) return;
  if (!confirm("Clear reading records and offline articles on this device and disconnect sync? Server data and other devices will not be affected. Settings and model credentials will be kept. Export any data you want to keep first.")) return;
  clearButton.disabled = true;
  dataStatus.classList.remove("error");
  dataStatus.textContent = "Clearing…";
  try {
    const result = await chrome.runtime.sendMessage({ type: "data:clear" }) as { ok?: boolean; error?: string } | undefined;
    if (!result?.ok) throw new Error(result?.error || "The app did not confirm that records were cleared. Try again.");
    dataStatus.textContent = "Cleared";
  } catch (error) {
    dataStatus.classList.add("error");
    dataStatus.textContent = `Could not clear: ${error instanceof Error ? error.message : String(error)}`;
  } finally { clearButton.disabled = false; }
});

void chrome.runtime.sendMessage({ type: "settings:get" }).then((s: Settings) => load(s ?? DEFAULT_SETTINGS)).catch(() => {
  flash("Could not load preferences. Reload this page to try again.", true);
});

/* ==================== 模型服务 ==================== */

let desiredThinking: LlmThinkingMode = "default";
let desiredEffort: LlmThinkingEffort = "default";
let qaDesiredThinking: LlmThinkingMode = "default";
let qaDesiredEffort: LlmThinkingEffort = "default";

function applyThinkingState(
  modelValue: string,
  thinkingSelect: HTMLSelectElement,
  effortSelect: HTMLSelectElement,
  thinkingWrapId: string,
  effortWrapId: string,
  wantedThinking: LlmThinkingMode,
  wantedEffort: LlmThinkingEffort,
): void {
  const state = thinkingControlState(modelValue, wantedThinking);
  thinkingSelect.disabled = state.thinkingDisabled;
  thinkingSelect.value = state.thinkingDisabled ? "default" : wantedThinking;
  thinkingSelect.title = state.thinkingTitle;
  const thinkingWrap = document.getElementById(thinkingWrapId);
  if (thinkingWrap) {
    thinkingWrap.title = state.thinkingTitle;
    thinkingWrap.classList.toggle("is-disabled", state.thinkingDisabled);
  }

  effortSelect.disabled = state.effortDisabled;
  effortSelect.value = state.effortDisabled ? "default" : wantedEffort;
  effortSelect.title = state.effortTitle;
  const effortWrap = document.getElementById(effortWrapId);
  if (effortWrap) {
    effortWrap.title = state.effortTitle;
    effortWrap.classList.toggle("is-disabled", state.effortDisabled);
  }
}

function syncThinkingControls(): void {
  applyThinkingState(llmFields.model.value, llmFields.thinking, llmFields.thinkingEffort, "thinking-wrap", "thinking-effort-wrap", desiredThinking, desiredEffort);
}

function syncQaThinkingControls(): void {
  applyThinkingState(qaFields.model.value, qaFields.thinking, qaFields.thinkingEffort, "qa-thinking-wrap", "qa-thinking-effort-wrap", qaDesiredThinking, qaDesiredEffort);
}

const picker = setupProviderPicker({
  search: $<HTMLInputElement>("provider-search"),
  list: $<HTMLSelectElement>("provider"),
  protocol: llmFields.protocol,
  baseUrl: llmFields.baseUrl,
  model: llmFields.model,
  models: $<HTMLDataListElement>("model-list"),
  doc: $<HTMLAnchorElement>("provider-doc"),
  apiKey: llmFields.apiKey,
  thinking: llmFields.thinking,
  thinkingEffort: llmFields.thinkingEffort,
  onSelect: () => {
    desiredThinking = normalizeThinkingMode(llmFields.thinking.value);
    desiredEffort = normalizeThinkingEffort(llmFields.thinkingEffort.value);
    syncThinkingControls();
  },
});

const qaPicker = setupProviderPicker({
  search: $<HTMLInputElement>("qa-provider-search"),
  list: $<HTMLSelectElement>("qa-provider"),
  protocol: qaFields.protocol,
  baseUrl: qaFields.baseUrl,
  model: qaFields.model,
  models: $<HTMLDataListElement>("qa-model-list"),
  doc: $<HTMLAnchorElement>("qa-provider-doc"),
  apiKey: qaFields.apiKey,
  thinking: qaFields.thinking,
  thinkingEffort: qaFields.thinkingEffort,
  onSelect: () => {
    qaDesiredThinking = normalizeThinkingMode(qaFields.thinking.value);
    qaDesiredEffort = normalizeThinkingEffort(qaFields.thinkingEffort.value);
    syncQaThinkingControls();
  },
});

/** 保存时的地址与密钥状态；协议、主机或有效端口变化都不能沿用原 Key。 */
let saved = { baseUrl: "", apiKeySet: false };
let qaSaved = { baseUrl: "", apiKeySet: false };
let savedProviders: Record<string, PublicLlmProviderConfig> = {};
let qaSavedProviders: Record<string, PublicLlmProviderConfig> = {};

const llmStatus = $("llm-status");
function syncApiKeyPlaceholder(): void {
  const providerSaved = savedProviders[picker.provider()];
  const keepKey = Boolean(providerSaved?.apiKeySet && sameLlmOrigin(llmFields.baseUrl.value, providerSaved.baseUrl));
  llmFields.apiKey.placeholder = keepKey ? "Configured; leave blank to keep it" : "Not configured";
}
function syncQaApiKeyPlaceholder(): void {
  const id = qaPicker.provider();
  const ownSaved = qaSavedProviders[id];
  const ownKey = Boolean(ownSaved?.apiKeySet && sameLlmOrigin(qaFields.baseUrl.value, ownSaved.baseUrl));
  const sharedSaved = savedProviders[id];
  const sharedSavedKey = Boolean(sharedSaved?.apiKeySet && sameLlmOrigin(qaFields.baseUrl.value, sharedSaved.baseUrl));
  const sharedDraftKey = Boolean(id && id === picker.provider() && llmFields.apiKey.value.trim() !== "" && sameLlmOrigin(qaFields.baseUrl.value, llmFields.baseUrl.value));
  qaFields.apiKey.placeholder = ownKey
    ? "Configured; leave blank to keep it"
    : (sharedSavedKey || sharedDraftKey)
      ? "Configured on this provider; leave blank to reuse it"
      : "Not configured";
}
// 上一次保存留下的提示（「先选一家」之类）在人动手改了之后就过时了
$("provider").addEventListener("change", () => {
  leaveConfirmed = false;
  $<HTMLDetailsElement>("model-advanced").open = picker.provider() === "custom";
  syncApiKeyPlaceholder();
  syncQaApiKeyPlaceholder();
  llmStatus.textContent = ""; renderStatus();
});
for (const input of Object.values(llmFields)) {
  for (const event of ["input", "change"]) input.addEventListener(event, () => {
    leaveConfirmed = false;
    if (input === llmFields.baseUrl || input === llmFields.apiKey) {
      if (input === llmFields.baseUrl) syncApiKeyPlaceholder();
      syncQaApiKeyPlaceholder();
    }
    if (input === llmFields.thinking) desiredThinking = normalizeThinkingMode(llmFields.thinking.value);
    if (input === llmFields.thinkingEffort) desiredEffort = normalizeThinkingEffort(llmFields.thinkingEffort.value);
    if (input === llmFields.model || input === llmFields.thinking || input === llmFields.thinkingEffort) syncThinkingControls();
    llmStatus.textContent = ""; renderStatus();
  });
}

qaEnabledBox.addEventListener("change", () => {
  leaveConfirmed = false;
  qaPanel.hidden = !qaEnabledBox.checked;
  if (qaEnabledBox.checked && !qaPicker.provider() && picker.provider()) {
    const qaSelect = $<HTMLSelectElement>("qa-provider");
    qaSelect.value = picker.provider();
    qaSelect.dispatchEvent(new Event("change", { bubbles: true }));
    if (picker.provider() === "custom" && llmFields.baseUrl.value) {
      qaFields.protocol.value = llmFields.protocol.value;
      qaFields.baseUrl.value = llmFields.baseUrl.value;
    }
  }
  syncQaApiKeyPlaceholder();
  llmStatus.textContent = "";
  renderStatus();
});
$("qa-provider").addEventListener("change", () => {
  leaveConfirmed = false;
  $<HTMLDetailsElement>("qa-model-advanced").open = qaPicker.provider() === "custom";
  syncQaApiKeyPlaceholder();
  llmStatus.textContent = "";
  renderStatus();
});
for (const input of Object.values(qaFields)) {
  for (const event of ["input", "change"]) input.addEventListener(event, () => {
    leaveConfirmed = false;
    if (input === qaFields.baseUrl) syncQaApiKeyPlaceholder();
    if (input === qaFields.thinking) qaDesiredThinking = normalizeThinkingMode(qaFields.thinking.value);
    if (input === qaFields.thinkingEffort) qaDesiredEffort = normalizeThinkingEffort(qaFields.thinkingEffort.value);
    if (input === qaFields.model || input === qaFields.thinking || input === qaFields.thinkingEffort) syncQaThinkingControls();
    llmStatus.textContent = "";
    renderStatus();
  });
}

/*
 * 同意把内容发给模型服务。没同意之前后台一个请求都不发（lib/llm.ts 的 assertReady），
 * 所以这里只管把那一个时间戳写进去或清掉，不用通知别的地方。
 */
let consented = false;
function fillConsent(at: number | null): void {
  consented = at !== null;
  $("consent").hidden = consented;
  $("consent-state").hidden = !consented;
  if (at !== null) $("consent-date").textContent = new Date(at).toLocaleDateString("en-US");
}
async function setConsent(at: number | null): Promise<void> {
  const action = at === null ? "withdraw consent" : "save consent";
  try {
    const result = await chrome.runtime.sendMessage({ type: "llm:set", config: { consentAt: at } }) as { ok?: boolean; error?: string };
    if (!result?.ok) {
      llmStatus.textContent = `Could not ${action}: ${result?.error ?? "Unknown error"}`;
      return;
    }
  } catch (err) {
    llmStatus.textContent = `Could not ${action}: ${err instanceof Error ? err.message : "Unknown error"}`;
    return;
  }
  // 只在持久化成功后更新同意状态；不重载其它未保存的表单内容。
  fillConsent(at);
  if (savedLlm) savedLlm = { ...savedLlm, consentAt: at };
  llmStatus.textContent = "";
}
$("consent-agree").addEventListener("click", async () => {
  if (!preferencesReady() || saving || testing) return;
  // Consent applies to the provider shown in this form, not a previously saved connection.
  if (hasUnsavedChanges() && !await saveChanges()) return;
  await setConsent(Date.now());
});
$("consent-revoke").addEventListener("click", () => void setConsent(null));

function fillLlm(cfg: LoadedLlm): void {
  leaveConfirmed = false;
  fillConsent(cfg.consentAt ?? null);
  savedProviders = {};
  for (const [id, p] of Object.entries(cfg.providers ?? {})) {
    if (!id || !p || typeof p !== "object") continue;
    savedProviders[id] = {
      protocol: p.protocol === "anthropic" ? "anthropic" : "openai",
      baseUrl: p.baseUrl,
      model: p.model,
      thinking: normalizeThinkingMode(p.thinking),
      thinkingEffort: normalizeThinkingEffort(p.thinkingEffort),
      apiKeySet: Boolean((p as { apiKeySet?: boolean; apiKey?: string }).apiKeySet ?? (p as { apiKey?: string }).apiKey),
    };
  }
  if (cfg.provider && cfg.baseUrl) {
    savedProviders[cfg.provider] = {
      protocol: cfg.protocol,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      thinking: normalizeThinkingMode(cfg.thinking),
      thinkingEffort: normalizeThinkingEffort(cfg.thinkingEffort),
      apiKeySet: Boolean(cfg.apiKeySet ?? cfg.apiKey),
    };
  }
  // 密钥不回显：后台只回传"设没设过"。留空提交表示保持不变。
  llmFields.apiKey.value = "";
  llmFields.apiKey.placeholder = cfg.apiKeySet ? "Configured; leave blank to keep it" : "Not configured";
  picker.show({ ...cfg, providers: savedProviders });
  $<HTMLDetailsElement>("model-advanced").open = cfg.provider === "custom";
  saved = { baseUrl: cfg.baseUrl, apiKeySet: !!cfg.apiKeySet };

  const qaCfg = {
    ...DEFAULT_QA_LLM,
    ...(cfg.qa ?? {}),
    protocol: cfg.qa?.protocol === "anthropic" ? "anthropic" as const : "openai" as const,
    thinking: normalizeThinkingMode(cfg.qa?.thinking),
    thinkingEffort: normalizeThinkingEffort(cfg.qa?.thinkingEffort),
  };
  qaSavedProviders = {};
  for (const [id, p] of Object.entries(cfg.qa?.providers ?? {})) {
    if (!id || !p || typeof p !== "object") continue;
    qaSavedProviders[id] = {
      protocol: p.protocol === "anthropic" ? "anthropic" : "openai",
      baseUrl: p.baseUrl,
      model: p.model,
      thinking: normalizeThinkingMode(p.thinking),
      thinkingEffort: normalizeThinkingEffort(p.thinkingEffort),
      apiKeySet: Boolean((p as { apiKeySet?: boolean; apiKey?: string }).apiKeySet ?? (p as { apiKey?: string }).apiKey),
    };
  }
  if (qaCfg.provider && qaCfg.baseUrl) {
    const ownKeySet = Boolean(cfg.qa?.apiKeySet ?? cfg.qa?.apiKey);
    qaSavedProviders[qaCfg.provider] = {
      protocol: qaCfg.protocol,
      baseUrl: qaCfg.baseUrl,
      model: qaCfg.model,
      thinking: qaCfg.thinking,
      thinkingEffort: qaCfg.thinkingEffort,
      apiKeySet: ownKeySet,
    };
  }
  // 翻译那边配过密钥的服务商在问答列表里也归入 Configured，切过去自动带出协议和地址，但不硬塞翻译的模型名。
  const qaPickerProviders: Record<string, PublicLlmProviderConfig> = {};
  for (const [id, p] of Object.entries(savedProviders)) {
    qaPickerProviders[id] = {
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      model: "",
      thinking: "default",
      thinkingEffort: "default",
      apiKeySet: p.apiKeySet,
    };
  }
  for (const [id, p] of Object.entries(qaSavedProviders)) {
    const shared = savedProviders[id];
    qaPickerProviders[id] = {
      ...p,
      apiKeySet: p.apiKeySet || Boolean(shared?.apiKeySet && sameLlmOrigin(shared.baseUrl, p.baseUrl)),
    };
  }
  qaEnabledBox.checked = Boolean(qaCfg.enabled);
  qaPanel.hidden = !qaEnabledBox.checked;
  qaFields.apiKey.value = "";
  qaPicker.show({
    provider: qaCfg.provider,
    protocol: qaCfg.protocol,
    baseUrl: qaCfg.baseUrl,
    model: qaCfg.model,
    thinking: qaCfg.thinking,
    thinkingEffort: qaCfg.thinkingEffort,
    apiKeySet: Boolean(cfg.qa?.apiKeySet ?? cfg.qa?.apiKey),
    providers: qaPickerProviders,
  });
  $<HTMLDetailsElement>("qa-model-advanced").open = qaCfg.provider === "custom";
  qaSaved = { baseUrl: qaCfg.baseUrl, apiKeySet: Boolean(cfg.qa?.apiKeySet ?? cfg.qa?.apiKey) };
  syncQaApiKeyPlaceholder();

  llmFields.maxTokens.value = String(cfg.maxTokens);
  llmFields.timeout.value = String(Math.round(cfg.timeoutMs / 1000));
  advancedEditor?.setModel(cfg as LlmConfig);
  savedLlm = { ...cfg, providers: savedProviders };
  llmBaseline = llmDraft(true);
  renderStatus();
}

function clamp(input: HTMLInputElement, fallback: number, min: number, max: number): number {
  const v = Number(input.value);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function collectLlm(): LlmConfigPatch {
  const advanced = advancedEditor?.model();
  const draft = llmDraft();
  const primaryChanged = llmBaseline
    ? ["provider", "apiKey", "model", "baseUrl", "protocol", "thinking", "thinkingEffort"].some(key => draft[key] !== llmBaseline![key])
    : true;
  const qaChanged = llmBaseline
    ? ["qaEnabled", ...QA_DRAFT_KEYS].some(key => draft[key] !== llmBaseline![key])
    : qaEnabledBox.checked;
  if (advanced && llmBaseline && !primaryChanged && !qaChanged) {
    // Budgets can be edited before a provider is configured; they cannot redirect a request.
    return advanced;
  }
  if (!primaryChanged && !qaEnabledBox.checked && qaChanged) {
    return { ...advanced, qa: { enabled: false } };
  }

  let baseUrl: string;
  const model = llmFields.model.value.trim();
  const key = llmFields.apiKey.value.trim();
  // 这几样缺了哪样请求都发不出去，存下来只会换成一条更晚、更绕的报错
  if (!picker.provider()) throw new Error("Choose a provider above, or select Custom endpoint.");
  try {
    baseUrl = normalizeLlmBaseUrl(llmFields.baseUrl.value);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "Enter a valid base URL.");
  }
  if (!model) throw new Error("Choose a model or enter its name from your provider's documentation.");
  const providerSaved = savedProviders[picker.provider()];
  const canKeepSavedKey = Boolean(providerSaved?.apiKeySet && sameLlmOrigin(baseUrl, providerSaved.baseUrl));
  // 后台也会清掉旧密钥（见 setLlmConfig），这里先拦下说明白，免得人以为是保存坏了
  if (!key && !canKeepSavedKey && (providerSaved?.apiKeySet || saved.apiKeySet)) {
    throw new Error("The endpoint changed. Enter an API key for this provider; the previous key will not be sent to the new endpoint.");
  }
  const patch: LlmConfigPatch = {
    provider: picker.provider(),
    protocol: llmFields.protocol.value === "anthropic" ? "anthropic" : "openai",
    baseUrl,
    model,
    thinking: normalizeThinkingMode(llmFields.thinking.value),
    thinkingEffort: normalizeThinkingEffort(llmFields.thinkingEffort.value),
    maxTokens: advanced?.maxTokens ?? clamp(llmFields.maxTokens, DEFAULT_LLM.maxTokens, 256, 8192),
    timeoutMs: advanced?.timeoutMs ?? clamp(llmFields.timeout, DEFAULT_LLM.timeoutMs / 1000, 5, 120) * 1000,
  };
  if (key) patch.apiKey = key;

  if (qaEnabledBox.checked) {
    const qaProvider = qaPicker.provider();
    if (!qaProvider) throw new Error("Choose a Q&A provider, or turn off Use a separate model for Q&A.");
    let qaBaseUrl: string;
    try {
      qaBaseUrl = normalizeLlmBaseUrl(qaFields.baseUrl.value);
    } catch (err) {
      $<HTMLDetailsElement>("qa-model-advanced").open = true;
      throw new Error(`Q&A base URL: ${err instanceof Error ? err.message : "Enter a valid base URL."}`);
    }
    const qaModel = qaFields.model.value.trim();
    if (!qaModel) throw new Error("Choose a Q&A model or enter its name from your provider's documentation.");
    const qaKey = qaFields.apiKey.value.trim();
    const qaOwnSaved = qaSavedProviders[qaProvider];
    const sharedSaved = savedProviders[qaProvider];
    const canKeepQaKey = Boolean(
      (qaOwnSaved?.apiKeySet && sameLlmOrigin(qaBaseUrl, qaOwnSaved.baseUrl))
      || (sharedSaved?.apiKeySet && sameLlmOrigin(qaBaseUrl, sharedSaved.baseUrl))
      || (qaProvider === picker.provider() && key !== "" && sameLlmOrigin(qaBaseUrl, baseUrl)),
    );
    const anyKeyExisted = Boolean(
      qaOwnSaved?.apiKeySet || qaSaved.apiKeySet || providerSaved?.apiKeySet || saved.apiKeySet || key !== "",
    );
    if (!qaKey && !canKeepQaKey && anyKeyExisted) {
      throw new Error("Enter an API key for the Q&A provider; keys from another endpoint are not reused.");
    }
    patch.qa = {
      enabled: true,
      provider: qaProvider,
      protocol: qaFields.protocol.value === "anthropic" ? "anthropic" : "openai",
      baseUrl: qaBaseUrl,
      model: qaModel,
      thinking: normalizeThinkingMode(qaFields.thinking.value),
      thinkingEffort: normalizeThinkingEffort(qaFields.thinkingEffort.value),
      ...(qaKey ? { apiKey: qaKey } : {}),
    };
  } else if (qaChanged) {
    patch.qa = { enabled: false };
  }
  return patch;
}

async function saveLlm(patch: LlmConfigPatch): Promise<void> {
  const result = await chrome.runtime.sendMessage({ type: "llm:set", config: patch }) as { ok?: boolean; error?: string };
  if (!result?.ok) throw new Error(result?.error ?? "Unknown error");
  await loadLlm();
  llmStatus.textContent = consented ? "Model settings saved." : "Saved. Review the sharing notice in this section before testing the connection.";
}

$("test-llm").addEventListener("click", async () => {
  if (saving || testing || !preferencesReady()) return;
  if (hasUnsavedChanges() && !await saveChanges()) return;
  // 测试连接也是一次请求：没同意过就不发，说清楚卡在哪儿
  if (!consented) {
    llmStatus.textContent = "Your settings are saved. Review the sharing notice and select Agree and start before testing.";
    $("consent-agree").focus();
    return;
  }
  testing = true;
  const modelSection = llmFields.apiKey.closest("fieldset")!;
  modelSection.disabled = true;
  renderStatus();
  llmStatus.textContent = "Testing saved connection…";
  try {
    const res = (await chrome.runtime.sendMessage({ type: "llm:test" })) as {
    ok: boolean;
    error?: string;
    model?: string;
  };
    llmStatus.textContent = res.ok ? `Connected (${res.model})` : `Connection failed: ${res.error ?? "Unknown error"}`;
  } catch (err) {
    llmStatus.textContent = `Connection failed: ${err instanceof Error ? err.message : "Unknown error"}`;
  } finally { testing = false; modelSection.disabled = false; renderStatus(); }
});

async function loadLlm(): Promise<void> {
  const cfg = (await chrome.runtime.sendMessage({ type: "llm:get" })) as LoadedLlm | undefined;
  fillLlm(cfg ?? { ...DEFAULT_LLM, apiKeySet: false });
  const u = (await chrome.runtime.sendMessage({ type: "llm:usage" })) as LlmUsage;
  $("usage").textContent = u.requests
    ? `Total: ${u.requests} requests (failed: ${u.errors}), input: ${u.inputTokens} tokens, output: ${u.outputTokens} tokens.`
    : "No model requests yet.";
}

renderStatus();
void loadLlm().catch(() => {
  llmStatus.textContent = "Could not load model settings. Reload this page to try again.";
  flash(llmStatus.textContent, true);
});

/* ==================== 诊断日志 ==================== */

const logStatus = $("log-status");
const logSummary = $("log-summary");
const logTiming = $("log-timing");
const logApp = $("log-app");

/** 提示里报的条数。六份都要数：只报失败的话，用户不知道翻译轨迹（带选中的文本）和抓取记录也一起带出去了。 */
const counts = (b: LlmLogBundle): string =>
  `${b.failures.length} failures + ${b.timings.length} timings + ${b.translations.length} translation traces + ${b.fetches.length} fetches + ${b.errors.length} errors + ${Object.keys(b.usage.days).length} days of interaction counts`;
/** App 的设置页也要用它（分享日志），所以导出。 */
export async function fetchLog(): Promise<LlmLogBundle> {
  return (await chrome.runtime.sendMessage({ type: "llm:log" })) as LlmLogBundle;
}

async function loadLog(): Promise<void> {
  const bundle = await fetchLog();
  const last = bundle.failures.at(-1);
  logSummary.textContent = last
    ? `${bundle.failures.length} failures; latest: ${new Date(last.ts).toLocaleString("en-US")}, ${SOURCE_LABEL[last.source]}: ${last.message.slice(0, 120)}`
    : "No failures recorded.";
  logTiming.textContent = timingLine(bundle.timings);
  logApp.textContent = appLogLine(bundle.fetches, bundle.errors);
  renderProviderSpeed(bundle);
  renderUsage(bundle);
}

/**
 * 各提供商/模型的累计 token 速度。切换提供商或清空诊断日志后仍保留历史对比。
 */
function renderProviderSpeed(bundle: LlmLogBundle): void {
  const summaryEl = document.getElementById("speed-summary");
  const body = document.getElementById("speed-rows");
  if (!summaryEl || !body) return;
  const speed = summarizeProviderSpeed(bundle.llmUsage, bundle.timings);
  summaryEl.textContent = providerSpeedLine(speed);
  body.textContent = "";
  for (const row of speed.rows) {
    const tr = document.createElement("tr");
    if (row.tokensPerSecond === null) tr.className = "never";
    const reqText = row.errors > 0 ? `${row.requests} (${row.errors} failed)` : String(row.requests);
    for (const text of [row.label, formatTokPerSec(row.tokensPerSecond), row.outputTokens, reqText]) {
      const td = document.createElement("td");
      td.textContent = String(text);
      tr.append(td);
    }
    body.append(tr);
  }
}

/**
 * 按钮计数。表里的每个按钮都有一行，一次没点过的也列——要找的正是那些零。
 * 结论行先说统计了多久：装上才三天的话满屏的零什么都说明不了。
 */
function renderUsage(bundle: LlmLogBundle): void {
  const usage = summarizeUiUsage(bundle.usage, Date.now());
  const unused = usage.rows.filter((row) => row.total === 0).length;
  $("usage-summary").textContent = usage.since
    ? `Dashboard interactions: since ${usage.since}, ${usage.activeDays} active days; ${usage.rows.length} actions, ${unused} never used`
    : "No dashboard interactions recorded yet.";
  const body = $("usage-rows");
  body.textContent = "";
  for (const row of usage.rows) {
    const tr = document.createElement("tr");
    if (row.total === 0) tr.className = "never";
    for (const text of [row.label, row.last7, row.last30, row.total]) {
      const td = document.createElement("td");
      td.textContent = String(text);
      tr.append(td);
    }
    body.append(tr);
  }
}

$("log-copy").addEventListener("click", async () => {
  const bundle = await fetchLog();
  // 点击是用户手势，剪贴板写入不需要额外权限
  try {
    await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
    logStatus.textContent = `Copied ${counts(bundle)} to the clipboard`;
  } catch {
    logStatus.textContent = "Could not copy. Try downloading instead.";
  }
});

$("log-download").addEventListener("click", async () => {
  const bundle = await fetchLog();
  // 与数据导出同一套：<a download> 而不是 downloads API，省掉一个权限声明
  const note = saveTextFile(
    `lectern-llm-log-${new Date().toISOString().slice(0, 10)}.json`,
    "application/json",
    JSON.stringify(bundle, null, 2),
    $<HTMLAnchorElement>("log-file"),
  );
  logStatus.textContent = `Downloaded ${counts(bundle)}${note ? ", " + note : ""}`;
});

$("log-clear").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "llm:log-clear" });
  logStatus.textContent = "Cleared";
  await loadLog();
});

void loadLog();
