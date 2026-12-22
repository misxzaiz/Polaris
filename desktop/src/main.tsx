import React from "react";
import { useEffect } from 'react';
import * as ReactDOMCompat from "react-dom";
import ReactDOM from "react-dom/client";
import * as ReactJSXRuntime from "react/jsx-runtime";
import App from "./App";
import { MobileConnectionGate } from "./mobile/MobileConnectionGate";
import { isMobileTauriRuntime } from "./mobile/platform";
import { registerExternalLinkGlobalHandler } from './services/linkExternal';
import "./i18n";
import { bootstrapTheme } from '@/services/themeEngine';
import { remoteSessionFollower } from '@/services/remoteSessionFollower';
import { invoke, listen } from '@/services/transport';
import { createHostWorkspaceApi } from '@/plugin-system/hostWorkspaceApi';
import { createHostThemeApi } from '@/plugin-system/themeHostApi';
import { eventBus } from '@/services/eventBus';
import { initPluginToolUsageObserver } from '@/services/pluginToolUsageObserver';

// 暴露宿主 React / ReactDOM 给外部插件面板使用（W4-DP1：补齐 react-dom + 统一门面 __POLARIS_HOST__）
;(window as any).__POLARIS_HOST_REACT__ = React;
;(window as any).__POLARIS_HOST_REACT_DOM__ = ReactDOMCompat;
;(window as any).__POLARIS_HOST_REACT_DOM_CLIENT__ = ReactDOM;
;(window as any).__POLARIS_HOST_REACT_JSX__ = ReactJSXRuntime;

// ============================================================================
// 批 7（审计 1.9）：宿主桥白名单包装。
//
// 此前裸挂 invoke / listen：插件面板是同源非沙箱加载（pluginModuleLoader
// Blob import 进主窗口），任意面板脚本可调用全部 40 个后端命令、监听所有
// 会话（含其他端）的 chat-event 明文。包装后：
// - INVOKE 白名单：只放行插件运行所需的只读/插件域命令；危险面（文件读写、
//   终端、bash、会话消息整写等）一律拒绝。后续按插件 manifest permissions
//   细化（裁决方案批 7 完整形态）。
// - LISTEN 过滤：chat-event 只透传 mc- 前缀（插件会话命名空间）信封——
//   插件只能看到自己发起的会话流，不再能监听主会话/其他端内容。
// ============================================================================

const HOST_INVOKE_ALLOWLIST: ReadonlySet<string> = new Set([
  // 插件域（config；服务/发现管理面统一经 router_dispatch → cap.pluginServiceManager / cap.pluginDiscovery）
  'plugin_get_config', 'plugin_set_config',
  // 会话只读（MultiChat 回补）
  'message_read',
  // AI 会话（经 RouterBus，后端仍有权限 gate）
  'router_dispatch', 'router_dispatch_stream',
  // 基础
  'health_check', 'cli_get_version', 'cli_get_agents', 'cli_get_auth_status',
])

;(window as any).__POLARIS_HOST_INVOKE__ = (cmd: string, args?: Record<string, unknown>) => {
  if (!HOST_INVOKE_ALLOWLIST.has(cmd)) {
    console.warn(`[PolarisHostBridge] 命令不在插件白名单: ${cmd}`)
    return Promise.reject(new Error(`命令不在插件白名单: ${cmd}`))
  }
  return invoke(cmd, args)
}

