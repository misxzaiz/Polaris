import { useEffect, useReducer, useRef, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';

const PAGE_SIZE = 12;

/**
 * 长历史一次渲染会让滚动、流式跟随都承担整棵 DOM 的布局成本。只给未读段占位，
 * 按消息 ID 记住已读范围，跨月前插、删除改变分段边界后仍保留原节点和编辑状态。
 */
export function HistoryPages<T extends { id: string }>({
  messages, listRef, estimatedHeight, renderMessage, openedMessages,
}: {
  messages: T[];
  listRef: RefObject<HTMLDivElement>;
  estimatedHeight: number;
  renderMessage: (message: T, index: number) => ReactNode;
  openedMessages?: Set<string>;
}): React.JSX.Element {
  const localMessages = useRef(new Set<string>());
  const opened = openedMessages ?? localMessages.current;
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const tailStart = Math.max(0, messages.length - PAGE_SIZE);

  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof IntersectionObserver === 'undefined') return;
    const ids = new Set(messages.map((m) => m.id));
    for (const id of opened) if (!ids.has(id)) opened.delete(id);
    const markPage = (start: number): void => {
      const end = Math.min(messages.length, start + PAGE_SIZE);
      for (let i = start; i < end; i++) opened.add(messages[i].id);
    };
    for (let i = 0; i < messages.length; i += PAGE_SIZE) {
      if (i + PAGE_SIZE > tailStart || pageOpened(i)) markPage(i);
    }
    const pending = list.querySelectorAll<HTMLElement>('[data-history-start]');
    if (!pending.length) return;

    const observer = new IntersectionObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        if (!entry.isIntersecting || !entry.target.isConnected) continue;
        const start = Number(entry.target.getAttribute('data-history-start'));
        markPage(start);
        changed = true;
      }
      if (changed) refresh();
    }, { root: list, rootMargin: '600px 0px' });
    for (const page of pending) observer.observe(page);

    // 进度条与断点朗读都需要在同一次定位中拿到真实节点，不能等待下一次滚动观察。
    const reveal = (event: Event): void => {
      const id = (event as CustomEvent<string>).detail;
      const index = messages.findIndex((m) => m.id === id);
      if (index < 0) return;
      markPage(index - index % PAGE_SIZE);
      flushSync(refresh);
    };
    list.addEventListener('polaris:reveal-message', reveal);
    return () => {
      observer.disconnect();
      list.removeEventListener('polaris:reveal-message', reveal);
    };
  }, [messages, listRef, opened, tailStart, revision]);

  function pageOpened(start: number): boolean {
    const end = Math.min(messages.length, start + PAGE_SIZE);
    for (let i = start; i < end; i++) if (opened.has(messages[i].id)) return true;
    return false;
  }

  const rows: ReactNode[] = [];
  for (let i = 0; i < messages.length; i += PAGE_SIZE) {
    const firstId = messages[i].id;
    const end = Math.min(messages.length, i + PAGE_SIZE);
    if (end <= tailStart && !pageOpened(i) && typeof IntersectionObserver !== 'undefined') {
      rows.push(
        <div
          key={firstId}
          data-history-start={i}
          data-history-end={end}
          aria-hidden="true"
          style={{ height: PAGE_SIZE * estimatedHeight, overflowAnchor: 'none' }}
        />,
      );
      continue;
    }
    for (let j = i; j < end; j++) {
      rows.push(renderMessage(messages[j], j));
    }
  }
  return <>{rows}</>;
}
