import type { ReadingSettings } from "./features/reading/settings.ts";
import type { TranslationSettings } from "./features/translation/settings.ts";
import { DEFAULT_READING_SETTINGS } from "./features/reading/settings.ts";
import { DEFAULT_TRANSLATION_SETTINGS, MAX_AUTO_WORDS } from "./features/translation/settings.ts";
export type { ReadingSettings, TranslationSettings };
import type { TranslationBackendTiming, TranslationTrace } from "./lib/translationDiagnostics.ts";

/** 一个 session 结束的原因，用于事后分析走神模式。 */
export type EndReason =
  | "idle" // 超过 idleTimeout 没有任何活动信号
  | "stall" // 有输入但滚动位置长时间不变（发呆）
  | "hidden" // 页面被隐藏（切标签、最小化）
  | "blur" // 窗口失焦（切到别的应用）
  | "unload" // 页面卸载/跳转
  | "recovered"; // 后台从最后一次心跳补记（标签页被关或 SW 重启）

/** 一次连续的注意力片段。 */
export interface Session {
  id: string;
  deviceId?: string;
  paragraphsCommitted?: boolean;
  articleId: string;
  url: string;
  title: string;
  startTs: number;
  endTs: number;
  /** 本次 session 内新读到的字数（同一段落全局只算一次）。 */
  wordsRead: number;
  endReason: EndReason;
}

/** 段落级记录，供第二阶段的跳读（skim）检测使用。 */
export interface ParagraphRecord {
  index: number;
  /** 段落文本指纹，跨刷新/DOM 重排后仍能识别同一段落。 */
  hash: string;
  words: number;
  /** 记为已读的时刻；0 表示只是在视口里露过面、停留没到阈值。 */
  firstSeenTs: number;
  /** 累计在视口内的停留时长（仅统计 session 活跃期间）。 */
  dwellMs: number;
}

/** 同一篇文章内间隔不超过 episodeGapMs 的相邻 session 合成的「回合」。 */
export interface Episode {
  articleId: string;
  startTs: number;
  endTs: number;
  /** 合并进来的 session 数。 */
  sessionCount: number;
  /** 片段时长之和——回合里真正在计时的时间，不含片段之间的间隔。 */
  activeMs: number;
  wordsRead: number;
}

/**
 * 「上次读到哪」的位置记录。
 *
 * 认段落而不是认像素：`scrollY` 一遇到改版、换字号、图片懒加载完成、
 * 折叠区展开就全错，段落指纹在这些变化下都还指着同一段文字。
 */
export interface ReadingPosition {
  articleId: string;
  /** 视口里最靠上那个段落的文本指纹。 */
  hash: string;
  /** 该段落在本次抽取里的序号，指纹对不上时的退路。 */
  index: number;
  /**
   * 视口顶相对段落顶的距离（px），正数表示已经滚进段落内部。
   * 恢复后 `rect.top === -offset`，画面和离开时一致——包括被吸顶导航挡住的那部分。
   */
  offset: number;
  /** 记录时的段落总数。序号退路只在这个数字没变时才敢用。 */
  paragraphCount: number;
  savedTs: number;
}

/** 按文章聚合的统计。 */
export interface Article {
  id: string;
  manualFinished?: { value: boolean; pending?: boolean; stamp?: { counter: number; deviceId: string } };
  url: string;
  title: string;
  /** Readability 正文全文字数（含未被段落覆盖的零散文本）。 */
  totalWords: number;
  /** 可观测段落的字数合计，是"已读比例"的分母。 */
  trackedWords: number;
  wordsRead: number;
  paragraphCount: number;
  readParagraphCount: number;
  sessionCount: number;
  totalMs: number;
  maxSessionMs: number;
  /** 回合数与最长回合（片段时长之和）。老记录没有这两个字段。 */
  episodeCount?: number;
  maxEpisodeMs?: number;
  /** 读到了新内容的片段时长之和——个人阅读速度的分母。老记录没有这个字段。 */
  readingMs?: number;
  /** 按一般速度读完全部可观测段落需要的毫秒数（分文种算好）。老记录没有，0 表示未知。 */
  expectedMs?: number;
  firstSeenTs: number;
  lastSeenTs: number;
  /** 正文最后一段是否曾进入视口。一旦为 true 就不再回退。 */
  reachedBottom: boolean;
  /** 已读比例达标 **且** 触底。同样 sticky——读完的文章不该因为改了阈值就变回没读完。 */
  finished: boolean;
  finishedTs: number | null;
}

/**
 * 全部设置。存储里是扁平的一份（`settings` 键，同步时逐项成记录），类型上由各功能的那一份拼成：
 * 功能插件只该拿自己那一份（ReadingSettings / TranslationSettings），只有设置页和存储层看全部。
 */
export interface Settings extends ReadingSettings, TranslationSettings {}

export const DEFAULT_SETTINGS: Settings = { ...DEFAULT_READING_SETTINGS, ...DEFAULT_TRANSLATION_SETTINGS };

export { MAX_AUTO_WORDS };

/**
 * content script 在 session 结束时上报的段落快照。
 * `dwellMs` 是**自上次快照以来的增量**，后台累加；发累计值的话同一次页面加载里
 * 结束 30 个 session 就会把同一段落加 30 遍。
 */
export interface ParagraphSnapshot {
  index: number;
  hash: string;
  words: number;
  /** 记为已读的时刻；0 表示还没读到阈值。 */
  firstSeenTs: number;
  dwellMs: number;
}

