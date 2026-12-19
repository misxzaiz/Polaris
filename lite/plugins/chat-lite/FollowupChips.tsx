/**
 * 继续对话建议 chips（MessageStream 底部）：点文字→填入输入框可编辑；
 * 点发送圆钮→直接发送；虚线胶囊=场景演绎类。
 *
 * 数据源 followupSuggest 的轻量订阅（不走 store——建议是瞬态 UI，不落会话档案）。
 * 填入复用 onCompose 通道（与空态建议同一路径：写草稿+聚焦光标到行尾）。
 */
import { useEffect, useState } from 'react';
import { useSessionStore } from './store';
import { getFollowup, subscribeFollowup, type FollowupItem } from './followupSuggest';
import { requestCompose, sendUserMessage } from './index';

export function FollowupChips(): JSX.Element | null {
  const activeId = useSessionStore((s) => s.activeId);
  const streaming = useSessionStore((s) =>
    !!(s.sessions.find((x) => x.id === s.activeId)?.messages.some((m) => m.streaming)),
  );
  const [state, setState] = useState(() => getFollowup());

  useEffect(() => subscribeFollowup(() => setState(getFollowup())), []);

  // 非当前会话 / 流式中 / 无建议：不渲染
  if (!activeId || !state || state.sessionId !== activeId || streaming) return null;
  if (state.status !== 'ready' || state.items.length === 0) return null;

  const onFill = (text: string): void => requestCompose(text);
  const onSend = (text: string): void => { void sendUserMessage(text); };

  return (
    <div className="chat-followup" data-testid="followup-chips">
      {state.items.map((it: FollowupItem, i: number) => (
        <div
          key={`${i}-${it.text}`}
          className={`chat-followup-chip${it.disguise ? ' disguise' : ''}`}
          onClick={() => onFill(it.text)}
          title={it.disguise ? '场景演绎类建议 · 点击填入输入框' : '点击填入输入框（可编辑）'}
        >
          <span className="chat-followup-text">{it.text}</span>
          <button
            type="button"
            className="chat-followup-send"
            onClick={(e) => { e.stopPropagation(); onSend(it.text); }}
            title="直接发送"
            aria-label={`直接发送：${it.text}`}
          >
            <svg viewBox="0 0 24 24" width="10" height="10" fill="none" aria-hidden="true">
              <path d="M4 12L20 4l-8 16-1.5-6.5L4 12z" fill="currentColor" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  );
}
