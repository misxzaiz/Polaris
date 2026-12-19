/**
 * polaris-lite 启动装配：安装核心能力 → 加载授权表 → 从外部注册表加载插件 → 渲染四槽布局。
 *
 * 宿主与插件完全解耦：本文件不 import 任何插件源码；插件由 /plugins/registry.json
 * 声明、权限由 /grants.json 收紧，运行时动态加载（见 core/externalPlugins.ts、core/policy.ts）。
 * 新增/下线插件只改注册表与插件包，宿主代码零改动；调整权限只改授权表。
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { host } from '@/core/hostRuntime';
import { SlotLayout } from '@/core/SlotLayout';
import { installMetaCapability } from '@/core/metaCapability';
import { installAiEngineInfrastructure } from '@/core/aiEngine';
import { viewRegistry } from '@/core/workspace/viewRegistry';
import { pushNotice } from '@/core/shellState';
import { t } from '@/core/i18n';
import { getRuntimeComponent, loadExternalPlugins } from '@/core/externalPlugins';
import { ErrorBoundary, installGlobalErrorListeners } from '@/core/ErrorBoundary';
import '@/plite-tokens.css';
import '@/styles.css';

// 全局运行时错误监听（React 边界外的异步错误此前完全无痕）：console 留底 +
// 通知中心 toast（节流）。P0 渲染崩溃审计 · 六层保底第 5 层，2026-11-28。
installGlobalErrorListeners();

/** 启动告警：不再渲染壳层顶部（2026-11-27 用户禁令），经 shellState.pushNotice
 *  派发 DOM 事件 → notification-center 弹 toast + 落 inbox 可回看；console 同步留底。 */
function showBootNotice(title: string, lines: string[]): void {
  pushNotice(title, lines);
}

async function bootstrap(): Promise<void> {
  // 关键：把主应用的 React 实例暴露给插件 ESM shim（插件 bundle 的 "react" 裸导入
  // 经 import map 解析到 plugins/esm-shim.mjs，必须与主应用同一实例，否则插件组件
  // hooks 全部失效、渲染为空）。
  (window as unknown as Record<string, unknown>).__POLARIS_LITE_REACT__ = (
    await import('react')
  ).default ?? (window as unknown as Record<string, unknown>).__POLARIS_LITE_REACT__;

  // react-dom 同理：插件经 import map 的 shim 取 createPortal 时必须与宿主同一实例，
  // 否则 portal 出来的子树与主应用不共享 reconciler（hooks 失效、点击无响应）。
  const reactDomMod = await import('react-dom');
  (window as unknown as Record<string, unknown>).__POLARIS_LITE_REACT_DOM__ =
    (reactDomMod as unknown as { default?: unknown }).default ?? reactDomMod;

  // react-dom/client 的 createRoot/hydrateRoot 一并暴露：shim 在 dev 下拉不到
  // /node_modules/.vite/deps/react-dom_client.js（dev server 对它做 SPA HTML fallback），
  // 插件自挂 UI（如 notification-center 的 toast host）依赖它。
  (window as unknown as Record<string, unknown>).__POLARIS_LITE_REACT_DOM_CLIENT__ =
    await import('react-dom/client');

  // 1. 安装核心内建能力（meta 是核心自有 cap；布局能力已随 workspace-layout 插件走,P2-2）
  //    meta 传入视图/槽位注册表：describe 返回 views 与 slots 清单（自省型面板的免授权数据源）
  installMetaCapability(host.bus, () => host.policyTable(), viewRegistry, host.slots);
  //    AI 引擎注册表 + 通用分派器同样是核心协议设施：消费方只认 cap.ai.chat，
  //    分派器按 payload.engineId 路由到各引擎插件注册的 cap.ai.chat.<id>。
  //    插件 setup 还没跑，故这里传延迟求值函数，自省时再读 manifest。
  installAiEngineInfrastructure(host.bus, () => host.getPluginIds().map((id) => host.getManifest(id)));

  // 2. 外部注册：registry 决定「装哪些」，grants 决定「能干什么」（发现失败不阻断壳渲染）
  //    workspace-layout 插件的 setup 注册 cap.ui.layout；restore/prune 在其 LayoutRoot
    //    容器 wiring 时进行（SlotLayout 渲染前,插件已全部装配完,时序等价旧流程）。
  const { loaded, failed, policyWarnings } = await loadExternalPlugins(
    '/plugins/registry.json',
    '/grants.json',
    (plugin, policy) => host.registerPlugin(plugin, policy),
  );
  // 2.5 宿主组件解析桥（open_panel 通用化）：把 (pluginId, componentName) → 组件
  //     的查表函数挂到 window（数据源=runtimeComponents，内外部插件面板同源）。
  //     chat-lite 的 ArtifactSlot 兜底渲染经此通道把任意右侧面板内嵌进对话流。
  //     必须在插件全部装配后挂（组件登记发生在 loadExternalPlugins 过程中），
  //     消费侧按调用时查表，晚挂不影响已渲染消息。
  (window as unknown as Record<string, unknown>).__PLITE_HOST_COMPONENT_RESOLVER__ =
    (pluginId: string, componentName: string) => getRuntimeComponent(pluginId, componentName);

  // 2.6 会话设置插件 tab 清单桥（chat-settings-tab 容器）：把宿主注册表里
  //     chat-settings-tab 的全部贡献（pluginId/component/tab 名/order）挂到 window，
  //     chat-lite 的会话设置面板消费复数清单渲染插件 tab（BlockGroup 组件解析桥同款
  //     window 通道模式——@sdk 无注册表查询面，插件拿宿主注册表的既定出路）。
  (window as unknown as Record<string, unknown>).__PLITE_CHAT_SETTINGS_TABS__ =
    () => host.slots.listContainers('chat-settings-tab');

  // 2.7 运行时面板索引桥（悬浮球快捷功能菜单用）：把 panel 槽位的**运行时**注册表
  //    暴露给 chat-lite——构建期 panels.json 只含本地 PLUGIN_LIST 面板，**不含**
  //    运行时安装的外部插件（商城装、module 指向 /ext-plugins/ 的条目）。
  //    快捷功能菜单要包含外部插件面板，必须读这份运行时清单而非静态 panels.json。
  //    同 2.5/2.6 的 window 通道模式：@sdk 无注册表查询面，插件拿宿主注册表的既定出路。
  (window as unknown as Record<string, unknown>).__PLITE_PANEL_INDEX__ =
    () => host.slots.list('panel');

  if (failed.length) {
    console.warn('[polaris-lite] some plugins failed to load:', failed);
    showBootNotice(t('boot.pluginLoadFailed'), failed.map((f) => `${f.id}（${f.error}）`));
  }
  const allWarnings = [...policyWarnings, ...host.getViewWarnings()];
  if (allWarnings.length) {
    console.warn('[polaris-lite] policy warnings:', allWarnings);
    showBootNotice(t('boot.policyWarning'), allWarnings);
  }
  console.info(`[polaris-lite] ${loaded.length} external plugin(s) loaded:`, loaded);

  // 3. 插件装配健康位：布局插件的孤儿视图折叠依赖它（加载失败必须跳过 prune,
  //    否则失败插件的「未注册视图」会被判死并落盘——用户修好插件也回不来了）。
  host.setPluginLoadHealth(failed.length === 0);

  // 3.5 layout-root 容器 wiring（P2-2 必修包修4）:在渲染前、全部插件 setup 后调用。
  //    此前放在 SlotLayout 渲染体内（wiredRef 锁存,setup 被静默跳过时无重试无告警）——
  //    移到装配链后时序确定,且 wire 缺失（容器声明了但 setup 未挂通道）可以当众报出。
  //    通道名 = @sdk CHANNEL_LAYOUT_WIRE,宿主侧就地字面量对齐（arch 门禁:核心不 import 插件）。
  {
    const container = host.slots.resolveContainer('layout-root');
    if (container) {
      const wire = (window as unknown as Record<string, unknown>)['__PLITE_LAYOUT_WIRE__'] as
        | ((args: unknown) => void)
        | undefined;
      if (typeof wire === 'function') {
        wire({
          registerView: (def: { viewType: string; pluginId: string; component: string; title: string; defaultAnchor?: 'sidebar' | 'stream' | 'input' | 'panel' }) =>
            viewRegistry.register(def),
          getView: (viewType: string) => viewRegistry.get(viewType),
          listViews: () => viewRegistry.list(),
          resolveComponent: (viewType: string) => {
            const def = viewRegistry.get(viewType);
            return def ? getRuntimeComponent(def.pluginId, def.component) : undefined;
          },
          pluginsFailed: !host.isPluginLoadHealthy,
        });
      } else {
        showBootNotice(t('boot.layoutBroken'), [
          `${container.pluginId} 声明了 layout-root 容器但 setup 未挂载 wiring 通道——本次启动回退固定四槽`,
        ]);
      }
    }
  }

  // 4. 渲染壳层（布局主体委托 layout-root 容器;无插件时回退固定四槽）。
  //    根级边界（六层保底第 1 层）：运行期渲染崩溃给可读兜底+重载，不再白屏。
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary variant="app" label="根布局">
        <SlotLayout />
      </ErrorBoundary>
    </StrictMode>,
  );
}