export interface ArticleMeta {
  articleId: string;
  url: string;
  title: string;
  totalWords: number;
  trackedWords: number;
  paragraphCount: number;
  /** 按一般速度读完全部可观测段落需要的毫秒数，分文种算好（见 lib/reading.ts）。 */
  expectedMs: number;
}

/** 供 popup 显示的当前页实时状态。 */
export interface PageState {
  tracked: boolean;
  readingPaused?: boolean;
  translation?: { enabled: boolean; globallyEnabled: boolean; scope: "page" | "site"; paused?: boolean };
  /** 未追踪时说明原因（排除域名 / 非文章页）。 */
  reason?: string;
  /**
   * 划词翻译的临时开关，只对本次加载有效。
   * "available"：可以从 popup（App 里是顶栏的「译」）为本页开启；"on"：已经开着。
   * 只有不在翻译白名单里的页面给这个字段。白名单里的本来就挂着、总开关关着时根本不挂：
   * 都不给，popup 不该画一个点不动的按钮。
   */
  translateHere?: "available" | "on";
  /** 截图翻译的入口。每次都是用户亲手框的，不看白名单。 */
  screenshot?: "available";
  articleId?: string;
  title?: string;
  totalWords?: number;
  trackedWords?: number;
  wordsRead?: number;
  paragraphCount?: number;
  readParagraphCount?: number;
  /** 当前正在计时的 session 起点；null 表示此刻没在计时。 */
  activeSince?: number | null;
  /** 本次页面加载期间已完成的 session。 */
  sessionsThisLoad?: Array<{ startTs: number; endTs: number; wordsRead: number; endReason: EndReason }>;
  /** 当前视口里的文字按正常速度读完需要多久。 */
  visibleExpectedMs?: number;
  /** 此刻的静默上限：没有任何输入超过这么久才算走神。 */
  idleLimitMs?: number;
  /** 这篇还要读多久，见 lib/readingTime.ts。 */
  estimate?: ReadingEstimate;
}

/* ---------- 消息协议 ---------- */

export type ContentToBg =
  | { type: "translation:trace"; trace: TranslationTrace }
  | { type: "article:local-state"; articleId: string; dataIdentity?: string }
  | { type: "archive:save"; payload: import("./archive/types.ts").ArchiveCapture }
  | { type: "page:capture" }
  | { type: "ocr:warm" }
  /** 只传 PNG 的 base64，两个宿主各自决定如何交给识别器。 */
  | { type: "ocr:recognize"; png: string }
  | { type: "article:classify"; url: string }
  | { type: "article:classify-history"; articleId: string }
  | { type: "articles:delete"; articleIds: string[] }
  | { type: "articles:blacklist-suggest"; articleIds: string[] }
  | { type: "article:meta"; meta: ArticleMeta }
  | { type: "session:start"; articleId: string; url: string; title: string; startTs: number; dataIdentity?: string }
  /** `position` 捎在心跳上而不另开一条消息：这样它天然享有 session 的补记链路。 */
  | { type: "session:heartbeat"; articleId: string; now: number; wordsRead: number; position?: ReadingPosition; dataIdentity?: string }
  | {
      type: "session:end";
      articleId: string;
      startTs: number;
      endTs: number;
      wordsRead: number;
      endReason: EndReason;
      discard: boolean;
      reachedBottom: boolean;
      paragraphs: ParagraphSnapshot[];
      position?: ReadingPosition;
      /** Profile that acknowledged article:meta; stale pages cannot repopulate a cleared profile. */
      dataIdentity?: string;
    }
  | { type: "settings:get" }
  | { type: "sw:ping" }
  | { type: "article:text"; articleId: string; text: string; fullChars: number; dataIdentity?: string }
  /** 页内判定读完。后台当场落盘并建回顾卡，不等 session 结算。 */
  | { type: "article:finished"; articleId: string; ts: number; dataIdentity?: string }
  /** 页内的回顾按钮被点了。content script 开不了标签页，得后台代劳。 */
  | { type: "review:open"; articleId: string }
  | { type: "options:open"; section?: "model" | "sync" | "translate" };

/** 名单对话里的一句。assistant 那一句是模型的回话，确认写入之后再补一句「已写入…」，下一轮模型知道改没改成。 */
export interface RuleChatTurn {
  role: "user" | "assistant";
  text: string;
}

/** 一条名单改动。list 是名单在设置里的键，label 是给人看的名字。 */
export interface RuleChange {
  list: string;
  label: string;
  op: "add" | "remove";
  rule: string;
  reason: string;
  /** 加进去的规则命中了多少篇已有的阅读记录：范围宽不宽，一眼看得出。只有 add 有。 */
  hits?: number;
}

/** 模型提的、没过规矩的那几条，连同为什么。 */
export interface RuleRejected {
  rule: string;
  why: string;
}

export type RuleChatReply =
  | { ok: true; reply: string; changes: RuleChange[]; rejected: RuleRejected[] }
  | { ok: false; error: string };

export type RuleApplyReply =
  | { ok: true; applied: RuleChange[]; rejected: RuleRejected[] }
  | { ok: false; error: string };

