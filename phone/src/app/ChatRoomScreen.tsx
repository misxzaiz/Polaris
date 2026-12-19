/**
 * 聊天室主屏（v3 全能力复用 × 零挤压 × 活人群聊层）：
 * - 顶栏严格 4 位对齐主对话（返回 + 群名/在线动态▾ + 工作台PanelHub + 活跃一下✦），360dp 屏零挤压；
 * - 输入框直接复用共享 `<Composer adapter={...} />`（拍照/相册/文件真多模态 + 4 键零挤压工具栏 + 语音STT + `/`斜杠命令 + 全屏编辑）；
 * - 消息流直接复用 `<ToolCard />`（地图/画图/HTML预览/交互卡/媒体/插件卡全外露可交互）、`<WebBrowserDock />` 与 `<StageDock />`；
 * - 保留完整活人群聊体验（原生流式多角色短气泡、语音条朗读+转文字、微信文章分享卡直开轻浏览器、轻点气泡浮出表情反应、按月永久历史与全历史搜索）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { isArtifactTool } from '../core/blocks.ts';
import type { ReplyQuote, RoomMessage, RoomPersona, RoomProcessTrace } from '../core/chatroom.ts';
import type { ToolDef } from '../core/loop.ts';
import { renderMarkdown } from '../core/markdown.ts';
import { resolveActiveModel } from '../core/settings.ts';
import { Composer, type ComposerAdapter } from './Composer.tsx';
import { StageDock } from './StageDock.tsx';
import { ToolCard } from './ToolCard.tsx';
import { WebBrowserDock } from './panels/BrowserPanel.tsx';
import { ChatRoomConfigSheet } from './ChatRoomConfigSheet.tsx';
import { Button, Icon, IconButton, Spinner } from './ui.tsx';

function formatClock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatTimeDivider(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const clock = formatClock(ts);
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return clock;
  }
  const y = new Date(now - 86_400_000);
  if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) {
    return `昨天 ${clock}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${clock}`;
}

function fmtTraceDur(ms: number): string {
  if (!ms || ms < 1000) return `${Math.max(100, Math.round(ms || 100))}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

/** 紧凑可折叠过程条：思考过程 + 工具步骤（运行中展开实时追踪，完成后折成一行，随时点开复盘） */
function ProcessTraceBar({ trace, live }: { trace: RoomProcessTrace; live?: boolean }): React.JSX.Element {
  const [expanded, setExpanded] = useState(Boolean(live));
  useEffect(() => {
    if (live) setExpanded(true);
  }, [live]);

  const hasReasoning = Boolean(trace.reasoning?.trim());
  const toolCount = trace.tools.length;
  const parts: string[] = [];
  if (trace.mode === 'deep') parts.push('深度分析');
  if (hasReasoning) parts.push('思考');
  if (toolCount > 0) parts.push(`调用 ${toolCount} 项能力`);
  if (!parts.length) parts.push(live ? '分析中' : '过程');

  return (
    <div className={`pp-cr-trace${live ? ' is-live' : ''}`} data-testid={live ? 'chatroom-live-process' : 'chatroom-saved-process'}>
      <button
        type="button"
        className="pp-cr-trace-head"
        onClick={(e) => {
          e.stopPropagation();
          setExpanded((v) => !v);
        }}
      >
        {live ? <Spinner size={12} /> : <Icon name="spark" size={12} />}
        <span>{parts.join(' · ')}</span>
        {!live && trace.durationMs > 0 && <span className="pp-cr-trace-dur">{fmtTraceDur(trace.durationMs)}</span>}
        <Icon name="down" size={12} className={`pp-cr-trace-chev${expanded ? ' is-open' : ''}`} />
      </button>
      {expanded && (
        <div className="pp-cr-trace-body">
          {trace.tools.map((st) => (
            <div key={st.id} className="pp-cr-trace-step">
              <span className={`pp-cr-trace-dot is-${st.status}`} />
              <span className="pp-cr-trace-label">
                {st.label}
                {st.summary ? `：${st.summary}` : ''}
              </span>
              {st.durationMs ? <span className="pp-cr-trace-dur">{fmtTraceDur(st.durationMs)}</span> : null}
            </div>
          ))}
          {hasReasoning && <div className="pp-cr-trace-think">{trace.reasoning}</div>}
        </div>
      )}
    </div>
  );
}

