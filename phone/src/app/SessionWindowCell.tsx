/**
 * 统一会话窗口格组件（SessionWindowCell）：
 * - 对齐桌面端 SessionCell 架构：所有打开的窗口（含激活与非激活）共用同一个顶层 memo 组件，
 *   切换激活态零卸载、零变形、保留各自的独立滚动位置。
 * - 单一消息权威：直接订阅 messagesBySession[sid]、turns[sid]、windowNoticeBySession[sid]。
 * - 首次加载同步贴底，并支持经 scrollPositionsRef 在 1↔2 窗口升降级时无感恢复历史阅读位置。
 * - 极简紧凑顶栏（34px）：5 态圆点 + 置顶标记 + 标题 + 显式锁定模型小标 + 停止(流式时) + × 关闭；
 *   点顶栏切激活，长按顶栏呼出统一多窗口管理 Sheet。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { ChatProgressRail } from './ChatProgressRail.tsx';
import { AssistantBlock, UserBubble } from './MessageItem.tsx';
import { FollowupChips } from './FollowupChips.tsx';
import { resolveActiveModel } from '../core/settings.ts';
import { Icon } from './ui.tsx';
import { resolveClickToSpeechAnchor } from './voiceHighlight.ts';
import type { ToolDef } from '../core/loop.ts';
import type { Msg } from '../core/types.ts';

export interface SavedScrollPos {
  top: number;
  stick: boolean;
}

export interface SessionWindowCellProps {
  /** 会话 id；null 表示空白新对话 */
  sid: string | null;
  /** 是否为当前激活（输入焦点）窗口 */
  isActive: boolean;
  /** 是否单窗口退化模式（不渲染外框与窗口顶栏，直接输出 .pp-list-wrap） */
  standalone: boolean;
  /** 顶部原生浏览器预留高度 */
  browserReserveTop: number;
  /** 工具定义映射（由 ChatScreen 统一 memo 传入） */
  toolMap: Map<string, ToolDef>;
  /** 空白态内容节点（复用 ChatScreen 的 EmptyState） */
  emptyNode: ReactNode;
  /** 跨 1↔2 窗口升降级时保留阅读滚动位置 */
  scrollPositionsRef?: MutableRefObject<Map<string, SavedScrollPos>>;
  /** 点击顶栏激活此窗口 */
  onActivate?: (sid: string) => void;
  /** 长按顶栏打开统一多窗口管理 Sheet */
  onOpenManager?: () => void;
  /** 点击顶栏关闭按钮移出多窗口 */
  onClose?: (sid: string) => void;
}

const HEAD_LONG_PRESS_MS = 450;

/** 非激活（背景）窗口最多渲染多少条消息；0 = 不减载 */
const BG_WINDOW_MSG_LIMIT = 80;

/**
 * 历史消息列表整体 memo（流式卡顿根因修复）：
 * 流式期间每 40ms 的 turn 更新都会重渲染 SessionWindowCell，此前 600 条历史消息
 * 的 fiber 树每次都要走一遍 reconciliation（生产实测长会话流式阻塞 5.8s）。
 * 历史区整体 memo 后：流式期间 turn 变化只会重渲染尾部的实时 AssistantBlock，
 * 历史区 props（msgs 引用 / 回调引用）未变即整树 bailout。
 */
const HistoryList = memo(function HistoryList({
  messages,
  sid,
  toolMap,
  hasTurn,
  lastAssistantId,
  busyLast,
  onEnsureTopVisible,
  onScrollToTop,
  onRegenerate,
  onContinue,
  bgLimited,
  hiddenCount,
  onExpandBg,
}: {
  messages: Msg[];
  sid: string;
  toolMap: Map<string, ToolDef>;
  hasTurn: boolean;
  lastAssistantId: string | null;
  busyLast: boolean;
  onEnsureTopVisible: (el: HTMLElement) => void;
  onScrollToTop: (el: HTMLElement) => void;
  onRegenerate?: () => void;
  onContinue?: (boostSteps?: boolean) => void;
  bgLimited: boolean;
  hiddenCount: number;
  onExpandBg: () => void;
}): React.JSX.Element {
  return (
    <>
      {messages.map((m) =>
        m.role === 'user' ? (
          <UserBubble
            key={m.id}
            msg={m}
            sessionId={sid}
            busy={busyLast && m === messages[messages.length - 1]}
            onEnsureTopVisible={onEnsureTopVisible}
          />
        ) : (
          <AssistantBlock
            key={m.id}
            sessionId={sid}
            msg={m}
            toolMap={toolMap}
            onScrollToTop={onScrollToTop}
            onRegenerate={m.id === lastAssistantId && !hasTurn ? onRegenerate : undefined}
            onContinue={m.id === lastAssistantId && !hasTurn && m.stopped === 'max_steps' ? onContinue : undefined}
          />
        ),
      )}
      {bgLimited && (
        <button
          type="button"
          className="pp-win-more"
          data-testid="bg-window-expand"
          onClick={onExpandBg}
        >
          加载更早的 {hiddenCount} 条消息
        </button>
      )}
    </>
  );
});

