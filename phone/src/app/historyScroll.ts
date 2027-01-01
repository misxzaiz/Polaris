/** 进度条与朗读按消息 ID 定位到同一会话的历史段。 */
export function findHistoryMessage(list: HTMLElement, id: string): HTMLElement | null {
  const selector = `[data-msg-id="${CSS.escape(id)}"]`;
  const node = list.querySelector<HTMLElement>(selector);
  if (node) return node;
  list.dispatchEvent(new CustomEvent('polaris:reveal-message', { detail: id }));
  return list.querySelector<HTMLElement>(selector);
}

/** 长距离平滑滚动会触发沿途所有历史段挂载，跨段时直接定位。 */
export function scrollHistoryTo(list: HTMLElement, top: number): void {
  const far = Math.abs(top - list.scrollTop) > list.clientHeight * 2;
  const skipAnimation = far && list.querySelector('[data-history-start]');
  list.scrollTo({ top, behavior: skipAnimation ? 'instant' : 'smooth' });
}
