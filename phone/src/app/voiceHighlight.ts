/**
 * L2/L3 句子级高亮 + Android 原生词级高亮（tts-range）+ 舒适区自动滚动 + 点击位置解析器。
 *
 * - 优先使用浏览器原生 CSS Custom Highlight API（::highlight(pp-tts) 与 ::highlight(pp-tts-word)），
 *   零 DOM 拆分、零 React 重渲染，不破坏选字复制/代码块工具栏/长按菜单；
 * - 旧 WebView 或「段落高亮」模式平滑降级为 .pp-tts-block 柔和底色；
 * - 滚动遵循 18%~56% 舒适带策略；用户一碰 .pp-list 滑动即让出滚动权，不抢用户滚动条。
 */
import { findHistoryMessage, scrollHistoryTo } from './historyScroll.ts';
import type { SpeechUnit } from '../core/speech-units.ts';
import type { TtsHighlightMode } from '../core/tts.ts';

const SENT_HL = 'pp-tts';
const WORD_HL = 'pp-tts-word';
const BLOCK_CLASS = 'pp-tts-block';
const MSG_CLASS = 'pp-tts-msg';

type FollowCb = (following: boolean) => void;

export class PhoneVoiceHighlighter {
  private activeBlockEl: HTMLElement | null = null;
  private activeMsgEl: HTMLElement | null = null;
  private activeSentenceBaseIdx = -1;
  private activeUnit: SpeechUnit | null = null;
  private activeMode: TtsHighlightMode = 'sentence';
  private autoScroll = true;
  private followMode: 'auto' | 'manual' = 'auto';
  private programmaticUntil = 0;
  private listEl: HTMLElement | null = null;
  private followCbs = new Set<FollowCb>();
  private scrollLockCb?: (locked: boolean) => void;

  private onUserGesture = () => {
    if (this.followMode === 'auto') this.setFollow('manual');
  };

  private onListScroll = () => {
    if (Date.now() < this.programmaticUntil) return;
    if (this.followMode === 'auto') this.setFollow('manual');
  };

  setScrollLockCallback(cb: (locked: boolean) => void): void {
    this.scrollLockCb = cb;
  }

  setAutoScroll(enabled: boolean): void {
    this.autoScroll = enabled;
    if (!enabled) this.scrollLockCb?.(false);
    else if (this.followMode === 'auto' && this.activeMsgEl) this.scrollLockCb?.(true);
  }

  isFollowing(): boolean {
    return this.followMode === 'auto';
  }

  onFollowChange(cb: FollowCb): () => void {
    this.followCbs.add(cb);
    return () => { this.followCbs.delete(cb); };
  }

  private setFollow(mode: 'auto' | 'manual'): void {
    if (this.followMode === mode) return;
    this.followMode = mode;
    this.scrollLockCb?.(mode === 'auto' && this.autoScroll && !!this.activeMsgEl);
    for (const cb of this.followCbs) {
      try { cb(mode === 'auto'); } catch { /* ignore */ }
    }
  }

  private bindList(): HTMLElement | null {
    const el = this.activeMsgEl?.closest<HTMLElement>('.pp-list') ?? null;
    if (el === this.listEl) return el;
    this.unbindList();
    if (!el) return null;
    this.listEl = el;
    el.addEventListener('touchstart', this.onUserGesture, { passive: true });
    el.addEventListener('wheel', this.onUserGesture, { passive: true });
    el.addEventListener('scroll', this.onListScroll, { passive: true });
    return el;
  }

  private unbindList(): void {
    if (!this.listEl) return;
    this.listEl.removeEventListener('touchstart', this.onUserGesture);
    this.listEl.removeEventListener('wheel', this.onUserGesture);
    this.listEl.removeEventListener('scroll', this.onListScroll);
    this.listEl = null;
  }