// ============================================================================
// R1 宠物悬浮窗桥（spike，plans/pet-overlay-spike.md）：
// 插件面板经此打开/关闭「ds大肥鱼」桌面透明悬浮窗。零 Rust 改动——建窗走
// @tauri-apps/api WebviewWindow（capabilities/default.json 已放行
// core:webview:allow-create-webview-window；pet-overlay webview 继承窗口操作权限）。
// 配置全部固定（透明/置顶/无边框/skipTaskbar/不可缩放，label 锁死 pet-overlay），
// 面板无法借道创建任意窗口；纯 Web / 移动无 Tauri IPC，桥不暴露（面板按存在性降级）。
// ============================================================================
if ('__TAURI_INTERNALS__' in globalThis) {
  ;(window as any).__POLARIS_PET_OVERLAY__ = {
    open: async (opts?: { slot?: number }): Promise<string> => {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const slot = opts?.slot && opts.slot > 1 ? Math.min(opts.slot, 8) : 0;
      const label = slot ? `pet-overlay-${slot}` : 'pet-overlay';
      // 先关旧窗再建新窗：悬浮页固定走最新代码（也顺带治愈任何"卡死旧窗"——
      // v0.4.0 教训：内容空白的窗口无法自救，✕ 按钮也不可见）。
      const existing = await WebviewWindow.getByLabel(label);
      if (existing) {
        await existing.close().catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
      }
      const win = new WebviewWindow(label, {
        url: 'index.html?petOverlay=1',
        title: 'ds大肥鱼',
        width: 360,
        height: 360,
        center: slot === 0,
        x: slot ? 120 + slot * 56 : undefined,
        y: slot ? 120 + slot * 42 : undefined,
        transparent: true,
        decorations: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        shadow: false,
      });
      return await new Promise<string>((resolve) => {
        win.once('tauri://created', () => resolve('created'));
        win.once('tauri://error', (e) => resolve(`error:${(e as unknown as Error)?.message ?? 'unknown'}`));
      });
    },
    // 多开同屏（dsh-pet multi 同款）：扫描 pet-overlay 与 pet-overlay-2..8 找第一个空位
    openNext: async (): Promise<string> => {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      for (let slot = 0; slot <= 8; slot++) {
        const label = slot ? `pet-overlay-${slot}` : 'pet-overlay';
        const existing = await WebviewWindow.getByLabel(label);
        if (!existing) return await (window as any).__POLARIS_PET_OVERLAY__.open(slot ? { slot } : undefined);
      }
      return 'full';
    },
    close: async (opts?: { slot?: number }): Promise<void> => {
      const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const slot = opts?.slot && opts.slot > 1 ? Math.min(opts.slot, 8) : 0;
      const win = await WebviewWindow.getByLabel(slot ? `pet-overlay-${slot}` : 'pet-overlay');
      if (win) await win.close();
    },
  };
}

;(window as any).__POLARIS_HOST_LISTEN__ = (
  event: string,
  handler: (payload: unknown) => void,
) => {
  return listen<{ contextId?: string }>(event, (envelope) => {
    if (event === 'chat-event') {
      // 只透传插件会话命名空间（mc- 前缀）；主会话/其他端内容不进插件面板
      if (typeof envelope?.contextId === 'string' && envelope.contextId.startsWith('mc-')) {
        handler(envelope)
      }
      return
    }
    handler(envelope)
  })
}
// 暴露"发送消息到活跃会话"给外部插件面板（news-curator 等面板的 sendToChat 兜底通道；
// 实际实现在 App.tsx 挂载真实 sendMessage；此声明保证通道始终存在（空实现静默降级））
;(window as any).__POLARIS_SEND_TO_CHAT__ = () => {};
// 暴露工作区宿主 API 给外部插件面板（如 workspace-manager）。
// 所有工作区变更委托主应用 workspaceStore 执行：持久化、事件派发、
// 全 UI 响应式刷新由 store 自带，主应用工作区绑定天然更新。
;(window as any).__POLARIS_WORKSPACE_API__ = createHostWorkspaceApi();
// 主题宿主 API：插件面板（如未来的主题管理插件）经此委托 themeStore 读写主题，
// 不旁路 localStorage / 直写 CSS 变量（结构化数据回传由本 API 承担，弥补
// cap.ui.theme forward-only 无数据返回的缺口）。
;(window as any).__POLARIS_THEME_API__ = createHostThemeApi();

// W4-DP1：强类型统一宿主门面（收口全部 9 个历史全局，同时保留旧全局别名 100% 向后兼容）
;(window as any).__POLARIS_HOST__ = {
  version: '2.0',
  react: React,
  reactDom: ReactDOMCompat,
  reactDomClient: ReactDOM,
  reactJsx: ReactJSXRuntime,
  invoke: (window as any).__POLARIS_HOST_INVOKE__,
  listen: (window as any).__POLARIS_HOST_LISTEN__,
  workspace: (window as any).__POLARIS_WORKSPACE_API__,
  theme: (window as any).__POLARIS_THEME_API__,
  get sendToChat() {
    return (window as any).__POLARIS_SEND_TO_CHAT__;
  },
  get petOverlay() {
    return (window as any).__POLARIS_PET_OVERLAY__;
  },
};

