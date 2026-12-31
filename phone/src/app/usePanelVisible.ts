/**
 * 面板可见性 hook（第 2 批可见性契约的一部分）：
 * 供终端等自带轮询的面板判断「现在该不该继续轮询」。
 *
 * 三个维度叠加：
 * - 调用方给的本地可见性（面板被收起 / 页签不活跃 / 被浮层遮挡等，由调用方自行判定）；
 * - document 前后台（切到后台时 WebView 可能被暂停，轮询只会白耗电）；
 * - 工作区宿主可见性（FloatingWorkspaceHost 收起为悬浮球时实例保活但不可见，
 *   经 setWorkspacePanelVisible 广播，收起/隐藏暂停展示轮询，恢复按游标追平）。
 *
 * 注意：这里不做 IntersectionObserver 测量——不同宿主（工作台页签 / 对话内嵌卡 / 停靠栏）
 * 的判定方式不同，由调用方传入；本 hook 只负责叠加 document.hidden 与工作区宿主态。
 */
import { useEffect, useReducer, useState } from 'react';

/** 工作区宿主当前是否可见（收起=不可见，实例仍保活） */
let workspaceHostVisible = true;
const hostListeners = new Set<() => void>();

/** FloatingWorkspaceHost 专用：广播工作区宿主可见性（收起/隐藏暂停展示轮询）。 */
export function setWorkspacePanelVisible(visible: boolean): void {
  if (workspaceHostVisible === visible) return;
  workspaceHostVisible = visible;
  for (const l of hostListeners) l();
}

/** 读取工作区宿主可见性全局态（无 Hook 场景）。 */
export function isWorkspacePanelVisible(): boolean {
  return workspaceHostVisible;
}

function useWorkspaceHostVisible(): boolean {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    hostListeners.add(bump);
    return () => {
      hostListeners.delete(bump);
    };
  }, []);
  return workspaceHostVisible;
}

export function usePanelVisible(localVisible = true): boolean {
  const [docVisible, setDocVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden));
  const hostVisible = useWorkspaceHostVisible();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = (): void => setDocVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  return localVisible && docVisible && hostVisible;
}
