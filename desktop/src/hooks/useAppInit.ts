/**
 * 应用初始化 Hook
 *
 * 负责：
 * - 加载配置
 * - 引导 AI 引擎
 * - 初始化集成（QQ Bot、飞书）
 * - 预加载设置数据
 * - 检查工作区状态
 */

import { useEffect, useRef } from 'react';
import { useConfigStore, initPerformanceHotSwitch } from '@/stores/configStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useThemeStore } from '@/stores/themeStore';
import { useIntegrationStore } from '@/stores/integrationStore';
import { useSnippetStore } from '@/stores/snippetStore';
import { useSkillStore } from '@/stores/skillStore';
import { useCliInfoStore } from '@/stores/cliInfoStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { usePluginStore } from '@/stores/pluginStore';
import { usePluginServiceStore } from '@/stores/pluginServiceStore';
import { sessionStoreManager } from '@/stores/conversationStore';
import { useEngineMetadataStore } from '@/stores/engineMetadataStore';
import { voiceNotificationService } from '@/services/voiceNotificationService';
import { discoverInstalledPlugins } from '@/services/pluginDiscoveryService';
import { pluginServiceManager } from '@/services/pluginServiceManager';
import { disconnect as disconnectTransport } from '@/services/transport';
import { createLogger } from '@/utils/logger';
import { currentMode } from '@/services/transport';
import { pluginRegistry } from '../plugin-system';
import { applyPluginStyles } from '../plugin-system/styles';
import { browserClearOrphanedSessions } from '@/services/tauri/browserService';
import { remoteSessionFollower } from '@/services/remoteSessionFollower';

const log = createLogger('AppInit');

interface UseAppInitOptions {
  onNoWorkspaces: () => void;
}

