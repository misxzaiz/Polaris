/**
 * 极简 Markdown 渲染（无依赖）。
 *
 * 安全模型：所有文本先整体转义，再在转义后的文本上做有限的语法替换，
 * 因此不存在把模型输出的原始 HTML 放进页面的路径；链接只放行 http/https/mailto。
 *
 * 支持：代码块、行内代码、标题、粗体/斜体/删除线、链接、自动链接、
 * 有序/无序列表、引用、表格、段落内换行。
 */

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const FENCE_OPEN = /^\s*```([\w+-]*)\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const QUOTE = /^\s*>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function splitRow(line: string): string[] | null {
  const t = line.trim();
  if (!t.includes('|')) return null;
  const inner = t.startsWith('|') ? t.slice(1) : t;
  return inner.replace(/\|\s*$/, '').split('|').map((c) => c.trim());
}

function isSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function isTableStart(lines: string[], i: number): boolean {
  return i + 1 < lines.length && splitRow(lines[i]) !== null && isSeparator(lines[i + 1]);
}

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i];
  return FENCE_OPEN.test(l) || HEADING.test(l) || QUOTE.test(l) || LIST_ITEM.test(l) || isTableStart(lines, i);
}

function renderTable(lines: string[], i: number, blockIdx: number, anchors: boolean): { html: string; next: number } {
  const header = splitRow(lines[i]) ?? [];
  i += 2;
  const rows: string[][] = [];
  while (i < lines.length) {
    const row = splitRow(lines[i]);
    if (row === null) break;
    rows.push(row);
    i += 1;
  }
  const n = header.length;
  const cell = (tag: string, text: string) => `<${tag}>${inline(text)}</${tag}>`;
  const head = header.map((h) => cell('th', h)).join('');
  const body = rows
    .map((r) => `<tr>${Array.from({ length: n }, (_, k) => cell('td', r[k] ?? '')).join('')}</tr>`)
    .join('');
  const mb = anchors ? ` data-mb="${blockIdx}"` : '';
  return { html: `<div class="md-table-wrap"${mb}><table class="md-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`, next: i };
}

/** 行内语法。code span 先摘出来占位，避免其中的内容再被其它规则改写。 */
function inline(s: string): string {
  const codes: string[] = [];
  let t = esc(s).replace(/`([^`\n]+)`/g, (_m, c: string) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  t = t.replace(/(^|[\s(（])((?:https?:\/\/|mailto:)[^\s<）)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  t = t.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  t = t.replace(/(^|[\s(（*])\*([^*\n]+)\*(?=$|[\s).,;:!?，。；：！？）])/g, '$1<em>$2</em>');
  return t.replace(/\u0000(\d+)\u0000/g, (_m, n: string) => `<code>${codes[Number(n)] ?? ''}</code>`);
}

export function renderMarkdown(src: string, opts?: { blockAnchors?: boolean }): string {
  const anchors = !!opts?.blockAnchors;
  const mbAttr = (idx: number) => (anchors ? ` data-mb="${idx}"` : '');
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  let blockIdx = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i += 1; // 跳过收尾的 ```
      const lang = /^[a-z0-9+-]{1,20}$/i.test(fence[1]) ? ` data-lang="${fence[1]}"` : '';
      out.push(`<pre class="md-code"${mbAttr(blockIdx++)}${lang}><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      // 对话场景里一二级标题过大：统一降两级显示
      const lv = Math.min(h[1].length + 2, 6);
      out.push(`<h${lv} class="md-h"${mbAttr(blockIdx++)}>${inline(h[2])}</h${lv}>`);
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const t = renderTable(lines, i, blockIdx++, anchors);
      out.push(t.html);
      i = t.next;
      continue;
    }
    if (QUOTE.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) rows.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote class="md-quote"${mbAttr(blockIdx++)}>${inline(rows.join('\n')).replace(/\n/g, '<br>')}</blockquote>`);
      continue;
    }
    const li = LIST_ITEM.exec(line);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items: string[][] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]);
        if (m) {
          items.push([m[3]]);
          i += 1;
        } else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length) {
          items[items.length - 1].push(lines[i].trim()); // 缩进续行并入上一项
          i += 1;
        } else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(
        `<${tag} class="md-list"${mbAttr(blockIdx++)}>${items.map((it, liIdx) => `<li${anchors ? ` data-li="${liIdx}"` : ''}>${inline(it.join('\n')).replace(/\n/g, '<br>')}</li>`).join('')}</${tag}>`,
      );
      continue;
    }
    const para: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++]);
    out.push(`<p class="md-p"${mbAttr(blockIdx++)}>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
  }
  return out.join('');
}

export function codeBlocks(html: string): number {
  return (html.match(/class="md-code"/g) ?? []).length;
}

const CURSOR_SPAN = '<span class="pp-cursor" aria-hidden="true"></span>';

/**
 * 流式长文增量切块：按顶层空行（跳过未闭合围栏代码块）切分为「已定型前缀块 + 末尾活跃块」。
 * - renderMarkdown 无跨块回溯语法，前缀块一旦后方出现新顶层内容即永久定型，前端可按块 memo 跳过重复解析与语法高亮；
 * - 末尾非空块永远保留为 tail，确保流式光标内联贴附在最新内容末尾。
 */
export function splitMarkdownForStreaming(src: string): { settled: string[]; tail: string } {
  const norm = String(src ?? '').replace(/\r\n?/g, '\n');
  if (!norm) return { settled: [], tail: '' };
  const lines = norm.split('\n');
  const chunks: string[] = [];
  let buf: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      buf.push(line);
      if (FENCE_CLOSE.test(line)) inFence = false;
      continue;
    }
    if (FENCE_OPEN.test(line)) {
      inFence = true;
      buf.push(line);
      continue;
    }
    if (!line.trim()) {
      if (buf.length > 0) {
        chunks.push(buf.join('\n'));
        buf = [];
      }
      continue;
    }
    buf.push(line);
  }
  if (buf.length > 0) chunks.push(buf.join('\n'));

  if (chunks.length <= 1) {
    return { settled: [], tail: norm };
  }
  return {
    settled: chunks.slice(0, -1),
    tail: chunks[chunks.length - 1],
  };
}

/**
 * 把流式输入光标内联插入最后一个文字块级闭标签内部末尾，避免光标落在块级 <div> 外面强行独占一整行。
 * 若末尾是代码块等非行内文本容器，则不强行另起空行。
 */
export function attachInlineCursor(html: string): string {
  if (!html) return CURSOR_SPAN;
  const listMatch = /(<\/li>\s*<\/(?:ul|ol)>)\s*$/i.exec(html);
  if (listMatch && listMatch.index !== undefined) {
    return `${html.slice(0, listMatch.index)}${CURSOR_SPAN}${html.slice(listMatch.index)}`;
  }
  const m = /(<\/(?:p|h[1-6]|blockquote|td|th)>)\s*$/i.exec(html);
  if (m && m.index !== undefined) {
    return `${html.slice(0, m.index)}${CURSOR_SPAN}${html.slice(m.index)}`;
  }
  return html;
}
