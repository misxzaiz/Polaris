/** 左侧抽屉（v1.3 升级版）：时间分组（置顶/今天/昨天/近7天/更早）+ 后台流式与待办状态 + 快捷停止。 */
import { useEffect, useMemo, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { useOverlay } from './useOverlay.ts';
import type { SessionMeta } from '../core/types.ts';
import { Button, Icon, IconButton, relativeTime, Sheet } from './ui.tsx';

function groupSessions(list: SessionMeta[]): Array<{ label: string; items: SessionMeta[] }> {
  const pinned: SessionMeta[] = [];
  const today: SessionMeta[] = [];
  const yesterday: SessionMeta[] = [];
  const week: SessionMeta[] = [];
  const older: SessionMeta[] = [];

  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  const startWeek = startToday - 7 * 86_400_000;

  for (const s of list) {
    if (s.pinned) pinned.push(s);
    else if (s.updatedAt >= startToday) today.push(s);
    else if (s.updatedAt >= startYesterday) yesterday.push(s);
    else if (s.updatedAt >= startWeek) week.push(s);
    else older.push(s);
  }
  return [
    { label: '置顶', items: pinned },
    { label: '今天', items: today },
    { label: '昨天', items: yesterday },
    { label: '近 7 天', items: week },
    { label: '更早', items: older },
  ].filter((g) => g.items.length > 0);
}

export function Drawer(): React.JSX.Element | null {
  const open = useStore(app.store, (s) => s.drawerOpen);
  const sessions = useStore(app.store, (s) => s.sessions);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const turnActivity = useStore(app.store, (s) => s.turnActivity);
  const awaitingMap = useStore(app.store, (s) => s.awaitingInteractiveBySession);
  const windowedIds = useStore(app.store, (s) => s.windowedSessionIds);
  const providers = useStore(app.store, (s) => s.settings.providers);
  const chatroomUnread = useStore(app.store, (s) =>
    (s.chatroomBundle?.rooms ?? []).reduce((sum, r) => sum + (r.unreadCount || 0), 0),
  );
  const [query, setQuery] = useState('');
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renameFor, setRenameFor] = useState<{ id: string; title: string } | null>(null);
  const [deleteFor, setDeleteFor] = useState<SessionTitle | null>(null);
  // 删除提交期间防连点：只有底层确认后才关确认框，失败留在原地并提示重试
  const [deleteBusy, setDeleteBusy] = useState(false);

  // 2C：抽屉纳入统一浮层登记——Esc/返回只关栈顶（内层子 Sheet 自行登记在上层），关闭恢复焦点
  const drawerOverlay = useOverlay(open, () => close(), 'drawer');

  useEffect(() => {
    if (!open) {
      setMenuFor(null);
      setRenameFor(null);
      setDeleteFor(null);
    }
  }, [open]);

  const close = (): void => {
    if (history.state?.ppOverlay) history.back();
    else app.setDrawer(false);
  };

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? sessions.filter((s) => s.title.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q)) : sessions;
  }, [sessions, query]);

  const groups = useMemo(() => groupSessions(list), [list]);

  if (!open) return null;
  return (
    <div className="pp-drawer-backdrop" onClick={() => drawerOverlay.requestClose()} role="presentation">
      <nav className="pp-drawer" aria-label="会话" onClick={(e) => e.stopPropagation()}>
        <div className="pp-drawer-head">
          <span className="pp-brand">
            <Icon name="spark" size={20} />
            Polaris
          </span>
          <IconButton label="关闭" onClick={close}>
            <Icon name="x" />
          </IconButton>
        </div>
        <Button variant="primary" className="pp-newchat" onClick={() => app.newSession()}>
          <Icon name="plus" size={18} />
          新对话
        </Button>
        <button type="button" className="pp-drawer-chatroom-entry" onClick={() => app.openChatRoom()}>
          <Icon name="message" size={17} />
          <span className="pp-grow">聊天室 · 主动闲聊</span>
          {chatroomUnread > 0 && <span className="pp-cr-unread">{chatroomUnread > 9 ? '9+' : chatroomUnread}</span>}
        </button>
        <div className="pp-search">
          <Icon name="search" size={16} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索会话" aria-label="搜索会话" />
        </div>
        <div className="pp-session-list">
          {list.length === 0 && <div className="pp-session-empty">{sessions.length ? '没有匹配的会话' : '还没有会话，发一条消息开始吧'}</div>}
          {groups.map((g) => (
            <div key={g.label} className="pp-session-group">
              <div className="pp-session-group-label">{g.label}</div>
              {g.items.map((s) => {
                const lockedProv = providers.find((p) => p.id === (s.modelRef?.providerId ?? s.providerId));
                const lockName = s.modelRef?.modelId || lockedProv?.name || (s.providerId ? '已锁定模型' : '');
                const isStreaming = Object.prototype.hasOwnProperty.call(turnActivity, s.id);
                const needsAttn = !!(turnActivity[s.id] || awaitingMap[s.id]);
                return (
                  <div key={s.id} className={`pp-session${s.id === sessionId ? ' is-active' : ''}`}>
                    <button type="button" className="pp-session-main" onClick={() => void app.selectSession(s.id)}>
                      <span className="pp-session-title">
                        {needsAttn ? (
                          <span className="pp-live-dot is-warn" title="等待你的确认或填写" />
                        ) : isStreaming ? (
                          <span className="pp-live-dot" title="后台生成中" />
                        ) : null}
                        {s.pinned && <span className="pp-pin-mark" title="已置顶">📌</span>} {s.title}
                        {windowedIds.includes(s.id) && <span className="pp-win-mark" title="多窗口显示中">▦</span>}
                      </span>
                      <span className="pp-session-meta">
                        {needsAttn ? (
                          <span className="pp-session-attn">待处理 · </span>
                        ) : isStreaming ? (
                          <span className="pp-session-streaming">生成中 · </span>
                        ) : null}
                        {lockName && <span className="pp-session-lock">🔒 {lockName}</span>}
                        {relativeTime(s.updatedAt)} · {s.count} 条
                      </span>
                    </button>
                    {isStreaming && (
                      <button
                        type="button"
                        className="pp-mini-btn danger"
                        style={{ height: 24, padding: '0 6px', fontSize: 11 }}
                        onClick={() => app.stop(s.id)}
                        title="停止该会话生成"
                      >
                        停
                      </button>
                    )}
                    <IconButton label="会话操作" onClick={() => setMenuFor(s.id)}>
                      <Icon name="more" size={18} />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="pp-drawer-foot">
          <button type="button" className="pp-drawer-link" onClick={() => app.openPanelHub()}>
            <Icon name="apps" size={18} />
            面板中心
          </button>
          <button type="button" className="pp-drawer-link" onClick={() => app.openSettings('home')}>
            <Icon name="settings" size={18} />
            应用设置
          </button>
        </div>
      </nav>

      {menuFor && (
        <Sheet
          title="会话操作"
          onClose={() => setMenuFor(null)}
          footer={
            <Button
              variant="danger"
              onClick={() => {
                const s = sessions.find((x) => x.id === menuFor);
                if (s) setDeleteFor(s);
                setMenuFor(null);
              }}
            >
              <Icon name="trash" size={16} /> 删除会话
            </Button>
          }
        >
          <div className="pp-stack">
            <p className="pp-muted">「{sessions.find((x) => x.id === menuFor)?.title}」</p>
            <Button
              variant="soft"
              onClick={() => {
                const s = sessions.find((x) => x.id === menuFor);
                if (s) setRenameFor({ id: s.id, title: s.title });
                setMenuFor(null);
              }}
            >
              <Icon name="edit" size={16} /> 重命名
            </Button>
            <Button
              variant="soft"
              onClick={() => {
                void app.togglePinSession(menuFor);
                setMenuFor(null);
              }}
            >
              <Icon name="pin" size={16} /> {sessions.find((x) => x.id === menuFor)?.pinned ? '取消置顶' : '置顶会话'}
            </Button>
            <Button
              variant="soft"
              onClick={() => {
                app.toggleWindowedSession(menuFor);
                setMenuFor(null);
              }}
            >
              <Icon name="grid" size={16} />{' '}
              {windowedIds.includes(menuFor) ? '移出多窗口显示' : '在多窗口中显示'}
            </Button>
            <Button
              variant="soft"
              onClick={() => {
                const s = sessions.find((x) => x.id === menuFor);
                const id = menuFor;
                setMenuFor(null);
                void app
                  .exportSessionMarkdown(id)
                  .then((md) => {
                    const safe = (s?.title ?? '会话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
                    const name = `${safe}.md`;
                    return app.saveTextFile(name, 'text/markdown', md).then((saved) => {
                      if (!saved) {
                        const blob = new Blob([md], { type: 'text/markdown' });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = name;
                        document.body.appendChild(a);
                        a.click();
                        a.remove();
                        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
                      }
                    });
                  })
                  .catch((e) => app.toast(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
              }}
            >
              <Icon name="download" size={16} /> 导出 Markdown
            </Button>
          </div>
        </Sheet>
      )}

      {renameFor && <RenameSheet id={renameFor.id} title={renameFor.title} onClose={() => setRenameFor(null)} />}
      {deleteFor && (
        <Sheet
          title="删除会话？"
          onClose={() => setDeleteFor(null)}
          footer={
            <>
              <Button variant="soft" onClick={() => setDeleteFor(null)} disabled={deleteBusy}>
                取消
              </Button>
              <Button
                variant="danger"
                disabled={deleteBusy}
                onClick={() => {
                  setDeleteBusy(true);
                  app
                    .deleteSession(deleteFor.id)
                    .catch((e) => app.toast(`删除失败：${e instanceof Error ? e.message : String(e)}，请重试`, 'error'))
                    .finally(() => {
                      setDeleteBusy(false);
                      setDeleteFor(null);
                    });
                }}
              >
                {deleteBusy ? '正在删除…' : '删除'}
              </Button>
            </>
          }
        >
          <p className="pp-muted">「{deleteFor.title}」及其 {deleteFor.count} 条消息会被删除，无法恢复。</p>
        </Sheet>
      )}
    </div>
  );
}

type SessionTitle = { id: string; title: string; count: number; providerId?: string };

function RenameSheet({ id, title, onClose }: { id: string; title: string; onClose: () => void }): React.JSX.Element {
  const [value, setValue] = useState(title);
  const save = (): void => {
    if (value.trim() && value.trim() !== title) void app.renameSession(id, value.trim());
    onClose();
  };
  return (
    <Sheet
      title="重命名会话"
      onClose={onClose}
      footer={
        <>
          <Button variant="soft" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" onClick={save}>
            保存
          </Button>
        </>
      }
    >
      <input className="pp-input pp-input-block" value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} aria-label="会话名称" />
    </Sheet>
  );
}
