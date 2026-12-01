import path from "node:path";
import type { NoticeBlock, TableBlock, TableCell } from "@/lib/types";

/**
 * 列表页解析器。
 *
 * 华农各二级单位站点均基于 WebPlus CMS，但列表区模板差异很大：
 * 有的把日期放在 `<a>` 内，有的放在同级 `<li>` 的 `<span>` 里，
 * 有的把完整标题放在 `title` 属性而正文被截断。
 * 这里用「取文章链接所在的 li 块 → 在块内找日期与标题」的统一策略覆盖全部形态，
 * 并对第三方招聘系统（module 模板）单独处理。
 */

export interface ParsedItem {
  url: string;
  title: string;
  /** YYYY-MM-DD，解析不到为 null */
  date: string | null;
}

/** WebPlus 文章链接：/2026/1120/c1234a567890/page.htm */
const WEBPLUS_ART = /\/20\d{2}\/\d{4}\/c\d+a\d+\/page\.(?:htm|psp)/;
/** 招聘系统文章链接：/detail/news?id=1234 */
const MODULE_ART = /\/detail\/(?:news|notices?)\?id=\d+/;

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&lt;": "<",
  "&gt;": ">",
  "&ldquo;": "“",
  "&rdquo;": "”",
  "&mdash;": "—",
  "&hellip;": "…",
};

export function decodeText(s: string): string {
  return s
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? m)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const NAV_NOISE =
  /^(查看详情|更多|详情|联系我们|首页|上一页|下一页|尾页|English|学校主页|华农主页|网站首页|进入导航|管理登录|返回|打印|关闭|阅读全文)$/;