export type PopupToBg =
  | { type: "sync:get" }
  /** 单篇阅读材料的同步处境，文章详情用。 */
  | { type: "sync:material"; articleId: string }
  | { type: "sync:test"; baseUrl: string; token?: string }
  | { type: "sync:configure"; baseUrl: string; token?: string; enabled: boolean }
  | { type: "sync:run" }
  | { type: "sync:disconnect" }
  | { type: "articles:list" }
  | { type: "article:sessions"; articleId: string }
  | { type: "stats:overview" }
  | { type: "stats:activity"; days?: 7 | 30 }
  | { type: "data:export" }
  /** 把另一台设备导出的文件合并进来。规则见 lib/merge.ts。 */
  | { type: "data:import"; bundle: unknown }
  | { type: "data:clear" }
  | { type: "settings:get" }
  | { type: "settings:set"; settings: Partial<Settings> }
  /** 把这个页面的站点加进翻译白名单。应答是更新后的设置。 */
  | { type: "translation:allow-site"; url: string }
  /**
   * 用一句话改网址名单：模型把话转成改动清单，**不写**，应答是 RuleChatReply。pageUrl 是弹出面板所在的那一页，
   * 「这个站」「这一页」指它；设置页没有。
   */
  | { type: "rules:chat"; turns: RuleChatTurn[]; pageUrl?: string }
  /** 人点了确认：把勾上的改动写进去。后台照同样的规矩再核一遍，应答是 RuleApplyReply。 */
  | { type: "rules:apply"; changes: RuleChange[] }
  /* ---- 划词与复习 ---- */
  | { type: "snippets:list"; articleId?: string }
  | { type: "snippet:delete"; id: string }
  | { type: "snippet:enqueue"; id: string }
  | { type: "article:finish"; articleId: string; finished: boolean }
  | { type: "review:due"; limit?: number }
  | { type: "review:grade"; cardId: string; grade: 1 | 2 | 3 | 4 }
  | { type: "review:undo"; eventId: string }
  | { type: "review:stats" }
  | { type: "review:assist"; cardId: string; mode: AssistMode }
  /* ---- 文章回顾 ---- */
  | { type: "article:review"; articleId: string; regenerate?: boolean }
  | { type: "article:review-due"; limit?: number; articleId?: string }
  /** 只读查询，**不会触发生成**——打开一次 popup 不该花掉一次 LLM 调用。 */
  | { type: "article:review-state"; articleId: string }
  | { type: "article:review-grade"; articleId: string; grade: 1 | 2 | 3 | 4 }
  /* ---- LLM 配置（独立于 Settings，见 llm.ts 的说明）---- */
  | { type: "llm:get" }
  | { type: "llm:set"; config: LlmConfigPatch }
  | { type: "llm:test" }
  | { type: "llm:usage" }
  /* ---- 诊断日志（设置页）---- */
  | { type: "llm:log" }
  | { type: "llm:log-clear" }
  /** 界面埋点：首页攒几秒发一批。名字是 lib/uiUsage.ts 那张表里的，表外的后台不收。 */
  | { type: "ui:track"; events: string[] }
  | { type: "options:open"; section?: "model" | "sync" | "translate" };

export type PopupToContent =
  | { type: "page:reading-pause"; paused: boolean }
  | { type: "page:translation-toggle"; enabled: boolean }
  | { type: "page:screenshot" }
  | { type: "page:state" }
  /** 「本页启用划词翻译」：只对本次加载有效。应答和 page:state 一样是更新后的 PageState。 */
  | { type: "page:translate-here" };

export type OcrReply = { ok: true; text: string } | { ok: false; error: string };

/**
 * 后台推给 content script 的消息。
 *
 * 只有一条，因为 content script 唯一察觉不到的事就是同文档导航：SPA 路由和
 * history.pushState 不触发 pagehide，页内那套追踪不会知道自己已经不在原来那篇上了。
 * 地址变化只有后台看得见（tabs.onUpdated），所以由它来告诉页面。不应答。
 */
export type BgToContent = { type: "page:url-changed"; url: string };

/**
 * 后台广播给扩展自己的页面（首页、弹窗）的消息。不应答。
 *
 * 同步跑在 service worker 里，拉到别的设备写的记录时页面并不知道——`chrome.storage.onChanged` 指望不上，
 * 数据早就不在 chrome.storage 里了。App 里没有这条：同步和页面在同一个上下文，用 window 事件
 * `focus-sync-updated`。两条路在 lib/syncUpdated.ts 里收成一个订阅。
 */
export type BgToPage = { type: "sync:updated" };

export type AnyMessage = ContentToBg | PopupToBg | PopupToContent;

export type ReviewUndoResult =
  | { ok: true; kind: "word"; card: StoredCard }
  | { ok: true; kind: "article"; card: ArticleCard }
  | { ok: false; error: string };

export interface ReadState {
  /** 已读段落的文本指纹，用于跨刷新去重。 */
  hashes: string[];
}

export type ReasonBreakdown = Record<EndReason, { count: number; ms: number }>;

export interface Overview {
  /** 统计窗口与回合合并阈值一并回传：阈值的选择是结果的一部分，界面上要写明。 */
  windowMs: number;
  episodeGapMs: number;
  sessionCount: number;
  totalMs: number;
  /** 原始片段的分位数。它量的是两次输入事件的间隔，不是注意力长度——保留供对照。 */
  medianMs: number;
  p90Ms: number;
  articleCount: number;
  wordsRead: number;
  /** 读到新段落的片段的时长之和。 */
  readingMs: number;
  episodeCount: number;
  /** 回合的分位数按 activeMs（片段时长之和）算。 */
  episodeMedianMs: number;
  episodeP90Ms: number;
  longestEpisodeMs: number;
  byReason: ReasonBreakdown;
  /** 以切走/失焦结束的片段数 ÷ 专注小时数。Mark 等人量的就是这个口径。 */
  switchesPerHour: number;
}

