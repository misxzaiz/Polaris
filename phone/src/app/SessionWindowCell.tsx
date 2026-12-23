/**
 * 统一会话窗口格组件（SessionWindowCell）：
 * - 对齐桌面端 SessionCell 架构：所有打开的窗口（含激活与非激活）共用同一个顶层 memo 组件，
 *   切换激活态零卸载、零变形、保留各自的独立滚动位置。
 * - 单一消息权威：直接订阅 messagesBySession[sid] 与 turns[sid]，区分未加载（loading）与空消息。
 * - 首次加载完非空消息时同步 useLayoutEffect 贴底，避免非激活窗口停在顶部旧消息显得"内容缺失"。
 * - 两种壳形态：
 *   - standalone=true（单窗口退化）：直接渲染 .pp-list-wrap，与原全屏 DOM 100% 一致；
 *   - standalone=false（多窗口轮播）：统一卡片壳 + 36px 紧凑顶栏（点顶栏切换、一键前置、停止、× 关闭）。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { ChatProgressRail } from './ChatProgressRail.tsx';
import { AssistantBlock, UserBubble } from './MessageItem.tsx';
import { FollowupChips } from './FollowupChips.tsx';
import { Icon } from './ui.tsx';
import { resolveClickToSpeechAnchor } from './voiceHighlight.ts';
import type { ToolDef } from '../core/loop.ts';

export interface SessionWindowCellProps {
  /** 会话 id；null 表示空白新对话 */
  sid: string | null;
  /** 是否为当前激活（输入焦点）窗口 */
  isActive: boolean;
  /** 是否处于多窗口首位（用于隐藏多余的「前置」按钮） */
  isFirst: boolean;
  /** 是否单窗口退化模式（不渲染外框与窗口顶栏，直接输出 .pp-list-wrap） */
  standalone: boolean;
  /** 顶部原生浏览器预留高度 */
  browserReserveTop: number;
  /** 工具定义映射（由 ChatScreen 统一 memo 传入） */
  toolMap: Map<string, ToolDef>;
  /** 空白态内容节点（复用 ChatScreen 的 EmptyState） */
  emptyNode: ReactNode;
  /** 点击顶栏激活此窗口 */
  onActivate?: (sid: string) => void;
  /** 点击顶栏前置按钮移至首位 */
  onMoveFront?: (sid: string) => void;
  /** 点击顶栏关闭按钮移出多窗口 */
  onClose?: (sid: string) => void;
}