  private findUnitElements(unit: SpeechUnit): { msgEl: HTMLElement | null; blockEl: HTMLElement | null } {
    const list = document.querySelector<HTMLElement>(`.pp-list[data-session-id="${CSS.escape(unit.sessionId)}"]`);
    const msgEl = list && findHistoryMessage(list, unit.messageId);
    if (!msgEl) return { msgEl: null, blockEl: null };
    const tbEl = msgEl.querySelector<HTMLElement>(`[data-tb="${unit.textBlockIdx}"]`) ?? msgEl;
    let blockEl = tbEl.querySelector<HTMLElement>(`[data-mb="${unit.mdBlockIdx}"]`);
    if (blockEl && typeof unit.listItemIdx === 'number' && unit.listItemIdx >= 0) {
      const li = blockEl.querySelector<HTMLElement>(`[data-li="${unit.listItemIdx}"]`);
      if (li) blockEl = li;
    }
    if (!blockEl) blockEl = tbEl;
    return { msgEl, blockEl };
  }

  private createRangeByCharOffsets(container: HTMLElement, startIdx: number, endIdx: number): Range | null {
    if (endIdx <= startIdx) return null;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let off = 0;
    let sNode: Text | null = null;
    let sOff = 0;
    let eNode: Text | null = null;
    let eOff = 0;
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const t = n as Text;
      const len = t.data.length;
      if (!sNode && off + len > startIdx) {
        sNode = t;
        sOff = Math.max(0, startIdx - off);
      }
      if (sNode && off + len >= endIdx) {
        eNode = t;
        eOff = Math.max(0, Math.min(len, endIdx - off));
        break;
      }
      off += len;
    }
    if (!sNode || !eNode) return null;
    const range = document.createRange();
    try {
      range.setStart(sNode, sOff);
      range.setEnd(eNode, eOff);
      return range;
    } catch {
      return null;
    }
  }

  private setCssHighlight(name: string, range: Range | null): void {
    try {
      const hlMap = (globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
      const Ctor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
      if (!hlMap) return;
      if (!range || !Ctor) { hlMap.delete(name); return; }
      hlMap.set(name, new Ctor(range));
    } catch { /* fallback to block class */ }
  }

  clear(): void {
    if (this.activeBlockEl) {
      this.activeBlockEl.classList.remove(BLOCK_CLASS);
      this.activeBlockEl = null;
    }
    if (this.activeMsgEl) {
      this.activeMsgEl.classList.remove(MSG_CLASS);
      this.activeMsgEl = null;
    }
    this.activeSentenceBaseIdx = -1;
    this.activeUnit = null;
    this.setCssHighlight(SENT_HL, null);
    this.setCssHighlight(WORD_HL, null);
    this.scrollLockCb?.(false);
  }

  dispose(): void {
    this.clear();
    this.unbindList();
    this.followMode = 'auto';
  }

  highlightAndScroll(unit: SpeechUnit, mode: TtsHighlightMode, forceScroll = false): void {
    this.clear();
    this.activeUnit = unit;
    this.activeMode = mode;
    const { msgEl, blockEl } = this.findUnitElements(unit);
    if (!msgEl || !blockEl) return;

    this.activeMsgEl = msgEl;
    this.activeBlockEl = blockEl;
    let range: Range | null = null;

    if (mode !== 'off') {
      msgEl.classList.add(MSG_CLASS);
      blockEl.classList.add(BLOCK_CLASS);
      if (mode === 'sentence') {
        const full = blockEl.textContent ?? '';
        const probe = Math.max(0, unit.charStart - 12);
        let idx = full.indexOf(unit.rawText, probe);
        if (idx < 0) idx = full.indexOf(unit.rawText);
        if (idx < 0) {
          const shortKey = unit.rawText.slice(0, Math.min(20, unit.rawText.length)).trim();
          if (shortKey.length >= 2) idx = full.indexOf(shortKey, probe);
          if (idx < 0 && shortKey.length >= 2) idx = full.indexOf(shortKey);
        }
        if (idx >= 0) {
          this.activeSentenceBaseIdx = idx;
          range = this.createRangeByCharOffsets(blockEl, idx, Math.min(full.length, idx + unit.rawText.length));
          this.setCssHighlight(SENT_HL, range);
        }
      }
    }

    if (forceScroll) this.setFollow('auto');
    if (this.autoScroll && (forceScroll || this.followMode === 'auto')) {
      this.scrollLockCb?.(true);
      this.scrollIntoComfortZone(range ?? blockEl, forceScroll);
    }
  }

  /** Android 原生 TTS onRangeStart 词级渐进增强高亮 */
  applyNativeWordRange(start: number, end: number): void {
    if (this.activeMode !== 'sentence' || !this.activeBlockEl || this.activeSentenceBaseIdx < 0 || !this.activeUnit) return;
    if (end <= start) return;
    const fullLen = (this.activeBlockEl.textContent ?? '').length;
    const absStart = Math.min(fullLen, this.activeSentenceBaseIdx + start);
    const absEnd = Math.min(fullLen, this.activeSentenceBaseIdx + end);
    const range = this.createRangeByCharOffsets(this.activeBlockEl, absStart, absEnd);
    if (range) this.setCssHighlight(WORD_HL, range);
  }

  snapBack(): void {
    if (!this.activeUnit) return;
    this.setFollow('auto');
    this.highlightAndScroll(this.activeUnit, this.activeMode, true);
  }

  private scrollIntoComfortZone(target: Range | HTMLElement, force: boolean): void {
    const list = this.bindList();
    if (!list) return;
    const lRect = list.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    if (!lRect.height || (!tRect.height && !tRect.width)) return;

    const relTop = tRect.top - lRect.top;
    const relBottom = tRect.bottom - lRect.top;
    const topBand = lRect.height * 0.18;
    const bottomBand = lRect.height * 0.56;
    if (!force && relTop >= topBand && relBottom <= bottomBand) return;

    const targetTop = Math.max(0, list.scrollTop + (relTop - lRect.height * 0.30));
    this.programmaticUntil = Date.now() + 650;
    scrollHistoryTo(list, targetTop);
  }
}

