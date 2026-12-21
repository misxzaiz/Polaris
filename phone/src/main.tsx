import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { app } from './app/controller.ts';
import { IDB_VERSION, IdbRepo } from './core/sessions-idb.ts';
import type { InitErrorDetail } from './core/backup.ts';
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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
