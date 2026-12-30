import type { Article, Snippet } from "../types.ts";
import type { ActivitySession } from "../lib/activity.ts";
import { readingReport, type ReportGroup, type ReportRange } from "../lib/readingReport.ts";
import { el } from "../popup/dom.ts";
import { icon } from "../ui/icons.ts";
import { minutes } from "../ui/activity.ts";

const RANGE_OPTIONS = [[1, "Today"], [7, "Last 7 days"], [30, "Last 30 days"]] as const;
const date = (ts: number): string => new Date(ts).toLocaleDateString("en-US", { month: "numeric", day: "numeric" });
const weekdayDate = (ts: number): string => new Date(ts).toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" });
let range: ReportRange = 7;
let selected = 6;
let request = 0;

export function resetMobileStatisticsState(): void {
  range = 7;
  selected = 6;
}

export async function renderMobileStatistics(root: HTMLElement): Promise<void> {
  const turn = ++request;
  const [activity, records, vocabulary] = await Promise.all([
    chrome.runtime.sendMessage({ type: "stats:activity", days: 30 }) as Promise<{ sessions: ActivitySession[] }>,
    chrome.runtime.sendMessage({ type: "articles:list" }) as Promise<{ articles: Article[] }>,
    chrome.runtime.sendMessage({ type: "snippets:list" }) as Promise<{ snippets: Snippet[] }>,
  ]);
  if (turn !== request) return;
  const now = Date.now();
  const report30 = readingReport(activity.sessions, records.articles, vocabulary.snippets, now, 30);

  const selectRange = (next: ReportRange, focus = false): void => {
    range = next;
    selected = next === 30 ? 5 : next - 1;
    paint();
    if (focus) root.querySelector<HTMLButtonElement>('.phone-stat-ranges [aria-pressed="true"]')?.focus({ preventScroll: true });
  };

  const paint = (): void => {
    const report = range === 30 ? report30 : readingReport(activity.sessions, records.articles, vocabulary.snippets, now, range);
    selected = Math.max(0, Math.min(selected, report.groups.length - 1));
    const group = report.groups[selected]!;
    const interval = (start: number, end: number): string => date(start) + (end - start > 26 * 3600_000 ? ` — ${date(end - 1)}` : "");
    const periodLabel = (g: ReportGroup, i: number): string =>
      range === 1 || (range === 7 && i === 6) ? `Today · ${date(g.startTs)}`
      : range === 7 && i === 5 ? `Yesterday · ${date(g.startTs)}`
      : range === 7 ? weekdayDate(g.startTs)
      : interval(g.startTs, g.endTs);

    const ranges = el("div", { class: "phone-stat-ranges", role: "group", "aria-label": "Statistics date range" });
    ranges.addEventListener("keydown", (event) => {
      const idx = RANGE_OPTIONS.findIndex(([v]) => v === range);
      if (idx < 0) return;
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % RANGE_OPTIONS.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + RANGE_OPTIONS.length) % RANGE_OPTIONS.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = RANGE_OPTIONS.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        selectRange(RANGE_OPTIONS[nextIdx]![0], true);
      }
    });
    for (const [value, label] of RANGE_OPTIONS) {
      const button = el("button", { type: "button", "aria-pressed": String(range === value), class: range === value ? "active" : "", "data-track": "stats.range" }, [label]);
      button.onclick = () => selectRange(value, true);
      ranges.append(button);
    }

    const totalMinutes = Math.floor(report.totalMs / 60_000);
    const totalDisplay = report.totalMs > 0 && totalMinutes === 0
      ? [minutes(report.totalMs) === "0" ? "<1" : minutes(report.totalMs), el("small", {}, [" min"])]
      : [...(totalMinutes >= 60 ? [String(Math.floor(totalMinutes / 60)), el("small", {}, [" h "])] : []), String(totalMinutes % 60), el("small", {}, [" min"])];

    const firstGroup = report.groups[0]!;
    const todaySessions = range === 1
      ? new Set(activity.sessions.filter(s => Number.isFinite(s.startTs) && Number.isFinite(s.endTs) && s.endTs > s.startTs && Math.min(s.endTs, firstGroup.endTs, now) > Math.max(s.startTs, firstGroup.startTs)).map(s => s.id)).size
      : 0;
    const primarySummary: [number, string, string] = range === 1
      ? [todaySessions, todaySessions === 1 ? "session" : "sessions", "Focus sessions"]
      : [report.readingDays, report.readingDays === 1 ? "day" : "days", "Reading days"];

    const hero = el("section", { class: "phone-stat-hero", "aria-label": "Focused reading summary" }, [
      el("div", { class: "row between" }, [
        el("span", {}, ["Focused reading"]),
        el("small", {}, [range === 1 ? `Today · ${date(firstGroup.startTs)}` : interval(firstGroup.startTs, report.groups.at(-1)!.endTs)]),
      ]),
      el("div", { class: "phone-stat-total" }, totalDisplay),
      el("div", { class: "phone-stat-summary" }, [
        primarySummary,
        [report.completed, report.completed === 1 ? "article" : "articles", "Articles finished"],
        [report.words, report.words === 1 ? "word" : "words", "Words saved"],
      ].map(([n, unit, label]) => el("span", {}, [el("strong", {}, [String(n), el("small", {}, [" " + String(unit)])]), String(label)]))),
    ]);

    const note = el("p", { class: "phone-data-note" }, ["Based on saved sessions in your local time zone. Duplicate words are counted once."]);

    if (report.totalMs === 0) {
      const emptyWrap = el("div", { class: "empty-state" }, [
        el("div", { class: "empty-icon" }, [icon("chart")]),
        el("div", { class: "empty" }, [
          range === 1 ? "No focused reading recorded today yet." : `No focused reading recorded in the last ${range} days.`,
        ]),
      ]);
      const actions = el("div", { class: "empty-actions-row" });
      if (range < 30 && report30.totalMs > 0) {
        const view30 = el("button", { type: "button", class: "primary empty-action", "data-track": "stats.range" }, ["View last 30 days"]);
        view30.onclick = () => selectRange(30, true);
        actions.append(view30);
      }
      const backBtn = document.getElementById("reading-back");
      if (backBtn) {
        const toReading = el("button", { type: "button", class: "secondary empty-action" }, ["Back to reading"]);
        toReading.onclick = () => backBtn.click();
        actions.append(toReading);
      }
      if (actions.childElementCount > 0) emptyWrap.append(actions);
      root.replaceChildren(ranges, hero, el("section", { class: "phone-stat-section" }, [emptyWrap]), note);
      return;
    }

    const heading = (title: string, subnote: string): HTMLElement => el("div", { class: "row between" }, [el("h2", {}, [title]), el("span", {}, [subnote])]);
    const selectBar = (nextIndex: number, focus = false): void => {
      selected = Math.max(0, Math.min(nextIndex, report.groups.length - 1));
      paint();
      if (focus) root.querySelector<HTMLButtonElement>('.phone-stat-bars [aria-pressed="true"]')?.focus({ preventScroll: true });
    };

    const bars = el("div", { class: "phone-stat-bars", role: "group", "aria-label": "Select a period to view reading time" });
    bars.addEventListener("keydown", (event) => {
      if (report.groups.length <= 1) return;
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = Math.min(report.groups.length - 1, selected + 1);
      else if (event.key === "ArrowLeft") nextIdx = Math.max(0, selected - 1);
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = report.groups.length - 1;
      if (nextIdx >= 0 && nextIdx !== selected) {
        event.preventDefault();
        selectBar(nextIdx, true);
      }
    });

    const max = Math.max(1, ...report.groups.map(g => g.totalMs));
    report.groups.forEach((g, i) => {
      const tick = range === 1 || (range === 7 && i === 6) ? "Today" : date(g.startTs);
      const button = el("button", {
        type: "button",
        class: i === selected ? "active" : "",
        "aria-pressed": String(i === selected),
        "aria-label": `${periodLabel(g, i)}, ${minutes(g.totalMs)} min`,
        "data-track": "stats.period",
      }, [
        el("span", { class: "stat-bar-value" }, [String(minutes(g.totalMs))]),
        el("span", { class: "stat-bar-track" }, [el("i", { style: `height:${g.totalMs ? Math.max(3, g.totalMs / max * 100) : 0}%` })]),
        el("small", {}, [tick]),
      ]);
      button.onclick = () => selectBar(i, true);
      bars.append(button);
    });

    const chartNote = range === 30
      ? `5-day totals · avg ${minutes(report.totalMs / 30)} min/day`
      : range === 7
        ? `minutes · avg ${minutes(report.totalMs / 7)} min/day`
        : "minutes";
    const chart = el("section", { class: "phone-stat-section" }, [
      heading("Reading time", chartNote),
      bars,
      el("div", { class: "phone-stat-selection", "aria-live": "polite" }, [
        el("span", {}, [periodLabel(group, selected)]),
        el("strong", {}, [`${minutes(group.totalMs)} min`]),
      ]),
    ]);

    const content = el("section", { class: "phone-stat-section" }, [heading("Reading activity", periodLabel(group, selected))]);
    if (group.totalMs === 0) {
      content.append(el("p", { class: "muted small" }, ["No focused reading in this period. Select a highlighted bar above to inspect what you read."]));
    } else {
      for (const [name, ms, titles, glyph] of [["Articles", group.articleMs, group.titles.articles, "book"], ["Books", group.bookMs, group.titles.books, "shelf"]] as const) {
        content.append(el("div", { class: "phone-stat-source" }, [
          icon(glyph),
          el("div", {}, [
            el("strong", {}, [name]),
            el("small", { title: titles.join(", ") }, [titles.join(", ") || `No ${name.toLowerCase()} read in this period`]),
          ]),
          el("b", {}, [String(minutes(ms)), el("small", {}, [" min"])]),
        ]));
      }
    }

    const articlePct = Math.round(report.articleMs / report.totalMs * 100);
    const bookPct = 100 - articlePct;
    const distribution = el("section", { class: "phone-stat-section" }, [
      heading("Reading breakdown", range === 1 ? "Today" : `Last ${range} days`),
      el("div", {
        class: "phone-stat-distribution",
        role: "img",
        "aria-label": `Articles ${minutes(report.articleMs)} min (${articlePct}%); books ${minutes(report.bookMs)} min (${bookPct}%)`,
      }, [el("i", { style: `width:${report.articleMs / report.totalMs * 100}%` })]),
      el("div", { class: "phone-stat-legend" }, [
        el("span", {}, [el("i"), `Articles ${minutes(report.articleMs)} min · ${articlePct}%`]),
        el("span", {}, [el("i"), `Books ${minutes(report.bookMs)} min · ${bookPct}%`]),
      ]),
    ]);

    root.replaceChildren(ranges, hero, chart, content, distribution, note);
  };
  paint();
}
