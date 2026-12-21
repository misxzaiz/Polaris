/**
 * 消息正文 → SpeechUnit[] 统一切分器（与 src/core/markdown.ts 块序 1:1 对齐）。
 *
 * 关键保证：
 * - parseBlocksForSpeech 的块识别顺序完全镜像 renderMarkdown（code / heading / table / quote / list / p），
 *   使 SpeechUnit.mdBlockIdx 与渲染层 DOM 的 [data-mb="i"]（及列表 [data-li="j"]）精确对齐；
 * - rawText 与 DOM textContent 对齐（用于 CSS Custom Highlight API 精准建 Range 与原生词级 onRangeStart 偏移映射）；
 * - speakText 应用语音清洗策略（代码块策略、表格/场景标记过滤、自定义发音替换）。
 */
import type { Msg } from './types.ts';
import { contentToText } from './sessions.ts';
import { groupBlocksForDisplay } from './blocks.ts';
import { extractInlineFollowup } from './followup.ts';
import type { TtsCodeBlockPolicy, TtsReplacementRule } from './tts.ts';

export interface SpeechBuildOptions {
  includeUser?: boolean;
  codeBlockPolicy?: TtsCodeBlockPolicy;
  skipTables?: boolean;
  skipSceneTags?: boolean;
  customReplacements?: TtsReplacementRule[];
  maxUnitChars?: number;
  showIntermediateText?: boolean;
}

export interface SpeechUnit {
  id: string;
  sessionId: string;
  messageId: string;
  role: 'user' | 'assistant';
  textBlockIdx: number;
  mdBlockIdx: number;
  listItemIdx?: number;
  sentIdx: number;
  /** 与渲染层 DOM textContent 对齐的原始可见句文本（用于高亮 Range 与原生词偏移） */
  rawText: string;
  /** 实际送给 TTS 的朗读文本 */
  speakText: string;
  charStart: number;
  charEnd: number;
  isParagraphEnd: boolean;
}

interface SimpleMdBlock {
  type: 'code' | 'heading' | 'table' | 'quote' | 'list' | 'p';
  text?: string;
  lang?: string;
  items?: string[];
}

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

/** 顺序与块索引严格镜像 src/core/markdown.ts 的 renderMarkdown() */
export function parseMdBlocksForSpeech(src: string): SimpleMdBlock[] {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: SimpleMdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang: fence[1] || '', text: code.join('\n') });
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ type: 'heading', text: h[2] });
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const rows: string[] = [lines[i]];
      i += 2;
      while (i < lines.length && splitRow(lines[i]) !== null) rows.push(lines[i++]);
      blocks.push({ type: 'table', text: rows.join('\n') });
      continue;
    }
    if (QUOTE.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) rows.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push({ type: 'quote', text: rows.join('\n') });
      continue;
    }
    const li = LIST_ITEM.exec(line);
    if (li) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]);
        if (m) {
          items.push(m[3]);
          i += 1;
        } else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length) {
          items[items.length - 1] = `${items[items.length - 1]}\n${lines[i].trim()}`;
          i += 1;
        } else break;
      }
      blocks.push({ type: 'list', items });
      continue;
    }
    const para: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++]);
    blocks.push({ type: 'p', text: para.join('\n') });
  }
  return blocks;
}

/** 剥离行内 Markdown 语法，产出与 DOM textContent 一致的可见文字 */
export function stripInlineMarkdown(text: string): string {
  let s = String(text ?? '');
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '$1');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  s = s.replace(/__([^_\n]+)__/g, '$1');
  s = s.replace(/~~([^~\n]+)~~/g, '$1');
  s = s.replace(/(^|[\s(（*])\*([^*\n]+)\*(?=$|[\s).,;:!?，。；：！？）])/g, '$1$2');
  return s;
}

export function cleanForSpeak(text: string, opts: SpeechBuildOptions): string {
  let s = String(text ?? '');
  if (opts.skipSceneTags !== false) {
    s = s.replace(/\[\[\s*场景图\s*[:：][^\]]*\]\]/g, ' ');
  }
  s = s.replace(/https?:\/\/\S+/g, ' 链接 ');
  if (Array.isArray(opts.customReplacements)) {
    for (const rule of opts.customReplacements) {
      if (!rule?.pattern) continue;
      try {
        s = s.replace(new RegExp(rule.pattern, 'g'), String(rule.replace ?? ''));
      } catch { /* ignore invalid regex */ }
    }
  }
  return s.replace(/\s+/g, ' ').trim();
}

export function splitVisibleIntoSentences(
  visibleText: string,
  maxChars = 260,
): Array<{ rawText: string; charStart: number; charEnd: number }> {
  const src = String(visibleText ?? '');
  if (!src.trim()) return [];
  const out: Array<{ rawText: string; charStart: number; charEnd: number }> = [];
  const re = /[^。！？!?；;\n]+[。！？!?；;…]*\n?|\n+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const seg = m[0];
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const leadWs = seg.indexOf(trimmed);
    const absStart = m.index + Math.max(0, leadWs);
    if (trimmed.length <= maxChars) {
      out.push({ rawText: trimmed, charStart: absStart, charEnd: absStart + trimmed.length });
    } else {
      let pos = 0;
      while (pos < trimmed.length) {
        let end = Math.min(trimmed.length, pos + maxChars);
        if (end < trimmed.length) {
          const slice = trimmed.slice(pos, end);
          const cut = Math.max(slice.lastIndexOf('，'), slice.lastIndexOf(','), slice.lastIndexOf('、'), slice.lastIndexOf(' '));
          if (cut > maxChars * 0.4) end = pos + cut + 1;
        }
        const piece = trimmed.slice(pos, end).trim();
        if (piece) {
          const off = trimmed.indexOf(piece, pos);
          const pStart = absStart + (off >= 0 ? off : pos);
          out.push({ rawText: piece, charStart: pStart, charEnd: pStart + piece.length });
        }
        pos = end;
      }
    }
  }
  return out;
}

