/** 对话主屏（v1.3 旗舰打磨版）：磨砂顶栏、跨会话待办提醒条、悬浮回底胶囊、焕新空状态与并发流式渲染。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { ChatProgressRail } from './ChatProgressRail.tsx';
import { AssistantBlock, UserBubble } from './MessageItem.tsx';
import { Composer } from './Composer.tsx';
import { FollowupChips } from './FollowupChips.tsx';
import { StageDock, NovelStatusBar } from './StageDock.tsx';
import { StudyStudio } from './StudyStudio.tsx';
import { WebBrowserDock } from './panels/BrowserPanel.tsx';
import { resolveActiveModel } from '../core/settings.ts';
import { extractCommandPrefix } from '../core/capabilities.ts';
import { SUGGESTIONS_NS, loadSuggestionPool } from '../core/suggestions.ts';
import { Button, Icon, IconButton } from './ui.tsx';
import { resolveClickToSpeechAnchor } from './voiceHighlight.ts';
import type { ToolDef } from '../core/loop.ts';

function ApprovalCard(): React.JSX.Element | null {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const plugins = useStore(app.store, (s) => s.plugins);
  const approval = useStore(app.store, (s) => (s.sessionId ? s.turns[s.sessionId]?.approval ?? null : null));
  if (!approval || !sessionId) return null;

  const isPluginDeploy = approval.name === 'plugin_deploy';
  const manifestRaw = isPluginDeploy ? approval.args.manifest : null;
  const manifestObj =
    manifestRaw && typeof manifestRaw === 'object' && !Array.isArray(manifestRaw)
      ? (manifestRaw as Record<string, unknown>)
      : null;
  const existingPlugin = manifestObj && typeof manifestObj.id === 'string'
    ? plugins.find((p) => p.id === manifestObj.id) ?? null
    : null;
  const filesObj =
    isPluginDeploy && approval.args.files && typeof approval.args.files === 'object' && !Array.isArray(approval.args.files)
      ? (approval.args.files as Record<string, unknown>)
      : null;
  const deployTools = Array.isArray(manifestObj?.tools)
    ? (manifestObj.tools as Array<Record<string, unknown>>)
    : [];
  const deployPerms = Array.isArray(manifestObj?.permissions)
    ? (manifestObj.permissions as string[]).filter((x) => typeof x === 'string')
    : [];

  const detail = isPluginDeploy
    ? ''
    : Object.entries(approval.args)
        .filter(([, v]) => typeof v === 'string' && !!v && v !== approval.summary)
        .map(([k, v]) => `${k}: ${String(v).length > 300 ? `${String(v).slice(0, 300)}…` : String(v)}`)
        .join('\n');
  const cmdPrefix = approval.name === 'computer_exec' ? extractCommandPrefix(String(approval.args.cmd ?? '')) : '';
  const titleText =
    approval.risk === 'config'
      ? `AI 想要修改配置：${approval.label}`
      : approval.risk === 'plugin'
        ? existingPlugin
          ? `AI 想要升级插件：${String(manifestObj?.name || approval.summary || approval.label)}`
          : `AI 想要安装新插件：${String(manifestObj?.name || approval.summary || approval.label)}`
        : `AI 想在你的电脑上执行：${approval.label}`;
  return (
    <div className="pp-approval" role="alertdialog" aria-label="需要你的确认">
      <div className="pp-approval-head">
        <Icon name={approval.risk === 'computer' ? 'cpu' : 'sliders'} size={18} />
        <span>{titleText}</span>
      </div>
      {isPluginDeploy && manifestObj ? (
        <div className="pp-stack" style={{ gap: 6 }}>
          <div className="pp-small" style={{ color: 'var(--text)' }}>
            {typeof manifestObj.emoji === 'string' ? `${manifestObj.emoji} ` : ''}
            <strong>{String(manifestObj.name || manifestObj.id || '插件')}</strong>
            {' '}
            <span className="pp-muted">
              ({String(manifestObj.id || '')} · {existingPlugin ? `v${existingPlugin.version} → v${String(manifestObj.version || '')}` : `v${String(manifestObj.version || '1.0.0')}`})
            </span>
          </div>
          {typeof manifestObj.description === 'string' && manifestObj.description && (
            <div className="pp-small pp-muted">{manifestObj.description}</div>
          )}
          <div className="pp-tools-chips">
            {(filesObj && Object.keys(filesObj).length > 0) || manifestObj.uiPath ? (
              <span className="pp-chip"><span className="pp-chip-text">含交互面板</span></span>
            ) : null}
            {deployTools.length > 0 && (
              <span className="pp-chip">
                <span className="pp-chip-text">
                  提供 {deployTools.length} 个 AI 工具：{deployTools.map((t) => String(t.label || t.name || '')).slice(0, 4).join('、')}
                </span>
              </span>
            )}
            {deployPerms.length > 0 && (
              <span className="pp-chip">
                <span className="pp-chip-text">声明权限：{deployPerms.join(' / ')}</span>
              </span>
            )}
          </div>
          <details className="pp-ctx-compact-item">
            <summary>查看原始清单与文件（{filesObj ? Object.keys(filesObj).length : 0} 个文件）</summary>
            <pre className="pp-pre pp-approval-detail">{JSON.stringify(manifestObj, null, 2).slice(0, 1200)}</pre>
          </details>
        </div>
      ) : (
        <>
          {approval.summary && <pre className="pp-pre pp-approval-cmd">{approval.summary}</pre>}
          {detail && <pre className="pp-pre pp-approval-detail">{detail}</pre>}
        </>
      )}
      <div className="pp-approval-btns">
        <Button variant="soft" onClick={() => app.respondApproval(false, false, sessionId)}>
          拒绝
        </Button>
        <Button variant="primary" onClick={() => app.respondApproval(true, false, sessionId)}>
          允许
        </Button>
      </div>
      {cmdPrefix && (
        <button
          type="button"
          className="pp-approval-skip"
          onClick={() => app.respondApproval(true, false, sessionId, { allowCmdPrefix: cmdPrefix })}
        >
          允许，且本会话自动放行「{cmdPrefix}」类命令
        </button>
      )}
      <button type="button" className="pp-approval-skip" onClick={() => app.respondApproval(true, true, sessionId)}>
        允许，本会话之后不再逐条确认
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

/** 多窗口轮播格（非激活）：完整消息流渲染（对齐桌面端 SessionCell 语义——每格都是真窗口）。
 *  数据源：messagesBySession 缓存 + turns[sid] 实时流式 + 审批直达。 */
