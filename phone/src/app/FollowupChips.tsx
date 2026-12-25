/**
 * 回复后继续对话建议胶囊（FollowupChips）：
 * - 展示在消息流末尾，点左侧文字填入输入框可编辑，点右侧发送圆钮直接发送
 * - 场景演绎类建议（disguise=true）以虚线边框弱化区分
 * - 生成中静默不占位，不顶动已有消息，绝不遮挡顶栏
 */
import { app } from './controller.ts';
import { useStore } from './store.ts';
import type { FollowupItem } from '../core/followup.ts';

export function FollowupChips({
  lastAssistantId,
  sessionId: sessionIdProp,
}: {
  lastAssistantId: string | null;
  sessionId?: string | null;
}): React.JSX.Element | null {
  const globalSessionId = useStore(app.store, (s) => s.sessionId);
  const sessionId = sessionIdProp !== undefined ? sessionIdProp : globalSessionId;
  const activeTurn = useStore(app.store, (s) => (sessionId ? Object.prototype.hasOwnProperty.call(s.turnActivity, sessionId) : false));
  const studyActive = useStore(app.store, (s) => s.studyActive);
  const followup = useStore(app.store, (s) => (sessionId ? s.followups[sessionId] ?? null : null));

  if (!sessionId || activeTurn || studyActive || !followup) return null;
  if (lastAssistantId && followup.messageId !== lastAssistantId) return null;

  if (followup.status === 'generating') {
    return (
      <div className="pp-followup is-loading" data-testid="followup-loading" aria-live="polite">
        <span className="pp-followup-hint">正在生成下一步建议…</span>
      </div>
    );
  }

  if (followup.items.length === 0) return null;

  return (
    <div className="pp-followup" data-testid="followup-chips" aria-label="继续对话建议">
      {followup.items.map((it: FollowupItem, i: number) => (
        <div
          key={`${i}-${it.text}`}
          className={`pp-followup-chip${it.disguise ? ' is-disguise' : ''}`}
          data-disguise={it.disguise ? '1' : '0'}
        >
          <button
            type="button"
            className="pp-followup-text-btn"
            onClick={() => app.fillComposer(it.text)}
            title={it.disguise ? '场景演绎类建议 · 点击填入输入框' : '点击填入输入框（可编辑）'}
          >
            <span className="pp-followup-text">{it.text}</span>
          </button>
          <button
            type="button"
            className="pp-followup-send"
            onClick={(e) => {
              e.stopPropagation();
              app.clearFollowup(sessionId);
              void app.send(it.text);
            }}
            title="直接发送"
            aria-label={`直接发送：${it.text}`}
          >
            <svg viewBox="0 0 24 24" width="11" height="11" fill="none" aria-hidden="true">
              <path d="M4 12L20 4l-8 16-1.5-6.5L4 12z" fill="currentColor" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  );
}
