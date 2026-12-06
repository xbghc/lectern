import type { LlmConfig, LlmProtocol, LlmThinkingEffort, LlmThinkingMode, PublicLlmProviderConfig } from "../types.ts";
import { normalizeThinkingEffort, normalizeThinkingMode } from "../lib/llmThinking.ts";
import { CUSTOM_PROVIDER, findProvider, searchProviders } from "../lib/providers.ts";
import type { ProviderPreset } from "../lib/providers.ts";
import { PROVIDERS } from "../lib/providers.generated.ts";
import { icon } from "../ui/icons.ts";

/**
 * 设置页里「选一家模型服务」的下拉选择器：点开下拉面板，列表顶部直接带搜索框，
 * 边输入边筛清单、上下键与回车直选，协议、Base URL、模型候选跟着填上。
 * 底层同步维护隐藏的 `<select id="provider">`，保证统一表单事件与测试脚本行为一致。
 */
export interface PickerElements {
  search: HTMLInputElement;
  list: HTMLSelectElement;
  protocol: HTMLSelectElement;
  baseUrl: HTMLInputElement;
  model: HTMLInputElement;
  models: HTMLDataListElement;
  doc: HTMLAnchorElement;
  apiKey?: HTMLInputElement;
  thinking?: HTMLSelectElement;
  thinkingEffort?: HTMLSelectElement;
  onSelect?: () => void;
}

export interface ProviderPicker {
  /** 把存着的配置摆上去。地址和模型以存着的为准，不拿清单里的覆盖。 */
  show(cfg: Pick<LlmConfig, "provider" | "protocol" | "baseUrl" | "model"> & {
    thinking?: LlmThinkingMode;
    thinkingEffort?: LlmThinkingEffort;
    apiKeySet?: boolean;
    providers?: Record<string, PublicLlmProviderConfig>;
  }): void;
  /** 现在选的是哪家：清单里的 id、`custom`，或者空串（还没选）。 */
  provider(): string;
}

const CUSTOM_LABEL = "Custom endpoint…";
const PLACEHOLDER_LABEL = "Choose a provider";

interface OptionEntry {
  id: string;
  name: string;
  el: HTMLDivElement;
}

function selectOptionEl(value: string, label: string): HTMLOptionElement {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = label;
  return o;
}

function labelForProvider(id: string): string {
  if (!id) return PLACEHOLDER_LABEL;
  if (id === CUSTOM_PROVIDER) return CUSTOM_LABEL;
  return findProvider(id)?.name ?? id;
}

