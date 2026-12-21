import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWindowSize, isTransientMinimizedSize } from './useWindowSize';

function setViewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
}

describe('useWindowSize (W0-D4 minimize/restore guard)', () => {
  const origWidth = window.innerWidth;
  const origHeight = window.innerHeight;

  beforeEach(() => {
    setViewport(1280, 800);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  afterEach(() => {
    setViewport(origWidth, origHeight);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  it('detects Win32 minimized transient dimensions while preserving narrow mobile viewports', () => {
    expect(isTransientMinimizedSize(0, 0)).toBe(true);
    expect(isTransientMinimizedSize(160, 28)).toBe(true);
    expect(isTransientMinimizedSize(1280, 0)).toBe(true);
    expect(isTransientMinimizedSize(375, 812)).toBe(false);
    expect(isTransientMinimizedSize(1280, 800)).toBe(false);
  });

  it('ignores Win32 iconic minimize resize (160x28) even before document.hidden flips', () => {
    const { result } = renderHook(() => useWindowSize({ compactThreshold: 500 }));
    expect(result.current).toEqual({ width: 1280, height: 800, isCompact: false });

    // 模拟 Windows WebView2 最小化：先触发 160x28 resize，document.hidden 仍为 false
    act(() => {
      setViewport(160, 28);
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current.isCompact).toBe(false);
    expect(result.current.width).toBe(1280);

    // 真正缩窄到手机/窄屏（height 正常）仍正常进入小屏
    act(() => {
      setViewport(390, 844);
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toEqual({ width: 390, height: 844, isCompact: true });
  });

  it('re-syncs viewport on visibilitychange restore', () => {
    const { result } = renderHook(() => useWindowSize({ compactThreshold: 500 }));

    act(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      setViewport(1440, 900);
      window.dispatchEvent(new Event('resize'));
    });
    // hidden 期间跳过更新
    expect(result.current.width).toBe(1280);

    act(() => {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current).toEqual({ width: 1440, height: 900, isCompact: false });
  });
});