export const SessionWindowCell = memo(function SessionWindowCell({
  sid,
  isActive,
  isFirst,
  standalone,
  browserReserveTop,
  toolMap,
  emptyNode,
  onActivate,
  onMoveFront,
  onClose,
}: SessionWindowCellProps): React.JSX.Element {
  const sessions = useStore(app.store, (s) => s.sessions);
  const cachedMsgs = useStore(app.store, (s) => (sid ? s.messagesBySession[sid] : undefined));
  const activeMsgs = useStore(app.store, (s) => (isActive ? s.messages : undefined));
  const turn = useStore(app.store, (s) => (sid ? s.turns[sid] ?? null : null));
  const awaiting = useStore(app.store, (s) => (sid ? s.awaitingInteractiveBySession[sid] ?? null : null));
  const activeFollowup = useStore(app.store, (s) => (sid && isActive ? s.followups[sid] ?? null : null));
  const inbox = useStore(app.store, (s) => (isActive ? s.inbox : null));
  const warning = useStore(app.store, (s) => (isActive ? s.warning : null));
  const studyActive = useStore(app.store, (s) => (isActive ? s.studyActive : false));
  const stickyPx = useStore(app.store, (s) => s.settings.ui.stickyScrollPx);
  const ttsTapToPlay = useStore(app.store, (s) => s.settings.tts.tapToPlay);
  const ttsContinuous = useStore(app.store, (s) => s.settings.tts.continuous);

  const meta = useMemo(() => (sid ? sessions.find((x) => x.id === sid) ?? null : null), [sessions, sid]);
  const title = meta?.title || '新对话';

  // 单一权威读取：messagesBySession[sid] 优先，激活态兜底 state.messages；未加载时为 undefined
  const rawMsgs = cachedMsgs !== undefined ? cachedMsgs : isActive ? activeMsgs : undefined;
  const isLoading = !!sid && rawMsgs === undefined && !turn;

  // 若处于窗口中但缓存尚未就绪，触发幂等补齐（兜底防护）
  useEffect(() => {
    if (isLoading) app.ensureWindowedMessagesCached();
  }, [isLoading]);

  const listRef = useRef<HTMLDivElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const initialBottomDoneForSid = useRef<string | null>(null);
  const [showToBottom, setShowToBottom] = useState(false);

  const visibleMessages = useMemo(() => {
    const list = rawMsgs ?? [];
    return turn ? list.filter((m) => m.id !== turn.assistantId) : list;
  }, [rawMsgs, turn]);

  const lastAssistantId = useMemo(() => {
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (visibleMessages[i].role === 'assistant') return visibleMessages[i].id;
    }
    return null;
  }, [visibleMessages]);

  const showEmpty = !isLoading && visibleMessages.length === 0 && !turn;

  // sid 变化时重置贴底标记（主要针对 standalone 单窗口切会话；多窗口下 key=sid 不变）
  useEffect(() => {
    if (initialBottomDoneForSid.current !== sid) {
      stick.current = true;
      setShowToBottom(false);
    }
  }, [sid]);

  // 首次拿到非空消息（或流式开始）时同步贴底：确保非激活窗口一加载就停在最新底部，而非顶部旧消息
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || isLoading) return;
    if (initialBottomDoneForSid.current !== sid && (visibleMessages.length > 0 || !!turn)) {
      initialBottomDoneForSid.current = sid;
      stick.current = true;
      setShowToBottom(false);
      el.scrollTop = el.scrollHeight;
    }
  }, [sid, isLoading, visibleMessages.length, turn]);

  // 消息更新 / 流式输出跟滚（语音锁定时让步给朗读定位）
  const rafMark = useRef(0);
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stick.current) return;
    if (isActive && app.isVoiceScrollLocked()) return;
    if (rafMark.current) return;
    rafMark.current = window.requestAnimationFrame(() => {
      rafMark.current = 0;
      if (!listRef.current || !stick.current) return;
      if (isActive && app.isVoiceScrollLocked()) return;
      listRef.current.scrollTop = listRef.current.scrollHeight;
    });
    return () => {
      if (rafMark.current) window.cancelAnimationFrame(rafMark.current);
      rafMark.current = 0;
    };
  }, [visibleMessages, turn, inbox, warning, activeFollowup, isActive]);

  // 异步图片/卡片撑高跟滚
  useEffect(() => {
    const thread = threadRef.current;
    const list = listRef.current;
    if (!thread || !list || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf || !stick.current) return;
      if (isActive && app.isVoiceScrollLocked()) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        if (!listRef.current || !stick.current) return;
        if (isActive && app.isVoiceScrollLocked()) return;
        listRef.current.scrollTop = listRef.current.scrollHeight;
      });
    });
    ro.observe(thread);
    return () => {
      ro.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [sid, showEmpty, isLoading, isActive]);

  const scrollToBottom = useCallback((): void => {
    const el = listRef.current;
    if (!el) return;
    stick.current = true;
    setShowToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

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

  const listWrap = (
    <div
      className="pp-list-wrap"
      style={standalone && browserReserveTop > 0 ? { paddingTop: browserReserveTop } : undefined}
    >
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
        {isLoading ? (
          <div className="pp-win-loading">正在加载对话…</div>
        ) : showEmpty ? (
          studyActive ? (
            <div className="pp-studio-chat-hint">
              在上方演播台选个主题，或在下方直接说你想直观搞懂什么
            </div>
          ) : (
            emptyNode
          )
        ) : (
          <div
            ref={threadRef}
            className="pp-thread"
            onClick={(e) => {
              if (!ttsTapToPlay || !sid) return;
              const sel = window.getSelection?.();
              if (sel && sel.toString().trim().length > 0) return;
              const anchor = resolveClickToSpeechAnchor(e.target, e.clientX, e.clientY);
              if (!anchor) return;
              void app.playVoiceFromMessage(sid, anchor.messageId, {
                continuous: ttsContinuous,
                textBlockIdx: anchor.textBlockIdx,
                mdBlockIdx: anchor.mdBlockIdx,
                listItemIdx: anchor.listItemIdx,
                charOffset: anchor.charOffset,
              });
            }}
            onDoubleClick={(e) => {
              if (ttsTapToPlay || !sid) return;
              const anchor = resolveClickToSpeechAnchor(e.target, e.clientX, e.clientY);
              if (!anchor) return;
              void app.playVoiceFromMessage(sid, anchor.messageId, {
                continuous: ttsContinuous,
                textBlockIdx: anchor.textBlockIdx,
                mdBlockIdx: anchor.mdBlockIdx,
                listItemIdx: anchor.listItemIdx,
                charOffset: anchor.charOffset,
              });
            }}
          >
            {visibleMessages.map((m) =>
              m.role === 'user' ? (
                <UserBubble
                  key={m.id}
                  msg={m}
                  sessionId={sid}
                  busy={!!turn}
                  onEnsureTopVisible={ensureBubbleTopVisible}
                />
              ) : (
                <AssistantBlock
                  key={m.id}
                  sessionId={sid}
                  msg={m}
                  toolMap={toolMap}
                  onScrollToTop={scrollToAssistantTop}
                  onRegenerate={
                    m.id === lastAssistantId && !turn && sid
                      ? () => app.regenerate(sid)
                      : undefined
                  }
                  onContinue={
                    m.id === lastAssistantId && !turn && m.stopped === 'max_steps' && sid
                      ? (boostSteps) => app.continueAfterMaxSteps({ boostSteps, sessionId: sid })
                      : undefined
                  }
                />
              ),
            )}
            {turn && (
              <AssistantBlock
                key={`live-${turn.assistantId}`}
                sessionId={sid}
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
            {isActive && <FollowupChips lastAssistantId={lastAssistantId} sessionId={sid} />}
          </div>
        )}
      </div>

      {isActive && (
        <ChatProgressRail
          listRef={listRef}
          messages={visibleMessages}
          disabled={showEmpty || isLoading}
          onJumpToMessage={scrollToMessageId}
        />
      )}

      {showToBottom && !showEmpty && !isLoading && (
        <button
          type="button"
          className={`pp-tobottom${turn ? ' is-live' : ''}`}
          onClick={scrollToBottom}
          aria-label="回到底部"
        >
          <Icon name="down" size={15} />
          <span>{turn ? '跟随最新输出' : '回到底部'}</span>
        </button>
      )}
    </div>
  );

  // 单窗口退化模式：零外框零顶栏，与经典单会话 DOM 保持完全一致
  if (standalone) return listWrap;

  const needsAttn = !!(turn?.approval || awaiting);
  return (
    <div className={`pp-win-shell${isActive ? ' is-active' : ''}`} data-win-sid={sid ?? '__draft__'}>
      {/* 统一紧凑顶栏：点击标题/空白区平滑激活，不拦截消息区阅读与手势 */}
      <div
        className="pp-win-head"
        onClick={() => {
          if (sid && !isActive && onActivate) onActivate(sid);
        }}
      >
        {needsAttn ? (
          <span className="pp-win-dot is-warn" title="等待确认或填写" />
        ) : turn ? (
          <span className="pp-win-dot is-live" title="正在生成" />
        ) : (
          <span className={`pp-win-dot${isActive ? ' is-active' : ''}`} />
        )}
        {meta?.pinned && <span className="pp-win-pin" title="已置顶">置顶</span>}
        <span className="pp-win-head-title pp-ellipsis">{title}</span>
        {turn && sid && (
          <button
            type="button"
            className="pp-win-act is-danger"
            aria-label="停止生成"
            title="停止该窗口生成"
            onClick={(e) => {
              e.stopPropagation();
              app.stop(sid);
            }}
          >
            停
          </button>
        )}
        {sid && !isFirst && onMoveFront && (
          <button
            type="button"
            className="pp-win-act"
            aria-label="前置到第一个窗口"
            title="前置到首位"
            onClick={(e) => {
              e.stopPropagation();
              onMoveFront(sid);
            }}
          >
            <Icon name="toTop" size={13} />
          </button>
        )}
        {sid && onClose && (
          <button
            type="button"
            className="pp-win-close"
            aria-label="关闭此对话窗口（对话保留）"
            title="关闭窗口（对话保留）"
            onClick={(e) => {
              e.stopPropagation();
              onClose(sid);
            }}
          >
            ×
          </button>
        )}
      </div>

      {listWrap}

      {!isActive && turn?.approval && sid && (
        <div className="pp-win-approval">
          <span className="pp-win-approval-text pp-ellipsis">等待确认：{turn.approval.label}</span>
          <button
            type="button"
            className="pp-mini-btn on"
            onClick={() => onActivate?.(sid)}
          >
            去处理
          </button>
        </div>
      )}
    </div>
  );
});