/** 北京时间今日 YYYY-MM-DD */
export function todayCstYmd(now = new Date()): string {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isValidYmd(y: number, mo: number, d: number): boolean {
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === mo && dt.getUTCDate() === d;
}

/** 从 WebPlus URL 路径提取 /YYYY/MMDD/ -> YYYY-MM-DD */
export function dateFromWebplusUrl(url: string): string | null {
  const m = url.match(/\/(20\d{2})\/(\d{2})(\d{2})\/c\d+a\d+\/page\./i);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!isValidYmd(y, mo, d)) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 从 URL 提取单站文章数字 ID（用于同日排序兜底：ID 越大越新） */
export function articleIdFromUrl(url: string): number {
  const m = url.match(/\/c\d+a(\d+)\/page\./i) ?? url.match(/[?&]id=(\d+)/i);
  return m ? Number(m[1]) || 0 : 0;
}

function dayNumFromYmd(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

/**
 * 结合列表文本日期与 WebPlus URL 路径日期，过滤未来日期并纠正多文章容器跨条目借用日期。
 */
export function resolveListItemDate(
  picked: string | null,
  urlDate: string | null,
  todayYmd: string,
): string | null {
  const validPicked = picked && picked <= todayYmd ? picked : null;
  const validUrl = urlDate && urlDate <= todayYmd ? urlDate : null;
  if (!validPicked) return validUrl;
  if (!validUrl) return validPicked;
  // 若列表周边拾取的日期与 URL 归档日相差超过 14 天，说明容器块跨了条目或抓到正文引用日期，优先信任 URL 归档日
  if (Math.abs(dayNumFromYmd(validPicked) - dayNumFromYmd(validUrl)) > 14) {
    return validUrl;
  }
  return validPicked;
}

function formatYmd(y: number, mo: number, d: number): string | null {
  if (!isValidYmd(y, mo, d)) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function matchDateInFragment(
  frag: string,
  { numericOnly = false }: { numericOnly?: boolean } = {},
): string | null {
  // 1) 常规数字分隔：2026-11-20 / 2026/11/20 / 2026.11.20（以及可选中文年月日）
  const re = numericOnly
    ? /(20\d{2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})/
    : /(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/;
  const m = frag.match(re);
  if (m) {
    const formatted = formatYmd(Number(m[1]), Number(m[2]), Number(m[3]));
    if (formatted) return formatted;
  }

  // 2) 拆分形态：<p>12</p><span>2026-11</span>（日与年月分处两个标签）
  const split = frag.match(
    /<(?:p|span|em|i|div|b|strong)[^>]*>\s*(\d{1,2})\s*<\/(?:p|span|em|i|div|b|strong)>[\s\S]{0,120}?(20\d{2})\s*[-/.年]\s*(\d{1,2})/,
  );
  if (split) {
    const formatted = formatYmd(Number(split[2]), Number(split[3]), Number(split[1]));
    if (formatted) return formatted;
  }

  // 3) 反向拆分：<span>2026-11</span> ... <p>12</p>
  const split2 = frag.match(
    /(20\d{2})\s*[-/.年]\s*(\d{1,2})[\s\S]{0,120}?<(?:p|span|em|i|div|b|strong)[^>]*>\s*(\d{1,2})\s*<\/(?:p|span|em|i|div|b|strong)>/,
  );
  if (split2) {
    const formatted = formatYmd(Number(split2[1]), Number(split2[2]), Number(split2[3]));
    if (formatted) return formatted;
  }

  return null;
}

/** 从列表条目文本块中提取真实发布日期（避开标题与摘要里的活动/截止/引用日期） */
function pickDate(block: string): string | null {
  // 1) 优先从显式日期容器 class 中取日期（支持日期被放在 <a> 内部的 <span> 中）
  const dateClassRe =
    /<(?:span|div|p|td|em|i|time|font|label)\b[^>]*class=['"][^'"]*\b(?:news_meta|news_date|arti_update|arti_time|pub(?:lish)?[_-]?time|date|rq|sj|time|meta)\b[^'"]*['"][^>]*>[\s\S]{0,200}?<\/(?:span|div|p|td|em|i|time|font|label)>/gi;
  let dm: RegExpExecArray | null;
  while ((dm = dateClassRe.exec(block))) {
    const hit = matchDateInFragment(dm[0]);
    if (hit) return hit;
  }

  // 2) 剥离 <a> 链接文本及常见列表摘要容器后再匹配外围日期（避免抓到正文首句「2026年10月19日下午…」）
  const outer = block
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(
      /<(?:p|div|span)\b[^>]*class=['"][^'"]*\b(?:news_text|summary|desc|intro|brief|excerpt|abstract|content)\b[^'"]*['"][^>]*>[\s\S]*?<\/(?:p|div|span)>/gi,
      " ",
    )
    .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, " ");
  const outerNumeric = matchDateInFragment(outer, { numericOnly: true });
  if (outerNumeric) return outerNumeric;
  const outerAny = matchDateInFragment(outer, { numericOnly: false });
  if (outerAny) return outerAny;

  // 3) 若外围完全没有日期，仅允许从 <a> 内部提取位于开头/结尾边界的纯数字日期（不匹配句子中间的「投稿截止时间2026年10月20日」）
  const aRe = /<a\b[^>]*>([\s\S]{0,400}?)<\/a>/gi;
  let am: RegExpExecArray | null;
  while ((am = aRe.exec(block))) {
    const plain = decodeText(am[1]);
    const edgeM = plain.match(
      /(?:^|[\s|·\-–—\[（(])(20\d{2})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})(?:$|[\s\]）)])/,
    );
    if (edgeM) {
      const formatted = formatYmd(Number(edgeM[1]), Number(edgeM[2]), Number(edgeM[3]));
      if (formatted) return formatted;
    }
  }

  return null;
}

/** WebPlus 常把标题重复两遍，折叠之 */
function collapseDuplicate(title: string): string {
  const n = title.length;
  if (n >= 12 && n % 2 === 0) {
    const half = title.slice(0, n / 2);
    if (title === half + half) return half;
  }
  // 「标题标题」但不严格等长的情况：首尾重复
  const mid = Math.floor(n / 2);
  for (let off = 0; off <= 2; off++) {
    const h = title.slice(0, mid - off);
    if (h.length > 8 && title.startsWith(h + h)) return h;
  }
  return title;
}

function normalizeTitle(raw: string): string {
  let t = decodeText(raw);
  // 去掉前缀日期
  t = t.replace(/^[\s|·\-–—]*20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?[\s|·\-–—]*/, "");
  // 去掉尾随日期
  t = t.replace(/[\s|·\-–—]*20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?[\s|·\-–—]*$/, "");
  t = t.replace(/^[\s|·\-–—]+|[\s|·\-–—]+$/g, "");
  return collapseDuplicate(t).trim();
}

/**
 * WebPlus / listing 模板：按 <li> 块解析。
 * 同时兜底处理「文章链接不在 li 内」的模板（直接取 a 及其邻近文本）。
 */
export function parseWebplusList(html: string, baseUrl: string): ParsedItem[] {
  const items: ParsedItem[] = [];
  const seen = new Set<string>();
  const todayYmd = todayCstYmd();

  const push = (rawHref: string, titleRaw: string, rawDate: string | null) => {
    let href = rawHref.trim();
    if (!href || /^(javascript|mailto|tel):/i.test(href)) return;
    try {
      href = new URL(href, baseUrl).href;
    } catch {
      return;
    }
    if (!WEBPLUS_ART.test(href)) return;
    const title = normalizeTitle(titleRaw);
    if (!title || title.length < 4 || NAV_NOISE.test(title)) return;
    if (seen.has(href)) return;
    seen.add(href);
    const resolvedDate = resolveListItemDate(rawDate, dateFromWebplusUrl(href), todayYmd);
    items.push({ url: href, title: title.slice(0, 180), date: resolvedDate });
  };

  // 策略一：li 块内解析（覆盖大多数模板）
  const liRe = /<li[\s>][\s\S]{0,3000}?<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRe.exec(html))) {
    collectFromBlock(m[0], push);
  }

  // 策略二：div / tr 块解析（图书馆等表格型列表）
  const blockRe = /<(div|tr)[\s>][\s\S]{0,3000}?<\/\1>/gi;
  while ((m = blockRe.exec(html))) {
    collectFromBlock(m[0], push);
  }

  // 策略三：兜底，直接扫描 a 标签并用紧邻上下文补日期
  const aRe = /<a[^>]+href=['"]([^'"]+)['"]([^>]*)>([\s\S]{0,400}?)<\/a>/gi;
  let a: RegExpExecArray | null;
  while ((a = aRe.exec(html))) {
    const href = a[1];
    if (!WEBPLUS_ART.test(href)) continue;
    const attrs = a[2] ?? "";
    const titleAttr = attrs.match(/\btitle=['"]([^'"]{4,300})['"]/i);
    const ctx = html.slice(Math.max(0, a.index - 120), Math.min(html.length, a.index + a[0].length + 220));
    push(href, titleAttr ? titleAttr[1] : (a[3] ?? ""), pickDate(ctx));
  }

  // 有日期的条目优先（导航链接通常没有日期），并严格按日期 DESC + 文章 ID DESC 排序，
  // 避免首页轮播/置顶旧闻或 2018 年侧栏导航把最新通知公告挤出前 N 条
  const dated = items.filter((i) => i.date);
  const pool = dated.length >= 3 ? dated : items;
  return [...pool].sort((x, y) => {
    const dx = x.date ?? "0000-00-00";
    const dy = y.date ?? "0000-00-00";
    if (dy !== dx) return dy.localeCompare(dx);
    return articleIdFromUrl(y.url) - articleIdFromUrl(x.url);
  });
}

/** 在一个容器块内找出所有文章链接并推送 */
function collectFromBlock(
  block: string,
  push: (href: string, title: string, date: string | null) => void,
) {
  // 用非贪婪匹配 href，允许 title 属性内含引号
  const aRe = /<a\s[^>]*?href=['"]([^'"]+)['"][^>]*>([\s\S]{0,400}?)<\/a>/gi;
  const matches: RegExpExecArray[] = [];
  let a: RegExpExecArray | null;
  while ((a = aRe.exec(block))) {
    if (WEBPLUS_ART.test(a[1])) matches.push(a);
  }
  if (matches.length === 0) return;

  if (matches.length === 1) {
    const m0 = matches[0];
    const titleAttr = m0[0].match(/\btitle=(['"])([\s\S]*?)\1/i);
    push(m0[1], titleAttr ? titleAttr[2] : (m0[2] ?? ""), pickDate(block));
    return;
  }

  // 多链接容器（如跨多条通知的大 div/tr）：逐条取链接紧邻局部窗口，禁止把首条日期广播给所有链接
  for (const m of matches) {
    const titleAttr = m[0].match(/\btitle=(['"])([\s\S]*?)\1/i);
    const winStart = Math.max(0, m.index - 80);
    const winEnd = Math.min(block.length, m.index + m[0].length + 140);
    const localCtx = block.slice(winStart, winEnd);
    push(m[1], titleAttr ? titleAttr[2] : (m[2] ?? ""), pickDate(localCtx));
  }
}

/** 第三方招聘系统模板：/detail/news?id=NNNN */
export function parseModuleList(html: string, baseUrl: string): ParsedItem[] {
  const items: ParsedItem[] = [];
  const seen = new Set<string>();

  // 栏目导航页（学校概况 / 部门概况 / 联系我们）不是通知，menu_id 落在这些值上
  const NAV_MENU_IDS = new Set(["1001", "1022", "1023", "1024"]);

  const liRe = /<li[\s>][\s\S]{0,2000}?<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRe.exec(html))) {
    const block = m[0];
    const aRe = /<a[^>]+href=['"]([^'"]*\/detail\/(?:news|notices?)\?[^'"]*)['"][^>]*>([\s\S]{0,300}?)<\/a>/gi;
    let a: RegExpExecArray | null;
    while ((a = aRe.exec(block))) {
      const rawHref = a[1];
      // 站外链接（如第三方求职平台）不纳入
      if (!/^(\/|https?:\/\/[a-z0-9.-]*jyzx\.scau\.edu\.cn)/i.test(rawHref)) continue;
      const menuId = rawHref.match(/[?&]menu_id=(\d+)/)?.[1];
      if (menuId && NAV_MENU_IDS.has(menuId)) continue;

      let href = rawHref;
      try {
        href = new URL(rawHref, baseUrl).href;
      } catch {
        continue;
      }
      const title = normalizeTitle(a[2] ?? "");
      if (!title || title.length < 4 || NAV_NOISE.test(title)) continue;
      if (NAV_TITLE.test(title)) continue;
      if (seen.has(href)) continue;
      seen.add(href);
      items.push({ url: href, title: title.slice(0, 180), date: pickDate(block) });
    }
  }
  return items;
}

/** 导航类标题，出现在列表里说明抓到的是栏目页而非文章 */
const NAV_TITLE =
  /^(学校概况|部门概况|学院概况|联系我们|首页|简介|机构设置|师资队伍|人才培养|招生就业|党建工作|学生工作|学科建设|科学研究|校友工作|English|宏志助航.*|基地介绍|新闻动态|师资介绍|学员风采|政策法规|办事指南|资料下载)$/;

export interface ExtractedAttachmentRef {
  name: string;
  url: string;
  embedded?: boolean;
}

const ATTACHMENT_EXT_RE =
  /\.(pdf|ofd|docx?|docm|wps|rtf|odt|xlsx?|xlsm|xlsb|csv|tsv|ods|et|pptx?|pptm|ppsx|dps|odp|txt|md|zip|rar|7z)(?:$|[?#])/i;
const WEBPAGE_EXT_RE =
  /\.(?:htm|html|jsp|jspx|asp|aspx|php|shtml|do|action)(?:$|[?#])/i;
const SKIP_IMG_RE =
  /^(data:|about:|javascript:)|(\/_ueditor\/themes\/|\/(spacer|blank|pixel|icon(?:[_-][a-z0-9]+)?|arrow|dot|loading|logo)\b|\.(ico)(?:$|\?))/i;

const INVALID_ATTR_VALUE_RE = /^(?:undefined|null|none|false|true|nan|#)$/i;

function resolveAssetUrl(raw: string, baseUrl?: string): string | null {
  const clean = raw.trim().replace(/&amp;/g, "&");
  if (!clean || INVALID_ATTR_VALUE_RE.test(clean) || /^(javascript|mailto|tel|data):/i.test(clean)) {
    return null;
  }
  let resolved: string;
  if (baseUrl) {
    try {
      resolved = new URL(clean, baseUrl).href;
    } catch {
      return null;
    }
  } else if (/^https?:\/\//i.test(clean)) {
    resolved = clean;
  } else {
    return null;
  }
  if (/\/(?:undefined|null)(?:$|[?#])/i.test(resolved)) return null;
  return resolved;
}

/** 按优先级挑出合法的图片地址，过滤 WebPlus 常见的 `original-src="undefined"` 占位值 */
function pickValidImgSrc(attrs: string): string | null {
  const candidates = [
    attrs.match(/\bdata-original-src=['"]([^'"]+)['"]/i)?.[1],
    attrs.match(/\boriginal-src=['"]([^'"]+)['"]/i)?.[1],
    attrs.match(/\boriginal=['"]([^'"]+)['"]/i)?.[1],
    attrs.match(/\bdata-src=['"]([^'"]+)['"]/i)?.[1],
    attrs.match(/\bsrc=['"]([^'"]+)['"]/i)?.[1],
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const clean = raw.trim().replace(/&amp;/g, "&");
    if (!clean || INVALID_ATTR_VALUE_RE.test(clean)) continue;
    if (!clean.includes("/") && !clean.includes(".")) continue;
    if (SKIP_IMG_RE.test(clean)) continue;
    return clean;
  }
  return null;
}

/** 提取 `sudyfile-attr="{'title':'...'}"` 内的真实文件名 */
function extractSudyTitle(attrs: string): string | null {
  const attrM = attrs.match(/\bsudyfile-attr=(['"])([\s\S]*?)\1/i);
  if (!attrM) return null;
  const titleM = attrM[2].match(/['"]?title['"]?\s*:\s*(['"])([\s\S]*?)\1/i);
  if (!titleM) return null;
  const t = decodeText(titleM[2]);
  return t.length >= 2 ? t : null;
}

/** 判断一段文字是否仅由附件文件名清单组成（而非真实通知正文） */
export function isAttachmentOnlyText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const extTail =
    /\.(?:pdf|ofd|docx?|docm|wps|rtf|odt|xlsx?|xlsm|xlsb|csv|tsv|ods|et|pptx?|pptm|ppsx|dps|odp|txt|zip|rar|7z)/i;
  if (!new RegExp(`${extTail.source}\\s*$`, "i").test(trimmed)) return false;
  const parts = trimmed
    .split(new RegExp(`(?<=${extTail.source})\\s+`, "i"))
    .filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    if (!new RegExp(`${extTail.source}$`, "i").test(part)) return false;
    const base = part
      .replace(/^(?:附件|附表)\s*[0-9一二三四五六七八九十]*\s*[:：.]?\s*/, "")
      .replace(new RegExp(`${extTail.source}$`, "i"), "")
      .trim();
    if (!base || base.length > 90 || /[。！？；\n]/.test(base)) return false;
    if ((base.match(/[,，]/g) ?? []).length > 1) return false;
    if (/^(?:请|现将|根据|按照|各位|各班|详情请|点击)/.test(base)) return false;
    return true;
  });
}

/** 平衡定位闭合标签（支持 nested `<div>` / `<table>`） */
export function findBalancedTagClose(
  html: string,
  innerStart: number,
  tagName: string,
): { innerEnd: number; closeEnd: number } | null {
  let depth = 1;
  const tagRe = new RegExp(`</?${tagName}\\b[^>]*>`, "gi");
  tagRe.lastIndex = innerStart;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(html))) {
    if (tm[0].startsWith("</")) {
      depth--;
      if (depth === 0) {
        return { innerEnd: tm.index, closeEnd: tm.index + tm[0].length };
      }
    } else if (!tm[0].endsWith("/>")) {
      depth++;
    }
  }
  return null;
}

/** 提取独立顶层 `<tr>`（自动跳过嵌套子表里的 `<tr>`） */
function extractTopLevelTrs(tableHtml: string): string[] {
  const trs: string[] = [];
  const openRe = /<(table|tr)\b([^>]*)>/gi;
  const firstOpen = /<table\b[^>]*>/i.exec(tableHtml);
  let pos = firstOpen ? firstOpen.index + firstOpen[0].length : 0;

  while (pos < tableHtml.length) {
    openRe.lastIndex = pos;
    const m = openRe.exec(tableHtml);
    if (!m) break;
    const tag = m[1].toLowerCase();
    const openEnd = m.index + m[0].length;
    if (m[0].endsWith("/>")) {
      pos = openEnd;
      continue;
    }
    if (tag === "table") {
      const sub = findBalancedTagClose(tableHtml, openEnd, "table");
      pos = sub ? sub.closeEnd : openEnd;
      continue;
    }
    const close = findBalancedTagClose(tableHtml, openEnd, "tr");
    if (!close) {
      pos = openEnd;
      continue;
    }
    trs.push(tableHtml.slice(openEnd, close.innerEnd));
    pos = close.closeEnd;
  }
  return trs;
}

/** 解析 HTML `<table>` 为结构化 `TableBlock`，自动跳过 1 列布局壳表与纯图片排版表 */
export function parseHtmlTable(tableHtml: string): TableBlock | null {
  const capM = tableHtml.match(/<caption\b[^>]*>([\s\S]*?)<\/caption>/i);
  let caption = capM ? decodeText(capM[1]) : undefined;
  if (caption && caption.length === 0) caption = undefined;

  const trs = extractTopLevelTrs(tableHtml);
  if (trs.length < 2) return null;

  const parsedRows: { cells: TableCell[]; isFirstRowClass: boolean; hasTh: boolean }[] = [];

  for (const trInner of trs) {
    // 跳过内嵌子表以免污染文本
    const cleanedTr = trInner.replace(/<table\b[\s\S]*?<\/table>/gi, " ");
    const cellRe = /<(t[dh])\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    const cells: TableCell[] = [];
    let hasTh = false;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(cleanedTr))) {
      const tag = cm[1].toLowerCase();
      const attrs = cm[2] ?? "";
      const rawCell = cm[3]
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<\/(?:p|div|li)>/gi, " ");
      const text = decodeText(rawCell);
      const rowSpan = Math.max(
        1,
        Number(attrs.match(/\browspan=['"]?(\d+)/i)?.[1] ?? "1") || 1,
      );
      const colSpan = Math.max(
        1,
        Number(attrs.match(/\bcolspan=['"]?(\d+)/i)?.[1] ?? "1") || 1,
      );
      if (tag === "th") hasTh = true;
      cells.push({
        text,
        ...(tag === "th" ? { header: true } : {}),
        ...(rowSpan > 1 ? { rowSpan } : {}),
        ...(colSpan > 1 ? { colSpan } : {}),
      });
    }
    const nonEmpty = cells.some((c) => c.text.length > 0);
    const hasRowSpan = cells.some((c) => (c.rowSpan ?? 1) > 1);
    if (!nonEmpty && !hasRowSpan) continue;
    parsedRows.push({ cells, isFirstRowClass: false, hasTh });
  }

  if (parsedRows.length < 2) return null;
  if (!parsedRows.some((r) => r.cells.length >= 2)) return null;

  const totalChars = parsedRows
    .flatMap((r) => r.cells)
    .reduce((sum, c) => sum + c.text.length, 0);
  if (totalChars < 6) return null;

  // 若首行是跨多列的整行大标题（如「xx汇总表」），吸收为 caption
  if (
    parsedRows.length >= 3 &&
    parsedRows[0].cells.length === 1 &&
    (parsedRows[0].cells[0].colSpan ?? 1) >= 2 &&
    parsedRows[0].cells[0].text
  ) {
    if (!caption) caption = parsedRows[0].cells[0].text;
    parsedRows.shift();
  }

  const hasThead = /<thead\b/i.test(tableHtml);
  const firstTrHasClass = /<tr\b[^>]*class=['"][^'"]*\bfirstRow\b/i.test(trs[0] ?? "");
  const row0 = parsedRows[0];
  const row0ShortLabels =
    row0.cells.length >= 2 &&
    row0.cells.every(
      (c) => c.text.length > 0 && c.text.length <= 24 && !/[。！？；\n]/.test(c.text),
    );
  const firstRowIsHeader =
    hasThead || firstTrHasClass || row0.hasTh || row0ShortLabels;

  if (firstRowIsHeader) {
    row0.cells = row0.cells.map((c) => ({ ...c, header: true }));
    // 若首行有跨行表头（rowSpan === 2）且第 2 行也是纯短标签，把第 2 行一并标为 header
    if (
      parsedRows.length >= 3 &&
      row0.cells.some((c) => (c.rowSpan ?? 1) >= 2) &&
      parsedRows[1].cells.every(
        (c) =>
          c.text.length > 0 && c.text.length <= 20 && !/[。！？；\n]/.test(c.text),
      )
    ) {
      parsedRows[1].cells = parsedRows[1].cells.map((c) => ({ ...c, header: true }));
    }
  }

  const rows = parsedRows.slice(0, 120).map((r) => r.cells);
  const hasSpans = rows.some((r) =>
    r.some((c) => (c.rowSpan ?? 1) > 1 || (c.colSpan ?? 1) > 1),
  );
  const headers = firstRowIsHeader
    ? rows[0].map((c, idx) => c.text || `列${idx + 1}`)
    : [];

  return {
    type: "table",
    ...(caption ? { caption } : {}),
    headers,
    ...(hasSpans ? { hasSpans: true } : {}),
    rows,
  };
}

/** 平衡标签截取 `<div ...>...</div>`，避免正文内嵌子 div 时提前截断 */
function extractBalancedDiv(html: string, openRe: RegExp): string | null {
  const openM = openRe.exec(html);
  if (!openM) return null;
  const innerStart = openM.index + openM[0].length;
  const close = findBalancedTagClose(html, innerStart, "div");
  if (close) return html.slice(innerStart, close.innerEnd);
  return html.slice(innerStart, Math.min(html.length, innerStart + 40000));
}

function isGenericHeading(text: string): boolean {
  const t = text.trim();
  if (t.length < 4) return true;
  if (NAV_NOISE.test(t) || NAV_TITLE.test(t)) return true;
  if (/^(?:学校主页|华南农业大学|华农主页|网站首页|首页|主站|欢迎访问)$/.test(t)) {
    return true;
  }
  if (
    /^华南农业大学[\u4e00-\u9fa5]{1,18}(?:学院|处|部|馆|中心|研究院|委员会|办公室|网)$/.test(
      t,
    )
  ) {
    return true;
  }
  return false;
}

/** 文章页正文抽取（WebPlus 的 .wp_articlecontent / v_news_content） */
export function extractArticle(
  html: string,
  articleUrl?: string,
): {
  paragraphs: string[];
  blocks: NoticeBlock[];
  images: string[];
  cover: string | null;
  attachments: ExtractedAttachmentRef[];
  summary: string;
  publishedAt: string | null;
  venue: string | null;
  startsAt: string | null;
  /** 页面自身的标题，用于校验列表标题是否对得上 */
  pageTitle: string | null;
  /** 页面中提取到的所有有效标题候选（含专用文章标题 class、非导航 h1、<title>） */
  candidateTitles: string[];
} {
  const BODY_CONTAINER_PATTERNS = [
    /<div\b[^>]*class=['"][^'"]*\bwp_articlecontent\b[^'"]*['"][^>]*>/i,
    /<div\b[^>]*id=['"]v_news_content['"][^>]*>/i,
    /<div\b[^>]*class=['"][^'"]*\barticle-content\b[^'"]*['"][^>]*>/i,
    /<div\b[^>]*class=['"][^'"]*\bread-content\b[^'"]*['"][^>]*>/i,
  ];
  let bodyStartIdx = -1;
  for (const re of BODY_CONTAINER_PATTERNS) {
    const m = re.exec(html);
    if (m && (bodyStartIdx < 0 || m.index < bodyStartIdx)) {
      bodyStartIdx = m.index;
    }
  }
  const metaScope = html.slice(0, bodyStartIdx > 0 ? bodyStartIdx : Math.min(html.length, 12000));

  const body =
    extractBalancedDiv(html, BODY_CONTAINER_PATTERNS[0]) ??
    extractBalancedDiv(html, BODY_CONTAINER_PATTERNS[1]) ??
    extractBalancedDiv(html, BODY_CONTAINER_PATTERNS[2]) ??
    extractBalancedDiv(html, BODY_CONTAINER_PATTERNS[3]) ??
    "";

  const paragraphs: string[] = [];
  const blocks: NoticeBlock[] = [];
  const images: string[] = [];
  const seenPara = new Set<string>();
  const seenImg = new Set<string>();

  const extractImagesFromFragment = (frag: string) => {
    const imgRe = /<img\b([^>]+)>/gi;
    let im: RegExpExecArray | null;
    while ((im = imgRe.exec(frag))) {
      const attrs = im[1];
      const src = pickValidImgSrc(attrs);
      if (!src) continue;
      // 跳过明显小图标（width < 48 或 height < 48）
      const wM = attrs.match(/\bwidth=['"]?(\d+)/i);
      const hM = attrs.match(/\bheight=['"]?(\d+)/i);
      if ((wM && Number(wM[1]) > 0 && Number(wM[1]) < 48) || (hM && Number(hM[1]) > 0 && Number(hM[1]) < 48)) {
        continue;
      }
      const abs = resolveAssetUrl(src, articleUrl);
      if (!abs || seenImg.has(abs)) continue;
      seenImg.add(abs);
      const alt = decodeText(attrs.match(/\balt=['"]([^'"]*)['"]/i)?.[1] ?? "");
      images.push(abs);
      blocks.push({ type: "image", src: abs, originalSrc: abs, alt: alt || undefined });
    }
  };

  // 按顺序扫描正文段落、标题、列表项、图片与内嵌 HTML 表格
  const tokenStartRe = /<(table|p|h[1-6]|li|img)\b([^>]*)>/gi;
  const TABLE_CAPTION_RE =
    /(?:汇总表|推荐表|一览表|明细表|安排表|公示表|名单表?|日程表?|信息表|统计表|成绩表|一览|汇总|公示)$/;
  let pos = 0;

  while (pos < body.length) {
    tokenStartRe.lastIndex = pos;
    const m = tokenStartRe.exec(body);
    if (!m) break;

    const tag = m[1].toLowerCase();
    const openEnd = m.index + m[0].length;

    if (tag === "img") {
      extractImagesFromFragment(m[0]);
      pos = Math.max(pos + 1, openEnd);
      continue;
    }

    if (m[0].endsWith("/>")) {
      pos = Math.max(pos + 1, openEnd);
      continue;
    }

    if (tag === "table") {
      const close = findBalancedTagClose(body, openEnd, "table");
      if (!close) {
        pos = Math.max(pos + 1, openEnd);
        continue;
      }
      const tableHtml = body.slice(m.index, close.closeEnd);
      const tbl = parseHtmlTable(tableHtml);
      if (tbl) {
        // 若表格紧跟在独立短表题段落之后，吸收为 table.caption 并移除重复文本块
        const lastBlk = blocks[blocks.length - 1];
        if (
          !tbl.caption &&
          lastBlk?.type === "text" &&
          lastBlk.text.length <= 50 &&
          TABLE_CAPTION_RE.test(lastBlk.text)
        ) {
          tbl.caption = lastBlk.text;
          blocks.pop();
          if (paragraphs[paragraphs.length - 1] === lastBlk.text) {
            paragraphs.pop();
          }
        }
        blocks.push(tbl);
        pos = Math.max(pos + 1, close.closeEnd);
      } else {
        // 纯布局壳表或图片排版容器：退回扫描其内部段落与图片
        pos = Math.max(pos + 1, openEnd);
      }
      continue;
    }

    const closeIdx = body.toLowerCase().indexOf(`</${tag}>`, openEnd);
    if (closeIdx < 0) {
      pos = Math.max(pos + 1, openEnd);
      continue;
    }
    const inner = body.slice(openEnd, closeIdx);
    // 若外层容器（如 li/p）里面直接包着 table 或嵌套同级块，深入内部解析
    if (/<table\b/i.test(inner) || (tag === "li" && /<(?:p|li)\b/i.test(inner))) {
      pos = Math.max(pos + 1, openEnd);
      continue;
    }

    const minLen = /^h[1-6]$/.test(tag) ? 4 : 8;
    const t = decodeText(inner);
    if (t.length >= minLen && !/^(分享到|上一条|下一条|返回列表|打印|关闭)/.test(t)) {
      const key = t.replace(/\s+/g, "");
      if (!seenPara.has(key)) {
        seenPara.add(key);
        paragraphs.push(t);
        blocks.push({ type: "text", text: t });
      }
    }
    extractImagesFromFragment(inner);
    pos = Math.max(pos + 1, closeIdx + tag.length + 3);
  }

  const hasTableBlock = blocks.some((b) => b.type === "table");
  if (paragraphs.length === 0 && !hasTableBlock) {
    const plain = decodeText(body);
    if (plain.length > 20) {
      const snippet = plain.slice(0, 2000);
      paragraphs.push(snippet);
      blocks.unshift({ type: "text", text: snippet });
    }
  }

  // 附件与内嵌 PDF 播放器提取：优先提取 wp_pdf_player / pdfsrc / iframe PDF，其次普通 <a> 附件
  const attachments: ExtractedAttachmentRef[] = [];
  const seenAtt = new Set<string>();
  const attSearchScope = body || html;

  const pushAttachment = (
    rawHref: string,
    candidateName: string | null,
    embedded = false,
  ) => {
    const absUrl = resolveAssetUrl(rawHref, articleUrl);
    if (!absUrl || seenAtt.has(absUrl)) return;
    seenAtt.add(absUrl);
    let name = decodeText(candidateName || "");
    if (!name || name.length < 2) {
      try {
        name = decodeURIComponent(path.posix.basename(new URL(absUrl).pathname));
      } catch {
        name = embedded ? "正文文档.pdf" : "附件";
      }
    }
    attachments.push({ name, url: absUrl, ...(embedded ? { embedded: true } : {}) });
  };

  const pdfPlayerRe = /<[a-z0-9]+\b([^>]*\b(?:data-)?pdfsrc=['"]([^'"]+)['"][^>]*)>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pdfPlayerRe.exec(attSearchScope))) {
    const attrs = pm[1];
    const rawPdf = pm[2];
    if (!/\.pdf(?:$|[?#])|\/_upload\/article\/files\//i.test(rawPdf)) continue;
    const titleAttr = attrs.match(/\btitle=(['"])([\s\S]*?)\1/i)?.[2];
    pushAttachment(rawPdf, extractSudyTitle(attrs) || titleAttr || null, true);
  }

  const embedPdfRe =
    /<(?:iframe|embed)\b([^>]*\bsrc=['"]([^'"]+)['"][^>]*)>|<object\b([^>]*\bdata=['"]([^'"]+)['"][^>]*)>/gi;
  let em: RegExpExecArray | null;
  while ((em = embedPdfRe.exec(attSearchScope))) {
    const attrs = em[1] ?? em[3] ?? "";
    const rawSrc = em[2] ?? em[4] ?? "";
    if (!/\.pdf(?:$|[?#])/i.test(rawSrc)) continue;
    const titleAttr = attrs.match(/\btitle=(['"])([\s\S]*?)\1/i)?.[2];
    pushAttachment(rawSrc, extractSudyTitle(attrs) || titleAttr || null, true);
  }

  const attRe = /<a\b([^>]+?)href=['"]([^'"]+)['"]([^>]*)>([\s\S]{0,300}?)<\/a>/gi;
  let am: RegExpExecArray | null;
  while ((am = attRe.exec(attSearchScope))) {
    const attrs = `${am[1]} ${am[3]}`;
    const rawHref = am[2];
    if (WEBPAGE_EXT_RE.test(rawHref) || /\/infoplus\/form\//i.test(rawHref)) continue;
    const isUploadFile = /\/_upload\/article\/files\//i.test(rawHref);
    if (!ATTACHMENT_EXT_RE.test(rawHref) && !isUploadFile) continue;
    const titleAttr = attrs.match(/\btitle=(['"])([\s\S]*?)\1/i)?.[2];
    const innerText = decodeText(am[4]);
    pushAttachment(
      rawHref,
      extractSudyTitle(attrs) || innerText || titleAttr || null,
      false,
    );
  }

  // 发布时间：仅从 <meta>、明确发布日期 class 块或带「发布时间/发布日期」标签的头部元信息提取，
  // 严禁在头部 HTML 中无标签盲搜任意日期（避免把导语日期/年份配置/页头日期当发布日）
  const todayYmd = todayCstYmd();
  const cleanMetaScope = metaScope.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ");

  const metaTagRe =
    /<meta\b[^>]*(?:name=['"](?:PubDate|publishdate|pubdate)['"]|property=['"]article:published_time['"])[^>]*>/gi;
  let metaTagDate: RegExpMatchArray | null = null;
  let mtm: RegExpExecArray | null;
  while ((mtm = metaTagRe.exec(metaScope))) {
    const content = mtm[0].match(/\bcontent=['"]([^'"]+)['"]/i)?.[1];
    if (!content) continue;
    const hit = content.match(
      /(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[T\s]+(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?/,
    );
    if (hit) {
      metaTagDate = hit;
      break;
    }
  }

  const specificMetaBlocks: string[] = [];
  const specificMetaRe =
    /<(span|div|p|time|li)\b[^>]*class=['"][^'"]*\b(?:arti_update|arti_time|publish[_-]?time|pubtime|news_date|article[_-]?date|post[_-]?date)\b[^'"]*['"][^>]*>/gi;
  let smm: RegExpExecArray | null;
  while ((smm = specificMetaRe.exec(html))) {
    const openEnd = smm.index + smm[0].length;
    const close = findBalancedTagClose(html, openEnd, smm[1]);
    specificMetaBlocks.push(
      close
        ? html.slice(smm.index, close.closeEnd)
        : html.slice(smm.index, Math.min(html.length, openEnd + 240)),
    );
  }

  const containerMetaBlocks: string[] = [];
  const containerMetaRe =
    /<(span|div|p|ul)\b[^>]*class=['"][^'"]*\b(?:arti_metas|article[_-]?meta|news[_-]?meta|info_meta)\b[^'"]*['"][^>]*>/gi;
  let cmm: RegExpExecArray | null;
  while ((cmm = containerMetaRe.exec(html))) {
    const openEnd = cmm.index + cmm[0].length;
    const close = findBalancedTagClose(html, openEnd, cmm[1]);
    containerMetaBlocks.push(
      close
        ? html.slice(cmm.index, close.closeEnd)
        : html.slice(cmm.index, Math.min(html.length, openEnd + 600)),
    );
  }

  const allMetaBlocksText = `${specificMetaBlocks.join("\n")}\n${containerMetaBlocks.join("\n")}`;
  const dtStrictInMeta = `${allMetaBlocksText}\n${cleanMetaScope}`.match(
    /(?:发布时间|发布日期|发表时间|发表日期|上传时间|更新日期|发布于)\s*[:：]?\s*(?:<\/?[^>]*>\s*)*(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[T\s]+(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?/,
  );
  const dtLooseInBlocks = allMetaBlocksText.match(
    /(?:日\s*期|时\s*间)\s*[:：]\s*(?:<\/?[^>]*>\s*)*(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[T\s]+(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?/,
  );
  const classDateM = specificMetaBlocks
    .join("\n")
    .match(
      /(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[T\s]+(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?)?/,
    );
  const src = metaTagDate ?? dtStrictInMeta ?? dtLooseInBlocks ?? classDateM;
  const rawPubYmd = src
    ? formatYmd(Number(src[1]), Number(src[2]), Number(src[3]))
    : null;
  const rawPubClock =
    src?.[4] !== undefined && Number(src[4]) <= 23 && Number(src[5]) <= 59
      ? `T${String(src[4]).padStart(2, "0")}:${src[5]}:${src[6] ? String(src[6]).padStart(2, "0") : "00"}`
      : "";
  // 拦截落在未来的误解析发布日期
  const publishedAt =
    rawPubYmd && rawPubYmd <= todayYmd ? `${rawPubYmd}${rawPubClock}` : null;

  const cleanedBody = decodeText(body)
    .replace(/(?<=\d)\s+(?=\d)/g, "")
    .replace(/(\d)\s+([年月日时分秒])/g, "$1$2")
    .replace(/([年月日])\s+(\d)/g, "$1$2");

  // 活动地点（仅在明确标签后取值，先解开 HTML 标签再匹配，避免 <span> 打断）
  const venueM = cleanedBody.match(
    /(?:活动地点|举办地点|会议地点|报告地点|讲座地点|地\s*点)\s*[:：]\s*([^\n，。；;]{2,36})/,
  );
  const venue = venueM ? venueM[1].trim() : null;

  /**
   * 活动开始时间。
   * 依次尝试两种可信形态，避免把正文里任意「日期 + 数字」误判成活动时间：
   *   1) 明确标签：「活动时间：2026年11月20日 15:00」
   *   2) 时间区间：「2026年11月20日（周五）15:00-16:30」
   */
  const startsAt = (() => {
    const labelRe =
      /(?:活动时间|报告时间|讲座时间|会议时间|举办时间|开始时间|时\s*间)\s*[:：]\s*(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?\s*(?:[（(][^)）]{0,12}[)）])?\s*(上午|下午|晚上|晚)?\s*(\d{1,2})\s*[:：点时]\s*(\d{2})/;
    const rangeRe =
      /(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?\s*(?:[（(][^)）]{0,12}[)）])?\s*(上午|下午|晚上|晚)?\s*(\d{1,2})\s*[:：点时]\s*(\d{2})\s*[-–—~至]\s*\d{1,2}\s*[:：点时]\s*\d{2}/;

    const build = (m: RegExpMatchArray | null): string | null => {
      if (!m) return null;
      let hh = Number(m[5]);
      const mm = m[6];
      if ((m[4] === "下午" || m[4] === "晚上" || m[4] === "晚") && hh >= 1 && hh <= 11) hh += 12;
      if (m[4] === "凌晨" && hh === 12) hh = 0;
      if (hh > 23 || Number(mm) > 59) return null;
      return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}T${String(hh).padStart(2, "0")}:${mm}:00+08:00`;
    };

    return build(cleanedBody.match(labelRe)) ?? build(cleanedBody.match(rangeRe));
  })();

  const firstTable = blocks.find((b) => b.type === "table");
  const summary =
    paragraphs[0]?.slice(0, 120) ??
    firstTable?.caption?.slice(0, 120) ??
    firstTable?.headers.join(" / ").slice(0, 120) ??
    "";

  // 页面候选标题：优先专用文章标题 class，其次非导航/非站名的 <h1>，再次清洗后的 <title>
  const candidateTitles: string[] = [];
  const seenTitles = new Set<string>();
  const pushCandidateTitle = (raw: string) => {
    const clean = decodeText(raw);
    if (!isGenericHeading(clean) && !seenTitles.has(clean)) {
      seenTitles.add(clean);
      candidateTitles.push(clean);
    }
  };

  const titleClassRe =
    /<(?:h[1-3]|div|span|p)\b[^>]*class=['"][^'"]*\b(?:arti_title|article[_-]title|news[_-]title|wp_title|con_title|detail[_-]title)\b[^'"]*['"][^>]*>([\s\S]{0,400}?)<\/(?:h[1-3]|div|span|p)>/gi;
  let tcm: RegExpExecArray | null;
  while ((tcm = titleClassRe.exec(html))) {
    pushCandidateTitle(tcm[1]);
  }

  const h1Re = /<h1\b[^>]*>([\s\S]{0,300}?)<\/h1>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = h1Re.exec(html))) {
    const inner = hm[1];
    // 跳过仅包含回首页/主站导航链接的 <h1>（如材料与化学工程学院页头的 <h1><a href="...">学校主页</a></h1>）
    if (
      /^\s*<a\b[^>]*href=['"](?:https?:\/\/[^/]+\/?|\/|\/index\.htm[^'"]*|index\.htm[^'"]*)['"][^>]*>[\s\S]*<\/a>\s*$/i.test(
        inner,
      )
    ) {
      continue;
    }
    pushCandidateTitle(inner);
  }

  const titleRaw = decodeText(html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)?.[1] ?? "");
  // <title> 常带「_站点名」或「-学院全称」后缀
  const titleClean = titleRaw
    .replace(/\s*[_|｜]\s*[^_|｜]{2,28}$/, "")
    .replace(/\s+-\s+[^-]{2,28}$/, "")
    .trim();
  pushCandidateTitle(titleClean);

  const pageTitle = candidateTitles[0] ?? null;

  return {
    paragraphs: paragraphs.slice(0, 16),
    blocks: blocks.slice(0, 64),
    images: images.slice(0, 16),
    cover: images[0] ?? null,
    attachments: attachments.slice(0, 8),
    summary,
    publishedAt,
    venue,
    startsAt,
    pageTitle,
    candidateTitles,
  };
}

/** 标题相似度：用于判断列表标题与文章页标题是否指向同一篇 */
export function titleMatches(listTitle: string, pageTitle: string): boolean {
  const norm = (s: string) =>
    s
      .replace(/[\s\u3000]/g, "")
      .replace(/[「」『』【】《》""''（）()［］\[\]—–\-·、，,。.：:；;！!？?…]/g, "")
      .toLowerCase();
  const a = norm(listTitle);
  const b = norm(pageTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  // 一方包含另一方（列表标题常被截断）
  if (a.length >= 6 && b.includes(a)) return true;
  if (b.length >= 6 && a.includes(b)) return true;
  // 前缀重合度
  const n = Math.min(a.length, b.length);
  let same = 0;
  while (same < n && a[same] === b[same]) same++;
  return same / n >= 0.7;
}

/** 按模板分发 */
export function parseListByTemplate(
  template: "webplus" | "listing" | "module",
  html: string,
  baseUrl: string,
): ParsedItem[] {
  if (template === "module") return parseModuleList(html, baseUrl);
  return parseWebplusList(html, baseUrl);
}