export function useAppInit({ onNoWorkspaces }: UseAppInitOptions) {
  const isInitialized = useRef(false);
  const hasCheckedWorkspaces = useRef(false);
  const perfHotSwitchCleanupRef = useRef<(() => void) | null>(null);

  const { loadConfig } = useConfigStore();
  const workspaces = useWorkspaceStore(state => state.workspaces);
  const connectionState = useConfigStore(state => state.connectionState);

  // Token 鉴权通过后的初始化逻辑（v11.3.0 分层并行化）：
  // 1. 首屏关键路径并行：pluginStates / workspace / theme 并行同步 → 会话恢复 → 默认引擎引导 → 准备就绪；
  // 2. 非关键项（插件发现与自启、集成自动连接、snippets/skills/LSP、终端自启脚本、OPFS 迁移、Agent 预加载）
  //    在后台并发推进，不阻塞首屏可交互。
  const runPostAuthInit = useRef(async (signal?: AbortSignal) => {
    const { setInitPhase } = useConfigStore.getState();
    setInitPhase('正在同步工作区与配置...');

    // 1. 首屏前置数据并行同步（互不依赖）
    await Promise.allSettled([
      usePluginStore.getState().loadPluginStates().catch((err) => {
        log.warn('Plugin state load failed', { error: String(err) });
      }),
      useWorkspaceStore.getState().syncFromServer().catch((err) => {
        log.warn('Workspace sync failed, using local cache', { error: String(err) });
      }),
      useThemeStore.getState().syncFromRemote().catch((err) => {
        log.warn('Theme sync failed, using local cache', { error: String(err) });
      }),
    ]);

    if (signal?.aborted) return;

    // Web 模式兜底：如果同步后仍无工作区，用 workDir 自动创建
    if (currentMode === 'http') {
      const config = useConfigStore.getState().config;
      const workDir = config?.workDir;
      const workspaceStore = useWorkspaceStore.getState();
      if (workDir && workspaceStore.workspaces.length === 0) {
        log.info('Web mode: auto-creating default workspace', { workDir });
        try {
          await workspaceStore.createWorkspace(
            workDir.split(/[/\\]/).pop() || 'Workspace',
            workDir,
            true,
          );
        } catch (err) {
          log.error('Auto-create workspace failed', err as Error);
        }
      }
    }

    if (signal?.aborted) return;
    isInitialized.current = true;

    // 初始化性能开关热切换监听（config-changed 事件 → 停止已运行的后端守护服务）
    perfHotSwitchCleanupRef.current = initPerformanceHotSwitch(
      useConfigStore.getState().config?.performance ?? {},
    );

    // 清理残留的浏览器会话（异步不阻塞）
    if (currentMode === 'tauri') {
      void browserClearOrphanedSessions().catch((e) =>
        log.warn('Browser orphaned session cleanup failed', { error: String(e) })
      );
    }

    // 绑定语音提醒服务的配置获取
    voiceNotificationService.initialize(() => useConfigStore.getState().config);

    // 2. 关键对话路径：会话管理器 + 默认 AI 引擎
    const config = useConfigStore.getState().config;
    const defaultEngine = config?.defaultEngine || 'claude-code';

    setInitPhase('正在恢复会话...');
    await sessionStoreManager.getState().initialize();
    log.info('SessionStoreManager initialized', { defaultEngine });

    if (signal?.aborted) return;

    setInitPhase('正在加载引擎元数据...');
    const metaStore = useEngineMetadataStore.getState();
    if (!metaStore.loaded) {
      await metaStore.load();
    }

    // 核心对话区已可交互，立即释放启动遮罩
    setInitPhase('准备就绪');

    if (signal?.aborted) return;

    // 3. 后台非阻塞并行加载：插件、集成、LSP/Snippets/Skills、终端脚本、OPFS 迁移、Agent 名册
    const currentWorkspace = useWorkspaceStore.getState().getCurrentWorkspace();
    const currentWorkspacePath = currentWorkspace?.path;

    // 3a. 插件发现 + 样式注入 + 按配置自启插件后台服务
    void (async () => {
      try {
        const result = await discoverInstalledPlugins(currentWorkspacePath);
        if (signal?.aborted) return;
        await pluginRegistry.replaceInstalled(result.plugins);
        applyPluginStyles();
        if (result.errors.length > 0) {
          log.warn('Plugin discovery completed with errors', { errors: result.errors });
        }

        const pluginAutoStart = useConfigStore.getState().config?.performance?.pluginAutoStart ?? false;
        if (pluginAutoStart) {
          const pluginStates = usePluginStore.getState().pluginStates;
          const enabledMap: Record<string, { enabled: boolean }> = {};
          for (const plugin of pluginRegistry.listPlugins()) {
            const state = pluginStates[plugin.id];
            const enabled = state ? state.enabled : plugin.enabledByDefault;
            enabledMap[plugin.id] = { enabled };
          }
          const statuses = await pluginServiceManager.autoStartAll(enabledMap, currentWorkspacePath);
          if (statuses.length > 0) {
            usePluginServiceStore.getState().updateServiceStatuses(statuses);
            log.info('Plugin services auto-started', { count: statuses.length });
          }
        } else {
          log.debug('Plugin service auto-start skipped (performance.pluginAutoStart=false)');
        }
      } catch (err) {
        log.warn('Plugin discovery / autostart failed', { error: String(err) });
      }
    })();

    // 3b. 性能开关 codeEditorLanguages：idle 预热编辑器语言包
    if (useConfigStore.getState().config?.performance?.codeEditorLanguages) {
      const runPreload = () => {
        import('@/components/Editor/Editor')
          .then(({ preloadLanguageExtensions }) => preloadLanguageExtensions())
          .catch((e) =>
            log.warn('Editor language preload failed', { error: String(e) }),
          );
      };
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        (window as unknown as { requestIdleCallback: (cb: () => void) => number })
          .requestIdleCallback(runPreload);
      } else {
        runPreload();
      }
    }

    // 3c. 集成管理器（QQBot / 飞书 / 钉钉）后台连接
    const qqbotConfig = config?.qqbot ?? null;
    const feishuConfig = config?.feishu ?? null;
    const dingtalkConfig = config?.dingtalk ?? null;
    if (qqbotConfig || feishuConfig || dingtalkConfig) {
      void (async () => {
        try {
          const { initialize, startPlatform } = useIntegrationStore.getState();
          await initialize(qqbotConfig, feishuConfig, dingtalkConfig);
          if (signal?.aborted) return;

          if (dingtalkConfig && dingtalkConfig.instances.length > 0) {
            const activeInstance = dingtalkConfig.activeInstanceId
              ? dingtalkConfig.instances.find(i => i.id === dingtalkConfig.activeInstanceId)
              : dingtalkConfig.instances.find(i => i.enabled);
            if (activeInstance && activeInstance.autoConnect !== false) {
              log.info('自动连接 DingTalk...');
              await startPlatform('dingtalk');
            }
          }

          if (qqbotConfig && qqbotConfig.instances.length > 0) {
            const activeInstance = qqbotConfig.activeInstanceId
              ? qqbotConfig.instances.find(i => i.id === qqbotConfig.activeInstanceId)
              : qqbotConfig.instances.find(i => i.enabled);
            if (activeInstance && activeInstance.autoConnect !== false) {
              log.info('自动连接 QQ Bot...');
              await startPlatform('qqbot');
            }
          }

          if (feishuConfig && feishuConfig.instances.length > 0) {
            const activeInstance = feishuConfig.activeInstanceId
              ? feishuConfig.instances.find(i => i.id === feishuConfig.activeInstanceId)
              : feishuConfig.instances.find(i => i.enabled);
            if (activeInstance && activeInstance.autoConnect !== false) {
              log.info('自动连接 Feishu...');
              await startPlatform('feishu');
            }
          }
        } catch (error) {
          log.error('集成管理器初始化失败', error as Error);
        }
      })();
    }

    // 3d. 设置与辅助数据后台预加载（Snippets / Skills / Integrations / LSP）
    void (async () => {
      try {
        const { useLspStore } = await import('@/stores/lspStore');
        if (signal?.aborted) return;
        await Promise.allSettled([
          useSnippetStore.getState().loadSnippets(),
          useSkillStore.getState().loadSkills(),
          useIntegrationStore.getState().loadInstances(),
          useLspStore.getState().loadFromBackend(),
          useLspStore.getState().init(),
        ]);
      } catch (error) {
        log.warn('设置数据预加载部分失败', { error: String(error) });
      }
    })();

    // 3e. 工作区终端自启脚本
    if (currentWorkspacePath) {
      void useTerminalStore
        .getState()
        .runAutoScripts('app_start', currentWorkspacePath)
        .catch((error) => {
          log.warn('终端脚本自动执行失败', { error: String(error) });
        });
    }

    // 3f. OPFS 存量会话上行（幂等，后台静默）
    void import('@/services/dialogStorage').then(({ maybeAutoMigrateOpfs }) =>
      maybeAutoMigrateOpfs(),
    );

    // 3g. 专家/专家团数据预加载
    if (currentMode === 'tauri' || currentMode === 'http') {
      void import('@/stores/agentStore')
        .then(({ useAgentStore }) => {
          const store = useAgentStore.getState();
          return Promise.all([
            store.load(),
            store.loadRosters(),
          ]).then(() => undefined);
        })
        .catch((err) => log.warn('Agent data load failed', { error: String(err) }));
    }

    // 3h. 鉴权通过后启动跨端会话跟随（start 内部幂等，Web 模式不再在登录页前触发 401/WS）
    remoteSessionFollower.start();
  });

  // 初始化配置（只执行一次）
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const initializeApp = async () => {
      if (isInitialized.current) return;

      try {
        // 先加载配置
        await loadConfig();

        // Web 模式鉴权未通过时，停止后续初始化，优先让用户输入 Token
        if (useConfigStore.getState().connectionState === 'needsToken') {
          return;
        }

        if (cancelled) return;
        await runPostAuthInit.current(controller.signal);
      } catch (error) {
        log.error('初始化失败', error as Error);
        isInitialized.current = false;
      }
    };

    initializeApp();

    // 初始化 CLI 信息事件监听（仅桌面端立即可挂；Web 模式等鉴权通过后再挂避免提前建 WS）
    let cleanupCliListeners: (() => void) | null = null;
    if (currentMode === 'tauri') {
      cleanupCliListeners = useCliInfoStore.getState().initEventListeners();
    }

    return () => {
      cancelled = true;
      controller.abort();
      const { cleanup } = useIntegrationStore.getState();
      cleanup();
      cleanupCliListeners?.();
      perfHotSwitchCleanupRef.current?.();
      // 关闭所有 LSP 语言服务器进程，避免遗留子进程
      // FE-2: lspStore 已改动态加载（切断首载静态链），unmount 清理同样走动态
      // import；清理本为 fire-and-forget，失败仅告警不阻塞卸载流程。
      void import('@/stores/lspStore')
        .then(({ useLspStore }) => useLspStore.getState().deactivateAll())
        .catch((e) => log.warn('LSP cleanup failed', { error: String(e) }));
      disconnectTransport();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only init, all deps are stable refs
  }, []);

  // Web 模式：Token 提交成功后触发后续初始化（首次进入时 needsToken → submitToken → success）
  useEffect(() => {
    if (connectionState === 'success' && !isInitialized.current) {
      log.info('Token auth succeeded, running post-auth initialization');
      runPostAuthInit.current().catch(err => {
        log.error('Post-auth initialization failed', err as Error);
      });
    }
  }, [connectionState]);

  // 检查工作区状态
  useEffect(() => {
    if (hasCheckedWorkspaces.current) return;

    if (workspaces.length === 0 && isInitialized.current) {
      log.info('No workspaces, showing creation modal');
      onNoWorkspaces();
      hasCheckedWorkspaces.current = true;
    } else if (workspaces.length > 0) {
      hasCheckedWorkspaces.current = true;
    }
  }, [workspaces.length, onNoWorkspaces]);
}