/* ==================== 预计阅读时间 ==================== */

/** 阅读速度的证据：读了多少字、花了多少时间。字数是混合口径（中日韩按字、拉丁按词）。 */
export interface SpeedEvidence {
  words: number;
  ms: number;
}

/**
 * 个人阅读速度的缓存摘要，每次 session 结算时由后台重算并写入 `speed` 键。
 * 只统计**读到了新内容**的片段：重读、停留、页面开着没在读的时间不该拉低速度。
 */
export interface SpeedSummary extends SpeedEvidence {
  sessions: number;
  /** 统计窗口天数；0 表示近期证据不够、退回了全部历史。 */
  windowDays: number;
  updatedTs: number;
}

/** 要估的目标：多少字，按一般速度要多久（文种构成已折进去）。 */
export interface ReadingTarget {
  words: number;
  expectedMs: number;
}

/** 估计的依据，界面据此措辞：这一篇自己的节奏 / 你的整体速度 / 一般速度。 */
export type EstimateBasis = "article" | "personal" | "default";

export interface ReadingEstimate {
  /** 估的是多少字。0 表示没什么可估的（都读过了）。 */
  words: number;
  ms: number;
  /** 实际采用的速度，字/分，供界面说明。 */
  wordsPerMinute: number;
  basis: EstimateBasis;
  /** 个人证据覆盖的天数，0 = 全部历史。basis 为 personal 时界面用它措辞。 */
  windowDays: number;
}

export interface ExportBundle {
  /** Optional extension: preserve event identity and FSRS checkpoints across manual file transfers. */
  reviewHistory?: {
    version: 1;
    records: import("./sync/protocol.ts").SyncRecord[];
    /** Book-only word cards have no sync record; their pre-review baselines travel in backups only. */
    localWordBases?: Record<string, FsrsState>;
  };
  /**
   * 4：加了 `positions`。导入时 3 和 4 都认——安卓 App 和扩展之间靠这份文件互相合并，
   * 两边不一定同时升级。
   */
  schema: 4;
  exportedAt: number;
  settings: Settings;
  articles: Article[];
  sessions: Session[];
  paragraphs: Record<string, ParagraphRecord[]>;
  /**
   * 「上次读到哪」。3 版不导出它（外部统计工具拿它没用），4 版导出：
   * 手机上读到一半、回到电脑接着读，靠的正是这一条。
   */
  positions: ReadingPosition[];
  snippets: Snippet[];
  cards: StoredCard[];
  /*
   * 只导出回顾材料和调度状态，**不导出文章正文**：
   * 几百篇 × 30KB 会让备份文件涨到几 MB，而正文是可再抓取的输入，不是用户的产出。
   */
  articleReviews: ArticleReview[];
  articleCards: ArticleCard[];
  /** 不含 apiKey——导出文件常被随手分享。 */
  llm: Omit<LlmConfig, "apiKey" | "consentAt" | "qa"> & {
    apiKeySet: boolean;
    qa?: ExportedLlmQaConfig;
  };
}

/** 导入另一台设备的导出文件的结果。合并了什么见 lib/merge.ts 的 MergeReport。 */
export type ImportOutcome =
  | { ok: true; report: Record<string, number>; message: string }
  | { ok: false; error: string };

/* ==================== 划词翻译 ==================== */

/**
 * 选区的语言学粒度。**由客户端判定，不采信 LLM 的说法**——
 * 英文按词数；汉字单字可作词，多字片段保守地作句子。
 * 入队规则依赖它，不能让模型的一次胡乱输出把整段句子塞进复习队列。
 */
export type SnippetKind = "word" | "phrase" | "sentence";

/** content script 发起翻译时携带的全部信息。 */
export interface TranslateRequest {
  articleId: string;
  url: string;
  articleTitle: string;
  /** 选中的原文，已 trim 并压缩连续空白。 */
  text: string;
  /** 选区所在段落（截断到 contextChars），给 LLM 做语境判断用——**只判断义项，不参与讲解**。 */
  context: string;
  kind: SnippetKind;
  /**
   * 要不要讲用法和生词。和 `kind` 一样由客户端决定并随请求带上——
   * 设置在 content script 手里，后台不必为一次翻译再读一遍。
   */
  explainVocab: boolean;
}

/**
 * 讲解里的一条生词。
 *
 * 只出现在**多词选区**上：选中一句话时，句子本身给译文，句子里那些不认识的词
 * 逐条讲开。单词选区不需要这个——那时整条记录讲的就是它自己。
 *
 * 讲的**只能是选中文本里的词**：上下文段落是喂给模型判断义项的，不是讲解材料。
 * 用户选了什么就讲什么，模型讲到选区外的词由 `inSelection` 挡掉。
 */
export interface VocabNote {
  /** 原文里出现的形式（`leaks` 而不是 `leak`），这样才能在句子里对上号。 */
  word: string;
  phonetic: string | null;
  pos: string | null;
  /** 它在**这一句**里的意思，不是词典义项的罗列。 */
  meaning: string;
  /** 搭配、词根、近义辨析——老师会多说的那一句。没什么可说就是 null。 */
  note: string | null;
}

/** 一条选区上最多讲几个生词。再多就不是讲解而是词汇表了，浮层也装不下。 */
export const MAX_VOCAB = 5;

