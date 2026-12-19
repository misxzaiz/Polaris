/**
 * 应用事件监听 Hook
 *
 * 负责：
 * - Tauri EventRouter 初始化与注册
 * - file:opened / file:preview / editor:closed 事件
 * - 文件系统变更监听
 * - 定时任务到期事件（App 级常驻，确保调度面板未打开时任务仍执行）
 * - 工作区切换时清理聊天错误
 */

import { useEffect, useRef } from 'react';
import { currentMode, listen } from '@/services/transport';
import { useConfigStore } from '@/stores/configStore';
import { useTabStore } from '@/stores/tabStore';
import { eventBus } from '@/services/eventBus';
import { useViewStore } from '@/stores/viewStore';
import { useNarrowTabStore } from '@/stores/narrowTabStore';
import { initEditorFileChangeListener } from '@/stores/fileEditorStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { sessionStoreManager } from '@/stores/conversationStore';
import { getEventRouter } from '@/services/eventRouter';
import { initDispatchTaskListener } from '@/services/dispatchTaskService';
import { initPluginLifecycleSubscriber } from '@/stores/pluginLifecycleSubscriber';
import { browserAcquireComplete, normalizeBrowserUrl, type BrowserAcquireRequest } from '@/services/tauri/browserService';
import { initExecutionConsoleListeners } from '@/stores/executionConsoleStore';
import { isAIEvent } from '@/ai-runtime';
import i18n from '@/i18n';
import type { TaskDueEvent } from '@/types/scheduler';
import { createLogger } from '@/utils/logger';

const log = createLogger('AppEvents');

