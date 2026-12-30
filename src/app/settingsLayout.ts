import { sectionName } from "../options/nav.ts";

const wiredDocuments = new WeakSet<Document>();

/**
 * Reveal a control buried inside collapsed `<details>` disclosures so native
 * `reportValidity()` bubbles and programmatic `aria-invalid` states can focus
 * and scroll the target into view above the docked bottom bars.
 */
function revealControl(control: Element): void {
  const doc = control.ownerDocument;
  const Details = doc.defaultView?.HTMLDetailsElement ?? HTMLDetailsElement;
  let opened = false;
  for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if ((ancestor instanceof Details || ancestor.tagName === "DETAILS") && !(ancestor as HTMLDetailsElement).open) {
      (ancestor as HTMLDetailsElement).open = true;
      opened = true;
    }
  }
  const htmlControl = control as HTMLElement;
  htmlControl.scrollIntoView?.({ block: "center" });
  if (opened) {
    const raf = doc.defaultView?.requestAnimationFrame ?? requestAnimationFrame;
    raf(() => {
      htmlControl.scrollIntoView?.({ block: "center" });
      if (doc.activeElement !== htmlControl) htmlControl.focus?.({ preventScroll: true });
    });
  }
}

/** Keep the shared settings controls and handlers, but give the app a compact section index. */
export function setupSettingsLayout(): void {
  document.body.classList.add("mobile-settings");
  // Detached controls keep the shared form's references, but are absent from the Android UI.
  for (const id of ["sec-finish", "sec-position", "sec-review", "sec-attention", "sec-paragraph", "sec-rule-chat"]) {
    document.getElementById(id)?.remove();
  }
  // Keep the original button and its form handler, outside the section disclosures.
  const reset = document.getElementById("reset");
  document.getElementById("sec-reset")?.remove();
  document.querySelector(".settings-back")?.remove();
  const title = document.querySelector("h1");
  if (title) title.textContent = "Settings";
  const intro = title?.nextElementSibling;
  if (intro?.tagName === "P") {
    const privacy = document.createElement("details");
    privacy.className = "settings-privacy";
    const summary = document.createElement("summary");
    summary.textContent = "Data storage and privacy";
    intro.before(privacy);
    privacy.append(summary, intro);
  }
  const descriptions: Record<string, string> = {
    "Device sync": "Server connection, sync status and offline records",
    "Text translation": "Translation, text selection and word explanations",
    "Session rules": "Focus sessions and reading statistics",
    "Reading blocklist": "Skip tracking on these pages; translation remains available",
    "Translation allowlist": "Enable translation automatically on these sites",
    "Data": "Import, export and clear records",
    "Diagnostics": "Request timings, errors and interaction counts",
    "Updates": "App version and updates",
  };
  const hashTargets = new Map<string, HTMLDetailsElement>();
  const groupOf = (label: string): "connection" | "reading" | "storage" => {
    if (label === "Device sync" || label === "Model connection") return "connection";
    if (label === "Data" || label === "Diagnostics" || label === "Updates") return "storage";
    return "reading";
  };
  const groupTitles: Record<"connection" | "reading" | "storage", string> = {
    connection: "Connection & AI",
    reading: "Reading & translation",
    storage: "Data & app",
  };
  const groupCards = new Map<"connection" | "reading" | "storage", HTMLElement>();
  const fieldsets = [...document.querySelectorAll<HTMLFieldSetElement>("body > fieldset")];
  const groupsRoot = document.createElement("div");
  groupsRoot.className = "settings-groups";
  if (fieldsets[0]?.parentNode) fieldsets[0].before(groupsRoot);
  else document.body.append(groupsRoot);

  const ensureGroupCard = (key: "connection" | "reading" | "storage"): HTMLElement => {
    let card = groupCards.get(key);
    if (card) return card;
    const group = document.createElement("section");
    group.className = "settings-group";
    const heading = document.createElement("h2");
    heading.className = "settings-group-title";
    heading.textContent = groupTitles[key];
    card = document.createElement("div");
    card.className = "settings-group-card";
    group.append(heading, card);
    groupsRoot.append(group);
    groupCards.set(key, card);
    return card;
  };

  for (const fieldset of fieldsets) {
    const legend = fieldset.querySelector("legend");
    const name = sectionName(fieldset) || "Settings";
    const section = document.createElement("details");
    section.className = "settings-section";
    const summary = document.createElement("summary");
    const heading = document.createElement("strong");
    const llm = !!fieldset.querySelector("#apiKey");
    const sectionTitle = llm ? "Model connection" : name;
    heading.textContent = sectionTitle;
    const description = document.createElement("span");
    description.textContent = llm ? "API key, model and connection test" : descriptions[name] ?? "Reading and tracking preferences";
    summary.append(heading, description);
    ensureGroupCard(groupOf(sectionTitle)).append(section);
    section.append(summary, fieldset);
    if (name === "Updates") hashTargets.set("#update", section);
    else if (name === "Device sync") hashTargets.set("#sync", section);
    else if (llm) hashTargets.set("#model", section);
    else if (name === "Text translation") hashTargets.set("#translate", section);
    fieldset.setAttribute("aria-label", heading.textContent);
    // 扩展里收在标题旁「i」后面的说明：按钮跟着 legend 一起没了。这里换成分区开头的一行「这是什么」，
    // 点开才铺出来——手机上三段说明先占掉半屏，要填的那两个框就被挤到下面去了
    for (const about of fieldset.querySelectorAll<HTMLElement>(".info-pop")) {
      const fold = document.createElement("details");
      fold.className = "settings-about";
      const what = document.createElement("summary");
      what.textContent = "About this section";
      about.before(fold);
      about.hidden = false;
      about.className = "muted small";
      fold.append(what, about);
    }
    legend?.remove();
  }
  const openHashTarget = (): void => {
    const section = hashTargets.get(location.hash);
    if (!section) return;
    section.open = true;
    requestAnimationFrame(() => section.scrollIntoView?.({ block: "start" }));
  };
  openHashTarget();

  if (reset) {
    reset.textContent = "Reset preferences";
    reset.classList.add("settings-reset");
    reset.title = "Restore reading defaults while keeping your connections and data. Save to apply, or discard to cancel.";
    document.body.append(reset);
  }
  const save = document.getElementById("save");
  const actions = save?.parentElement;
  if (actions) {
    actions.classList.add("settings-savebar");
    document.body.append(actions);
  }
  for (const id of ["status", "data-status", "log-status"]) {
    const node = document.getElementById(id);
    node?.setAttribute("role", "status");
    node?.setAttribute("aria-live", "polite");
  }

  if (!wiredDocuments.has(document)) {
    wiredDocuments.add(document);
    window.addEventListener("hashchange", openHashTarget);
    // HTML5 `invalid` does not bubble; capture phase opens collapsed `<details>`
    // synchronously before `reportValidity()` attempts to focus and place its bubble.
    document.addEventListener("invalid", (event) => {
      const target = event.target;
      if (target && typeof target === "object" && "isConnected" in target && (target as Element).isConnected) {
        revealControl(target as Element);
      }
    }, true);
    const WatchObserver = window.MutationObserver ?? MutationObserver;
    new WatchObserver((records) => {
      for (const record of records) {
        const target = record.target as Element;
        if (target.isConnected && target.getAttribute("aria-invalid") === "true" && target.closest("details:not([open])")) {
          revealControl(target);
          break;
        }
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["aria-invalid"] });
  }
}
