/**
 * 窗口尺寸监听 Hook
 *
 * 用于响应式布局，检测窗口尺寸变化并自动切换小屏模式
 */

import { useState, useEffect, useCallback, useRef } from 'react';

export interface WindowSize {
  width: number;
  height: number;
}

export interface UseWindowSizeOptions {
  /** 小屏模式宽度阈值，默认 500 */
  compactThreshold?: number;
  /** 是否启用小屏模式检测，默认 true */
  enabled?: boolean;
}

export interface WindowSizeInfo extends WindowSize {
  isCompact: boolean;
}

/**
 * 判定当前窗口尺寸是否属于 Win32/WebView2 最小化或未就绪瞬态（W0-D4 根因修复）：
 * Windows 最小化时 WebView2 会先触发 resize（报告 0x0 或图标态 160x28）后才翻转
 * document.hidden；若不拦截高度异常极小的瞬态，会误把 isCompact 翻成 true，
 * 导致恢复窗口后左栏被自动收起并持久化为 none。
 */
const MIN_PLAUSIBLE_HEIGHT = 100;

export function isTransientMinimizedSize(width: number, height: number): boolean {
  return width <= 0 || height < MIN_PLAUSIBLE_HEIGHT;
}

/**
 * 检测窗口尺寸的 Hook
 *
 * @example
 * const { width, height, isCompact } = useWindowSize({ compactThreshold: 500 });
 */
export function useWindowSize(options: UseWindowSizeOptions = {}): WindowSizeInfo {
  const { compactThreshold = 500, enabled = true } = options;

  const [windowSize, setWindowSize] = useState<WindowSizeInfo>(() => {
    // 初始化时获取窗口尺寸；--minimized 自启时可能为 0x0 或图标态，回退桌面默认安全尺寸防误进小屏
    if (typeof window !== 'undefined' && !isTransientMinimizedSize(window.innerWidth, window.innerHeight)) {
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        isCompact: window.innerWidth < compactThreshold,
      };
    }
    return {
      width: 1200,
      height: 800,
      isCompact: false,
    };
  });

  // 用 ref 跟踪最近一次有效尺寸，忽略最小化/恢复瞬间的异常尺寸
  const windowSizeRef = useRef(windowSize);

  const handleResize = useCallback(() => {
    if (!enabled) return;
    if (typeof document !== 'undefined' && document.hidden) {
      return;
    }

    const width = window.innerWidth;
    const height = window.innerHeight;
    if (isTransientMinimizedSize(width, height)) {
      return;
    }

    setWindowSize((prev) => {
      const isCompact = width < compactThreshold;
      if (prev.width === width && prev.height === height && prev.isCompact === isCompact) {
        return prev;
      }
      const next: WindowSizeInfo = { width, height, isCompact };
      windowSizeRef.current = next;
      return next;
    });
  }, [compactThreshold, enabled]);

  useEffect(() => {
    if (!enabled) return;

    // 初始化同步
    handleResize();

    // 窗口从最小化/隐藏恢复可见时，若期间跳过过 resize，主动重新同步一次真实尺寸
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        handleResize();
      }
    };

    window.addEventListener('resize', handleResize);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [handleResize, enabled]);

  return windowSize;
}
