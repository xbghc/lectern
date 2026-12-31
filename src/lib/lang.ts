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

/**
 * 值得整词连选的双音节文言虚词／联绵词白名单：它们虽以常见虚字开头，
 * 但在古今汉语中都已凝固成双音词（如「是以」「所以」「既望」「彷徨」）。
 */
const CLASSICAL_DISYLLABLE_ALLOWLIST = new Set([
  "所以", "是以", "雖然", "然則", "既望", "無為", "彷彿", "彷徨",
  "無奈", "無聊", "無雙", "無數", "無窮", "於菟",
]);

/**
 * 现代汉语词典容易把单音节文言虚词、判断语气词或对话「X曰」粘成伪双字词（如「之秋」「也不」「子曰」「而不」）。
 * 过滤掉这类跨词边界的现代粘连，保留真正的双音／三音古今词汇与专名（如「太守」「諸侯」「南陽」「崩殂」）。
 */
export function cleanClassicalCompound(word: string, contextLine = word, startInLine = 0): string | null {
  const chars = [...word];
  if (chars.length < 2 || chars.length > 3) return null;
  if (!chars.every((c) => SINGLE_HAN.test(c))) return null;

  const nextChar = [...contextLine.slice(startInLine + word.length)][0] ?? "";
  const prevChar = startInLine > 0 ? [...contextLine.slice(0, startInLine)].at(-1) ?? "" : "";
  // 「今天下三分」是「今 + 天下」，不能被现代词「今天」抢走「天」。
  if (word === "今天" && nextChar === "下") return null;
  // 「望之蔚然而深秀者」是「蔚然 + 而」，句中紧跟汉字的「然而」拆回单字；句首转折「然而，…」则保留。
  if (word === "然而" && SINGLE_HAN.test(prevChar)) return null;
  if (/[之也矣乎哉焉耳兮曰]/u.test(word)) return null;

  if (chars.length === 2 && !CLASSICAL_DISYLLABLE_ALLOWLIST.has(word)) {
    const [a, b] = chars as [string, string];
    if ("不而其孰皆忽必若莫乃豈蓋誠既未曾嘗方將且則雖因於于與以苟徐".includes(a)) return null;
    if ("而有".includes(b) || a === "有") return null;
  }
  return word;
}

function isSingleSegmentedWord(word: string): boolean {
  if (!hanWordSegmenter) return false;
  const parts = [...hanWordSegmenter.segment(word)];
  return parts.length === 1 && Boolean(parts[0]?.isWordLike);
}

/** 判断一段 2–3 字纯汉字是否为内置分词认可的词汇（而非「子曰」「学而不思」这类短句）。 */
export function isHanCompound(text: string): boolean {
  const normalized = normalizeSelection(text);
  return cleanClassicalCompound(normalized) !== null && isSingleSegmentedWord(normalized);
}

/**
 * 利用内置 ICU 中文分词分析单行文本中 `offsetInLine` 处的汉字是否与相邻汉字连成词，
 * 返回该词（或退回所点单字）在 `line` 内的 UTF-16 起止下标。
 */
export function segmentHanWordAt(line: string, offsetInLine: number): { start: number; end: number } {
  const cp = line.codePointAt(offsetInLine);
  const charLen = cp !== undefined ? String.fromCodePoint(cp).length : 1;
  const single = { start: offsetInLine, end: Math.min(line.length, offsetInLine + charLen) };
  if (!hanWordSegmenter || cp === undefined || !SINGLE_HAN.test(String.fromCodePoint(cp))) return single;

  for (const part of hanWordSegmenter.segment(line)) {
    const segStart = part.index;
    const segEnd = segStart + part.segment.length;
    if (offsetInLine < segStart || offsetInLine >= segEnd) continue;
    if (!part.isWordLike) return single;

    // 「今天下…」：点「今」取「今」，点「天」或「下」都连取「天下」。
    if (part.segment === "今天" && line.slice(segEnd, segEnd + 1) === "下") {
      return offsetInLine === segStart ? single : { start: segStart + 1, end: segEnd + 1 };
    }
    if (part.segment === "下" && segStart >= 2 && line.slice(segStart - 2, segStart) === "今天") {
      return { start: segStart - 1, end: segEnd };
    }

    if (cleanClassicalCompound(part.segment, line, segStart)) {
      return { start: segStart, end: segEnd };
    }

    // 四字格（如「落英繽紛」「存亡之秋」「苟全性命」）：拆成前后两半二次识别双音词，避免单次轻点吞下整句四字。
    const chars = [...part.segment];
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
  // 单字及内置分词确认的 2–3 字词汇（如「太守」「彷徨」）可进入复习；
  // 「子曰」「学而不思」「學而時習之」等短句仍归为句子，不塞进词汇卡。
  if (hasHan(text)) {
    const normalized = normalizeSelection(text);
    if (SINGLE_HAN.test(normalized)) return "word";
    if (isHanCompound(normalized)) return "phrase";
    return "sentence";
  }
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
