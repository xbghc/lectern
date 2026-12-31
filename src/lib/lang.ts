import type { SnippetKind } from "../types.ts";
import { countWords } from "./wordcount.ts";

/**
 * 选区的语言学判定。
 *
 * 这些规则**只跑在客户端**，不问 LLM。原因是入队规则（词/短语进复习队列、
 * 整句只记录）依赖它，而模型偶尔会把一整句标成 "word"——那会让复习队列
 * 慢慢被长句淹没，正是用户明确不想要的。
 */

/** 连续空白（含换行）压成单空格。选区跨越换行时很常见。 */
export function normalizeSelection(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 拉丁字母检测；不能再用它单独决定是否翻译，文言文也需要释义。 */
export function hasLatin(text: string): boolean {
  return /[A-Za-z]/.test(text);
}

/** 包含繁体及扩展区汉字，不靠简体字表猜测是否为文言文。 */
export function hasHan(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

const SINGLE_HAN = /^\p{Script=Han}$/u;
const hanWordSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh", { granularity: "word" })
  : null;

/** 现代词典在文言文中常见的虚词跨界伪粘连，拆回单字处理。 */
const FALSE_CLASSICAL_COMPOUNDS = new Set([
  "不亦", "而不", "有朋", "皆山", "忽逢", "必有", "若有", "孰能",
  "其為", "其为", "不興", "不兴", "不解", "不求",
]);

const PARTICLE_SUFFIX_ALLOWLIST = new Set([
  "了解", "明了", "觉得", "懂得", "值得", "获得", "取得", "使得", "不得", "舍得", "难得", "认得", "记得", "省得", "免得",
  "目的", "有的", "别的", "真的", "似的",
  "土地", "天地", "地方", "地域", "地位", "地带", "地址", "地道", "地球", "地理", "地步", "地狱",
  "到底", "彻底", "基底", "功底", "家底", "班底", "谜底", "心底", "眼底", "海底", "年底", "月底",
  "沉着", "执着", "衣着", "附着", "胶着", "着落",
  "经过", "通过", "超过", "度过", "难过", "不过", "错过", "罪过", "过错",
]);

const ER_COMPOUND_ALLOWLIST = new Set([
  "而且", "而后", "而後", "而今", "而已", "从而", "從而", "进而", "進而",
  "反而", "幸而", "继而", "繼而", "俄而", "忽而", "时而", "時而", "偶而",
]);

/**
 * 校验系统智能选词或内置分词给出的 2–4 字候选是否为有效中文／文言词：
 * 剔除「之／也／矣／乎／哉／焉／耳／兮／曰」等句法虚词粘连、「今天下」跨界错切以及动词后粘着的动态助词（如「举了」）。
 */
export function cleanClassicalCompound(word: string, contextLine = word, startInLine = 0): string | null {
  const chars = [...word];
  if (chars.length < 2 || chars.length > 4) return null;
  if (!chars.every((c) => SINGLE_HAN.test(c))) return null;

  const nextChar = [...contextLine.slice(startInLine + word.length)][0] ?? "";
  const prevChar = startInLine > 0 ? [...contextLine.slice(0, startInLine)].at(-1) ?? "" : "";
  if (word === "今天" && nextChar === "下") return null;
  if (word === "然而" && SINGLE_HAN.test(prevChar)) return null;
  if (/[之也矣乎哉焉耳兮曰]/u.test(word)) return null;
  if (FALSE_CLASSICAL_COMPOUNDS.has(word)) return null;

  if (chars.length === 2) {
    const [a, b] = chars as [string, string];
    if ((a === "而" || b === "而") && !ER_COMPOUND_ALLOWLIST.has(word)) return null;
    if ("了着过底的得地".includes(b) && !PARTICLE_SUFFIX_ALLOWLIST.has(word)) return null;
  }
  return word;
}

function isSingleSegmentedWord(word: string): boolean {
  if (!hanWordSegmenter) return false;
  const parts = [...hanWordSegmenter.segment(word)];
  return parts.length === 1 && Boolean(parts[0]?.isWordLike);
}

export type NativeWordSuggester = (line: string, start: number, end: number) => { start: number; end: number } | null;

/**
 * 分析单行文本中 `offsetInLine` 处被点击的汉字是否与相邻汉字连成词：
 * 1. 优先调用宿主系统内置的智能选词模型（Android `TextClassifier.suggestSelection`）；
 * 2. 若宿主未提供或只返回单字，则回退到 WebView 内置的 `Intl.Segmenter("zh", { granularity: "word" })`。
 */
export function segmentHanWordAt(
  line: string,
  offsetInLine: number,
  nativeSuggest?: NativeWordSuggester,
): { start: number; end: number } {
  const cp = line.codePointAt(offsetInLine);
  const charLen = cp !== undefined ? String.fromCodePoint(cp).length : 1;
  const single = { start: offsetInLine, end: Math.min(line.length, offsetInLine + charLen) };
  if (cp === undefined || !SINGLE_HAN.test(String.fromCodePoint(cp))) return single;

  // 「今天下…」特例优先：点「今」取单字「今」，点「天」或「下」都连取「天下」。
  if (line.slice(offsetInLine, offsetInLine + 3) === "今天下") return single;
  if (offsetInLine >= 1 && line.slice(offsetInLine - 1, offsetInLine + 2) === "今天下") {
    return { start: offsetInLine, end: offsetInLine + 2 };
  }
  if (offsetInLine >= 2 && line.slice(offsetInLine - 2, offsetInLine + 1) === "今天下") {
    return { start: offsetInLine - 1, end: offsetInLine + 1 };
  }

  if (nativeSuggest) {
    const winStart = Math.max(0, single.start - 100);
    const winEnd = Math.min(line.length, single.end + 100);
    const sub = line.slice(winStart, winEnd);
    const suggested = nativeSuggest(sub, single.start - winStart, single.end - winStart);
    if (suggested) {
      const absStart = winStart + suggested.start;
      const absEnd = winStart + suggested.end;
      if (absStart >= 0 && absEnd <= line.length && absStart <= single.start && absEnd >= single.end && absEnd > absStart) {
        const candidate = line.slice(absStart, absEnd);
        if (cleanClassicalCompound(candidate, line, absStart)) {
          return { start: absStart, end: absEnd };
        }
      }
    }
  }

  if (!hanWordSegmenter) return single;
  for (const part of hanWordSegmenter.segment(line)) {
    const segStart = part.index;
    const segEnd = segStart + part.segment.length;
    if (offsetInLine < segStart || offsetInLine >= segEnd) continue;
    if (!part.isWordLike) return single;

    const chars = [...part.segment];
    if (chars.length <= 3 && cleanClassicalCompound(part.segment, line, segStart)) {
      return { start: segStart, end: segEnd };
    }
    if (chars.length === 4 && chars.every((c) => SINGLE_HAN.test(c))) {
      const firstHalf = chars.slice(0, 2).join("");
      const secondHalf = chars.slice(2, 4).join("");
      const mid = segStart + firstHalf.length;
      if (offsetInLine < mid) {
        if (isSingleSegmentedWord(firstHalf) && cleanClassicalCompound(firstHalf, line, segStart)) {
          return { start: segStart, end: mid };
        }
      } else if (isSingleSegmentedWord(secondHalf) && cleanClassicalCompound(secondHalf, line, mid)) {
        return { start: mid, end: segEnd };
      }
    }
    return single;
  }
  return single;
}

export function hasTranslatableText(text: string): boolean {
  return hasLatin(text) || hasHan(text);
}

/** 英文沿用空白分词；有汉字时按汉字数加其它词数，避免整段古文只算一词。 */
export function wordCountOf(text: string): number {
  const t = normalizeSelection(text);
  if (hasHan(t)) return countWords(t);
  return t ? t.split(" ").length : 0;
}

/**
 * 词数 → 粒度。
 * 1 词是词；2-4 词按短语（"give up on"、"in the wild" 这类值得背）；
 * 再长就是句子，只记录不排期。
 */
export function classifyKind(text: string): SnippetKind {
  // 无空格的古文不能按英文分词。划选时单字可复习，其余保守地记为片段；
  // 阅读器轻点识词则由点词通路显式按词组处理，不改动原生选区判定。
  if (hasHan(text)) return SINGLE_HAN.test(normalizeSelection(text)) ? "word" : "sentence";
  const n = wordCountOf(text);
  if (n <= 1) return "word";
  if (n <= 4) return "phrase";
  return "sentence";
}

export interface SelectionVerdict {
  ok: boolean;
  /** ok 为 false 时说明原因，浮层不弹或显示提示用。 */
  reason?: string;
  text: string;
  kind: SnippetKind;
  /** 英文词数 + 汉字数。判定与浮层文案共用一次计算。 */
  words: number;
  /** 超过自动阈值：弹浮层但不自动请求，由用户点按钮确认。 */
  needsConfirm: boolean;
}

export interface SelectionLimits {
  minSelectionChars: number;
  maxAutoSelectionWords: number;
}

/**
 * 硬上限：再长就完全不处理，跟设置无关。整页 Ctrl+A 不该发出去。
 *
 * 这条**必须**留成字符数，不能跟着自动阈值改成词数：`wordCountOf` 按空白切，
 * 一整块 URL / base64 / 压缩过的代码是"1 个词"，纯词数的闸拦不住它。
 */
export const HARD_MAX_CHARS = 2_000;

export function judgeSelection(raw: string, limits: SelectionLimits): SelectionVerdict {
  const text = normalizeSelection(raw);
  const kind = classifyKind(text);
  const words = wordCountOf(text);
  const base = { text, kind, words, needsConfirm: false };
  // 默认的两个字符防误触阈值适用于英文；一个汉字就可能是完整的文言词。
  // 用户显式设得更高时仍尊重该阈值。
  const minimum = hasHan(text) && limits.minSelectionChars <= 2 ? 1 : Math.max(1, limits.minSelectionChars);
  if ([...text].length < minimum) return { ...base, ok: false, reason: "The selection is too short" };
  if (text.length > HARD_MAX_CHARS) return { ...base, ok: false, reason: "The selection is too long" };
  if (!hasTranslatableText(text)) return { ...base, ok: false, reason: "No English or Chinese text found" };
  return { ...base, ok: true, needsConfirm: words > limits.maxAutoSelectionWords };
}

/**
 * 复习卡片的标识。
 * 同一个词在不同文章里被划到，应当合成一张卡（否则 leak / leaks / leaked
 * 会变成三张卡轮流来烦你），所以优先用 LLM 给的词元，没有就退回原文。
 */
export function cardKeyOf(text: string, lemma: string | null): string {
  const clean = (s: string): string => s.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 4096);
  return (clean(lemma ?? "") || clean(text)).toLowerCase();
}
