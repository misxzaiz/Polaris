import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { app } from './app/controller.ts';
import { IdbRepo } from './core/sessions-idb.ts';
import { MemoryRepo } from './core/sessions.ts';
import './styles.css';

async function boot(): Promise<void> {
  try {
    await app.init(await IdbRepo.open());
  } catch (e) {
    // 本地数据库打不开（极少见）：退回内存仓储，至少这次还能用
    console.error('[polaris-phone] 本地存储不可用，退回内存仓储', e);
    await app.init(new MemoryRepo());
    app.toast(`本地存储不可用，本次的会话不会被保存：${e instanceof Error ? e.message : String(e)}`, 'error');
  }
}

// 状态仓库与 React 渲染无关，只在模块加载时启动一次
void boot().catch((e) => {
  console.error('[polaris-phone] 启动失败', e);
  app.store.set({ initError: e instanceof Error ? e.message : String(e) });
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
