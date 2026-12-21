/**
 * 插件 SDK —— 插件与宿主之间**唯一**的公共契约面。
 *
 * 原则：
 * - 插件只能 import 本模块（`@sdk`），不得直接 import 宿主 `src/` 下的任何实现
 *   （store / bus / hostRuntime …）。构建时 `@` 别名在插件侧已移除，
 *   一旦误引宿主内部实现会**构建失败**，而不是悄悄形成构建期耦合。
 * - 这里只放「类型与常量」这类零运行时依赖的契约；宿主实现（注册表、总线、布局）
 *   一律经运行时的 SlotHostApi 注入，插件拿不到也不需要。
 *
 * 新增公共契约时：先改 src/core/types.ts，再在此重导出，并同步 grants.json 的权限语义。
 */
export type {
  SlotId,
  CORE_CAPABILITIES,
  AiEngineModel,
  AiEngineFeatures,
  AiEngineMetadata,
  AiEngineInfo,
  AuthStatus,
  AuthUser,
  AuthStatusResult,
  AuthLoginPayload,
  AuthCheckPayload,
  AuthCheckResult,
  AuthLogoutResult,
  SlotDescriptor,
  ViewDescriptor,
  TabChromeProps,
  TopbarChromeProps,
  ContainerDescriptor,
  LayoutRootProps,
  LiteManifest,
  CapRequest,
  CapResponse,
  StreamEvent,
  ChatMessage,
  MsgAttachmentMeta,
  ChatSession,
  ModelRef,
  ToolCardStatus,
  ToolCardData,
  ToolCardMessage,
  InteractiveCardData,
  ArtifactCardData,
  AsstBlock,
  AssistantBlocks,
  AssistantBlockMessage,
  SessionStoreMessage,
  CapabilityRegistrar,
  SlotHostApi,
  LitePlugin,
  CapabilityHandler,
  StreamCapabilityHandler,
} from '../../src/core/types';

// 说明：这里**只做类型重导出**，不导出宿主运行时常量。
// 目的：插件 bundle 与宿主源码零运行时依赖，所有能力都在运行时经 SlotHostApi 注入。
// 若将来确有共享常量的需要，应在 sdk 内就地定义字面量，而不是从宿主 src 里取值。

/**
 * 跨插件共享契约常量（2026-11-21 暗通道收编，docs/host-slimming-report-2026-11-21.md §2/§4 P0-1）。
 *
 * 背景：此前跨插件集成靠各自硬编码的 window 全局名 / storage 键（"暗通道"），
 * 不在任何 manifest/grants 里可见——替换一方会静默打断另一方。收编原则：
 * - 字面量只在此处定义一次，两侧插件一律 `import { ... } from '@sdk'`；
 * - 构建期（build-plugins 校验）禁止插件源码再出现裸 `__XXX__` 字面量（见该脚本 A 段）；
 * - 新增共享通道必须先在这里登记，否则构建失败。
 */

/** file-browser「发到对话」→ chat-lite 输入框草稿注入（跨插件输入合成通道） */
export const CHANNEL_FILE_BROWSER_COMPOSE = '__PLITE_FILE_BROWSER_COMPOSE__';

/** interactive-cards 应答桥：交互卡 UI 点击 → interactive-cards 应答分发 */
export const CHANNEL_INTERACTIVE_RESPOND = '__PLITE_INTERACTIVE_RESPOND__';

/** 产物渲染器注册表：产物插件登记 rendererType → 组件，chat-lite BlockGroup 查表渲染 */
export const CHANNEL_ARTIFACT_RENDERERS = '__PLITE_ARTIFACT_RENDERERS__';

/** 宿主组件解析桥（2026-11-29 open_panel 通用化）：宿主 main.tsx 装配时挂上
 *  (pluginId, componentName) → React 组件 的查表函数（数据源=runtimeComponents，
 *  内部/外部插件面板同源）。chat-lite 的 ArtifactSlot 兜底渲染用它把任意
 *  右侧面板组件内嵌进对话流——插件无需各自登记 artifact 渲染器。 */
export const CHANNEL_HOST_COMPONENT_RESOLVER = '__PLITE_HOST_COMPONENT_RESOLVER__';

/** 会话设置插件 tab 清单桥（chat-settings-tab 容器）：宿主挂 () => 贡献清单
 *  （pluginId/component/tab/order），chat-lite 会话设置面板消费——插件在 manifest
 *  contributes.containers 里声明 { container: 'chat-settings-tab', tab: '电台',
 *  component: 'RadioSection', order: 60 } 即可把自己的分区挂进会话设置 tab 条。 */
export const CHANNEL_CHAT_SETTINGS_TABS = '__PLITE_CHAT_SETTINGS_TABS__';

/** 产物型工具名登记表（Set<string>）：产物插件在 setup 时把「会产生 artifact 的工具名」
 *  加进来；chat-lite 折叠过程块时据此判断该组是否平铺（不写死 render/browser/…）。
 *  第二个产物插件起零改 chat-lite。 */
export const CHANNEL_ARTIFACT_TOOL_NAMES = '__PLITE_ARTIFACT_TOOL_NAMES__';