/** LLM 返回并被规范化后的翻译结果。 */
export interface TranslationResult {
  translation: string;
  /** 结合本文语境的解释；这是"译文 + 上下文解释"里的第二半。 */
  contextNote: string;
  /** 词性，仅词/短语有。 */
  pos: string | null;
  phonetic: string | null;
  /** 词元（原形），跨文章合并同一个词靠它。 */
  lemma: string | null;
  /** 这个词/短语怎么用：搭配、词根、近义辨析。整句没有"怎么用"，恒为 null。 */
  usage: string | null;
  /** 选区里值得讲的生词。单词选区恒为空数组。 */
  vocab: VocabNote[];
}

/** 一条划词记录。同一个 lemma 跨文章会有多条 snippet，但只对应一张卡。 */
export interface Snippet {
  id: string;
  articleId: string;
  url: string;
  articleTitle: string;
  text: string;
  kind: SnippetKind;
  context: string;
  createdTs: number;
  translation: string;
  contextNote: string;
  pos: string | null;
  phonetic: string | null;
  lemma: string | null;
  /** 用法提示。老版本的记录没有这个字段，读出来时补 null。 */
  usage: string | null;
  /** 生词讲解。老版本的记录没有这个字段，读出来时补空数组。 */
  vocab: VocabNote[];
  /** 关联的复习卡片；整句默认为 null，可手动入队。 */
  cardId: string | null;
}

/* ==================== 复习 ==================== */

/**
 * FSRS 卡片的持久化形态。
 *
 * ts-fsrs 的 `Card` 用 `Date` 表示 due/last_review，而 chrome.storage 存的是
 * structured clone —— Date 能存但读回来在 JSON 导出/导入链路上会退化成字符串，
 * 静默喂给 fsrs() 会算出错误的间隔。这里统一存毫秒时间戳，进出算法时显式转换。
 */
/** 与 ts-fsrs 的 `Card` 一一对应的调度状态。生词卡和文章卡共用这一层。 */
export interface FsrsState {
  due: number;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  /** 0=New 1=Learning 2=Review 3=Relearning */
  state: number;
  lastReview: number | null;
}

export interface StoredCard extends FsrsState {
  id: string;
  /** 卡面：词或短语的原形（lemma 优先，否则用选中原文）。 */
  key: string;
  /** 这张卡关联的所有 snippet，按时间升序；复习时展示最近一条的语境。 */
  snippetIds: string[];
}

/** 复习时按需向 LLM 追加要求的三种模式。翻卡本身不花 token。 */
export type AssistMode = "example" | "explain" | "quiz";

export interface ReviewStats {
  total: number;
  dueNow: number;
  newCount: number;
  learningCount: number;
  reviewCount: number;
  /** 未来 7 天每天的到期数量，索引 0 是今天。 */
  forecast: number[];
}

/** dashboard/sidepanel 拿到的复习卡片视图。 */
export interface ReviewCardView {
  card: StoredCard;
  /** 最近一次划到它的那条记录，卡背展示它的译文与语境解释。 */
  snippet: Snippet | null;
  /** 该卡在多少篇不同文章里出现过。 */
  articleCount: number;
}

/* ==================== LLM 配置 ==================== */

/**
 * 单独存一个 storage key，**不并进 Settings**。
 * content script 启动时会把整个 settings 对象读进页面上下文，
 * 而 content script 与网页共享同一个进程——API key 绝不能出现在那里。
 * 翻译请求一律由 background 代发。
 */
/**
 * 请求用哪套协议说话。两种都是原生直连，不经任何中转：
 * `anthropic` 是 Anthropic 的 Messages 接口（`…/messages`，`x-api-key`），
 * `openai` 是 OpenAI 的 Chat Completions 接口（`…/chat/completions`，`Authorization: Bearer`）——
 * 各家「OpenAI 兼容」的端点实现的都是后者。
 */
export type LlmProtocol = "anthropic" | "openai";

/**
 * 是否开启模型的思考（推理）过程。
 * `default` 不额外下发开关，由模型自身决定——避免非推理模型或强制思考模型因多传参数报 HTTP 400。
 */
export type LlmThinkingMode = "default" | "enabled" | "disabled";

/** 模型的思考强度档位；`default` 表示不指定档位，沿用模型默认。 */
export type LlmThinkingEffort = "default" | "minimal" | "low" | "medium" | "high" | "max";

/** 单家模型服务的连接配置，按 provider id 记住，来回切换服务商时不必重新填写。 */
export interface LlmProviderConfig {
  protocol: LlmProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  thinking?: LlmThinkingMode;
  thinkingEffort?: LlmThinkingEffort;
}

/** 传给设置页的单家配置摘要：密钥只回传「设没设过」，不回显明文。 */
export type PublicLlmProviderConfig = Omit<LlmProviderConfig, "apiKey"> & {
  apiKeySet: boolean;
};

/** 单独给「问答」（划词追问、生词对话、复习卡片讲解/出题）配的模型连接；未开启时直接沿用主模型（翻译模型）。 */
export interface LlmQaConfig {
  enabled: boolean;
  provider: string;
  protocol: LlmProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  thinking: LlmThinkingMode;
  thinkingEffort: LlmThinkingEffort;
}

export type ExportedLlmQaConfig = Omit<LlmQaConfig, "apiKey"> & {
  apiKeySet: boolean;
};

export type PublicLlmQaConfig = Omit<LlmQaConfig, "apiKey"> & {
  apiKey: "";
  apiKeySet: boolean;
  providers: Record<string, PublicLlmProviderConfig>;
};