const REACTION_EMOJIS = ['😂', '❤️', '🔥', '👍', '😒'];

export function ChatRoomScreen(): React.JSX.Element {
  const bundle = useStore(app.store, (s) => s.chatroomBundle);
  const activeRoomId = useStore(app.store, (s) => s.activeChatRoomId);
  const messagesByRoom = useStore(app.store, (s) => s.chatroomMessages);
  const hasMoreByRoom = useStore(app.store, (s) => s.chatroomHasMore);
  const typingName = useStore(app.store, (s) => s.chatroomTypingName);
  const chatMode = useStore(app.store, (s) => s.chatroomMode);
  const chatEffort = useStore(app.store, (s) => s.chatroomEffort);
  const liveBubbles = useStore(app.store, (s) => s.chatroomLiveBubbles);
  const liveTools = useStore(app.store, (s) => s.chatroomLiveTools);
  const liveProcess = useStore(app.store, (s) => s.chatroomLiveProcess);
  const approval = useStore(app.store, (s) => s.chatroomApproval);
  const lastError = useStore(app.store, (s) => s.chatroomLastError);
  const browserReserveTop = useStore(app.store, (s) => s.webBrowser.nativeReserveTopDp ?? 0);
  const sending = useStore(app.store, (s) => s.chatroomSending);
  const proactiveRunning = useStore(app.store, (s) => s.chatroomProactiveRunning);
  const proactiveStatus = useStore(app.store, (s) => s.chatroomProactiveStatus);
  const settings = useStore(app.store, (s) => s.settings);
  const caps = useStore(app.store, (s) => s.caps);

  const [replyQuote, setReplyQuote] = useState<ReplyQuote | null>(null);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const [expandedVoiceIds, setExpandedVoiceIds] = useState<Record<string, boolean>>({});
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [roomPickerOpen, setRoomPickerOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<RoomMessage[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showToBottom, setShowToBottom] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const rooms = bundle?.rooms ?? [];
  const personas = bundle?.personas ?? [];
  const activeRoom = rooms.find((r) => r.id === activeRoomId) ?? rooms[0] ?? null;
  const messages: RoomMessage[] = activeRoom ? (messagesByRoom[activeRoom.id] ?? []) : [];
  const hasMore = activeRoom ? Boolean(hasMoreByRoom[activeRoom.id]) : false;

  const toolMap = useMemo(() => new Map<string, ToolDef>(caps.flatMap((c) => c.tools.map((t) => [t.name, t] as const))), [caps]);
  const personaMap = useMemo(() => new Map<string, RoomPersona>(personas.map((p) => [p.id, p])), [personas]);
  const roomMembers = useMemo(
    () => (activeRoom ? activeRoom.memberIds.map((id) => personaMap.get(id)).filter((x): x is RoomPersona => Boolean(x)) : []),
    [activeRoom, personaMap],
  );

  const resolvedModel = useMemo(
    () => resolveActiveModel(settings, bundle?.schedule.chatModelRef ?? undefined),
    [settings, bundle?.schedule.chatModelRef],
  );
  const modelBadge = resolvedModel ? (resolvedModel.model.label || resolvedModel.model.id).slice(0, 10) : '未选模型';
  const hasBgWallpaper = settings.galleryDock.position === 'background';
  const glassClass = hasBgWallpaper && settings.appearance.bubbleGlass ? ' is-wallpaper-glass' : '';

  const liveSubtitle = useMemo(() => {
    if (typingName) return `${typingName} 正在输入…`;
    if (sending && proactiveStatus) return proactiveStatus;
    if (sending) return `${roomMembers[0]?.name || '对方'} 正在输入…`;
    if (proactiveRunning) return proactiveStatus || `${roomMembers[0]?.name || '群友'} 正在刷手机…`;
    if (!activeRoom) return '';
    if (activeRoom.mode === 'dm') return '在线 · 随时能聊';
    const names = roomMembers.slice(0, 3).map((m) => m.name).join('、');
    return names ? `${names} 在线` : '群聊在线';
  }, [typingName, sending, proactiveStatus, proactiveRunning, activeRoom, roomMembers]);

  useEffect(() => {
    if (!bundle) void app.loadChatroomState();
  }, [bundle]);

  useEffect(() => {
    setActiveActionMsgId(null);
    setReplyQuote(null);
    stickRef.current = true;
    setShowToBottom(false);
  }, [activeRoom?.id]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, sending, typingName, liveBubbles, liveTools, liveProcess, activeRoom?.id]);

  const scrollToBottom = (): void => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const insertMention = (name: string): void => {
    window.dispatchEvent(new CustomEvent('polaris:compose-append', { detail: `@${name} ` }));
  };

  const playVoiceMsg = async (m: RoomMessage): Promise<void> => {
    setPlayingVoiceId(m.id);
    try {
      await app.speak(m.text);
    } catch {
      setExpandedVoiceIds((prev) => ({ ...prev, [m.id]: true }));
    } finally {
      setPlayingVoiceId((cur) => (cur === m.id ? null : cur));
    }
  };

  const runHistorySearch = async (q: string): Promise<void> => {
    setSearchQuery(q);
    if (!activeRoom || !q.trim()) {
      setSearchHits([]);
      return;
    }
    const hits = await app.searchChatRoomHistory(activeRoom.id, q);
    setSearchHits(hits);
  };

  const loadOlder = async (): Promise<void> => {
    if (!activeRoom || loadingOlder || !hasMore) return;
    setLoadingOlder(true);
    try {
      await app.loadOlderChatRoomMessages(activeRoom.id);
    } finally {
      setLoadingOlder(false);
    }
  };

  const liveArtifactTools = useMemo(() => liveTools.filter(isArtifactTool), [liveTools]);

  // 共享 Composer 适配器：100% 复用主对话旗舰输入框，0 新增挤压按钮
  const composerAdapter: ComposerAdapter = useMemo(
    () => ({
      draftId: `chatroom:${activeRoom?.id ?? 'default'}`,
      busy: sending || proactiveRunning,
      placeholder:
        activeRoom?.mode === 'group'
          ? '发消息、传图/文件，或输 / 用全量工具与斜杠命令…'
          : '聊点什么，或输 / 唤起全量工具…',
      settingsBadge: chatMode === 'deep' ? `深·${modelBadge.slice(0, 7)}` : modelBadge,
      settingsHighlight: chatMode === 'deep' || Boolean(chatEffort && chatEffort !== 'off') || settings.autonomyMode === 'yolo',
      settingsLabel: '对话与群设置',
      hideNewChat: true,
      hideContextRing: true,
      disableSwipe: true,
      testId: 'chatroom-composer',
      aboveBar: (
        <>
          {replyQuote && (
            <div className="pp-cr-reply-bar">
              <span className="pp-ellipsis">
                引用 <strong>{replyQuote.senderName}</strong>：{replyQuote.snippet}
              </span>
              <button type="button" className="pp-cr-reply-x" aria-label="取消引用" onClick={() => setReplyQuote(null)}>
                <Icon name="x" size={13} />
              </button>
            </div>
          )}
          {activeRoom?.mode === 'group' && roomMembers.length > 1 && (
            <div className="pp-cr-quickbar">
              {roomMembers.map((p) => (
                <button key={p.id} type="button" className="pp-tool-pill" onClick={() => insertMention(p.name)}>
                  @{p.name}
                </button>
              ))}
            </div>
          )}
        </>
      ),
      onSend: (content) => {
        if (!activeRoom) return;
        const quote = replyQuote ?? undefined;
        setReplyQuote(null);
        stickRef.current = true;
        void app.sendChatRoomContent(content, activeRoom.id, { replyTo: quote });
      },
      onStop: () => app.stopChatRoomSend(),
      onOpenSettings: () => app.setChatroomConfigOpen(true),
    }),
    [activeRoom, sending, proactiveRunning, chatMode, chatEffort, modelBadge, settings.autonomyMode, replyQuote, roomMembers],
  );

  return (
    <div className={`pp-screen pp-chatroom-screen${glassClass}`} data-testid="chatroom-screen">
      <StageDock zone="background" />

      {/* 顶栏严格 4 位（对齐主对话，360dp 零挤压） */}
      <header className="pp-topbar">
        <IconButton label="返回助手" onClick={() => app.closeChatRoom()}>
          <Icon name="back" />
        </IconButton>
        <button
          type="button"
          className="pp-title-wrap pp-cr-room-trigger"
          onClick={() => setRoomPickerOpen((v) => !v)}
          data-testid="chatroom-room-switch"
        >
          <span className="pp-title">
            <span className="pp-ellipsis">
              {activeRoom?.name ?? '聊天室'}
              {activeRoom?.mode === 'group' ? ` (${roomMembers.length + 1})` : ''}
            </span>
            <Icon name="down" size={14} />
          </span>
          <span className={`pp-title-sub${typingName || sending || proactiveRunning ? ' is-live' : ''}`}>{liveSubtitle}</span>
        </button>
        <IconButton label="工作台面板" className="pp-panel-btn" data-testid="chatroom-panelhub-btn" onClick={() => app.openPanelHub()}>
          <Icon name="apps" size={19} />
        </IconButton>
        <IconButton
          label="活跃一下"
          data-testid="chatroom-pulse-btn"
          disabled={proactiveRunning || sending}
          onClick={() => void app.triggerProactivePulse({ roomId: activeRoom?.id, force: true, mode: chatMode === 'deep' ? 'deep_scout' : 'auto' })}
        >
          {proactiveRunning ? <Spinner size={17} /> : <Icon name="spark" size={18} />}
        </IconButton>
      </header>

      {/* 群切换 + 快捷搜历史 / 深度调研下拉条（零占顶栏宽度） */}
      {roomPickerOpen && rooms.length > 0 && (
        <div className="pp-cr-room-bar" data-testid="chatroom-room-bar">
          {rooms.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`pp-cr-room-pill${r.id === activeRoom?.id ? ' is-active' : ''}`}
              onClick={() => {
                setRoomPickerOpen(false);
                void app.selectChatRoom(r.id);
              }}
            >
              <span>{r.mode === 'group' ? '👥' : '✨'} {r.name}</span>
              {r.unreadCount > 0 && <span className="pp-cr-unread">{r.unreadCount > 9 ? '9+' : r.unreadCount}</span>}
            </button>
          ))}
          <button
            type="button"
            className="pp-cr-room-pill pp-cr-room-manage"
            data-testid="chatroom-search-btn"
            onClick={() => {
              setRoomPickerOpen(false);
              setSearchOpen((v) => !v);
            }}
          >
            搜历史
          </button>
          <button
            type="button"
            className="pp-cr-room-pill pp-cr-room-manage"
            disabled={proactiveRunning || sending}
            onClick={() => {
              setRoomPickerOpen(false);
              void app.triggerProactivePulse({ roomId: activeRoom?.id, force: true, mode: 'deep_scout' });
            }}
          >
            深度调研逛网
          </button>
          <button
            type="button"
            className="pp-cr-room-pill pp-cr-room-manage"
            data-testid="chatroom-config-btn"
            onClick={() => {
              setRoomPickerOpen(false);
              app.setChatroomConfigOpen(true);
            }}
          >
            群设置
          </button>
        </div>
      )}

      {searchOpen && (
        <div className="pp-cr-search-bar">
          <input
            className="pp-input pp-input-block pp-grow"
            placeholder="搜本群全部历史消息（跨月永久留存）…"
            value={searchQuery}
            autoFocus
            onChange={(e) => void runHistorySearch(e.target.value)}
          />
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery('');
              setSearchHits([]);
            }}
          >
            关闭
          </button>
        </div>
      )}

      {searchOpen && searchQuery.trim() && (
        <div className="pp-cr-search-results" data-testid="chatroom-search-results">
          {searchHits.length === 0 ? (
            <div className="pp-muted pp-small">没有找到包含「{searchQuery}」的历史消息</div>
          ) : (
            searchHits.slice(0, 15).map((h) => (
              <div key={h.id} className="pp-cr-search-hit">
                <div className="pp-row" style={{ justifyContent: 'space-between' }}>
                  <strong>{h.senderName}</strong>
                  <span className="pp-muted pp-small">{formatTimeDivider(h.at)}</span>
                </div>
                <div className="pp-small">{h.text}</div>
              </div>
            ))
          )}
        </div>
      )}

      <WebBrowserDock />
      <StageDock zone="top" />

      <div
        className="pp-list-wrap"
        style={browserReserveTop > 0 ? { paddingTop: browserReserveTop } : undefined}
        onClick={() => activeActionMsgId && setActiveActionMsgId(null)}
      >
        <div
          className="pp-list pp-cr-list"
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            stickRef.current = dist < settings.ui.stickyScrollPx;
            setShowToBottom(dist > 200);
          }}
        >
          {hasMore && (
            <div className="pp-cr-loadmore">
              <button type="button" className="pp-mini-btn" disabled={loadingOlder} onClick={() => void loadOlder()}>
                {loadingOlder ? '加载更早消息中…' : '加载更早历史消息'}
              </button>
            </div>
          )}

          {messages.length === 0 && !sending && !proactiveRunning ? (
            <div className="pp-cr-empty">
              <div className="pp-cr-empty-avatars">
                {roomMembers.slice(0, 4).map((p) => (
                  <div key={p.id} className="pp-cr-empty-av" title={p.name}>
                    {p.avatar ? <img src={p.avatar} alt={p.name} /> : <span>{p.emoji || p.name.slice(0, 1)}</span>}
                  </div>
                ))}
              </div>
              <h2 className="pp-cr-empty-title">{activeRoom?.name ?? '老友摸鱼群'}</h2>
              <p className="pp-cr-empty-sub">
                {activeRoom?.mode === 'group'
                  ? `${roomMembers.map((m) => m.name).join('、')} 都在群里，支持全量工具（全网热榜雷达、地图、画图、小应用、轻浏览器、记账、电脑与插件）。`
                  : '平时刷到新鲜事或日常碎片会随手发给你，也支持调用全量工具帮你干活。'}
              </p>

              <div className="pp-cr-empty-actions">
                <button
                  type="button"
                  className="pp-btn pp-btn-primary"
                  disabled={proactiveRunning}
                  onClick={() => void app.triggerProactivePulse({ roomId: activeRoom?.id, force: true, mode: 'news' })}
                >
                  <Icon name="spark" size={16} />
                  让群友甩条网上新鲜事
                </button>
                <div className="pp-row" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="pp-btn pp-btn-soft pp-grow"
                    disabled={proactiveRunning}
                    onClick={() => void app.triggerProactivePulse({ roomId: activeRoom?.id, force: true, mode: 'deep_scout' })}
                  >
                    深度调研逛网
                  </button>
                  <button
                    type="button"
                    className="pp-btn pp-btn-soft pp-grow"
                    disabled={proactiveRunning}
                    onClick={() => void app.triggerProactivePulse({ roomId: activeRoom?.id, force: true, mode: 'daily' })}
                  >
                    随便吹会儿水
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="pp-cr-thread">
              {messages.map((m, idx) => {
                const isUser = m.senderId === 'user';
                const prev = idx > 0 ? messages[idx - 1] : null;
                const needTimeDivider = !prev || m.at - prev.at > 5 * 60_000;
                const sameSenderCont = Boolean(!needTimeDivider && prev && prev.senderId === m.senderId && m.at - prev.at < 90_000);
                const persona = !isUser ? personaMap.get(m.senderId) : undefined;
                const reactionEntries = Object.entries(m.reactions ?? {}).filter(([, actors]) => actors.length > 0);
                const actionOpen = activeActionMsgId === m.id;
                const isVoice = m.kind === 'voice';
                const voiceExpanded = Boolean(expandedVoiceIds[m.id]);
                const artifactTools = (m.tools ?? []).filter(isArtifactTool);

                return (
                  <div key={m.id} className="pp-cr-block">
                    {needTimeDivider && (
                      <div className="pp-cr-time-divider">
                        <span>{formatTimeDivider(m.at)}</span>
                      </div>
                    )}
                    <div className={`pp-cr-row${isUser ? ' is-user' : ''}${sameSenderCont ? ' is-cont' : ''}`}>
                      {!isUser && (
                        <div
                          className="pp-cr-avatar"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (activeRoom?.mode === 'group') insertMention(m.senderName);
                          }}
                          title={activeRoom?.mode === 'group' ? `点一下 @${m.senderName}` : m.senderName}
                        >
                          {sameSenderCont ? null : persona?.avatar ? (
                            <img src={persona.avatar} alt={m.senderName} />
                          ) : (
                            <span>{persona?.emoji || m.senderName.slice(0, 1)}</span>
                          )}
                        </div>
                      )}
                      <div className="pp-cr-col">
                        {!isUser && !sameSenderCont && (
                          <div className="pp-cr-sender">
                            <span className="pp-cr-sender-name">{m.senderName}</span>
                          </div>
                        )}

                        {m.replyTo && (
                          <div className="pp-cr-quote-ref">
                            <span>{m.replyTo.senderName}：</span>
                            <span className="pp-ellipsis">{m.replyTo.snippet}</span>
                          </div>
                        )}

                        {!isUser && m.processTrace && <ProcessTraceBar trace={m.processTrace} />}

                        {/* 复用主对话 ToolCard 渲染所有交互产物卡（地图/画图/HTML预览/交互表单/表格/插件卡） */}
                        {!isUser && artifactTools.length > 0 && (
                          <div className="pp-tools pp-cr-artifact-tools">
                            {artifactTools.map((t) => (
                              <ToolCard key={t.id} trace={t} tool={toolMap.get(t.name)} />
                            ))}
                          </div>
                        )}

                        {m.imageUrl && <img src={m.imageUrl} alt="聊天室图片" className="pp-cr-img" />}

                        {m.attachments && m.attachments.some((a) => a.kind === 'file') && (
                          <div className="pp-cr-file-chips">
                            {m.attachments
                              .filter((a) => a.kind === 'file')
                              .map((f, fi) => (
                                <span key={fi} className="pp-chip">
                                  📎 {f.name}
                                </span>
                              ))}
                          </div>
                        )}

                        {isVoice ? (
                          <div className="pp-cr-voice-wrap">
                            <button
                              type="button"
                              className={`pp-cr-bubble pp-cr-voice-bubble${playingVoiceId === m.id ? ' is-playing' : ''}`}
                              style={{ minWidth: Math.min(220, 96 + (m.voiceDurationSec || 5) * 6) }}
                              onClick={(e) => {
                                e.stopPropagation();
                                void playVoiceMsg(m);
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                setActiveActionMsgId(actionOpen ? null : m.id);
                              }}
                            >
                              <Icon name="volume" size={16} />
                              <span className="pp-cr-voice-bars" aria-hidden="true">
                                <i /><i /><i /><i />
                              </span>
                              <span className="pp-cr-voice-sec">{m.voiceDurationSec || 5}&quot;</span>
                            </button>
                            <button
                              type="button"
                              className="pp-cr-voice-toggle"
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedVoiceIds((prev) => ({ ...prev, [m.id]: !prev[m.id] }));
                              }}
                            >
                              {voiceExpanded ? '收起文字' : '转文字'}
                            </button>
                            {voiceExpanded && <div className="pp-cr-voice-text">{m.text}</div>}
                          </div>
                        ) : m.text ? (
                          <div
                            className={`pp-cr-bubble${isUser ? ' is-user' : ''}`}
                            data-testid={`cr-bubble-${m.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveActionMsgId(actionOpen ? null : m.id);
                            }}
                          >
                            {isUser ? (
                              m.text
                            ) : (
                              <div className="pp-md pp-cr-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />
                            )}
                          </div>
                        ) : null}

                        {m.sources && m.sources.length > 0 && (
                          <div className="pp-cr-sources">
                            {m.sources.map((src, sIdx) => (
                              <div key={`${m.id}_s_${sIdx}`} className="pp-cr-source-card">
                                <button
                                  type="button"
                                  className="pp-cr-source-main"
                                  data-testid="cr-source-open"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    app.openSourceInBrowser(src.url, src.title);
                                  }}
                                >
                                  <div className="pp-cr-source-title">{src.title}</div>
                                  <div className="pp-cr-source-top">
                                    <Icon name="link" size={12} />
                                    <span className="pp-cr-source-site">{src.site || '原文链接'}</span>
                                    <span className="pp-cr-source-open">点开看 →</span>
                                  </div>
                                </button>
                                <button
                                  type="button"
                                  className="pp-cr-source-ext"
                                  title="用系统浏览器打开"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    app.openExternalUrl(src.url);
                                  }}
                                >
                                  浏览器
                                </button>
                              </div>
                            ))}
                          </div>
                        )}

                        {reactionEntries.length > 0 && activeRoom && (
                          <div className="pp-cr-reactions">
                            {reactionEntries.map(([em, actors]) => {
                              const mine = actors.includes('user');
                              return (
                                <button
                                  key={em}
                                  type="button"
                                  className={`pp-cr-react-pill${mine ? ' is-mine' : ''}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void app.toggleChatRoomEmoji(activeRoom.id, m.id, em);
                                  }}
                                >
                                  <span>{em}</span>
                                  {actors.length > 1 && <span>{actors.length}</span>}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {actionOpen && activeRoom && (
                          <div className="pp-cr-popover" data-testid="chatroom-msg-popover" onClick={(e) => e.stopPropagation()}>
                            <div className="pp-cr-pop-emojis">
                              {REACTION_EMOJIS.map((em) => (
                                <button
                                  key={em}
                                  type="button"
                                  className="pp-cr-pop-em"
                                  data-testid={`pop-emoji-${em}`}
                                  onClick={() => {
                                    setActiveActionMsgId(null);
                                    void app.toggleChatRoomEmoji(activeRoom.id, m.id, em);
                                  }}
                                >
                                  {em}
                                </button>
                              ))}
                            </div>
                            <div className="pp-cr-pop-acts">
                              <button
                                type="button"
                                onClick={() => {
                                  setReplyQuote({ id: m.id, senderName: m.senderName, snippet: m.text.slice(0, 60) });
                                  setActiveActionMsgId(null);
                                }}
                              >
                                引用
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(m.text);
                                  app.toast('已复制', 'info');
                                  setActiveActionMsgId(null);
                                }}
                              >
                                复制
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveActionMsgId(null);
                                  void app.rememberFromChatRoom(`${m.senderName}提到：${m.text}`);
                                }}
                              >
                                记住
                              </button>
                              {!isUser && m.topicId && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveActionMsgId(null);
                                    void app.reactChatRoomMessage(activeRoom.id, m.id, 'boring');
                                  }}
                                >
                                  少聊这类
                                </button>
                              )}
                              <button
                                type="button"
                                className="is-danger"
                                onClick={() => {
                                  setActiveActionMsgId(null);
                                  void app.deleteChatRoomMessage(activeRoom.id, m.id);
                                }}
                              >
                                删除
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* 实时过程条（思考流 + 全量工具调用步骤） */}
              {(sending || proactiveRunning) && liveProcess && (
                <div className="pp-cr-live-trace-wrap">
                  <ProcessTraceBar trace={liveProcess} live />
                </div>
              )}

              {/* 实时渲染工具产物卡（例如流式 render_html、地图卡、画图卡、交互表单卡） */}
              {(sending || proactiveRunning) && liveArtifactTools.length > 0 && (
                <div className="pp-cr-live-trace-wrap">
                  <div className="pp-tools">
                    {liveArtifactTools.map((t) => (
                      <ToolCard key={t.id} trace={t} tool={toolMap.get(t.name)} />
                    ))}
                  </div>
                </div>
              )}

              {/* 真·实时流式多角色气泡（原生标签协议，第 1 个字即出） */}
              {(sending || proactiveRunning) &&
                liveBubbles.map((lb, lIdx) => {
                  const persona = personaMap.get(lb.personaId);
                  return (
                    <div key={`live_${lIdx}`} className="pp-cr-row" data-testid="chatroom-live-bubble">
                      <div className="pp-cr-avatar" aria-hidden="true">
                        {persona?.avatar ? <img src={persona.avatar} alt={lb.senderName} /> : <span>{persona?.emoji || lb.senderName.slice(0, 1)}</span>}
                      </div>
                      <div className="pp-cr-col">
                        <div className="pp-cr-sender">
                          <span className="pp-cr-sender-name">{lb.senderName}</span>
                        </div>
                        <div className="pp-cr-bubble is-streaming">
                          <div className="pp-md pp-cr-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(lb.text) }} />
                          {!lb.done && <span className="pp-cr-cursor" aria-hidden="true" />}
                        </div>
                      </div>
                    </div>
                  );
                })}

              {(sending || typingName) && liveBubbles.length === 0 && (
                <div className="pp-cr-row">
                  <div className="pp-cr-avatar" aria-hidden="true">
                    <span>💬</span>
                  </div>
                  <div className="pp-cr-bubble pp-cr-typing-bubble">
                    <span className="pp-cr-dots" aria-hidden="true"><i /><i /><i /></span>
                    <span>{typingName ? `${typingName} 正在输入` : proactiveStatus || (chatMode === 'deep' ? '深度分析中…' : '正在输入')}</span>
                  </div>
                </div>
              )}

              {lastError && activeRoom && lastError.roomId === activeRoom.id && !sending && (
                <div className="pp-cr-err-bar" role="alert" data-testid="chatroom-error-bar">
                  <div className="pp-cr-err-msg">没发出来：{lastError.text}</div>
                  <div className="pp-row" style={{ gap: 6 }}>
                    <button type="button" className="pp-mini-btn on" onClick={() => app.retryChatRoomLastError()}>
                      重试
                    </button>
                    <button type="button" className="pp-mini-btn" onClick={() => app.clearChatRoomLastError()}>
                      忽略
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {showToBottom && messages.length > 0 && (
          <button type="button" className="pp-tobottom" onClick={scrollToBottom} aria-label="回到底部">
            <Icon name="down" size={15} />
            <span>回到底部</span>
          </button>
        )}
      </div>

      {/* 聊天室安全操作审批条（复用主对话同款视觉与策略） */}
      {approval && (
        <div className="pp-approval" role="alertdialog" aria-label="需要你的确认">
          <div className="pp-approval-head">
            <Icon name={approval.risk === 'computer' ? 'cpu' : 'sliders'} size={18} />
            <span>聊天室想要执行：{approval.label}</span>
          </div>
          {approval.summary && <pre className="pp-pre pp-approval-cmd">{approval.summary}</pre>}
          <div className="pp-approval-btns">
            <Button variant="soft" onClick={() => app.respondChatroomApproval(false, false)}>
              拒绝
            </Button>
            <Button variant="primary" onClick={() => app.respondChatroomApproval(true, false)}>
              允许
            </Button>
          </div>
          <button type="button" className="pp-approval-skip" onClick={() => app.respondChatroomApproval(true, true)}>
            允许，本次会话不再逐条确认
          </button>
        </div>
      )}

      <StageDock zone="aboveInput" />
      <StageDock zone="floating" />

      {/* 100% 复用主对话旗舰 Composer（零挤压 4 键 + 拍照/相册/文件 + 语音 + /斜杠命令 + 全屏编辑） */}
      <Composer adapter={composerAdapter} />

      <ChatRoomConfigSheet />
    </div>
  );
}