export const SessionWindowCell = memo(function SessionWindowCell({
  sid,
  isActive,
  standalone,
  browserReserveTop,
  toolMap,
  emptyNode,
  scrollPositionsRef,
  onActivate,
  onOpenManager,
  onClose,
}: SessionWindowCellProps): React.JSX.Element {
  const sessions = useStore(app.store, (s) => s.sessions);
  const settings = useStore(app.store, (s) => s.settings);
  const cachedMsgs = useStore(app.store, (s) => (sid ? s.messagesBySession[sid] : undefined));
  const activeMsgs = useStore(app.store, (s) => (isActive ? s.messages : undefined));
  const turn = useStore(app.store, (s) => (sid ? s.turns[sid] ?? null : null));
  const notice = useStore(app.store, (s) => (sid ? s.windowNoticeBySession[sid] ?? null : null));
  const awaiting = useStore(app.store, (s) => (sid ? s.awaitingInteractiveBySession[sid] ?? null : null));
  const activeFollowup = useStore(app.store, (s) => (sid && isActive ? s.followups[sid] ?? null : null));
  const inbox = useStore(app.store, (s) => (isActive ? s.inbox : null));
  const warning = useStore(app.store, (s) => (isActive ? s.warning : null));
  const studyActive = useStore(app.store, (s) => (isActive ? s.studyActive : false));
  const stickyPx = settings.ui.stickyScrollPx;
  const ttsTapToPlay = settings.tts.tapToPlay;
  const ttsContinuous = settings.tts.continuous;

  const meta = useMemo(() => (sid ? sessions.find((x) => x.id === sid) ?? null : null), [sessions, sid]);
  const title = meta?.title || '新对话';

  // 仅当会话显式锁定了模型或供应商时，在顶栏展示极简模型徽标，便于多模型并行对比辨认
  const lockedModelLabel = useMemo(() => {
    if (!meta || (!meta.modelRef && !meta.providerId)) return '';
    const resolved = resolveActiveModel(settings, meta.modelRef, meta.providerId);
    const raw = resolved?.model.label || resolved?.model.id || meta.modelRef?.modelId || '';
    return raw.trim().slice(0, 12);
  }, [settings, meta]);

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
  const pressTimerRef = useRef<number | undefined>(undefined);
  const pressFiredRef = useRef(false);

  useEffect(() => () => window.clearTimeout(pressTimerRef.current), []);

  // 根因修复：仅依赖 turn?.assistantId 而非整个 turn 对象，防止流式每帧重建 visibleMessages 数组导致
  // ChatProgressRail 重建 ResizeObserver 并对全部历史消息执行强制同步回流（getBoundingClientRect）
  const turnAssistantId = turn?.assistantId ?? null;
  const hasTurn = turn !== null;
  const allVisible = useMemo(() => {
    const list = rawMsgs ?? [];
    return turnAssistantId ? list.filter((m) => m.id !== turnAssistantId) : list;
  }, [rawMsgs, turnAssistantId]);

  // 第 5 批·远端窗口减载：非激活窗口只渲染最近的窗口（长会话数百条全量 map 是多窗口卡顿热点）。
  // 激活窗口始终全量（阅读、定位、rail 锚点都以它为准）；非激活窗口仅作背景预览。
  const [bgLimit, setBgLimit] = useState(BG_WINDOW_MSG_LIMIT);
  const bgLimited = !isActive && !standalone && bgLimit > 0 && allVisible.length > bgLimit;
  const visibleMessages = bgLimited ? allVisible.slice(allVisible.length - bgLimit) : allVisible;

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
      const saved = sid ? scrollPositionsRef?.current.get(sid) : undefined;
      stick.current = saved ? saved.stick : true;
      setShowToBottom(false);
    }
  }, [sid, scrollPositionsRef]);

  // 首次拿到非空消息（或流式开始）时同步定位：
  // 若 scrollPositionsRef 记有非贴底阅读位（1↔2 升降级场景），精准恢复原 scrollTop；否则贴底显示最新内容
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || isLoading) return;
    if (initialBottomDoneForSid.current !== sid && (visibleMessages.length > 0 || hasTurn)) {
      initialBottomDoneForSid.current = sid;
      const saved = sid ? scrollPositionsRef?.current.get(sid) : undefined;
      if (saved && !saved.stick) {
        stick.current = false;
        el.scrollTop = Math.min(saved.top, Math.max(0, el.scrollHeight - el.clientHeight));
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        setShowToBottom(dist > 220);
      } else {
        stick.current = true;
        setShowToBottom(false);
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [sid, isLoading, visibleMessages.length, hasTurn, scrollPositionsRef]);

  // 消息更新 / 流式输出跟滚（语音锁定时让步给朗读定位；仅在卸载时取消 rAF，避免高频更新反复 cancel/重排）
  const rafMark = useRef(0);
  useEffect(
    () => () => {
      if (rafMark.current) {
        window.cancelAnimationFrame(rafMark.current);
        rafMark.current = 0;
      }
    },
    [],
  );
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
    if (sid) scrollPositionsRef?.current.set(sid, { top: el.scrollHeight, stick: true });
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [sid, scrollPositionsRef]);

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

  const handleRegenerate = useCallback((): void => {
    if (sid) void app.regenerate(sid);
  }, [sid]);

  const handleContinue = useCallback(
    (boostSteps?: boolean): void => {
      if (sid) void app.continueAfterMaxSteps({ boostSteps, sessionId: sid });
    },
    [sid],
  );

  const expandBg = useCallback((): void => {
    setBgLimit(0);
  }, []);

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
          if (sid) {
            scrollPositionsRef?.current.set(sid, { top: el.scrollTop, stick: stick.current });
          }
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
            <HistoryList
              messages={visibleMessages}
              sid={sid ?? ''}
              toolMap={toolMap}
              hasTurn={hasTurn}
              lastAssistantId={lastAssistantId}
              busyLast={!!turn}
              onEnsureTopVisible={ensureBubbleTopVisible}
              onScrollToTop={scrollToAssistantTop}
              onRegenerate={sid ? handleRegenerate : undefined}
              onContinue={sid ? handleContinue : undefined}
              bgLimited={bgLimited}
              hiddenCount={allVisible.length - visibleMessages.length}
              onExpandBg={expandBg}
            />
            {turn && (
              <AssistantBlock
                key={`live-${turn.assistantId}`}
                sessionId={sid}
                turn={turn}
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
  const dotClass = needsAttn
    ? 'is-warn'
    : notice === 'error'
      ? 'is-error'
      : turn
        ? 'is-live'
        : notice === 'done'
          ? 'is-done'
          : isActive
            ? 'is-active'
            : '';
  const dotTitle = needsAttn
    ? '等待确认或填写'
    : notice === 'error'
      ? '后台生成出错'
      : turn
        ? '正在生成'
        : notice === 'done'
          ? '已有新回复'
          : undefined;

  return (
    <div className={`pp-win-shell${isActive ? ' is-active' : ''}`} data-win-sid={sid ?? '__draft__'}>
      {/* 极简顶栏：点标题切激活，长按呼出统一多窗口管理 Sheet，把最大宽度留给标题 */}
      <div
        className="pp-win-head"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          pressFiredRef.current = false;
          window.clearTimeout(pressTimerRef.current);
          if (!onOpenManager) return;
          pressTimerRef.current = window.setTimeout(() => {
            pressFiredRef.current = true;
            onOpenManager();
          }, HEAD_LONG_PRESS_MS);
        }}
        onPointerUp={() => window.clearTimeout(pressTimerRef.current)}
        onPointerCancel={() => window.clearTimeout(pressTimerRef.current)}
        onPointerLeave={() => window.clearTimeout(pressTimerRef.current)}
        onClick={() => {
          if (pressFiredRef.current) {
            pressFiredRef.current = false;
            return;
          }
          if (sid && !isActive && onActivate) onActivate(sid);
        }}
      >
        <span className={`pp-win-dot${dotClass ? ` ${dotClass}` : ''}`} title={dotTitle} />
        {meta?.pinned && <span className="pp-win-pin-ico" title="已置顶">📌</span>}
        <span className="pp-win-head-title pp-ellipsis">{title}</span>
        {lockedModelLabel && (
          <span className="pp-win-model" title={`本窗口锁定模型：${lockedModelLabel}`}>
            {lockedModelLabel}
          </span>
        )}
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
