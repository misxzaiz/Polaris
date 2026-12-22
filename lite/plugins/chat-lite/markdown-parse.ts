/**
 * Markdown 解析器（纯函数，无 React、无 DOM）。
 *
 * W1-L3 升级：
 * - 补齐嵌套列表（按前导缩进构建子树）、任务列表（`- [ ]` / `- [x]`）、安全图片（`![alt](url)`）；
 * - 继续保持安全底线：不产出任何 HTML 字符串，不放行 javascript:/data: 链接与图片。
 */

export type Inline =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'del'; children: Inline[] }
  | { type: 'link'; href: string; children: Inline[] }
  | { type: 'image'; src: string; alt: string }
  /** 非法/不安全的链接或图片：保留原文，不制造可点/可加载元素 */
  | { type: 'plain'; value: string };

export interface ListItem {
  children: Inline[];
  checked?: boolean;
  sublists?: Array<{ ordered: boolean; items: ListItem[] }>;
}

export type Block =
  | { type: 'code'; lang: string; value: string }
  | { type: 'heading'; level: number; children: Inline[] }
  | { type: 'hr' }
  | { type: 'quote'; children: Inline[] }
  | { type: 'list'; ordered: boolean; items: ListItem[] }
  | { type: 'table'; head: string[]; rows: string[][] }
  | { type: 'p'; children: Inline[] };

/** 只放行安全协议（避免 javascript: / data: 一类链接） */
export function safeHref(url: string): string | null {
  const u = url.trim();
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : null;
}

/** 图片安全地址：放行 http(s) 与同源相对路径（如 /api/img/...），拦截 javascript:/data: */
export function safeImageSrc(url: string): string | null {
  const u = url.trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  return null;
}

const RE_FENCE = /^\s{0,3}```(.*)$/;
const RE_FENCE_END = /^\s{0,3}```\s*$/;
const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const RE_HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const RE_TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const RE_QUOTE = /^\s{0,3}>\s?(.*)$/;
const RE_UL = /^(\s*)[-*+]\s+(.*)$/;
const RE_OL = /^(\s*)\d+[.)]\s+(.*)$/;
const RE_TASK = /^\[([ xX])\]\s+(.*)$/;

/** 行内解析：`code` / **粗** / __粗__ / *斜* / _斜_ / ~~删~~ / ![图](url) / [文本](链接) */
export function parseInline(text: string): Inline[] {
  const pattern =
    /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)|(!\[[^\]\n]*\]\([^)\s]+\))|(\[[^\]\n]*\]\([^)\s]+\))/g;
  const out: Inline[] = [];
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out.push({ type: 'text', value: text.slice(last, m.index) });
    const token = m[0];

    if (token.startsWith('`')) {
      out.push({ type: 'code', value: token.slice(1, -1) });
    } else if (token.startsWith('**') || token.startsWith('__')) {
      out.push({ type: 'strong', children: parseInline(token.slice(2, -2)) });
    } else if (token.startsWith('~~')) {
      out.push({ type: 'del', children: parseInline(token.slice(2, -2)) });
    } else if (token.startsWith('*') || token.startsWith('_')) {
      out.push({ type: 'em', children: parseInline(token.slice(1, -1)) });
    } else if (token.startsWith('![')) {
      const img = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token);
      const src = img ? safeImageSrc(img[2]) : null;
      if (img && src) out.push({ type: 'image', src, alt: img[1] });
      else out.push({ type: 'plain', value: token });
    } else {
      const link = /^\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token);
      const href = link ? safeHref(link[2]) : null;
      if (link && href) out.push({ type: 'link', href, children: parseInline(link[1]) });
      else out.push({ type: 'plain', value: token });
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push({ type: 'text', value: text.slice(last) });
  return out;
}

function indentWidth(raw: string): number {
  let n = 0;
  for (let i = 0; i < raw.length; i++) n += raw[i] === '\t' ? 2 : 1;
  return n;
}

interface ParsedListLine {
  indent: number;
  ordered: boolean;
  body: string;
}