/** 解析用户在消息区点击/双击的位置，映射回 { messageId, textBlockIdx, mdBlockIdx, listItemIdx, charOffset } */
export function resolveClickToSpeechAnchor(
  target: EventTarget | null,
  clientX: number,
  clientY: number,
): { messageId: string; textBlockIdx: number; mdBlockIdx: number; listItemIdx?: number; charOffset: number } | null {
  if (!(target instanceof Element)) return null;
  if (target.closest('button, a, input, textarea, select, .pp-actions, .pp-asst-foot, .md-code-head, .pp-process, .pp-tool')) return null;

  const msgEl = target.closest<HTMLElement>('[data-msg-id]');
  if (!msgEl) return null;
  const messageId = msgEl.getAttribute('data-msg-id') || '';
  if (!messageId) return null;

  const tbEl = target.closest<HTMLElement>('[data-tb]');
  const textBlockIdx = tbEl ? Number(tbEl.getAttribute('data-tb') ?? 0) || 0 : 0;
  const mbEl = target.closest<HTMLElement>('[data-mb]');
  const mdBlockIdx = mbEl ? Number(mbEl.getAttribute('data-mb') ?? 0) || 0 : 0;
  const liEl = target.closest<HTMLElement>('[data-li]');
  const listItemIdx = liEl ? Number(liEl.getAttribute('data-li')) : undefined;

  const scope = liEl ?? mbEl ?? tbEl ?? msgEl;
  let charOffset = 0;
  try {
    const doc = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    let hitNode: Node | null = null;
    let hitOff = 0;
    if (typeof doc.caretPositionFromPoint === 'function') {
      const p = doc.caretPositionFromPoint(clientX, clientY);
      if (p) { hitNode = p.offsetNode; hitOff = p.offset; }
    } else if (typeof doc.caretRangeFromPoint === 'function') {
      const r = doc.caretRangeFromPoint(clientX, clientY);
      if (r) { hitNode = r.startContainer; hitOff = r.startOffset; }
    }
    if (hitNode && scope.contains(hitNode)) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      let acc = 0;
      let n: Node | null;
      while ((n = walker.nextNode())) {
        if (n === hitNode) { charOffset = acc + hitOff; break; }
        acc += (n as Text).data.length;
      }
    }
  } catch { /* fallback 0 */ }

  return { messageId, textBlockIdx, mdBlockIdx, listItemIdx, charOffset };
}