function WindowThread(props: { sid: string }): React.JSX.Element | null {
  const sessions = useStore(app.store, (s) => s.sessions);
  const meta = sessions.find((x) => x.id === props.sid) ?? null;
  const cachedMsgs = useStore(app.store, (s) => s.messagesBySession[props.sid] ?? null);
  const turn = useStore(app.store, (s) => s.turns[props.sid] ?? null);
  const caps = useStore(app.store, (s) => s.caps);
  const toolMap = useMemo(() => new Map<string, ToolDef>(caps.flatMap((c) => c.tools.map((t) => [t.name, t] as const))), [caps]);
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [showToBottom, setShowToBottom] = useState(false);
  if (!meta) return null;

  // 消息序列：历史缓存 + 流式中的当前轮（排除已含于缓存的同 id 消息）
  const msgs = cachedMsgs ?? [];
  const visible = useMemo(
    () => (turn ? msgs.filter((m) => m.id !== turn.assistantId) : msgs),
    [msgs, turn],
  );

  // 流式跟滚（仅贴底态）
  useEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current && turn?.text) el.scrollTop = el.scrollHeight;
  }, [turn?.text, turn?.blocks, visible.length]);

  return (
    <div className="pp-win-thread">
      <div className="pp-win-thread-head">
        {meta.pinned && <span className="pp-win-pin">置顶</span>}
        <span className="pp-win-thread-title pp-ellipsis">{meta.title || '新对话'}</span>
        {turn ? (
          turn.approval ? (
            <span className="pp-win-dot is-warn" title="等待确认">等确认</span>
          ) : (
            <span className="pp-win-dot is-live" title="正在生成">生成中</span>
          )
        ) : null}
        <button
          type="button"
          className="pp-win-close"
          aria-label="关闭此对话窗口（对话保留）"
          onClick={() => app.closeWindowedSession(props.sid)}
        >
          ×
        </button>
      </div>
      <div
        className="pp-win-thread-list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          stickRef.current = dist < 40;
          setShowToBottom(dist > 160);
        }}
      >
        {visible.length === 0 && !turn ? (
          <div className="pp-win-empty">（暂无消息）</div>
        ) : (
          visible.map((m) =>
            m.role === 'user' ? (
              <UserBubble key={m.id} msg={m} />
            ) : (
              <AssistantBlock key={m.id} msg={m} toolMap={toolMap} />
            ),
          )
        )}
        {turn && (
          <AssistantBlock
            key={`live-${turn.assistantId}`}
            turn={{
              text: turn.text,
              reasoning: turn.reasoning,
              tools: turn.tools,
              blocks: turn.blocks,
              firstTokenAt: turn.firstTokenAt,
              startedAt: turn.startedAt,
            }}
            toolMap={toolMap}
          />
        )}
      </div>
      {turn?.approval && (
        <div className="pp-win-approval">
          <span className="pp-win-approval-text pp-ellipsis">等待确认：{turn.approval.label}</span>
          <button type="button" className="pp-mini-btn on" onClick={() => void app.selectSession(props.sid)}>
            去处理
          </button>
        </div>
      )}
      {showToBottom && (
        <button
          type="button"
          className="pp-win-tobottom"
          aria-label="回到底部"
          onClick={() => {
            const el = listRef.current;
            if (!el) return;
            stickRef.current = true;
            setShowToBottom(false);
            el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          }}
        >
          ↓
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
  const threadRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showToBottom, setShowToBottom] = useState(false);

  const activeTurn = sessionId ? turns[sessionId] ?? null : null;
  const bgStreamingCount = Object.keys(turns).filter((id) => id !== sessionId).length;

  // 多窗口轮播集合：selector 只取稳定引用（ids / sessions 均为 state 既有对象），
  // 过滤投影放 useMemo —— selector 返回新数组会打爆 useSyncExternalStore 快照比较（React #185）
  const windowedIds = useStore(app.store, (s) => s.windowedSessionIds);
  const windowedSessions = useMemo(() => {
    if (!windowedIds.length) return [];
    const set = new Set(windowedIds);
    return sessions.filter((x) => set.has(x.id));
  }, [windowedIds, sessions]);
  const pagerMode = windowedSessions.length > 1;
  const pagerRef = useRef<HTMLDivElement>(null);
  const pagerAlignRef = useRef<() => void>(() => {});

  // pager 停格 → 激活该会话（滚到哪格哪格激活，与桌面网格语义一致）
  const pagerIndex = useMemo(
    () => Math.max(0, windowedSessions.findIndex((x) => x.id === sessionId)),
    [windowedSessions, sessionId],
  );
  // 格子步进宽用 DOM 实测（首个格子宽度，含边距），不用 clientWidth 猜
  const pagerStepWidth = useCallback((): number => {
    const el = pagerRef.current;
    const first = el?.firstElementChild as HTMLElement | null;
    if (!el || !first) return 0;
    return Math.max(1, first.getBoundingClientRect().width);
  }, []);
  const pagerAlign = useCallback(() => {
    const el = pagerRef.current;
    const step = pagerStepWidth();
    if (!el || !step) return;
    el.scrollTo({ left: pagerIndex * step, behavior: 'smooth' });
  }, [pagerIndex, pagerStepWidth]);
  pagerAlignRef.current = pagerAlign;

  // 激活会话变化（含窗口集合变化导致格子位移）时对齐到居中格。
  // selectSession 会整包替换 messages 导致 pager 重渲染，单次 smooth scrollTo 常被冲掉；
  // 策略：rAF 下一帧先 smooth 滚，350ms 后复查，未到位则 instant 强制对齐（兜底，必然收敛）。
  const pagerAlignTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pagerAlignTimer.current), []);
  useEffect(() => {
    if (!pagerMode) return;
    // 窗口集合或激活会话变化时补齐非激活格的消息缓存（幂等）
    app.ensureWindowedMessagesCached();
    const alignTo = (behavior: ScrollBehavior): void => {
      const el = pagerRef.current;
      const step = pagerStepWidth();
      if (!el || !step) return;
      const target = pagerIndex * step;
      if (Math.abs(el.scrollLeft - target) < 2) return;
      el.scrollTo({ left: target, behavior });
    };
    const raf = window.requestAnimationFrame(() => alignTo('smooth'));
    clearTimeout(pagerAlignTimer.current);
    pagerAlignTimer.current = setTimeout(() => alignTo('instant'), 350);
    return () => {
      window.cancelAnimationFrame(raf);
      clearTimeout(pagerAlignTimer.current);
    };
  }, [pagerIndex, pagerMode, windowedSessions.length, pagerStepWidth]);

  // 滚动停格提交：等滚动静默 140ms 后再按四舍五入格位切换激活会话，
  // 避免平滑滚动/拖拽中途的中间格位提交与对齐 effect 互相触发
  const pagerScrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pagerScrollTimer.current), []);
  const onPagerScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    if (!pagerMode) return;
    const el = e.currentTarget;
    clearTimeout(pagerScrollTimer.current);
    pagerScrollTimer.current = setTimeout(() => {
      const step = pagerStepWidth();
      if (!step) return;
      const idx = Math.round(el.scrollLeft / step);
      const target = windowedSessions[idx];
      if (target && target.id !== app.state.sessionId) void app.selectSession(target.id);
    }, 140);
  };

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

  // 贴底跟滚：语音自动跟滚激活时让步，避免与朗读定位争抢滚动条
  const mark = useRef(0);
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stick.current || app.isVoiceScrollLocked()) return;
    if (mark.current) return;
    mark.current = window.requestAnimationFrame(() => {
      mark.current = 0;
      if (listRef.current && stick.current && !app.isVoiceScrollLocked()) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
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

  // 异步图片/卡片撑高跟滚：仅当用户处于贴底态且未被语音跟滚接管时生效
  useEffect(() => {
    const thread = threadRef.current;
    const list = listRef.current;
    if (!thread || !list || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf || !stick.current || app.isVoiceScrollLocked()) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        if (listRef.current && stick.current && !app.isVoiceScrollLocked()) {
          listRef.current.scrollTop = listRef.current.scrollHeight;
        }
      });
    });
    ro.observe(thread);
    return () => {
      ro.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [sessionId, showEmpty]);

  const hasBgWallpaper = settings.galleryDock.position === 'background';
  const glassClass = hasBgWallpaper && settings.appearance.bubbleGlass ? ' is-wallpaper-glass' : '';

  const scrollToBottom = (): void => {
    const el = listRef.current;
    if (!el) return;
    stick.current = true;
    setShowToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const scrollToMessageEl = useCallback((target: HTMLElement, opts?: { flash?: boolean; onlyIfAbove?: boolean }): void => {
    const list = listRef.current;
    if (!list) return;
    const relTop = Math.round(target.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop);
    const targetTop = Math.max(0, relTop - 10);
    if (opts?.onlyIfAbove && targetTop >= list.scrollTop - 4) return;
    stick.current = false;
    list.scrollTo({ top: targetTop, behavior: 'smooth' });
    if (opts?.flash) {
      target.classList.remove('pp-msg-flash');
      void target.offsetWidth;
      target.classList.add('pp-msg-flash');
      window.setTimeout(() => target.classList.remove('pp-msg-flash'), 800);
    }
  }, []);

  const ensureBubbleTopVisible = useCallback(
    (target: HTMLElement): void => scrollToMessageEl(target, { onlyIfAbove: true }),
    [scrollToMessageEl],
  );

  const scrollToAssistantTop = useCallback(
    (target: HTMLElement): void => scrollToMessageEl(target, { flash: true }),
    [scrollToMessageEl],
  );

  const scrollToMessageId = useCallback(
    (msgId: string): void => {
      const list = listRef.current;
      if (!list) return;
      for (const el of list.querySelectorAll<HTMLElement>('[data-msg-id]')) {
        if (el.dataset.msgId === msgId) {
          scrollToMessageEl(el, { flash: true });
          break;
        }
      }
    },
    [scrollToMessageEl],
  );

  // 激活会话消息流主体（pp-list-wrap 整段）。以 ChatScreen 内闭包定义，
  // 单窗口时直接挂 pp-screen 下（与历史 DOM 完全一致，flex 链不断），
  // 多窗口时作为 pager 中激活格的格子内容。两种形态同一时刻只挂载一处，listRef 等引用安全共享。
  function ActiveThread(): React.JSX.Element {
    return (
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
            <div
              ref={threadRef}
              className="pp-thread"
              onClick={(e) => {
                if (!settings.tts.tapToPlay || !sessionId) return;
                const sel = window.getSelection?.();
                if (sel && sel.toString().trim().length > 0) return;
                const anchor = resolveClickToSpeechAnchor(e.target, e.clientX, e.clientY);
                if (!anchor) return;
                void app.playVoiceFromMessage(sessionId, anchor.messageId, {
                  continuous: settings.tts.continuous,
                  textBlockIdx: anchor.textBlockIdx,
                  mdBlockIdx: anchor.mdBlockIdx,
                  listItemIdx: anchor.listItemIdx,
                  charOffset: anchor.charOffset,
                });
              }}
              onDoubleClick={(e) => {
                if (settings.tts.tapToPlay || !sessionId) return;
                const anchor = resolveClickToSpeechAnchor(e.target, e.clientX, e.clientY);
                if (!anchor) return;
                void app.playVoiceFromMessage(sessionId, anchor.messageId, {
                  continuous: settings.tts.continuous,
                  textBlockIdx: anchor.textBlockIdx,
                  mdBlockIdx: anchor.mdBlockIdx,
                  listItemIdx: anchor.listItemIdx,
                  charOffset: anchor.charOffset,
                });
              }}
            >
              {visibleMessages.map((m) =>
                m.role === 'user' ? (
                  <UserBubble key={m.id} msg={m} busy={!!activeTurn} onEnsureTopVisible={ensureBubbleTopVisible} />
                ) : (
                  <AssistantBlock
                    key={m.id}
                    msg={m}
                    toolMap={toolMap}
                    onScrollToTop={scrollToAssistantTop}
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

        <ChatProgressRail
          listRef={listRef}
          messages={visibleMessages}
          disabled={showEmpty}
          onJumpToMessage={scrollToMessageId}
        />

        {showToBottom && !showEmpty && (
          <button type="button" className={`pp-tobottom${activeTurn ? ' is-live' : ''}`} onClick={scrollToBottom} aria-label="回到底部">
            <Icon name="down" size={15} />
            <span>{activeTurn ? '跟随最新输出' : '回到底部'}</span>
          </button>
        )}
      </div>
    );
  }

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
        <IconButton label="设置" onClick={() => app.openSettings('home')}>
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

      {/* 单窗口：ActiveThread 直接作为 pp-screen 的 flex 子元素，DOM 与历史版本完全一致。
          多窗口：pp-pager 横滚容器，格子与 windowedSessions 一一对应（无空格，无索引错位），
          激活会话的格子就是完整消息流。 */}
      {pagerMode ? (
        <div ref={pagerRef} className="pp-pager" onScroll={onPagerScroll}>
          {windowedSessions.map((x) => (
            <div key={x.id} className={`pp-pager-cell${x.id === sessionId ? ' pp-pager-cell-active' : ''}`}>
              {x.id === sessionId ? (
                <ActiveThread />
              ) : (
                <div className="pp-pager-cell-body" onClick={() => void app.selectSession(x.id)}>
                  <WindowThread sid={x.id} />
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        <ActiveThread />
      )}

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
          {inbox.text?.trim() && (
            <Button
              small
              variant="ghost"
              onClick={() => {
                const t = inbox.text!.trim();
                app.dismissInbox();
                app.openQuickTranslate(t, { source: 'share' });
              }}
            >
              翻译
            </Button>
          )}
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
