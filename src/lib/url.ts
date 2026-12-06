/** 跟踪参数：去掉后同一篇文章的不同来源链接才能聚合到一起。 */
const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|dclid$|msclkid$|mc_cid$|mc_eid$|igshid$|spm$|scm$|share_|ref_src$|_hsenc$|_hsmi$|yclid$|from_source$)/i;
const ASCII_DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const IPV4 = /^\d+(?:\.\d+){3}$/;

/** 去掉域名末尾单个 DNS 根点（如 example.com. -> example.com），避免绕过域名与源匹配。 */
export const stripRootDot = (host: string): string =>
  host.endsWith(".") && !host.endsWith("..") ? host.slice(0, -1) : host;

/**
 * 规范化裸域名规则（含国际化域名 IDN -> Punycode）：去掉可选 `*.` 和末尾根点，返回小写 ASCII 域名。
 * 单段主机名、路径、端口、查询串等一律返回 null。
 */
export function normalizeDomainRule(raw: string): string | null {
  const body = stripRootDot(raw.trim().replace(/^\*\./, ""));
  if (!body) return null;
  if (ASCII_DOMAIN.test(body)) return body.toLowerCase();
  if (!/[^\x00-\x7f]/.test(body)) return null;
  try {
    const u = new URL("http://" + body);
    if (u.username || u.password || u.port || u.pathname !== "/" || u.search || u.hash) return null;
    const host = stripRootDot(u.hostname).toLowerCase();
    return ASCII_DOMAIN.test(host) && !IPV4.test(host) ? host : null;
  } catch {
    return null;
  }
}

/**
 * 文章标识：去掉 hash 与跟踪参数后的 URL。
 * 解析失败时原样返回，宁可少聚合也不要丢数据。
 */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hostname = stripRootDot(u.hostname);
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    return u.toString();
  } catch {
    return raw;
  }
}

export function hostnameOf(raw: string): string {
  try {
    return stripRootDot(new URL(raw).hostname);
  } catch {
    return "";
  }
}

/**
 * 域名是否命中排除列表。
 * 支持裸域（news.com 同时匹配其子域）、国际化域名与 *.news.com 写法。
 */
export function isExcluded(hostname: string, patterns: string[]): boolean {
  if (!hostname) return false;
  const host = stripRootDot(hostname).toLowerCase();
  if (!host) return false;
  return patterns.some((raw) => {
    const p = normalizeDomainRule(raw) ?? stripRootDot(raw.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+/, ""));
    if (!p) return false;
    return host === p || host.endsWith("." + p);
  });
}

/** 域名规则包含子域；完整 URL 按源与路径边界匹配，路径区分大小写。 */
export function matchesUrlRule(rawUrl: string, rule: string): boolean {
  try {
    const url = new URL(rawUrl);
    url.hostname = stripRootDot(url.hostname);
    const value = rule.trim();
    if (!/^https?:\/\//i.test(value)) {
      const domain = normalizeDomainRule(value);
      if (!domain) return false;
      return isExcluded(url.hostname, [domain]);
    }
    const target = new URL(value);
    if (target.username || target.password || target.hash || target.search) return false;
    target.hostname = stripRootDot(target.hostname);
    const path = target.pathname.replace(/\/+$/, "");
    return url.origin === target.origin && (url.pathname === path || url.pathname.startsWith(path + "/"));
  } catch { return false; }
}

/** 命中其中任意一条规则。黑名单、白名单共用同一套写法（见 matchesUrlRule）。 */
export const matchesUrlRules = (url: string, rules: string[]): boolean => rules.some(rule => matchesUrlRule(url, rule));
export const isUrlExcluded = matchesUrlRules;
