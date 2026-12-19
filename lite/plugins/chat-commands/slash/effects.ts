/**
 * chat-commands 执行层：往输入框 splice 文本（React 受控组件安全）+ 跨插件意图派发。
 *
 * 输入框插入走 DOM（原生 value setter + input 事件）：chat-lite 的 textarea 是
 * React 受控组件，直接改 value 再 dispatch input 会触发它的 onChange → 草稿持久化
 * /200k 上限/自适应增高全部沿用既有链路，无需 chat-lite 配合。
 */
import {
  CHANNEL_DRAWER_STATE,
  CHANNEL_DRAWER_EVENT,
  CHANNEL_PANEL_INTENT,
  CHANNEL_SESSION_INTENT,
  CHANNEL_SESSION_ACTIVE,
} from '@sdk';

/** 页面上的对话输入框（chat-lite 渲染，class 名稳定） */
export function findChatTextarea(): HTMLTextAreaElement | null {
  return document.querySelector('textarea.chat-textarea');
}

const TA_VALUE_SETTER: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(
  HTMLTextAreaElement.prototype,
  'value',
);

/** 把 [start,end) 区域替换为 insert，光标落在插入文本之后并聚焦。 */
export function spliceTextarea(ta: HTMLTextAreaElement, start: number, end: number, insert: string): void {
  const next = ta.value.slice(0, start) + insert + ta.value.slice(Math.max(start, end));
  if (TA_VALUE_SETTER?.set) TA_VALUE_SETTER.set.call(ta, next);
  else ta.value = next;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  const caret = Math.min(start + insert.length, next.length);
  ta.setSelectionRange(caret, caret);
  ta.focus();
}

/** 面板直达（notification-center 同款三连：抽屉状态 + 抽屉事件 + 面板意图）。 */
export function openPanelByName(title: string, isMobile: boolean): void {
  const w = window as unknown as Record<string, unknown>;
  if (isMobile) {
    w[CHANNEL_DRAWER_STATE] = 'panel';
    window.dispatchEvent(new CustomEvent(CHANNEL_DRAWER_EVENT, { detail: 'panel' }));
  }
  window.dispatchEvent(new CustomEvent(CHANNEL_PANEL_INTENT, { detail: { slot: 'panel', title } }));
}

/** 会话切换意图（消费方 chat-lite：无效 id 静默 no-op）。 */
export function switchSession(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(CHANNEL_SESSION_INTENT, { detail: { sessionId } }));
}

/** 活跃会话 id（chat-lite 只读镜像；读不到返回 null）。 */
export function activeSessionId(): string | null {
  const v = (window as unknown as Record<string, unknown>)[CHANNEL_SESSION_ACTIVE] as
    | { sessionId?: string | null }
    | undefined;
  return typeof v?.sessionId === 'string' && v.sessionId ? v.sessionId : null;
}
