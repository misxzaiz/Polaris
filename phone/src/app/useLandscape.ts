import { useEffect, useState } from 'react';

/**
 * 横竖屏判定（第 2 批 2B）：
 * - 以 visualViewport（软键盘弹出时高度变小但宽度不变）为准判断方向，键盘弹出不算旋转；
 * - 无 visualViewport（旧 WebView）时退回 window.innerWidth/innerHeight；
 * - 同时暴露可用宽度（决定 right 分栏 / 单页悬浮），供工作区宿主现场决策。
 */
export function readLandscape(): boolean {
  if (typeof window === 'undefined') return false;
  const width = window.visualViewport?.width ?? window.innerWidth;
  return width > window.innerHeight;
}

export function readViewportWidth(): number {
  if (typeof window === 'undefined') return 0;
  return window.visualViewport?.width ?? window.innerWidth;
}

export function useLandscape(): boolean {
  const [landscape, setLandscape] = useState(readLandscape);

  useEffect(() => {
    const update = (): void => setLandscape(readLandscape());
    update();
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    window.visualViewport?.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      window.visualViewport?.removeEventListener('resize', update);
    };
  }, []);

  return landscape;
}

/** 可用宽度（visualViewport 优先），随 resize/orientationchange 订阅更新。 */
export function useViewportWidth(): number {
  const [width, setWidth] = useState(readViewportWidth);

  useEffect(() => {
    const update = (): void => setWidth(readViewportWidth());
    update();
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    window.visualViewport?.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      window.visualViewport?.removeEventListener('resize', update);
    };
  }, []);

  return width;
}