export type LlmConfigPatch = Omit<Partial<LlmConfig>, "qa"> & {
  qa?: Partial<LlmQaConfig>;
};

export const DEFAULT_QA_LLM: LlmQaConfig = {
  enabled: false,
  provider: "",
  protocol: "openai",
  baseUrl: "",
  model: "",
  apiKey: "",
  thinking: "default",
  thinkingEffort: "default",
};

export interface LlmConfig {
  apiKey: string;
  /**
   * 选的是哪一家：`src/lib/providers.generated.ts` 里的 id，`custom` 是自己填的地址，空串是还没选。
   * 只是个标签——发请求看的是下面的 protocol 和 baseUrl，这样清单里的地址过时了，人自己改掉 baseUrl 就能用。
   */
  provider: string;
  protocol: LlmProtocol;
  /** 带版本段的接口根地址，例如 `https://api.openai.com/v1`；请求时在后面接 `/chat/completions` 或 `/messages`。 */
  baseUrl: string;
  model: string;
  thinking: LlmThinkingMode;
  thinkingEffort: LlmThinkingEffort;
  /** 可选的独立问答模型配置；缺省或 `enabled: false` 时问答请求使用上面的主配置。 */
  qa?: LlmQaConfig;
  /**
   * 输出上限。**这是上限不是花销**——只有真生成出来的 token 才计费，
   * 压低它换不来省钱，只换来"输出被 max_tokens 截断"。
   * 所以留够：实测最长的一次（200 词选区 + 讲解）用了 671 个。
   */
  maxTokens: number;
  /**
   * 单次请求超时，**流式下是整条流的总时限**，不是首字节。
   * 实测非流式约 3s、开讲解的长选区约 10s；上限抬高之后这里也得跟着松，
   * 否则只是把"被截断"换成了"超时"。
   */
  timeoutMs: number;
  /**
   * 用户在设置页点「同意并开始」的时刻；null 是还没同意，这时一个请求都不发（见 lib/llm.ts 的 assertReady）。
   * 只属于这一份安装：不进导出文件，换一台设备要重新确认。
   */
  consentAt: number | null;
}

/** 新装时什么都没选：用哪一家、哪个模型是用户自己的决定，不替人预设。 */
export const DEFAULT_LLM: LlmConfig = {
  apiKey: "",
  provider: "",
  protocol: "openai",
  baseUrl: "",
  model: "",
  thinking: "default",
  thinkingEffort: "default",
  maxTokens: 4096,
  timeoutMs: 60_000,
  consentAt: null,
};

/**
 * 支持多家提供商之前，唯一能用的就是 MiniMax 的 Anthropic 兼容端点，地址和模型名是写死的默认值。
 * 那时存下的配置没有 provider 这个键，读出来时缺的字段要按这一份补（见 core/background/llm.ts），
 * 不能落到上面「什么都没选」的默认上——否则老用户升级后翻译就停了。
 * 地址不带 `/v1`：那时的代码自己接 `/v1/messages`，现在的 endpoint() 认得这种写法。
 */
export const LEGACY_MINIMAX: Pick<LlmConfig, "provider" | "protocol" | "baseUrl" | "model"> = {
  provider: "minimax-cn",
  protocol: "anthropic",
  baseUrl: "https://api.minimaxi.com/anthropic",
  model: "MiniMax-M3-highspeed",
};

/** 按提供商与模型分组的累计用量与端到端输出速度统计。 */
export interface LlmProviderStats {
  provider: string;
  model: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  /** 产出过 outputTokens 且带有效耗时的调用次数。 */
  timedCalls: number;
  /** 计入速度统计的输出 token 数（与 outputMs 同口径累加，排除无耗时旧记录或未报用量的调用）。 */
  timedOutputTokens: number;
  /** 计入速度统计的端到端总耗时（毫秒）。timedOutputTokens ÷ (outputMs / 1000) 即平均 token/s。 */
  outputMs: number;
  lastTs: number | null;
}

/** 累计用量，给用户一个"烧了多少"的直观数字。 */
export interface LlmUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  lastTs: number | null;
  /** 按提供商与模型分组的累计统计，切换提供商后仍保留历史对比；旧记录可能没有此字段。 */
  providers?: Record<string, LlmProviderStats>;
}

export const EMPTY_USAGE: LlmUsage = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  errors: 0,
  lastTs: null,
};

/**
 * 一次 LLM 调用失败的现场，给设置页的「诊断日志」用。
 * 只存本机；不进 ExportBundle（那份文件常被随手分享），自己单独导出；「清空全部记录」时一起清掉。
 */
export interface LlmStreamTrace {
  /** UTF-8 解码后、SSE 解析前的原始响应分块；不含请求头。 */
  chunks: string[];
  capturedChars: number;
  totalChars: number;
  clipped: boolean;
  messageStop: boolean;
}

