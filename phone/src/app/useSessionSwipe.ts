/**
 * 输入条隐形横滑切会话手势（useSessionSwipe）：
 * 零常驻占位；在输入区左右横滑时，显示顶缘进度线与目标会话胶囊，过阈值释放即无感切换相邻会话。
 * 多窗口轮播模式下切换目标严格按 windowedSessionIds 自身固定顺序（与 pager 格序 100% 一致）；
 * 无多窗口集合时回退为会话全表相邻（行为兜底，单格退化场景与旧版一致）。
 */
import { useMemo, useRef, useState, type TouchEvent } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import type { SessionMeta } from '../core/types.ts';

const THRESHOLD_PX = 64;

export interface SwipePreview {
  dir: 'prev' | 'next';
  progress: number;
  targetTitle: string;
  ready: boolean;
}

export function useSessionSwipe() {
  const sessions = useStore(app.store, (s) => s.sessions);
  const windowedIds = useStore(app.store, (s) => s.windowedSessionIds);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const [swipe, setSwipe] = useState<SwipePreview | null>(null);
  const startRef = useRef<{ x: number; y: number; locked: 'x' | 'y' | null } | null>(null);
  const targetRef = useRef<string | null>(null);

  // 多窗口模式：导航序列严格按 windowedSessionIds 固定顺序映射，不按 updatedAt 重排
  const navList = useMemo<SessionMeta[]>(() => {
    if (windowedIds.length > 1) {
      const byId = new Map(sessions.map((s) => [s.id, s] as const));
      const ordered = windowedIds.map((id) => byId.get(id)).filter((s): s is SessionMeta => !!s);
      if (ordered.length > 1) return ordered;
    }
    return sessions;
  }, [sessions, windowedIds]);

  const curIdx = sessionId ? navList.findIndex((s) => s.id === sessionId) : -1;

  const onTouchStart = (e: TouchEvent): void => {
    cancel();
    if (e.touches.length !== 1 || navList.length < 2 || window.getSelection()?.toString() ||
        (e.target as Element).closest('textarea,input,button,select,[contenteditable],[role="dialog"],[role="menu"],.pp-attach-strip')) return;
    const t = e.touches[0];
    startRef.current = { x: t.clientX, y: t.clientY, locked: null };
    targetRef.current = null;
  };

  const onTouchMove = (e: TouchEvent): void => {
    const st = startRef.current;
    if (!st || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - st.x;
    const dy = t.clientY - st.y;
    if (!st.locked) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      st.locked = Math.abs(dx) > Math.abs(dy) * 1.35 ? 'x' : 'y';
    }
    if (st.locked !== 'x') return;
    // 向右滑切上一条，向左滑切下一条
    const dir: 'prev' | 'next' = dx > 0 ? 'prev' : 'next';
    const nextIdx =
      curIdx < 0
        ? dir === 'next'
          ? 0
          : navList.length - 1
        : dir === 'prev'
          ? curIdx - 1
          : curIdx + 1;
    const target = navList[nextIdx];
    if (!target) {
      targetRef.current = null;
      setSwipe(null);
      return;
    }
    const progress = Math.min(1, Math.abs(dx) / THRESHOLD_PX);
    targetRef.current = progress >= 1 ? target.id : null;
    setSwipe({ dir, progress, targetTitle: target.title, ready: progress >= 1 });
  };

  const cancel = (): void => {
    startRef.current = null;
    targetRef.current = null;
    setSwipe(null);
  };
  const onTouchEnd = (): void => {
    const tid = targetRef.current;
    startRef.current = null;
    targetRef.current = null;
    setSwipe(null);
    if (tid) void app.selectSession(tid);
  };

  return {
    swipe,
    swipeHandlers: {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel: cancel,
    },
  };
}