// 暴露当前工作区路径给外部插件面板（wheel：监听 workspace-changed 事件，
// 初始取 localStorage 兜底。外部插件如 polaris-git 可据此自动初始化。）
;(window as any).__POLARIS_HOST_WORKSPACE__ = '';
eventBus.on('workspace-changed', (ws) => {
  const p = ws?.workspacePath ?? ws?.path;
  if (p) {
    (window as any).__POLARIS_HOST_WORKSPACE__ = p;
  }
});

// 主题引导：在 React render 之前同步读取 localStorage 并注入 CSS 变量，防止首屏闪烁（FOUC）
(() => {
  bootstrapTheme();
})();

// 后台挂机省电（v11.3.0）：仅窗口隐藏/最小化时暂停无限 CSS 动画，前台视觉 100% 不变
if (typeof document !== 'undefined') {
  const syncVisibilityPause = () => {
    document.documentElement.classList.toggle('polaris-window-hidden', document.hidden);
  };
  syncVisibilityPause();
  document.addEventListener('visibilitychange', syncVisibilityPause);
}

// 插件 MCP 工具调用观测（needs/027）：订阅全局 AIEvent tool_call_end，
// 按真实注册表把调用归属到插件并落 plugin.toolusage.*（守望台读时合并）。
// fire-and-forget、失败静默，不阻塞启动主链路。
initPluginToolUsageObserver();

// PWA Service Worker 注册（阶段 1B）：仅生产构建，dev 的 HMR 与之互不干扰。
// 注册失败静默降级（PWA 是增强项，不是功能依赖）；协议数据 /api/、/ws 在 SW 内直连。
if (import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('[PWA] Service Worker 注册失败（离线壳不可用，功能不受影响）', err)
    })
  })
}

// 跨端只读会话跟随（v11.3.0）：
// 仅在桌面 Tauri 端顶层直接启动；Web/HTTP 模式延后至 useAppInit 鉴权成功后启动，
// 彻底消灭 Token 登录页前的 401 与 WS 报错刷屏。
if ('__TAURI_INTERNALS__' in globalThis) {
  remoteSessionFollower.start();
}

const root = document.getElementById("root") as HTMLElement;

/**
 * 根组件选择：
 * - 移动端 Tauri APK：完整 Web App + 连接配置 Gate（无 serverUrl 时先配地址/Token）
 * - 其它（桌面 / 手机浏览器访问 polaris-web）：完整 Web App
 *
 * 旧版独立 MobileApp companion 壳（?mobile=1）已废弃（2026-07-12 产品决策）。
 */
function MobileLinkHandler() {
  useEffect(() => {
    void registerExternalLinkGlobalHandler();
  }, []);
  return null;
}

function RootApp() {
  if (isMobileTauriRuntime()) {
    return (
      <MobileConnectionGate>
        {(_state) => (
          <>
            <MobileLinkHandler />
            <App />
          </>
        )}
      </MobileConnectionGate>
    );
  }

  return <App />;
}

// R1 宠物悬浮窗（spike）：?petOverlay=1 的独立窗口只渲染悬浮宠物页，
// 不挂整套 App（动态 import，不进主 bundle；页面自管理资源/拖拽/位置记忆）。
// import 失败必须可见（dev 下 vite 依赖预构建竞态会吃掉首次 import）——
// 兜底直接往 #root 写纯 DOM 错误并自动重试，绝不允许"窗口在、内容空"。
if (new URLSearchParams(window.location.search).has('petOverlay')) {
  const mountOverlay = (attempt: number) => {
    void import('./petOverlay/OverlayApp')
      .then(({ PetOverlayApp }) => {
        ReactDOM.createRoot(root).render(
          <React.StrictMode>
            <PetOverlayApp />
          </React.StrictMode>,
        );
      })
      .catch((e) => {
        if (attempt < 4) {
          setTimeout(() => mountOverlay(attempt + 1), 2000);
          return;
        }
        root.innerHTML = `<div style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(8,15,30,0.9);color:#ffb86b;font:13px/1.6 sans-serif;padding:16px;text-align:center">悬浮页加载失败：${String((e as Error)?.message ?? e).slice(0, 200)}</div>`;
      });
  };
  mountOverlay(0);
} else {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <RootApp />
    </React.StrictMode>,
  );
}