/** 提取一条 Msg 在界面上实际渲染的可见正文块列表（与 MessageItem.tsx 口径一致） */
export function extractVisibleTextBlocks(msg: Msg, opts?: { showIntermediateText?: boolean }): string[] {
  if (msg.role === 'user') {
    const t = contentToText(msg.content).trim();
    return t ? [t] : [];
  }
  if (msg.blocks && msg.blocks.length > 0) {
    const cleaned = msg.blocks
      .map((b) => (b.type === 'text' ? { ...b, text: extractInlineFollowup(b.text).cleanText } : b))
      .filter((b) => b.type !== 'text' || !!b.text);
    const groups = groupBlocksForDisplay(cleaned, { showIntermediateText: opts?.showIntermediateText ?? true });
    const texts: string[] = [];
    for (const g of groups) {
      if (g.kind === 'text' && g.text.trim()) {
        texts.push(g.text);
      }
    }
    if (texts.length > 0) return texts;
  }
  const raw = typeof msg.content === 'string' ? msg.content : contentToText(msg.content);
  const clean = extractInlineFollowup(raw).cleanText;
  return clean.trim() ? [clean] : [];
}

export function buildMessageSpeechUnits(
  sessionId: string,
  msg: Msg,
  opts: SpeechBuildOptions = {},
): SpeechUnit[] {
  if (msg.role !== 'user' && msg.role !== 'assistant') return [];
  if (msg.role === 'user' && !opts.includeUser) return [];
  const maxChars = Math.max(60, Math.min(1000, opts.maxUnitChars ?? 240));
  const textBlocks = extractVisibleTextBlocks(msg, { showIntermediateText: opts.showIntermediateText });
  if (textBlocks.length === 0) return [];

  const units: SpeechUnit[] = [];
  const pushSentences = (
    tbIdx: number,
    mbIdx: number,
    rawBlock: string,
    listItemIdx?: number,
    speakOverride?: string,
  ) => {
    if (speakOverride) {
      const sp = cleanForSpeak(speakOverride, opts);
      if (!sp) return;
      units.push({
        id: `${msg.id}:${tbIdx}:${mbIdx}:${listItemIdx ?? -1}:0`,
        sessionId,
        messageId: msg.id,
        role: msg.role === 'user' ? 'user' : 'assistant',
        textBlockIdx: tbIdx,
        mdBlockIdx: mbIdx,
        listItemIdx,
        sentIdx: 0,
        rawText: rawBlock.slice(0, 80),
        speakText: sp,
        charStart: 0,
        charEnd: Math.min(rawBlock.length, 80),
        isParagraphEnd: true,
      });
      return;
    }
    const visible = msg.role === 'user' ? rawBlock : stripInlineMarkdown(rawBlock);
    const sents = splitVisibleIntoSentences(visible, maxChars);
    sents.forEach((s, si) => {
      const sp = cleanForSpeak(s.rawText, opts);
      if (!sp) return;
      units.push({
        id: `${msg.id}:${tbIdx}:${mbIdx}:${listItemIdx ?? -1}:${si}`,
        sessionId,
        messageId: msg.id,
        role: msg.role === 'user' ? 'user' : 'assistant',
        textBlockIdx: tbIdx,
        mdBlockIdx: mbIdx,
        listItemIdx,
        sentIdx: si,
        rawText: s.rawText,
        speakText: sp,
        charStart: s.charStart,
        charEnd: s.charEnd,
        isParagraphEnd: si === sents.length - 1,
      });
    });
  };

  textBlocks.forEach((tb, tbIdx) => {
    if (msg.role === 'user') {
      pushSentences(tbIdx, 0, tb);
      return;
    }
    const blocks = parseMdBlocksForSpeech(tb);
    blocks.forEach((b, mbIdx) => {
      if (b.type === 'code') {
        const policy = opts.codeBlockPolicy ?? 'announce';
        if (policy === 'skip') return;
        if (policy === 'announce') {
          const langLabel = b.lang ? `${b.lang} ` : '';
          pushSentences(tbIdx, mbIdx, b.text ?? '', undefined, `此处有一段${langLabel}代码，已略过。`);
          return;
        }
        pushSentences(tbIdx, mbIdx, b.text ?? '');
        return;
      }
      if (b.type === 'table') {
        if (opts.skipTables !== false) {
          pushSentences(tbIdx, mbIdx, b.text ?? '', undefined, '此处有一个表格。');
          return;
        }
        pushSentences(tbIdx, mbIdx, (b.text ?? '').replace(/\|/g, '，'));
        return;
      }
      if (b.type === 'list' && Array.isArray(b.items)) {
        b.items.forEach((item, li) => pushSentences(tbIdx, mbIdx, item, li));
        return;
      }
      if (b.text) pushSentences(tbIdx, mbIdx, b.text);
    });
  });

  return units;
}

export function buildSessionSpeechUnits(
  sessionId: string,
  messages: Msg[],
  opts: SpeechBuildOptions = {},
): SpeechUnit[] {
  const out: SpeechUnit[] = [];
  for (const m of messages) {
    out.push(...buildMessageSpeechUnits(sessionId, m, opts));
  }
  return out;
}