/** 布局容器 wiring 通道：核心壳层把 viewRegistry 查表能力注入 workspace-layout 插件 */
export const CHANNEL_LAYOUT_WIRE = '__PLITE_LAYOUT_WIRE__';

/** 抽屉状态镜像通道：宿主 shellState.setDrawer 发布,workspace-layout 只读消费 */
export const CHANNEL_DRAWER_STATE = '__PLITE_DRAWER_STATE__';

/** 抽屉变更事件（CustomEvent 名）：宿主/插件任一侧变更都派发,对侧监听同步。
 *  防环纪律:监听方同步自身状态时**不得**再派发(派发只发生在 setDrawer 入口)。 */
export const CHANNEL_DRAWER_EVENT = 'plite-drawer-changed';

/** 面板直达意图事件（CustomEvent 名）：插件请求把某槽位的激活面板切到指定 title。
 *  detail: { slot: SlotId, title: string }。消费方是宿主 SlotOutlet（按 title 匹配
 *  tab 并切换激活），派发方通常同时经 CHANNEL_DRAWER_STATE/EVENT 打开对应抽屉。 */
export const CHANNEL_PANEL_INTENT = 'plite-panel-intent';

/** 当前激活面板标题只读镜像（window 键，W0-L3）：shell-chrome 在 panel 槽切换时写入
 *  `{ slot: string, title: string }`，workspace-layout 抽屉头订阅显示真实面板名。 */
export const CHANNEL_PANEL_ACTIVE = '__PLITE_PANEL_ACTIVE__';

/** 当前激活面板标题变更事件（CustomEvent 名，W0-L3） */
export const CHANNEL_PANEL_ACTIVE_EVENT = 'plite-panel-active-changed';

/** 引擎「独立档直连配置」操作桥注册表：Record<engineId, { save, clear, has }>。
 *  引擎插件在 setup 时登记自己的实现；消费方（standalone-mode）按当前引擎取用，
 *  不绑定任何具体引擎——第二个提供直连档的引擎零改消费方。 */
export const CHANNEL_ENGINE_DIRECT = '__PLITE_ENGINE_DIRECT__';

/** 会话镜像存储键：chat-lite 独立档本地会话 ↔ mock-auth 会话状态共享（sessionStorage） */
export const KEY_MOCK_AUTH_SESSION = 'mock-auth.session.v1';


/** 会话跳转意图事件（CustomEvent 名）：插件请求 chat-lite 把活跃会话切到指定 sessionId。
 *  detail: { sessionId: string }。消费方是 chat-lite（映射到 useSessionStore.setActive）
 *  派发方典型是 notification-center（点击跨会话通知/询问等待通知跳转过去）。
 *  与 CHANNEL_PANEL_INTENT 同一模式：意图事件 + 零硬编码消费方清单。 */
export const CHANNEL_SESSION_INTENT = 'plite-session-intent';

/** 活跃会话只读桥（window 键）：chat-lite 在 setup/activeId 变化时写入
 *  { sessionId: string | null, title: string | null }（title 为空标题/新会话时回退首条消息截断，
 *  与 session.title:changed 广播同一口径）。旁听方（notification-center 等）只读，
 *  不经此通道写——切换会话一律走 CHANNEL_SESSION_INTENT。 */
export const CHANNEL_SESSION_ACTIVE = '__PLITE_SESSION_ACTIVE__';

/** 对话命令登记表（window 键，chat-commands 插件消费）：插件在 setup 时往
 *  `window[CHANNEL_CHAT_COMMANDS]`（Map<string, ChatCommandContribution>，缺则建）里
 *  `set(id, cmd)` 登记自定义命令，然后 dispatchEvent(new CustomEvent(CHANNEL_CHAT_COMMANDS_EVENT))
 *  通知面板刷新。id 冲突时后登记者覆盖（Map 语义）。注销用 `map.delete(id)` + 同事件。 */
export const CHANNEL_CHAT_COMMANDS = '__PLITE_CHAT_COMMANDS__';

/** 命令登记变更事件（CustomEvent 名）：登记/注销后派发，命令面板与「命令」管理面板即时刷新。 */
export const CHANNEL_CHAT_COMMANDS_EVENT = 'plite-chat-commands-changed';

/** 插件自定义命令贡献契约（详见 docs/plugin-commands.md）。
 *  三种 kind 对应三种执行语义：
 *  - 'insert'：选中后把命令 token（缺省 title）带入输入框，用户继续补参数后自行发送；
 *  - 'text'：选中后把 template 展开文本插入输入框（支持 {{var}} 变量——有变量时先弹表单补全，
 *    {{date}}/{{time}}/{{weekday}}/{{timeOfDay}} 为自动变量免填）；
 *  - 'action'：选中后立即执行 run(arg)（arg=命令后已输入的参数串），不碰输入框。 */
export interface ChatCommandContribution {
  id: string;
  title: string;
  hint?: string;
  group?: string;
  keywords?: string[];
  kind: 'insert' | 'text' | 'action';
  token?: string;
  template?: string;
  run?: (arg: string) => void;
}