export interface LlmFailure {
  ts: number;
  /** 哪条路径出的错 */
  source: "translate" | "test" | "assist" | "articleReview" | "ask" | "articleFilter" | "blacklistSuggestion" | "ruleChat";
  /** LlmError 的 kind（http / network / timeout / parse / refused…，见 LlmErrorKind）；不是 LlmError 的记 unknown */
  kind: string;
  /** HTTP 状态码，只有 http 类失败才有 */
  status: number | null;
  message: string;
  /** 模型的 stop_reason 原值——只有拿到了响应的失败才有 */
  stopReason: string | null;
  /** 模型的完整输出——只有解析阶段的失败才有；超长的截掉尾部 */
  raw: string | null;
  /** raw 是拼接后、修补前的文本；stream 用来与传输原文对照。旧日志没有此字段。 */
  stream?: LlmStreamTrace;
  /** 流式翻译下浮层是否已经显示过译文：「先显示再报错」和「一开始就报错」是两类问题 */
  partialShown: boolean | null;
  /**
   * 这次失败人没看见：retry 是自动重发的那一次成了，salvage 是两次都坏、从闭合的字段里拼出了译文（多半缺生词）。
   * 照样记下来——不记的话，模型写坏 JSON 的频率就从这份日志里消失了。没有这个字段的是人真撞上的失败。
   */
  recovered?: "retry" | "salvage";
  /** 当时请求里值得留下的部分，各路径各留各的；不存文章正文 */
  request: Record<string, string | number | boolean | null>;
  model: string;
  maxTokens: number;
}

/**
 * 一次 LLM 调用花了多久。**成功的也记**——只记失败的话，"有时候有点慢"这件事
 * 在日志里完全不可见：慢但成功的调用一点痕迹都不留，除非慢到撞上超时。
 *
 * 分成几个数字是因为"慢"不止一种，见 `CallTiming`。
 */
export interface LlmTiming {
  ts: number;
  source: LlmFailure["source"];
  /** 成功为 null；失败时是 LlmError 的 kind。主动取消与缺配置两样都不记 */
  failedKind: string | null;
  /** 用户实际等的时长，含退避与重试 */
  totalMs: number;
  /** 模型开口的时刻；非流式为 null */
  firstTextMs: number | null;
  /** 模型译文字段闭合的时刻；不是页面实际展示时刻 */
  firstFieldMs: number | null;
  /** 实际发出去几次请求。>1 说明撞上过 429/529，totalMs 里有一段是自己退避掉的 */
  attempts: number;
  inputTokens: number;
  outputTokens: number;
  /** 调用时的服务商 id；旧日志可能没有此字段。 */
  provider?: string;
  model: string;
}

/** 一次解码的编码是从哪定下来的。见 lib/charset.ts。 */
export type CharsetSource = "header" | "meta" | "default";

/**
 * 阅读器抓一篇网页的现场。**成功的也记**：编码这类问题里，猜对了的那些长什么样
 * 和出问题的那一条同样有用——一列记录摆在一起才看得出是这个站特殊，还是一直如此。
 *
 * 只有 App 会写。扩展的 content script 跑在浏览器已经解码好的页面上，没有这一步。
 */
export interface ReaderFetch {
  ts: number;
  /** 用户给的地址 */
  url: string;
  /** 跟完重定向之后的地址；没抓到就是 null */
  finalUrl: string | null;
  status: number | null;
  /** 响应头里的 content-type，原样 */
  contentType: string | null;
  /** 最终用来解码的编码，以及它是谁给的 */
  charset: string | null;
  charsetFrom: CharsetSource | null;
  bytes: number | null;
  /** 开头三个字节是不是 UTF-8 的 BOM。有 BOM 却声明了 GBK，问题多半就在这 */
  bom: boolean;
  /** TextDecoder 不认那个编码名，退回了 UTF-8 */
  fellBack: boolean;
  /** 解码后有多少个 U+FFFD。编码挑错时这个数会很大 */
  replacementChars: number | null;
  /** Readability 认出来的标题；失败为 null */
  title: string | null;
  /** 洗完的正文长度（字符） */
  chars: number | null;
  /** 抓取或抽取失败的原因；成功为 null */
  error: string | null;
  ms: number;
}

/**
 * App 里没被接住的运行时错误。手机上没有开发者工具，出了岔子除了界面上那一句
 * 什么都留不下——这里把 window 上的 error 与 unhandledrejection 落到本机。
 */
export interface AppError {
  ts: number;
  /** "error" 是同步抛出的，"rejection" 是没人接的 Promise */
  kind: "error" | "rejection";
  message: string;
  /** 出错的位置 source:line:col，拿不到为 null */
  at: string | null;
  /** 调用栈，截断过 */
  stack: string | null;
}

/**
 * 诊断日志的导出格式。和 ExportBundle 一样不含 apiKey。
 *
 * 抓取现场与运行时错误也塞在这一份里，而不是各出一个文件：出问题时要看的是
 * "当时这台机器上都发生了什么"，分成三个文件只会让人少发过来两个。
 */
export interface LlmLogBundle {
  /** 3 起多了从用户操作到浮层渲染完成的 `translations`；4 起多了界面埋点 `usage`。 */
  schema: 4;
  exportedAt: number;
  /** 扩展版本，来自 manifest */
  version: string;
  llm: ExportBundle["llm"];
  failures: LlmFailure[];
  timings: LlmTiming[];
  translations: TranslationTrace[];
  /** 阅读器抓取现场。只有 App 会往里写，扩展恒为空数组 */
  fetches: ReaderFetch[];
  /** 没被接住的运行时错误。同上，只有 App */
  errors: AppError[];
  /** 首页各按钮按天的点击次数，只有次数。见 lib/uiUsage.ts */
  usage: import("./lib/uiUsage.ts").UiUsageLog;
  /** 模型累计用量与按提供商/模型分组的速度统计。 */
  llmUsage?: LlmUsage;
}

/* ==================== 流式翻译 ==================== */

/** 划词翻译的 port 名。 */
export const PORT_TRANSLATE = "translate";

