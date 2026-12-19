/**
 * chat-commands 插件：对话输入框命令系统（纯独立插件，零宿主/零 chat-lite 改动）。
 *
 * 能力面：
 * - 在输入框敲 `/` 弹命令浮窗（词边界触发、↑↓/Enter/Esc、IME 防护、MRU 置顶）；
 * - 自动识别数据源：技能(/api/skills/list)、MCP(server→tool 两级)、面板深链、
 *   会话切换、工作区文件、提示词 profile——各自小 provider，TTL 缓存；
 * - 快捷片段（cap.kv 持久化）：{{var}} 模板 → 表单补全后插入；
 * - 插件自定义命令：插件 setup 时往 window[CHANNEL_CHAT_COMMANDS] 登记即可
 *   （契约见 docs/plugin-commands.md）；
 * - /goal 命令族（goal-keeper 教训版）：显式登记/查看/收尾，零自动监督；
 *   kv 存储（namespace=chat-commands）+ session_goal 工具协议供 AI 侧查询。
 *
 * 执行语义三种类型：insert（命令带入输入框）/ text（展开文本）/ action（立即执行），
 * 外加 args（二级参数补全）——见 slash/core.ts 的 CmdEffect 模型。
 */
import { createRoot } from 'react-dom/client';
import type { LitePlugin, SlotHostApi } from '@sdk';
import { CHANNEL_CHAT_COMMANDS, CHANNEL_CHAT_COMMANDS_EVENT } from '@sdk';
import { bindProviders, setMobile } from './slash/providers';
import { commandController } from './slash/controller';
import { SlashPalette } from './SlashPalette';
import { CommandsPanel } from './CommandsPanel';
import './panel.css';

let apiRef: SlotHostApi | null = null;
let installed = false;
let paletteMounted = false;
let paletteContainer: HTMLDivElement | null = null;

const TEXTAREA_SEL = 'textarea.chat-textarea';

function isChatTextarea(t: EventTarget | null): t is HTMLTextAreaElement {
  const el = t as Element | null;
  return !!el && el.matches?.(TEXTAREA_SEL) === true;
}

/** 浮窗挂载点（overlay root 就绪后才挂；插件 setup 早于壳层首帧，挂在首次使用时） */
function ensurePaletteMounted(): void {
  if (paletteMounted) return;
  const root = apiRef?.overlay?.root() ?? document.getElementById('plite-overlay-root');
  if (!root) return;
  paletteContainer = document.createElement('div');
  paletteContainer.className = 'ccmd-mount';
  root.appendChild(paletteContainer);
  createRoot(paletteContainer).render(<SlashPalette controller={commandController} />);
  paletteMounted = true;
}

function onKeyCapture(e: KeyboardEvent): void {
  if (!commandController.state.open) return;
  const consumed = commandController.onKey(e);
  if (consumed) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }
}

function onInputCapture(e: Event): void {
  if (!isChatTextarea(e.target)) return;
  if ((e as InputEvent).isComposing) return; // IME 组词中的 input 不触发面板
  ensurePaletteMounted();
  commandController.onTextareaActivity(e.target);
}

function onKeyupCapture(e: KeyboardEvent): void {
  if (!isChatTextarea(e.target)) return;
  if (e.isComposing || e.keyCode === 229) return;
  // 方向键/光标移动后的重算（keydown 已被浮窗消费时 preventDefault，caret 未动，重算幂等）
  commandController.onTextareaActivity(e.target);
}

function onClickCapture(e: MouseEvent): void {
  if (!isChatTextarea(e.target)) return;
  commandController.onTextareaActivity(e.target);
}

function onPointerDownCapture(e: PointerEvent): void {
  commandController.onOutside(e.target as Node);
}

function installDomListeners(): void {
  document.addEventListener('keydown', onKeyCapture, true);
  document.addEventListener('input', onInputCapture, true);
  document.addEventListener('keyup', onKeyupCapture, true);
  document.addEventListener('click', onClickCapture, true);
  document.addEventListener('pointerdown', onPointerDownCapture, true);
}

/** 插件命令登记表：缺则建（先到的插件可能晚于本插件 setup） */
function ensureRegistryChannel(): void {
  const w = window as unknown as Record<string, unknown>;
  if (!w[CHANNEL_CHAT_COMMANDS] || typeof (w[CHANNEL_CHAT_COMMANDS] as Map<string, unknown>).set !== 'function') {
    w[CHANNEL_CHAT_COMMANDS] = new Map();
  }
  window.addEventListener(CHANNEL_CHAT_COMMANDS_EVENT, () => commandController.invalidateRoot());
}

export const chatCommandsPlugin: LitePlugin = {
  manifest: {
    id: 'chat-commands',
    name: '命令',
    version: '0.1.0',
    capabilities: ['cap.kv'],
    provides: [],
    // user.prompt：发送旁听（/goal 命令族解析落 kv，goal-keeper 同款机制）
    events: ['user.prompt'],
    contributes: {
      // order 37：中枢(36) 之后、台账(43) 之前，全局唯一
      slots: [{ slot: 'panel', component: 'CommandsPanel', order: 37, title: '命令' }],
    },
  },
  setup(api: SlotHostApi) {
    apiRef = api;
    if (installed) return;
    installed = true;
    bindProviders(api);
    setMobile(api.layout?.isMobile ?? false);
    // 视口形态变化（旋转/跨端）同步给面板深链行为
    try {
      const mq = window.matchMedia('(max-width: 768px), (hover: none) and (pointer: coarse)');
      const sync = (): void => setMobile(mq.matches || api.layout?.isMobile === true);
      mq.addEventListener?.('change', sync);
      sync();
    } catch {
      /* 老 WebView 无 matchMedia 变更事件：保持 setup 时的判定 */
    }
    installDomListeners();
    ensureRegistryChannel();
    // /goal 发送旁听：解析命令族写 kv（异步旁路，绝不影响发送链路）。
    // 注意宿主 emit 投递的是信封 {source, payload}——监听方必须拆一层。
    api.listen('user.prompt', (envelope: unknown) => {
      const p = (envelope as { payload?: { sessionId?: string; text?: string } } | null)?.payload ?? null;
      if (!p?.sessionId || typeof p.text !== 'string') return;
      commandController
        .handleGoalPrompt(p.sessionId, p.text)
        .then((note) => {
          if (note) commandController.toast(note);
        })
        .catch(() => {
          /* 旁听失败静默：目标只是辅助面 */
        });
    });
  },
};

export { CommandsPanel };
export default chatCommandsPlugin;
