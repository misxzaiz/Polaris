import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { app } from './app/controller.ts';
import { IDB_VERSION, IdbRepo } from './core/sessions-idb.ts';
import type { InitErrorDetail } from './core/backup.ts';
import { DIAG_LONGTASK_MS, diag } from './core/diagnostics.ts';
import './styles.css';

function toInitErrorDetail(stage: 'open' | 'init', err: unknown): InitErrorDetail {
  const name = err instanceof Error && err.name ? err.name : 'UnknownError';
  const message = err instanceof Error ? err.message : String(err);
  return {
    stage,
    name,
    message,
    origin: typeof location !== 'undefined' ? location.origin : '',
    dbVersion: IDB_VERSION,
    at: Date.now(),
  };
}

/**
 * 两阶段启动（彻底禁用静默回退 MemoryRepo）：
 * - 阶段 1：打开 IndexedDB（含 onblocked 等待与瞬态退避重试）；
 * - 阶段 2：初始化应用状态与空库哨兵检测；
 * 任一阶段失败均展示阻塞式错误页，绝不放进空白内存仓储继续写入，避免假成功导致二次真丢失。
 */
async function boot(): Promise<void> {
  let repo: IdbRepo;
  try {
    repo = await IdbRepo.open();
  } catch (e) {
    const detail = toInitErrorDetail('open', e);
    console.error('[polaris-phone] IndexedDB 打开失败', detail, e);
    app.store.set({ initError: detail.message, initErrorDetail: detail });
    return;
  }
  try {
    await app.init(repo);
  } catch (e) {
    const detail = toInitErrorDetail('init', e);
    console.error('[polaris-phone] 应用初始化失败', detail, e);
    app.store.set({ ready: false, initError: detail.message, initErrorDetail: detail });
  }
}

// 状态仓库与 React 渲染无关，只在模块加载时启动一次
void boot().catch((e) => {
  const detail = toInitErrorDetail('init', e);
  console.error('[polaris-phone] 启动异常', detail, e);
  app.store.set({ ready: false, initError: detail.message, initErrorDetail: detail });
});

// ------------------------------------------------------------ 第 0 批 0B：本地诊断探针
// 全部经 diag.record 走脱敏白名单，默认关闭时每次探针只是一次布尔判断。
// 1) 前后台切换：只记枚举（foreground/background），区分「整屏不动」是页面被切走还是主线程停了。
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    diag.record('web.visibility', { phase: document.hidden ? 'background' : 'foreground' });
  });
}

// 2) Web 主线程长任务（PerformanceObserver longtask）：只记耗时，不记任务名与调用栈。
//    Node 测试环境没有 PerformanceObserver，探针标为不可用即不挂。
if (typeof PerformanceObserver !== 'undefined') {
  try {
    const longtaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const ms = typeof entry.duration === 'number' ? entry.duration : 0;
        // 与 DIAG_LONGTASK_MS 对齐：低于阈值的调度毛刺不记
        if (ms >= DIAG_LONGTASK_MS) diag.record('web.longtask', { ms });
      }
    });
    longtaskObserver.observe({ type: 'longtask', buffered: false } as PerformanceObserverInit);
  } catch {
    // 内核不支持 longtask 条目：探针不可用，标记未知，不算错误
    diag.record('web.longtask', { phase: 'unknown' });
  }
}

// 3) Web 帧间隔（requestAnimationFrame）：相邻帧差超过 500ms 视为一次明显掉帧，
//    只记间隔毫秒与 jank 枚举；diag 内部按类别节流，避免连续卡顿时刷爆缓冲。
if (typeof requestAnimationFrame === 'function') {
  let lastFrameAt = performance.now();
  const frameProbe = (now: number): void => {
    const gap = now - lastFrameAt;
    lastFrameAt = now;
    if (gap > 500) diag.record('web.frame', { ms: gap, phase: 'jank' });
    requestAnimationFrame(frameProbe);
  };
  requestAnimationFrame(frameProbe);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
