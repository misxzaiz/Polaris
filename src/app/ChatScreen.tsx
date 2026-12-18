/** 对话主屏（v1.3 旗舰打磨版）：磨砂顶栏、跨会话待办提醒条、悬浮回底胶囊、焕新空状态与并发流式渲染。 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { AssistantBlock, UserBubble } from './MessageItem.tsx';
import { Composer } from './Composer.tsx';
import { FollowupChips } from './FollowupChips.tsx';
import { StageDock, NovelStatusBar } from './StageDock.tsx';
import { StudyStudio } from './StudyStudio.tsx';
import { WebBrowserDock } from './panels/BrowserPanel.tsx';
import { resolveActiveModel } from '../core/settings.ts';
import { SUGGESTIONS_NS, loadSuggestionPool } from '../core/suggestions.ts';
import { Button, Icon, IconButton } from './ui.tsx';
import type { ToolDef } from '../core/loop.ts';

function ApprovalCard(): React.JSX.Element | null {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const approval = useStore(app.store, (s) => (s.sessionId ? s.turns[s.sessionId]?.approval ?? null : null));
  if (!approval || !sessionId) return null;
  const detail = Object.entries(approval.args)
    .filter(([, v]) => typeof v === 'string' && !!v && v !== approval.summary)
    .map(([k, v]) => `${k}: ${String(v).length > 300 ? `${String(v).slice(0, 300)}…` : String(v)}`)
    .join('\n');
  const titleText =
    approval.risk === 'config'
      ? `AI 想要修改配置：${approval.label}`
      : approval.risk === 'plugin'
        ? `AI 想要热部署/管理插件：${approval.label}`
        : `AI 想在你的电脑上执行：${approval.label}`;
  return (
    <div className="pp-approval" role="alertdialog" aria-label="需要你的确认">
      <div className="pp-approval-head">
        <Icon name={approval.risk === 'computer' ? 'cpu' : 'sliders'} size={18} />
        <span>{titleText}</span>
      </div>
      {approval.summary && <pre className="pp-pre pp-approval-cmd">{approval.summary}</pre>}
      {detail && <pre className="pp-pre pp-approval-detail">{detail}</pre>}
      <div className="pp-approval-btns">
        <Button variant="soft" onClick={() => app.respondApproval(false, false, sessionId)}>
          拒绝
        </Button>
        <Button variant="primary" onClick={() => app.respondApproval(true, false, sessionId)}>
          允许
        </Button>
      </div>
      <button type="button" className="pp-approval-skip" onClick={() => app.respondApproval(true, true, sessionId)}>
        允许，之后不再逐条确认（可在会话设置里切换自主权限）
      </button>
    </div>
  );
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return '夜深了，有什么可以帮你？';
  if (h < 12) return '早安，有什么可以帮你？';
  if (h < 18) return '下午好，有什么可以帮你？';
  return '晚上好，有什么可以帮你？';
}

function suggestions(): string[] {
  const { capStatus, settings } = app.state;
  const on = (id: string): boolean => capStatus[id]?.available !== false && settings.caps[id] !== false;
  const out = ['帮我做一个带计时和统计的番茄钟交互页面'];
  if (on('map')) out.push('查一下附近地铁站，并用地图卡片展示');
  if (on('time')) out.push('现在几点了？');
  if (on('computer') && capStatus.computer?.available) out.push('在电脑上执行 echo hello，把输出告诉我');
  if (on('self_ops')) out.push('帮我记一条长期偏好：回复尽量简洁带要点');
  if (on('web')) out.push('看看 https://example.com 这个网页讲了什么');
  return out.slice(0, 4);
}

function EmptyState(): React.JSX.Element {
  const caps = useStore(app.store, (s) => s.capStatus);
  const ready = useStore(app.store, (s) => s.ready);
  const sessions = useStore(app.store, (s) => s.sessions);
  const chrome = useStore(app.store, (s) => s.settings.ui.chrome);
  const artifactsCount = useStore(app.store, (s) => s.artifacts.length);
  const galleryCount = useStore(app.store, (s) => s.galleryItems.length);
  const [customTips, setCustomTips] = useState<string[] | null>(null);

  // 打通开场建议池 KV：用户或 AI 通过 suggestions 工具增改后实时生效
  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      try {
        const raw = await app.pluginKvGet(SUGGESTIONS_NS, 'pool');
        if (!Array.isArray(raw)) {
          if (alive) setCustomTips(null);
          return;
        }
        const pool = await loadSuggestionPool({
          get: (k) => app.pluginKvGet(SUGGESTIONS_NS, k),
          set: (k, v) => app.pluginKvSet(SUGGESTIONS_NS, k, v),
          keys: () => app.pluginKvKeys(SUGGESTIONS_NS),
        });
        const enabled = pool.filter((x) => x.enabled && x.text.trim()).map((x) => x.text.trim());
        if (alive) setCustomTips(enabled.length ? enabled : null);
      } catch {
        if (alive) setCustomTips(null);
      }
    };
    void load();
    const onChanged = (): void => void load();
    window.addEventListener('polaris:suggestions-changed', onChanged);
    return () => {
      alive = false;
      window.removeEventListener('polaris:suggestions-changed', onChanged);
    };
  }, [ready]);

  const tips = useMemo(() => {
    const def = suggestions();
    if (customTips?.length) {
      const merged = [...customTips];
      if (caps.computer?.available && !merged.some((t) => t.includes('电脑'))) {
        merged.push('在电脑上执行 echo hello，把输出告诉我');
      }
      return merged.slice(0, chrome.preset === 'minimal' ? 3 : 4);
    }
    return def.slice(0, chrome.preset === 'minimal' && !caps.computer?.available ? 3 : 4);
  }, [caps, ready, customTips, chrome.preset]);
  const recent = sessions[0] ?? null;

  return (
    <div className="pp-empty">
      <div className="pp-empty-logo">
        <Icon name="spark" size={24} />
      </div>
      <h1 className="pp-empty-title">{greeting()}</h1>
      <p className="pp-empty-sub">输入内容开始对话 · 键入 / 唤起快捷命令</p>

      {chrome.showEmptyCards && (
        <div className="pp-empty-cards">
          <button type="button" className="pp-empty-card" data-testid="empty-study-btn" onClick={() => app.toggleStudyMode(true)}>
            <Icon name="spark" size={18} />
            <strong>互动带学</strong>
            <span>可玩演播台 · 共视私教</span>
          </button>
          <button type="button" className="pp-empty-card" onClick={() => app.openPanelHub('apps')}>
            <Icon name="code" size={18} />
            <strong>交互应用架</strong>
            <span>{artifactsCount ? `${artifactsCount} 个已保存` : 'HTML 实时渲染'}</span>
          </button>
          <button type="button" className="pp-empty-card" onClick={() => app.openPanelHub('map')}>
            <Icon name="map" size={18} />
            <strong>地图与地铁</strong>
            <span>查站 · 路线 · 天气</span>
          </button>
          <button type="button" className="pp-empty-card" onClick={() => app.openPanelHub('gallery')}>
            <Icon name="image" size={18} />
            <strong>本地画廊</strong>
            <span>{galleryCount ? `${galleryCount} 张图` : '直连画图模型'}</span>
          </button>
        </div>
      )}

      <div className="pp-suggest">
        {tips.map((t) => (
          <button key={t} type="button" className="pp-suggest-item" onClick={() => void app.send(t)}>
            {t}
          </button>
        ))}
      </div>

      {!chrome.showEmptyCards && (
        <button
          type="button"
          className="pp-empty-study-pill"
          data-testid="empty-study-pill"
          onClick={() => app.toggleStudyMode(true)}
        >
          <Icon name="spark" size={14} />
          <span>进入互动演播台学习</span>
        </button>
      )}

      {chrome.showResumePill && recent && (
        <button type="button" className="pp-resume-pill" onClick={() => void app.selectSession(recent.id)}>
          继续上次：{recent.title} →
        </button>
      )}
    </div>
  );
}

export function ChatScreen(): React.JSX.Element {
  const messages = useStore(app.store, (s) => s.messages);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const turns = useStore(app.store, (s) => s.turns);
  const awaitingMap = useStore(app.store, (s) => s.awaitingInteractiveBySession);
  const sessions = useStore(app.store, (s) => s.sessions);
  const settings = useStore(app.store, (s) => s.settings);
  const inbox = useStore(app.store, (s) => s.inbox);
  const warning = useStore(app.store, (s) => s.warning);
  const caps = useStore(app.store, (s) => s.caps);
  const artifactsCount = useStore(app.store, (s) => s.artifacts.length);
  const chatroomUnread = useStore(app.store, (s) =>
    (s.chatroomBundle?.rooms ?? []).reduce((sum, r) => sum + (r.unreadCount || 0), 0),
  );
  const studyActive = useStore(app.store, (s) => s.studyActive);
  const hasStudyStages = useStore(app.store, (s) => !!(s.studyState && s.studyState.stages.length > 0));
  const browserReserveTop = useStore(app.store, (s) => s.webBrowser.nativeReserveTopDp ?? 0);
  const activeFollowup = useStore(app.store, (s) => (s.sessionId ? s.followups[s.sessionId] ?? null : null));
  const stickyPx = settings.ui.stickyScrollPx;

  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showToBottom, setShowToBottom] = useState(false);

  const activeTurn = sessionId ? turns[sessionId] ?? null : null;
  const bgStreamingCount = Object.keys(turns).filter((id) => id !== sessionId).length;

  // 跨会话待办检测：后台有会话正在等用户审批或填写交互表单
  const bgAttention = useMemo(() => {
    for (const [sid, t] of Object.entries(turns)) {
      if (sid === sessionId) continue;
      if (t.approval) {
        const name = sessions.find((s) => s.id === sid)?.title || '后台会话';
        return { sid, text: `「${name}」等待确认：${t.approval.label}` };
      }
    }
    for (const [sid, title] of Object.entries(awaitingMap)) {
      if (sid === sessionId) continue;
      const name = sessions.find((s) => s.id === sid)?.title || '后台会话';
      return { sid, text: `「${name}」等待填写：${title}` };
    }
    return null;
  }, [turns, awaitingMap, sessionId, sessions]);

  const toolMap = useMemo(() => new Map<string, ToolDef>(caps.flatMap((c) => c.tools.map((t) => [t.name, t] as const))), [caps]);
  const curMeta = sessions.find((s) => s.id === sessionId);
  const title = curMeta?.title ?? '新对话';
  const resolvedModel = useMemo(
    () => resolveActiveModel(settings, curMeta?.modelRef, curMeta?.providerId),
    [settings, curMeta?.modelRef, curMeta?.providerId],
  );

  // 切换会话时重置跟滚状态
  useEffect(() => {
    stick.current = true;
    setShowToBottom(false);
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [sessionId]);

  // 贴底跟滚：仅订阅当前会话
  const mark = useRef(0);
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stick.current) return;
    if (mark.current) return;
    mark.current = window.requestAnimationFrame(() => {
      mark.current = 0;
      if (listRef.current && stick.current) listRef.current.scrollTop = listRef.current.scrollHeight;
    });
    return () => {
      if (mark.current) window.cancelAnimationFrame(mark.current);
      mark.current = 0;
    };
  }, [messages, activeTurn, inbox, warning, activeFollowup]);

  const visibleMessages = useMemo(
    () => (activeTurn ? messages.filter((m) => m.id !== activeTurn.assistantId) : messages),
    [messages, activeTurn],
  );

  const lastAssistantId = useMemo(() => {
    for (let i = visibleMessages.length - 1; i >= 0; i--) if (visibleMessages[i].role === 'assistant') return visibleMessages[i].id;
    return null;
  }, [visibleMessages]);

  const showEmpty = visibleMessages.length === 0 && !activeTurn;
  const hasBgWallpaper = settings.galleryDock.position === 'background';
  const glassClass = hasBgWallpaper && settings.appearance.bubbleGlass ? ' is-wallpaper-glass' : '';

  const scrollToBottom = (): void => {
    const el = listRef.current;
    if (!el) return;
    stick.current = true;
    setShowToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return (
    <div className={`pp-screen${glassClass}${studyActive ? ' is-study-focus' : ''}`}>
      {!studyActive && <StageDock zone="background" />}
      <header className="pp-topbar">
        <IconButton label="会话列表" className="pp-menu-btn" onClick={() => app.setDrawer(true)}>
          <Icon name="menu" />
          {bgAttention ? (
            <span className="pp-bg-dot is-warn" title={bgAttention.text} />
          ) : bgStreamingCount > 0 ? (
            <span className="pp-bg-dot" title={`后台有 ${bgStreamingCount} 个会话正在生成`} />
          ) : null}
        </IconButton>
        <button type="button" className="pp-title-wrap" onClick={() => app.setDrawer(true)} title={title}>
          <span className="pp-title">{title}</span>
          {settings.ui.chrome.showTopbarModel && resolvedModel && (
            <span className="pp-title-sub">{resolvedModel.model.label || resolvedModel.model.id}</span>
          )}
        </button>
        {!studyActive && hasStudyStages && (
          <button
            type="button"
            className="pp-studio-reenter"
            data-testid="study-reenter-btn"
            onClick={() => app.toggleStudyMode(true)}
          >
            演播台
          </button>
        )}
        <IconButton label="聊天室" className="pp-panel-btn" data-testid="topbar-chatroom-btn" onClick={() => app.openChatRoom()}>
          <Icon name="message" size={19} />
          {chatroomUnread > 0 && (
            <span className="pp-panel-badge pp-cr-badge">{chatroomUnread > 9 ? '9+' : chatroomUnread}</span>
          )}
        </IconButton>
        <IconButton label="工作台面板" className="pp-panel-btn" onClick={() => app.openPanelHub()}>
          <Icon name="apps" size={19} />
          {settings.ui.chrome.showTopbarBadge && artifactsCount > 0 && (
            <span className="pp-panel-badge">{artifactsCount > 9 ? '9+' : artifactsCount}</span>
          )}
        </IconButton>
        <IconButton label="设置" onClick={() => app.openSettings('models')}>
          <Icon name="settings" size={19} />
        </IconButton>
      </header>

      {bgAttention && (
        <div className="pp-attn-bar" role="status">
          <span className="pp-attn-dot" />
          <span className="pp-attn-text">{bgAttention.text}</span>
          <button type="button" className="pp-mini-btn on" onClick={() => void app.selectSession(bgAttention.sid)}>
            去处理
          </button>
        </div>
      )}

      <WebBrowserDock />
      {studyActive ? <StudyStudio /> : <StageDock zone="top" />}

      <div className="pp-list-wrap" style={browserReserveTop > 0 ? { paddingTop: browserReserveTop } : undefined}>
        <div
          className="pp-list"
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            stick.current = dist < stickyPx;
            setShowToBottom(dist > 220);
          }}
        >
          {showEmpty ? (
            studyActive ? (
              <div className="pp-studio-chat-hint">
                在上方演播台选个主题，或在下方直接说你想直观搞懂什么
              </div>
            ) : (
              <EmptyState />
            )
          ) : (
            <div className="pp-thread">
              {visibleMessages.map((m) =>
                m.role === 'user' ? (
                  <UserBubble key={m.id} msg={m} busy={!!activeTurn} />
                ) : (
                  <AssistantBlock
                    key={m.id}
                    msg={m}
                    toolMap={toolMap}
                    onRegenerate={m.id === lastAssistantId && !activeTurn ? () => app.regenerate() : undefined}
                    onContinue={
                      m.id === lastAssistantId && !activeTurn && m.stopped === 'max_steps'
                        ? (boostSteps) => app.continueAfterMaxSteps({ boostSteps, sessionId })
                        : undefined
                    }
                  />
                ),
              )}
              {activeTurn && (
                <AssistantBlock
                  key={`live-${activeTurn.assistantId}`}
                  turn={{
                    text: activeTurn.text,
                    reasoning: activeTurn.reasoning,
                    tools: activeTurn.tools,
                    blocks: activeTurn.blocks,
                    firstTokenAt: activeTurn.firstTokenAt,
                    startedAt: activeTurn.startedAt,
                  }}
                  toolMap={toolMap}
                />
              )}
              <FollowupChips lastAssistantId={lastAssistantId} />
            </div>
          )}
        </div>

        {showToBottom && !showEmpty && (
          <button type="button" className={`pp-tobottom${activeTurn ? ' is-live' : ''}`} onClick={scrollToBottom} aria-label="回到底部">
            <Icon name="down" size={15} />
            <span>{activeTurn ? '跟随最新输出' : '回到底部'}</span>
          </button>
        )}
      </div>

      <ApprovalCard />
      <StageDock zone="aboveInput" />
      <NovelStatusBar />
      <StageDock zone="floating" />

      {warning && (
        <div className="pp-inbox pp-warning" role="alert">
          <Icon name="alert" size={18} />
          <span className="pp-inbox-text">{warning}</span>
          <Button small variant="ghost" onClick={() => app.clearWarning()}>
            知道了
          </Button>
        </div>
      )}
      {inbox && (
        <div className="pp-inbox">
          <Icon name="clip" size={18} />
          <span className="pp-inbox-text">
            收到分享的{inbox.text?.trim() ? '文字' : ''}
            {inbox.text?.trim() && inbox.files?.length ? '和' : ''}
            {inbox.files?.length ? `${inbox.files.length} 个文件` : ''}
          </span>
          <Button small variant="ghost" onClick={() => app.dismissInbox()}>
            忽略
          </Button>
          <Button small variant="ghost" onClick={() => void app.acceptInbox()}>
            加入输入框
          </Button>
          <Button small variant="primary" onClick={() => void app.askInbox()}>
            直接问
          </Button>
        </div>
      )}
      <Composer />
    </div>
  );
}
