/**
 * 把 Readability 吐出来的正文 HTML 洗成只含排版标签的安全片段。
 *
 * 阅读器页面和 App 的其余页面同源，页面里的脚本拥有 IndexedDB（全部记录）和宿主桥
 * （能发任意 HTTP 请求）。正文来自任意网站，直接 innerHTML 等于把网页交给的东西当代码跑。
 * Readability 会去掉 script，但不保证去掉事件属性、javascript: 链接、svg/iframe 这些。
 * 这里按**白名单**重建：认识的标签留下、只保留几个无害属性，其余的连壳带瓤一起去掉
 * 或者只留文字。
 */

/** 留下的标签。都是排版用的，没有一个能执行东西。 */
const KEEP = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "dl", "dt", "dd",
  "blockquote", "pre", "code", "kbd", "samp",
  "em", "strong", "b", "i", "u", "s", "sup", "sub", "small", "mark", "del", "ins", "abbr", "cite", "q", "time", "wbr",
  "a", "img", "br", "hr",
  "figure", "figcaption",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "div", "section", "article", "aside", "header", "footer", "main", "span",
]);

/** 连内容一起丢掉的标签：要么能执行，要么在阅读器里没意义。 */
const DROP = new Set([
  "script", "style", "iframe", "frame", "object", "embed", "applet",
  "form", "input", "button", "select", "textarea", "option", "label",
  "svg", "math", "canvas", "video", "audio", "source", "track",
  "link", "meta", "noscript", "template", "dialog", "slot",
]);

/** 各标签允许的属性。没列的标签一个属性都不留。 */
const ATTRS: Record<string, ReadonlySet<string>> = {
  a: new Set(["href", "title"]),
  img: new Set(["src", "alt", "title"]),
  td: new Set(["colspan", "rowspan"]),
  th: new Set(["colspan", "rowspan"]),
  ol: new Set(["start"]),
  time: new Set(["datetime"]),
  abbr: new Set(["title"]),
};

/** 链接只认这几种协议；`javascript:`、`data:text/html` 这类一律去掉。 */
const SAFE_HREF = /^(https?:|mailto:|#)/i;
/** 图片允许网络地址和内嵌图片。 */
const SAFE_SRC = /^(https?:|data:image\/(png|jpe?g|gif|webp|avif);base64,)/i;

function resolve(raw: string, base: string): string | null {
  try {
    return new URL(raw, base).href;
  } catch {
    return null;
  }
}

/**
 * @param html Readability 的 `content`
 * @param base 文章地址，相对链接按它补全
 * @param doc 用哪个 document 造节点。缺省是当前页面的；测试里传 jsdom 的。
 */
export function sanitizeArticle(html: string, base: string, doc: Document = document, archive = false): string {
  const tpl = doc.createElement("template");
  tpl.innerHTML = html;
  const root = tpl.content;

  // 先把整棵树列出来再动手：一边遍历一边改结构会漏节点
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (!root.contains(el)) continue; // 祖先已经被整块丢掉了
    const tag = el.tagName.toLowerCase();
    if (DROP.has(tag)) {
      el.remove();
      continue;
    }
    if (!KEEP.has(tag)) {
      // 不认识的标签（picture、font、center、自定义元素……）：壳去掉，内容留下
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    const allowed = ATTRS[tag];
    for (const name of Array.from(el.getAttributeNames())) {
      const value = el.getAttribute(name) ?? "";
      if (!allowed?.has(name)) {
        el.removeAttribute(name);
        continue;
      }
      if (name === "href") {
        const abs = value.startsWith("#") ? value : resolve(value, base);
        if (!abs || !SAFE_HREF.test(abs)) el.removeAttribute(name);
        else el.setAttribute(name, abs);
      } else if (name === "src") {
        if (archive) {
          if (!/^fs-blob:[a-f0-9]{64}$/.test(value)) el.removeAttribute(name);
          continue;
        }
        const abs = /^data:/i.test(value) ? value : resolve(value, base);
        if (!abs || !SAFE_SRC.test(abs)) el.removeAttribute(name);
        else el.setAttribute(name, abs);
      }
    }
    if (tag === "a") el.setAttribute("rel", "noreferrer");
    // 没有地址的图片是个空框，去掉
    if (tag === "img" && !el.hasAttribute("src")) el.remove();
  }
  return tpl.innerHTML.replace(/<[a-z0-9]+\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag =>
    tag.replace(/="([^"]*)"/g, (_, val: string) => `="${val.replace(/</g, "&lt;").replace(/>/g, "&gt;")}"`),
  );
}

const HEADING_COMPARE_STRIP = /[\s\u3000·•・:：—–\-_|｜、，,《》〈〉「」『』“”"''‘’()（）[\]【】]+/g;
const WRAPPER_TAGS = new Set(["div", "section", "article", "header", "main"]);
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

function normalizeHeadingKey(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(HEADING_COMPARE_STRIP, "").trim();
}

/**
 * 去掉正文开头与阅读器顶上 `h1.atitle` 重复的章节／文章标题。
 * EPUB 章节正文常在开头自带 `<h1>`/`<h2>` 或独立标题 `<p>`，且常用全角空格 `\u3000`
 * （如目录「十一 制策之试」与正文开头「十一　制策之试」），渲染时去重即可对已导入书籍立即生效。
 */
export function stripDuplicateLeadingHeading(root: ParentNode, title: string): void {
  const target = normalizeHeadingKey(title);
  if (!target) return;

  const found: Element[] = [];
  const walk = (parent: ParentNode): boolean => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 3) {
        if ((child.textContent ?? "").trim() !== "") return false;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      const tag = el.tagName.toLowerCase();
      if (tag === "br" || tag === "hr") continue;
      if (WRAPPER_TAGS.has(tag)) {
        if (!walk(el)) return false;
        continue;
      }
      found.push(el);
      if (found.length >= 2) return false;
    }
    return true;
  };
  walk(root);

  const canBeLeadTitle = (el: Element | undefined): el is Element => {
    if (!el) return false;
    const tag = el.tagName.toLowerCase();
    if (!HEADING_TAGS.has(tag) && tag !== "p") return false;
    if (el.querySelector("img")) return false;
    const raw = (el.textContent ?? "").trim();
    return raw.length > 0 && [...raw].length <= 120;
  };

  const pruneWithEmptyWrappers = (el: Element): void => {
    let cur: Element | null = el;
    while (cur && cur !== root) {
      const parent: Element | null = cur.parentElement;
      cur.remove();
      if (!parent || parent === root || !WRAPPER_TAGS.has(parent.tagName.toLowerCase())) break;
      if (parent.children.length > 0 || (parent.textContent ?? "").trim() !== "") break;
      cur = parent;
    }
  };

  const first = found[0];
  if (!canBeLeadTitle(first)) return;
  const firstKey = normalizeHeadingKey(first.textContent ?? "");
  if (firstKey === target) {
    pruneWithEmptyWrappers(first);
    return;
  }

  const second = found[1];
  if (firstKey && canBeLeadTitle(second) && target.startsWith(firstKey)) {
    const secondKey = normalizeHeadingKey(second.textContent ?? "");
    if (secondKey && firstKey + secondKey === target) {
      pruneWithEmptyWrappers(first);
      pruneWithEmptyWrappers(second);
    }
  }
}