export function useAppEvents() {
  const eventListenerCleanupRef = useRef<(() => void) | null>(null);
  // HTTP/Web 模式下仅在鉴权成功后注册远端 WS 事件监听，避免登录页前并发建连刷 401/WS 报错
  const connectionState = useConfigStore((s) => s.connectionState);
  const canListenRemote = currentMode === 'tauri' || connectionState === 'success';

  // 初始化事件路由器
  useEffect(() => {
    if (!canListenRemote) return;
    let mounted = true;

    const router = getEventRouter();
    router.initialize().then(() => {
      if (!mounted) return;
      const unregister = router.register('main', (payload: unknown) => {
        if (!isAIEvent(payload)) return;
        sessionStoreManager.getState().dispatchEvent(payload);
      });
      eventListenerCleanupRef.current = unregister;
    });

    return () => {
      mounted = false;
      eventListenerCleanupRef.current?.();
      eventListenerCleanupRef.current = null;
    };
  }, [canListenRemote]);

  // AI 执行控制台：App 级安装集成执行监听（面板未打开也累计历史）
  useEffect(() => {
    if (!canListenRemote) return;
    initExecutionConsoleListeners().catch((e) =>
      log.warn('Execution console listeners init failed', { error: String(e) })
    );
  }, [canListenRemote]);

  // 定时任务到期 → 执行任务（App 级常驻监听，原在 SchedulerPanel 内，
  // 面板未打开时事件无人消费导致任务不执行；handleTaskDue 自带重入保护）
  useEffect(() => {
    if (!canListenRemote) return;
    const unlistenPromise = listen<TaskDueEvent>('scheduler-task-due', async (event) => {
      const toast = useToastStore.getState();
      try {
        toast.info(
          i18n.t('scheduler:toast.taskDue'),
          i18n.t('scheduler:toast.executing', { name: event.taskName })
        );
        await useSchedulerStore.getState().handleTaskDue(event);
      } catch (e) {
        log.error('定时任务执行失败', e instanceof Error ? e : new Error(String(e)));
        toast.error(
          i18n.t('scheduler:toast.executeFailed'),
          e instanceof Error ? e.message : String(e)
        );
      }
    });

    return () => {
      unlistenPromise.then(unlisten => unlisten());
    };
  }, [canListenRemote]);

  // 派发任务请求（dispatch_task MCP）→ 创建静默后台会话执行
  useEffect(() => {
    if (!canListenRemote) return;
    return initDispatchTaskListener();
  }, [canListenRemote]);

  // 插件生命周期事件（plugin.lifecycle）→ 刷新插件状态/清单（App 级常驻，
  // 非 PluginTab 消费方也能感知安装/卸载/更新/开关变化）
  useEffect(() => {
    if (!canListenRemote) return;
    return initPluginLifecycleSubscriber();
  }, [canListenRemote]);

  // file:opened → 创建 Editor Tab
  // 窄窗口（isCompact）下 CenterStage 被门控不渲染，tab 静默创建无反馈。
  // 此时同步打开窄窗口 tab 覆盖层（信号为 tabId，覆盖层按 tab.type 分流渲染），
  // 让用户能看到文件内容。宽窗口下 narrowTabId 不被消费（App.tsx 的覆盖层分支
  // 由 isCompact 门控），不影响内联 CenterStage 渲染。
  useEffect(() => {
    const unlistenPromise = listen<{ path: string; name: string }>('file:opened', (payload) => {
      const { path, name } = payload;
      log.info('file:opened event', { path, name });
      const tabId = useTabStore.getState().openEditorTab(path, name);
      if (useViewStore.getState().compactMode.isCompactMode) {
        useNarrowTabStore.getState().openNarrowTab(tabId);
      }
    });

    return () => {
      unlistenPromise.then(unlisten => unlisten());
    };
  }, []);

  // file:preview → 创建 Preview Tab
  useEffect(() => {
    const unlistenPromise = listen<{ path: string; name: string; kind?: string }>('file:preview', (payload) => {
      const { path, name, kind } = payload;
      log.info('file:preview event', { path, name, kind });
      useTabStore.getState().openPreviewTab(path, name, { kind });
    });

    return () => {
      unlistenPromise.then(unlisten => unlisten());
    };
  }, []);

  // browser://acquire-request -> create an agent-owned browser tab
  useEffect(() => {
    if (!canListenRemote) return;
    const unlistenPromise = listen<BrowserAcquireRequest>('browser://acquire-request', async (payload) => {
      try {
        const normalizedUrl = normalizeBrowserUrl(payload.url);
        useTabStore.getState().openBrowserTab(normalizedUrl, payload.title || 'Browser', {
          reuseExisting: false,
          activate: payload.activate !== false,
          metadata: {
            browserAcquireRequestId: payload.requestId,
            browserAgentKey: payload.agentKey || undefined,
            browserAcquireCreated: true,
          },
        });
      } catch (error) {
        await browserAcquireComplete({
          requestId: payload.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    return () => {
      unlistenPromise.then(unlisten => unlisten());
    };
  }, [canListenRemote]);

  // browser://activate-tab-request -> focus a browser tab by id
  useEffect(() => {
    if (!canListenRemote) return;
    const unlistenPromise = listen<{ tabId: string }>('browser://activate-tab-request', (payload) => {
      if (!payload.tabId) return;
      useTabStore.getState().switchTab(payload.tabId);
    });

    return () => {
      unlistenPromise.then(unlisten => unlisten());
    };
  }, [canListenRemote]);

  // editor:closed → 隐藏编辑器视图
  useEffect(() => {
    const unlistenPromise = listen('editor:closed', () => {
      log.info('editor:closed event, hiding editor view');
      useViewStore.getState().setShowEditor(false);
    });

    return () => {
      unlistenPromise.then(unlisten => unlisten());
    };
  }, []);

  // 文件系统变更监听
  useEffect(() => {
    if (!canListenRemote) return;
    const cleanup = initEditorFileChangeListener();
    return cleanup;
  }, [canListenRemote]);

  // 终端脚本运行状态监听
  useEffect(() => {
    if (!canListenRemote) return;
    const cleanup = useTerminalStore.getState().initScriptEventListeners();
    return cleanup;
  }, [canListenRemote]);

  // 工作区切换时清除聊天错误
  useEffect(() => {
    const handleWorkspaceSwitched = () => {
      const sessionId = sessionStoreManager.getState().activeSessionId;
      if (sessionId) {
        const store = sessionStoreManager.getState().stores.get(sessionId)?.getState();
        if (store?.error) {
          store.setError(null);
        }
      }
    };

    const handleWorkspaceChanged = (detail: { path?: string }) => {
      const workspacePath = detail.path;
      if (!workspacePath) return;
      useTerminalStore.getState().runAutoScripts('workspace_open', workspacePath)
        .catch((error) => log.warn('Workspace auto scripts failed', { error: String(error) }));
    };

    const offSwitched = eventBus.on('workspace-switched', handleWorkspaceSwitched)
    const offChanged = eventBus.on('workspace-changed', handleWorkspaceChanged)
    return () => {
      offSwitched()
      offChanged()
    }
  }, [])

  // 外部 config 变更时重新同步工作区列表（另一窗口 / 插件直写 update_config_patch /
  // 手动编辑 config.json 等场景）。workspaceStore 自身写路径也会触发同一事件，
  // 以本地写入时间戳防回环：刚写入的变更不需要再拉取。
  useEffect(() => {
    let lastLocalWriteAt = 0;
    const offSwitched = eventBus.on('workspace-switched', () => { lastLocalWriteAt = Date.now(); });

    let unlisten: (() => void) | null = null;
    const unlistenPromise = listen('config-changed', () => {
      // 后端 emit 的 payload 仅含 performance；把事件当作"拉取信号"而非数据源。
      if (Date.now() - lastLocalWriteAt < 800) return; // 本地写入防抖（避免回环拉取）
      log.debug('config-changed → syncing workspaces from server');
      useWorkspaceStore.getState().syncFromServer().catch((error) =>
        log.warn('workspace sync after config-changed failed', { error: String(error) })
      );
    });
    unlistenPromise.then((fn) => { unlisten = fn; }).catch(() => { /* transport 不可用时静默 */ });

    return () => {
      offSwitched();
      unlistenPromise.then((fn) => fn()).catch(() => { /* noop */ });
      unlisten?.();
    };
  }, []);
}
