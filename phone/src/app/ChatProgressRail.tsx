/**
 * 极窄侧边对话进度条（ChatProgressRail）：
 * - 按「对话轮次（用户提问）」建锚点，叠加在 .pp-list-wrap 右缘内侧，零挤压正文宽度；
 * - 静默态 1.6s 后自动淡化为极细微点，滚动或触碰瞬间唤醒；
 * - 支持轻点直跳与纵向拖拽扫览（左侧磨砂预览浮签显示轮次序号、时间与提问摘录），松手跳转并脉冲高亮目标消息；
 * - 避让 Android 全面屏右缘侧滑返回手势，不遮挡顶栏与底部「回到底部」胶囊。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { contentToText } from '../core/sessions.ts';
import type { Msg } from '../core/types.ts';

interface TurnNode {
  id: string;
  at: number;
  index: number;
  preview: string;
}

interface AnchorMetric {
  top: number;
  ratio: number;
}

function fmtClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function summarizeUserMsg(m: Msg): string {
  if (typeof m.content === 'string') {
    const clean = m.content.replace(/\s+/g, ' ').trim();
    return clean ? clean.slice(0, 44) : '（空消息）';
  }
  const text = contentToText(m.content).replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 44);
  const hasImg = m.content.some((p) => p.type === 'image');
  const hasFile = m.content.some((p) => p.type === 'file');
  if (hasImg && hasFile) return '[图片与文件]';
  if (hasImg) return '[图片]';
  if (hasFile) return '[文件]';
  return '（消息）';
}

export const ChatProgressRail = memo(function ChatProgressRail({
  listRef,
  messages,
  disabled = false,
  onJumpToMessage,
}: {
  listRef: React.RefObject<HTMLDivElement | null>;
  messages: Msg[];
  disabled?: boolean;
  onJumpToMessage: (msgId: string) => void;
}): React.JSX.Element | null {
  const turns = useMemo<TurnNode[]>(
    () => messages.flatMap((m, index) => m.role === 'user'
      ? [{ id: m.id, at: m.at, index, preview: summarizeUserMsg(m) }]
      : []),
    [messages],
  );

  const railRef = useRef<HTMLDivElement>(null);
  const metricsRef = useRef<AnchorMetric[]>([]);
  const ratiosRef = useRef<number[]>([]);
  const scrollableRef = useRef(false);
  const wakeTimer = useRef<number | undefined>(undefined);
  const scrollRaf = useRef(0);

  const [scrollable, setScrollable] = useState(false);
  const [ratios, setRatios] = useState<number[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [awake, setAwake] = useState(false);
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);
  const [scrubPct, setScrubPct] = useState(0);

  const wake = useCallback(() => {
    setAwake(true);
    window.clearTimeout(wakeTimer.current);
    wakeTimer.current = window.setTimeout(() => setAwake(false), 1600);
  }, []);

  const syncActiveByScroll = useCallback(() => {
    const el = listRef.current;
    const ms = metricsRef.current;
    if (!el || ms.length === 0) return;
    // 取视口上 1/3 处作为阅读焦线，二分查找所属轮次
    const probe = el.scrollTop + Math.min(120, el.clientHeight * 0.28);
    let lo = 0;
    let hi = ms.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ms[mid].top <= probe) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    setActiveIdx(ans);
  }, [listRef]);

  const measure = useCallback(() => {
    const el = listRef.current;
    if (!el || disabled || turns.length < 3) {
      metricsRef.current = [];
      if (scrollableRef.current) {
        scrollableRef.current = false;
        setScrollable(false);
      }
      if (ratiosRef.current.length > 0) {
        ratiosRef.current = [];
        setRatios([]);
      }
      return;
    }
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (el.clientHeight < 220 || maxScroll <= 80) {
      metricsRef.current = [];
      if (scrollableRef.current) {
        scrollableRef.current = false;
        setScrollable(false);
      }
      if (ratiosRef.current.length > 0) {
        ratiosRef.current = [];
        setRatios([]);
      }
      return;
    }
    const listTop = el.getBoundingClientRect().top;
    const denom = Math.max(1, el.scrollHeight - 40);
    // 只遍历已挂载的用户节点与占位段。未读段内按消息顺序插值，页面展开后
    // 自动换成实测位置，避免为每条未挂载消息扫描整棵 DOM 或缓存过期空节点。
    const offset = el.scrollTop - listTop;
    const positions = new Map<string, number>();
    const pages = [];
    for (const node of el.querySelectorAll<HTMLElement>('[data-history-start], [data-role="user"][data-msg-id]')) {
      const rect = node.getBoundingClientRect();
      if (node.dataset.historyStart !== undefined) {
        pages.push({ start: Number(node.dataset.historyStart), end: Number(node.dataset.historyEnd), rect });
      } else if (node.dataset.msgId) {
        positions.set(node.dataset.msgId, rect.top);
      }
    }
    const raw: AnchorMetric[] = [];
    let pageIndex = 0;
    for (const t of turns) {
      while (pageIndex < pages.length && pages[pageIndex].end <= t.index) pageIndex++;
      const page = pages[pageIndex];
      const y = page && page.start <= t.index
        ? page.rect.top + page.rect.height * (t.index - page.start) / (page.end - page.start)
        : positions.get(t.id) ?? listTop;
      const top = Math.max(0, Math.round(y + offset));
      const ratio = Math.max(0, Math.min(1, top / denom));
      raw.push({ top, ratio });
    }
    // 保证最小视觉间隔防刻度粘连，同时尽量忠实反映各轮高度占比
    const n = raw.length;
    const minGap = n > 1 ? Math.min(0.06, 0.72 / (n - 1)) : 0;
    const adjusted = raw.map((r) => r.ratio);
    for (let i = 1; i < n; i++) {
      if (adjusted[i] < adjusted[i - 1] + minGap) adjusted[i] = adjusted[i - 1] + minGap;
    }
    const last = adjusted[n - 1] ?? 1;
    if (last > 1) {
      for (let i = 0; i < n; i++) adjusted[i] = adjusted[i] / last;
    }
    for (let i = 0; i < n; i++) raw[i].ratio = adjusted[i];

    metricsRef.current = raw;
    if (!scrollableRef.current) {
      scrollableRef.current = true;
      setScrollable(true);
    }
    // 仅当刻度位置实际偏移超过 0.2% 时才提交新数组，避免流式期间无意义的 React 重渲染
    const prevRatios = ratiosRef.current;
    let changed = prevRatios.length !== adjusted.length;
    if (!changed) {
      for (let i = 0; i < adjusted.length; i++) {
        if (Math.abs(prevRatios[i] - adjusted[i]) > 0.002) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      ratiosRef.current = adjusted;
      setRatios(adjusted);
    }
    syncActiveByScroll();
  }, [listRef, disabled, turns, syncActiveByScroll]);

  useEffect(() => {
    measure();
    const el = listRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const thread = el.querySelector('.pp-thread') ?? el;
    // 根因修复：流式输出时 thread 高度每帧增长，节流 ResizeObserver（250ms + rAF）避免逐帧全量 getBoundingClientRect 强制回流
    let timer: number | undefined;
    let raf = 0;
    let lastRun = Date.now();
    const scheduleMeasure = (): void => {
      if (timer !== undefined || raf) return;
      const wait = Math.max(0, 250 - (Date.now() - lastRun));
      const run = (): void => {
        timer = undefined;
        raf = window.requestAnimationFrame(() => {
          raf = 0;
          lastRun = Date.now();
          measure();
        });
      };
      if (wait === 0) run();
      else timer = window.setTimeout(run, wait);
    };
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(el);
    if (thread !== el) ro.observe(thread);
    return () => {
      ro.disconnect();
      if (timer !== undefined) window.clearTimeout(timer);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [measure, listRef]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onScroll = (): void => {
      wake();
      if (scrollRaf.current) return;
      scrollRaf.current = window.requestAnimationFrame(() => {
        scrollRaf.current = 0;
        syncActiveByScroll();
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (scrollRaf.current) window.cancelAnimationFrame(scrollRaf.current);
      scrollRaf.current = 0;
    };
  }, [listRef, syncActiveByScroll, wake]);

  useEffect(
    () => () => {
      window.clearTimeout(wakeTimer.current);
    },
    [],
  );

  const pickIndexByClientY = (clientY: number): { idx: number; pct: number } => {
    const rect = railRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0 || ratios.length === 0) return { idx: 0, pct: 0 };
    const pct = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < ratios.length; i++) {
      const d = Math.abs(ratios[i] - pct);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    return { idx: best, pct: ratios[best] ?? pct };
  };

  if (disabled || !scrollable || turns.length < 3) return null;

  const isDense = turns.length > 28;
  const shownIdx = scrubIdx !== null ? scrubIdx : activeIdx;
  const activeTurn = turns[shownIdx] ?? turns[0];
  const scrubbing = scrubIdx !== null;

  return (
    <div
      ref={railRef}
      className={`pp-rail${awake || scrubbing ? ' is-awake' : ''}${scrubbing ? ' is-scrub' : ''}`}
      data-testid="chat-progress-rail"
      role="slider"
      aria-label="对话轮次进度条"
      aria-valuemin={1}
      aria-valuemax={turns.length}
      aria-valuenow={shownIdx + 1}
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.stopPropagation();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        window.clearTimeout(wakeTimer.current);
        setAwake(true);
        const { idx, pct } = pickIndexByClientY(e.clientY);
        setScrubIdx(idx);
        setScrubPct(pct);
      }}
      onPointerMove={(e) => {
        if (scrubIdx === null) return;
        const { idx, pct } = pickIndexByClientY(e.clientY);
        if (idx !== scrubIdx) setScrubIdx(idx);
        setScrubPct(pct);
      }}
      onPointerUp={(e) => {
        if (scrubIdx === null) return;
        const { idx } = pickIndexByClientY(e.clientY);
        const target = turns[idx];
        setScrubIdx(null);
        wake();
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        if (target) onJumpToMessage(target.id);
      }}
      onPointerCancel={() => {
        setScrubIdx(null);
        wake();
      }}
    >
      <div className="pp-rail-track" aria-hidden="true">
        {isDense && <span className="pp-rail-line" />}
        {turns.map((t, i) => {
          const isCur = i === shownIdx;
          if (isDense && !isCur && i !== 0 && i !== turns.length - 1 && i % Math.ceil(turns.length / 18) !== 0) {
            return null;
          }
          const topPct = (ratios[i] ?? (i / Math.max(1, turns.length - 1))) * 100;
          return (
            <span
              key={t.id}
              className={`pp-rail-tick${isCur ? ' is-cur' : ''}`}
              style={{ top: `${topPct}%` }}
            />
          );
        })}
      </div>

      {scrubbing && activeTurn && (
        <div
          className="pp-rail-preview"
          data-testid="chat-rail-preview"
          style={{ top: `${Math.max(8, Math.min(92, scrubPct * 100))}%` }}
        >
          <div className="pp-rail-preview-meta">
            <strong>
              {shownIdx + 1} / {turns.length}
            </strong>
            <span>{fmtClock(activeTurn.at)}</span>
          </div>
          <div className="pp-rail-preview-text">{activeTurn.preview}</div>
        </div>
      )}
    </div>
  );
});
