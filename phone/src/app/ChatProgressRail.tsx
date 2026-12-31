/**
 * 极窄侧边对话进度条（ChatProgressRail）：
 * - 按「对话轮次（用户提问）」建锚点，叠加在 .pp-list-wrap 右缘内侧，零挤压正文宽度；
 * - 静默态 1.6s 后自动淡化为极细微点，滚动或触碰瞬间唤醒；
 * - 支持轻点直跳与纵向拖拽扫览（左侧磨砂预览浮签显示轮次序号、时间与提问摘录），松手平滑跳转并脉冲高亮目标消息；
 * - 避让 Android 全面屏右缘侧滑返回手势，不遮挡顶栏与底部「回到底部」胶囊。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { contentToText } from '../core/sessions.ts';
import type { Msg } from '../core/types.ts';

interface TurnNode {
  id: string;
  at: number;
  preview: string;
}

interface AnchorMetric {
  id: string;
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

export function ChatProgressRail({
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
    () =>
      messages
        .filter((m) => m.role === 'user')
        .map((m) => ({ id: m.id, at: m.at, preview: summarizeUserMsg(m) })),
    [messages],
  );

  const railRef = useRef<HTMLDivElement>(null);
  const metricsRef = useRef<AnchorMetric[]>([]);
  const ratiosRef = useRef<number[]>([]);
  const scrollableRef = useRef(false);
  /** 增量锚点：msgId → DOM 节点（含 null 结果，表示已确认卸载），turns 变化时轮换 */
  const domCacheRef = useRef<Map<string, HTMLElement | null>>(new Map());
  // turns 增删（新轮次落地 / 消息删除）时轮换缓存：只保留仍在场的 id，防止 Map 无限增长
  useEffect(() => {
    const cache = domCacheRef.current;
    if (!cache.size) return;
    const live = new Set(turns.map((t) => t.id));
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
  }, [turns]);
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
    // 第 5 批：增量锚点测量。整表 getBoundingClientRect 是 O(N) 强制回流，
    // 长会话（数百轮）流式期间反复全量测量是卡顿热点。改为：
    // - DOM 节点 Map 只建一次（id → node），增量轮换（新增的用户轮次才查询节点）；
    // - 已测锚点直接复用上次的 top（消息一旦落位，其文档流位置只有后续内容追加才会变，
    //   而追加只影响其后的锚点——用「新 top 不小于旧 top」的单调性兜底）；
    // - 只有找不到 DOM（消息被虚拟化/卸载）或新增轮次才走估算路径。
    const prev = metricsRef.current;
    const prevById = prev.length ? new Map(prev.map((m) => [m.id, m])) : null;
    const domQuery = (id: string): HTMLElement | null => {
      const hit = domCacheRef.current.get(id);
      if (hit !== undefined) return hit;
      const node = el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"][data-role="user"]`);
      domCacheRef.current.set(id, node);
      return node;
    };
    const raw: AnchorMetric[] = [];
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i];
      const old = prevById?.get(t.id);
      const dom = domQuery(t.id);
      const top = dom
        ? Math.max(0, Math.round(dom.getBoundingClientRect().top - listTop + el.scrollTop))
        : old
          ? old.top // 节点被卸载：沿用上次实测位置（流式追加只影响其后锚点，误差有界）
          : Math.round((i / Math.max(1, turns.length - 1)) * maxScroll);
      const ratio = Math.max(0, Math.min(1, top / denom));
      raw.push({ id: t.id, top, ratio });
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
}