/**
 * 流式过程中已经到齐的字段。**只在某个字段完整闭合时才更新**，
 * 不做逐字推送——JSON 字符串的转义在半途无法安全解析，而且译文
 * 整块出现比一个字一个字蹦要好读。
 *
 * 字段顺序即到达顺序：system prompt 里让 translation 排第一，
 * 它闭合时（约 800ms）就能显示，不必等后面的语境解释生成完（约 1600ms）。
 */
export interface PartialTranslation {
  translation: string | null;
  phonetic: string | null;
  pos: string | null;
  contextNote: string | null;
  usage: string | null;
  /** **已经闭合**的那几条生词。半个对象不推，同字符串字段的规矩。 */
  vocab: VocabNote[];
}

/** 一次翻译的最终结果，background 与 content script 共用。 */
export type TranslateReply =
  | { ok: true; snippet: Snippet; cached: boolean; diagnostics?: TranslationBackendTiming }
  | { ok: false; error: string; needsConfig: boolean; diagnostics?: TranslationBackendTiming };

/* ---- 追问 ---- */

/** 追问的一轮。同一个浮层里问过的都留着，让「那它呢」这种问法有着落。 */
export interface AskTurn {
  question: string;
  answer: string;
}

/**
 * 浮层里的一次追问。
 *
 * 译文和语境解释已经在用户眼前了，随请求带上是为了让模型别把说过的再说一遍；
 * 它们**不必**再算一次，直接取自刚刚那条 Snippet。追问不入库（同复习助手，
 * 见 features/translation/translate.ts 的 handleAssist），所以这里没有 articleId。
 */
export interface AskRequest {
  /** 选中的原文。 */
  text: string;
  kind: SnippetKind;
  /** 已经给过的译文与语境解释。 */
  translation: string;
  contextNote: string;
  /** 选区所在段落，和翻译用的是同一份。 */
  context: string;
  articleTitle: string;
  /** 用户这一问。 */
  question: string;
  /** 这个浮层里之前问过的几轮，最近的在最后。条数由 lib/llm.ts 的 ASK_HISTORY_TURNS 封顶。 */
  history: AskTurn[];
}

/** 一次追问的最终结果。 */
export type AskReply = { ok: true; text: string } | { ok: false; error: string; needsConfig: boolean };

/** 生词对话只传所选记录的 ID，后台读取对应语境，不接受页面伪造的词条内容。 */
export interface VocabularyChatRequest { snippetIds: string[]; question: string; history: AskTurn[] }
/** 一条 port 承载一次翻译、追问或生词对话；完成或取消即断开。 */
export type TranslatePortIn = { type: "start"; req: TranslateRequest } | { type: "ask"; req: AskRequest }
  | { type: "vocab-chat"; req: VocabularyChatRequest };

export type TranslatePortOut =
  | { type: "partial"; partial: PartialTranslation }
  | { type: "done"; res: TranslateReply }
  /** 追问的增量，参数是**到目前为止的全部答案**，同 StreamOptions.onDelta 的口径。 */
  | { type: "ask-partial"; text: string }
  | { type: "ask-done"; res: AskReply }
  | { type: "vocab-chat-partial"; text: string }
  | { type: "vocab-chat-done"; res: AskReply };

/* ==================== 文章回顾 ==================== */

/**
 * 读完的文章正文，供事后回顾用。
 *
 * **只在读到 finishRatio 时才存**——每篇打开两眼就走的页面都存全文，
 * 一年下来是几百 MB，而那些页面你根本不会想回顾。
 */
export interface ArticleText {
  articleId: string;
  /** 段落原文，空行分隔。保留段落边界对生成大纲有用。 */
  text: string;
  /** 截断前的字符数。截断时要告诉模型这只是前 N%，否则它会把截断处当结尾。 */
  fullChars: number;
  savedTs: number;
}

/** LLM 生成的回顾材料。生成一次就存下来，之后每次复习都读存的。 */
export interface ArticleReview {
  articleId: string;
  /** 要点大纲，按文章自己的脉络排。 */
  outline: string[];
  /** 回想问题。翻开大纲前先自己想一遍，比直接读摘要记得牢。 */
  questions: string[];
  generatedTs: number;
  /** 生成时用的模型；日后换了模型，能看出旧材料的来历。 */
  model: string;
}

/** 文章级回顾卡。一篇文章一张，articleId 就是身份，不另发 id。 */
export interface ArticleCard extends FsrsState {
  articleId: string;
}

/** 「拿回顾材料」这一步的结果。没有材料时界面要能分辨该引导用户做什么。 */
export interface ArticleReviewOutcome {
  ok: boolean;
  review?: ArticleReview;
  error?: string;
  /** 缺 key：引导去设置页。 */
  needsConfig?: boolean;
  /** 正文没存下来：这篇是功能上线前读的，或者当时没读够 finishRatio。 */
  noText?: boolean;
}

/** 某篇文章的回顾就绪程度，供 popup 显示一行状态。 */
export interface ArticleReviewState {
  finished: boolean;
  /** 正文已存下：读到 finishRatio 了。 */
  hasText: boolean;
  /** 材料已生成，点开就能看。 */
  hasReview: boolean;
  /** 已进入回顾队列（= 已读完）。 */
  carded: boolean;
}

/** dashboard 拿到的文章回顾视图。 */
export interface ArticleReviewView {
  card: ArticleCard;
  article: Article;
  /** 生成失败或还没生成时为 null，界面上给「生成」按钮。 */
  review: ArticleReview | null;
}