export function setupProviderPicker(els: PickerElements): ProviderPicker {
  let current = "";
  let saved: Record<string, PublicLlmProviderConfig> = {};
  const drafts = new Map<string, {
    protocol: LlmProtocol;
    baseUrl: string;
    model: string;
    apiKey: string;
    thinking: LlmThinkingMode;
    thinkingEffort: LlmThinkingEffort;
  }>();

  const root = els.list.closest<HTMLElement>(".provider-picker") ?? els.list.parentElement;
  const trigger = root?.querySelector<HTMLButtonElement>(".provider-trigger") ?? null;
  const triggerValue = root?.querySelector<HTMLElement>(".provider-trigger-value") ?? null;
  const menu = root?.querySelector<HTMLElement>(".provider-menu") ?? null;
  const searchBar = root?.querySelector<HTMLElement>(".provider-search-bar") ?? null;
  const listbox = root?.querySelector<HTMLElement>(".provider-listbox") ?? null;

  if (trigger && !trigger.querySelector(".ui-icon")) trigger.append(icon("chevron"));
  if (searchBar && !searchBar.querySelector(".ui-icon")) searchBar.prepend(icon("search"));

  els.search.placeholder = `Search ${PROVIDERS.length} providers, such as OpenAI or DeepSeek`;

  // 底层 <select> 始终保留全量选项，使任何时刻按 value 赋值并派发 change 都能命中。
  const populateBackingSelect = (): void => {
    els.list.replaceChildren(
      selectOptionEl("", PLACEHOLDER_LABEL),
      ...PROVIDERS.map((p) => selectOptionEl(p.id, p.name)),
      selectOptionEl(CUSTOM_PROVIDER, CUSTOM_LABEL),
    );
  };
  populateBackingSelect();

  const syncTriggerLabel = (): void => {
    if (!triggerValue) return;
    triggerValue.textContent = labelForProvider(current);
    triggerValue.classList.toggle("is-placeholder", !current);
  };

  let renderedOptions: OptionEntry[] = [];
  let activeIndex = -1;

  const setActiveIndex = (next: number, scroll = true): void => {
    if (renderedOptions.length === 0) {
      activeIndex = -1;
      els.search.removeAttribute("aria-activedescendant");
      return;
    }
    const clamped = ((next % renderedOptions.length) + renderedOptions.length) % renderedOptions.length;
    activeIndex = clamped;
    for (let i = 0; i < renderedOptions.length; i++) {
      renderedOptions[i]!.el.classList.toggle("is-active", i === clamped);
    }
    const active = renderedOptions[clamped]!;
    els.search.setAttribute("aria-activedescendant", active.el.id);
    if (scroll) active.el.scrollIntoView?.({ block: "nearest" });
  };

  const makeOptionRow = (id: string, name: string): HTMLDivElement => {
    const row = document.createElement("div");
    row.className = "provider-option";
    const prefix = els.list.id || "provider";
    row.id = `${prefix}-opt-${id}`;
    row.dataset.value = id;
    row.setAttribute("role", "option");
    const selected = id === current;
    row.setAttribute("aria-selected", String(selected));
    const text = document.createElement("span");
    text.className = "provider-option-name";
    text.textContent = name;
    row.append(text);
    if (selected) row.append(icon("check"));
    const index = renderedOptions.length;
    renderedOptions.push({ id, name, el: row });
    row.addEventListener("mousedown", (e) => {
      // 保持焦点留在搜索框，避免点击瞬间先触发失焦而收起面板。
      e.preventDefault();
    });
    row.addEventListener("mousemove", () => {
      if (activeIndex !== index) setActiveIndex(index, false);
    });
    row.addEventListener("click", () => {
      chooseProvider(id);
    });
    return row;
  };

  const appendGroup = (label: string | null, items: readonly { id: string; name: string }[]): void => {
    if (!listbox || items.length === 0) return;
    const section = document.createElement("div");
    section.className = "provider-group";
    if (label) {
      const heading = document.createElement("div");
      heading.className = "provider-group-label";
      heading.textContent = label;
      section.append(heading);
    }
    for (const item of items) section.append(makeOptionRow(item.id, item.name));
    listbox.append(section);
  };

  /** 按搜索框里的输入重画下拉列表；未确认选择前不改动当前已选提供商。 */
  const render = (preferFirstMatch = false): void => {
    if (!listbox) return;
    const query = els.search.value.trim();
    const { pinned, others } = searchProviders(query);
    listbox.replaceChildren();
    renderedOptions = [];

    if (query) {
      const hits = [...pinned, ...others];
      if (hits.length > 0) {
        appendGroup(`Matches (${hits.length})`, hits);
      } else {
        const empty = document.createElement("div");
        empty.className = "provider-empty";
        empty.textContent = "No matching providers";
        listbox.append(empty);
      }
      appendGroup(null, [{ id: CUSTOM_PROVIDER, name: CUSTOM_LABEL }]);
    } else {
      const configured = [...pinned, ...others].filter((p) => saved[p.id]?.apiKeySet || saved[p.id]?.model);
      const configuredIds = new Set(configured.map((p) => p.id));
      if (configured.length > 0) appendGroup("Configured", configured);
      const restPinned = pinned.filter((p) => !configuredIds.has(p.id));
      if (restPinned.length > 0) appendGroup("Popular", restPinned);
      appendGroup("All providers", others.filter((p) => !configuredIds.has(p.id)));
      appendGroup(null, [{ id: CUSTOM_PROVIDER, name: CUSTOM_LABEL }]);
    }

    const selectedIdx = current ? renderedOptions.findIndex((o) => o.id === current) : -1;
    const initialIdx = preferFirstMatch || selectedIdx < 0 ? 0 : selectedIdx;
    setActiveIndex(initialIdx);
  };

  const isOpen = (): boolean => Boolean(menu && !menu.hidden);

  const isDisabled = (): boolean =>
    Boolean(trigger?.disabled || els.list.disabled || trigger?.closest("fieldset")?.disabled);

  const openMenu = (): void => {
    if (!menu || !trigger || isDisabled()) return;
    els.search.value = "";
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    els.search.setAttribute("aria-expanded", "true");
    render(false);
    els.search.focus({ preventScroll: true });
  };

  const closeMenu = (restoreFocus: boolean): void => {
    if (!menu || !trigger || menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    els.search.setAttribute("aria-expanded", "false");
    els.search.removeAttribute("aria-activedescendant");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  };

  const chooseProvider = (id: string): void => {
    closeMenu(true);
    if (!id || id === current) return;
    els.list.value = id;
    els.list.dispatchEvent(new Event("change", { bubbles: true }));
  };

  /** 选中的这一家带来的东西：协议定死（自定义才能改）、模型候选、文档链接。 */
  const describe = (id: string): ProviderPreset | undefined => {
    const preset = findProvider(id);
    els.protocol.disabled = preset !== undefined;
    els.models.replaceChildren(...(preset?.models ?? []).map((m) => selectOptionEl(m, "")));
    els.model.placeholder = preset?.models[0] ? `For example, ${preset.models[0]}` : "Model name";
    els.doc.hidden = !preset?.doc;
    if (preset?.doc) els.doc.href = preset.doc;
    return preset;
  };

  trigger?.addEventListener("click", () => {
    if (isOpen()) closeMenu(true);
    else openMenu();
  });

  trigger?.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openMenu();
    }
  });

  els.search.addEventListener("input", () => {
    if (menu && menu.hidden) {
      menu.hidden = false;
      trigger?.setAttribute("aria-expanded", "true");
      els.search.setAttribute("aria-expanded", "true");
    }
    render(els.search.value.trim().length > 0);
  });

  els.search.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex(activeIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex(activeIndex - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = renderedOptions[activeIndex];
      if (picked) chooseProvider(picked.id);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    }
  });

  root?.addEventListener("focusout", (e) => {
    if (!isOpen()) return;
    const next = (e as FocusEvent).relatedTarget as Node | null;
    if (next && !root.contains(next)) closeMenu(false);
  });

  document.addEventListener("click", (e) => {
    if (!isOpen()) return;
    const target = e.target as Node | null;
    if (target && root?.contains(target)) return;
    closeMenu(false);
  });

  els.list.addEventListener("change", () => {
    if (!els.list.value || els.list.value === current) return;
    const prev = current;
    if (prev) {
      drafts.set(prev, {
        protocol: els.protocol.value === "anthropic" ? "anthropic" : "openai",
        baseUrl: els.baseUrl.value,
        model: els.model.value,
        apiKey: els.apiKey?.value ?? "",
        thinking: normalizeThinkingMode(els.thinking?.value),
        thinkingEffort: normalizeThinkingEffort(els.thinkingEffort?.value),
      });
    }
    current = els.list.value;
    syncTriggerLabel();
    render(false);
    const preset = describe(current);
    const draft = drafts.get(current);
    const remembered = saved[current];
    if (draft) {
      els.protocol.value = draft.protocol;
      els.baseUrl.value = draft.baseUrl;
      els.model.value = draft.model;
      if (els.apiKey) els.apiKey.value = draft.apiKey;
      if (els.thinking) els.thinking.value = draft.thinking;
      if (els.thinkingEffort) els.thinkingEffort.value = draft.thinkingEffort;
    } else if (remembered) {
      els.protocol.value = remembered.protocol;
      els.baseUrl.value = remembered.baseUrl;
      els.model.value = remembered.model;
      if (els.apiKey) els.apiKey.value = "";
      if (els.thinking) els.thinking.value = normalizeThinkingMode(remembered.thinking);
      if (els.thinkingEffort) els.thinkingEffort.value = normalizeThinkingEffort(remembered.thinkingEffort);
    } else if (preset) {
      els.protocol.value = preset.protocol;
      els.baseUrl.value = preset.baseUrl;
      // 上一家的模型名在这一家多半不存在；清掉，免得保存时带过去
      if (prev !== "" || !preset.models.includes(els.model.value.trim())) els.model.value = "";
      if (prev !== "" && els.apiKey) els.apiKey.value = "";
      if (prev !== "" && els.thinking) els.thinking.value = "default";
      if (prev !== "" && els.thinkingEffort) els.thinkingEffort.value = "default";
    } else {
      // 自定义：地址、协议、模型都留给人填，从另一家切过来时不带走刚填的密钥
      if (prev !== "" && els.apiKey) els.apiKey.value = "";
      if (prev !== "" && els.thinking) els.thinking.value = "default";
      if (prev !== "" && els.thinkingEffort) els.thinkingEffort.value = "default";
    }
    if (els.apiKey) {
      els.apiKey.placeholder = remembered?.apiKeySet ? "Configured; leave blank to keep it" : "Not configured";
    }
    els.onSelect?.();
    els.baseUrl.dispatchEvent(new Event("input", { bubbles: true }));
  });

  return {
    show(cfg) {
      closeMenu(false);
      current = cfg.provider;
      saved = { ...(cfg.providers ?? {}) };
      if (cfg.provider && cfg.baseUrl) {
        saved[cfg.provider] = {
          protocol: cfg.protocol,
          baseUrl: cfg.baseUrl,
          model: cfg.model,
          thinking: normalizeThinkingMode(cfg.thinking ?? saved[cfg.provider]?.thinking),
          thinkingEffort: normalizeThinkingEffort(cfg.thinkingEffort ?? saved[cfg.provider]?.thinkingEffort),
          apiKeySet: Boolean(cfg.apiKeySet ?? saved[cfg.provider]?.apiKeySet),
        };
      }
      drafts.clear();
      els.search.value = "";
      els.list.value = current;
      if (els.list.value !== current) els.list.value = "";
      syncTriggerLabel();
      render(false);
      describe(current);
      els.protocol.value = cfg.protocol satisfies LlmProtocol;
      els.baseUrl.value = cfg.baseUrl;
      els.model.value = cfg.model;
      if (els.thinking) els.thinking.value = normalizeThinkingMode(cfg.thinking);
      if (els.thinkingEffort) els.thinkingEffort.value = normalizeThinkingEffort(cfg.thinkingEffort);
      if (els.apiKey) {
        els.apiKey.value = "";
        els.apiKey.placeholder = (saved[current]?.apiKeySet ?? Boolean(cfg.apiKeySet))
          ? "Configured; leave blank to keep it"
          : "Not configured";
      }
      els.onSelect?.();
    },
    provider: () => current,
  };
}