/**
 * 装配链失败时的兜底界面。
 * 只 console.error 是不够的：用户看到的是一整页纯白，连「出了什么问题」都不知道，
 * 也无法重试。这里用纯 DOM + 内联样式渲染（不依赖 React 与 CSS 是否加载成功）。
 */
function renderBootFailure(err: unknown): void {
  const root = document.getElementById('root');
  if (!root) return;
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  root.textContent = '';

  const box = document.createElement('div');
  box.setAttribute('role', 'alert');
  box.style.cssText = [
    'min-height:100vh',
    'display:flex',
    'flex-direction:column',
    'align-items:center',
    'justify-content:center',
    'gap:14px',
    'padding:32px',
    'box-sizing:border-box',
    'font-family:system-ui,-apple-system,Segoe UI,sans-serif',
    'background:#fff',
    'color:#1a1a1a',
    'text-align:center',
  ].join(';');

  const title = document.createElement('div');
  title.textContent = t('boot.startFailed');
  title.style.cssText = 'font-size:17px;font-weight:600;letter-spacing:0.02em';

  const detail = document.createElement('div');
  detail.textContent = message;
  detail.style.cssText = 'font-size:13px;line-height:1.6;color:#666;max-width:560px;word-break:break-word';

  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = t('boot.reload');
  retry.style.cssText =
    'margin-top:6px;padding:8px 18px;border:1px solid #d8d8d8;border-radius:8px;background:#fff;color:#1a1a1a;font-size:13px;cursor:pointer';
  retry.addEventListener('click', () => window.location.reload());

  box.append(title, detail, retry);
  root.appendChild(box);
}

void bootstrap().catch((err) => {
  // 装配链任何一步失败都不能静默——否则 UI 空白且无日志（验收教训）
  console.error('[polaris-lite] bootstrap failed:', err);
  renderBootFailure(err);
});
