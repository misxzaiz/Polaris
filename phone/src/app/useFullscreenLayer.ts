/**
 * 统一零重载全屏层 Hook（Popover Top-Layer 优先 + CSS fixed 降级）：
 * - 通过原生 `showPopover()` 将当前面板容器直接提升到浏览器 Top-Layer，不重排 DOM、不重载 iframe，
 *   完整保留插件运行状态（画布/表单/游戏进度等），天然高于悬浮球与抽屉；
 * - 与 App.tsx 的 Android 系统返回键（popstate）栈协调：按一次返回键仅退出当前全屏，不连带关闭工作台；
 * - 支持隐藏顶栏沉浸模式（右上角保留半透明「退出」胶囊）。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { registerOverlay, unregisterOverlay } from './useOverlay.ts';

type ExitFn = () => void;

const fsExitStack: ExitFn[] = [];

/** 供 App.tsx 的全局 popstate 监听器最优先调用：若当前有激活的全屏层，仅退出顶层全屏并返回 true。 */
export function handleFullscreenPopstate(): boolean {
  const top = fsExitStack[fsExitStack.length - 1];
  if (!top) return false;
  top();
  return true;
}

export function hasActiveFullscreenLayer(): boolean {
  return fsExitStack.length > 0;
}

export interface FullscreenLayerControl {
  fullscreen: boolean;
  chromeHidden: boolean;
  setChromeHidden: (v: boolean) => void;
  enter: () => void;
  exit: () => void;
  toggle: () => void;
}

export function useFullscreenLayer(
  elRef: RefObject<HTMLElement | null>,
  opts?: { onChange?: (fs: boolean) => void },
): FullscreenLayerControl {
  const [fullscreen, setFullscreen] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const fsRef = useRef(false);
  const pushedHistoryRef = useRef(false);
  const onChangeRef = useRef(opts?.onChange);
  onChangeRef.current = opts?.onChange;

  const exitInternal = useCallback((fromPop: boolean) => {
    if (!fsRef.current) return;
    fsRef.current = false;
    const el = elRef.current as (HTMLElement & { hidePopover?: () => void }) | null;
    if (el && typeof el.hidePopover === 'function') {
      try {
        el.hidePopover();
      } catch {
        /* ignore */
      }
      el.removeAttribute('popover');
    }
    setFullscreen(false);
    setChromeHidden(false);
    onChangeRef.current?.(false);

    if (!fromPop && pushedHistoryRef.current) {
      pushedHistoryRef.current = false;
      try {
        if (history.state?.ppFs) history.back();
      } catch {
        /* ignore */
      }
    } else {
      pushedHistoryRef.current = false;
    }
  }, [elRef]);

  const enter = useCallback(() => {
    if (fsRef.current) return;
    fsRef.current = true;
    const el = elRef.current as (HTMLElement & { showPopover?: () => void }) | null;
    if (el && typeof el.showPopover === 'function') {
      try {
        el.setAttribute('popover', 'manual');
        el.showPopover();
      } catch {
        /* 降级到 CSS .is-fullscreen */
      }
    }
    setFullscreen(true);
    setChromeHidden(false);
    onChangeRef.current?.(true);
    try {
      history.pushState({ ppFs: true }, '');
      pushedHistoryRef.current = true;
    } catch {
      pushedHistoryRef.current = false;
    }
  }, [elRef]);

  const exit = useCallback(() => {
    exitInternal(false);
  }, [exitInternal]);

  const toggle = useCallback(() => {
    if (fsRef.current) exitInternal(false);
    else enter();
  }, [enter, exitInternal]);

  useEffect(() => {
    if (!fullscreen) return;
    const popHandler: ExitFn = () => exitInternal(true);
    fsExitStack.push(popHandler);

    // 2C：全屏层纳入统一浮层登记，Esc/返回只消费顶层，且与其他 Sheet/菜单互不误关
    const overlayEntry = registerOverlay('fullscreen', () => exitInternal(false));

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        exitInternal(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      const idx = fsExitStack.lastIndexOf(popHandler);
      if (idx >= 0) fsExitStack.splice(idx, 1);
      window.removeEventListener('keydown', onKey, true);
      unregisterOverlay(overlayEntry.id);
    };
  }, [fullscreen, exitInternal]);

  // 组件卸载时确保清理 popover 与栈
  useEffect(() => {
    return () => {
      if (fsRef.current) {
        fsRef.current = false;
        const el = elRef.current as (HTMLElement & { hidePopover?: () => void }) | null;
        if (el && typeof el.hidePopover === 'function') {
          try {
            el.hidePopover();
          } catch {
            /* ignore */
          }
          el.removeAttribute('popover');
        }
      }
    };
  }, [elRef]);

  return { fullscreen, chromeHidden, setChromeHidden, enter, exit, toggle };
}