function matchListLine(line: string): ParsedListLine | null {
  const ol = RE_OL.exec(line);
  if (ol) return { indent: indentWidth(ol[1]), ordered: true, body: ol[2] };
  const ul = RE_UL.exec(line);
  if (ul) return { indent: indentWidth(ul[1]), ordered: false, body: ul[2] };
  return null;
}

function makeListItem(body: string, ordered: boolean): ListItem {
  if (!ordered) {
    const task = RE_TASK.exec(body);
    if (task) {
      return {
        checked: task[1].toLowerCase() === 'x',
        children: parseInline(task[2]),
      };
    }
  }
  return { children: parseInline(body) };
}

/** 递归解析同组缩进列表（支持嵌套无序/有序混排与任务列表） */
function parseListGroup(
  lines: string[],
  startIndex: number,
  baseIndent: number,
  ordered: boolean,
): { items: ListItem[]; nextIndex: number } {
  const items: ListItem[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const m = matchListLine(lines[i]);
    if (!m) break;
    if (m.indent < baseIndent) break;
    if (m.indent === baseIndent) {
      // 同级换有序/无序类型：交由外层开启新列表块
      if (m.ordered !== ordered) break;
      items.push(makeListItem(m.body, m.ordered));
      i += 1;
      continue;
    }
    // 缩进更深 → 归属上一项的子列表
    if (items.length === 0) {
      items.push(makeListItem(m.body, m.ordered));
      i += 1;
      continue;
    }
    const sub = parseListGroup(lines, i, m.indent, m.ordered);
    const parent = items[items.length - 1];
    if (!parent.sublists) parent.sublists = [];
    parent.sublists.push({ ordered: m.ordered, items: sub.items });
    i = sub.nextIndex;
  }

  return { items, nextIndex: i };
}

/** 块级解析：按行扫描，块之间以空行/换类型为界 */
export function parseBlocks(src: string): Block[] {
  const lines = src.split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块：未闭合（流式中）→ 剩余全部并入代码块，内容不会来回跳变
    const fence = RE_FENCE.exec(line);
    if (fence) {
      const lang = fence[1].trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !RE_FENCE_END.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // 跳过闭合围栏（未闭合时已越界，循环自然结束）
      blocks.push({ type: 'code', lang, value: body.join('\n') });
      continue;
    }

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    const heading = RE_HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, children: parseInline(heading[2]) });
      i += 1;
      continue;
    }

    if (RE_HR.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // 表格（管道表）：表头行 + 分隔行（|---|---|）+ 数据行；流式中未闭合也能渐进渲染
    if (line.includes('|') && i + 1 < lines.length && RE_TABLE_SEP.test(lines[i + 1])) {
      const splitRow = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = splitRow(line);
      i += 2; // 跳过表头与分隔行
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: 'table', head, rows });
      continue;
    }

    if (RE_QUOTE.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && RE_QUOTE.test(lines[i])) {
        quote.push((RE_QUOTE.exec(lines[i]) as RegExpExecArray)[1]);
        i += 1;
      }
      blocks.push({ type: 'quote', children: parseInline(quote.join('\n')) });
      continue;
    }

    // 列表：支持多级缩进嵌套与任务复选框
    const listMatch = matchListLine(line);
    if (listMatch) {
      const parsed = parseListGroup(lines, i, listMatch.indent, listMatch.ordered);
      blocks.push({ type: 'list', ordered: listMatch.ordered, items: parsed.items });
      i = parsed.nextIndex;
      continue;
    }

    // 段落：吃到空行或下一个块级起始符为止
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      if (
        l.trim() === '' ||
        RE_FENCE.test(l) ||
        RE_HEADING.test(l) ||
        RE_HR.test(l) ||
        RE_QUOTE.test(l) ||
        matchListLine(l) !== null ||
        (l.includes('|') && i + 1 < lines.length && RE_TABLE_SEP.test(lines[i + 1]))
      ) break;
      para.push(l);
      i += 1;
    }
    // 防御：若首行即被判定为块级起始符（互斥漏判），至少前进一步避免死循环
    if (para.length === 0) {
      para.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'p', children: parseInline(para.join('\n')) });
  }

  return blocks;
}
