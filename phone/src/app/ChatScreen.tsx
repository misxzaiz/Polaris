/** 对话主屏（v12.3 多窗口重构版）：磨砂顶栏、跨会话待办提醒条、统一多窗口原生吸附轮播与并发流式渲染。 */
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { Composer } from './Composer.tsx';
import { useLandscape } from './useLandscape.ts';
import { StageDock, NovelStatusBar } from './StageDock.tsx';
import { FloatingInteractiveHost } from './FloatingInteractiveHost.tsx';
import { FloatingWorkspaceHost } from './FloatingWorkspaceHost.tsx';
import { SessionWindowCell, type SavedScrollPos } from './SessionWindowCell.tsx';
import { resolveActiveModel } from '../core/settings.ts';
import { extractCommandPrefix } from '../core/capabilities.ts';
import { SUGGESTIONS_NS, loadSuggestionPool } from '../core/suggestions.ts';
import { Button, Icon, IconButton, Sheet } from './ui.tsx';
import type { ToolDef } from '../core/loop.ts';

// P3：独立浏览器 Dock 按需加载——只有用户真的打开过浏览器后才进入内存，
// 避免 BrowserPanel 整组（含完整面板实现）常驻首屏分块。
const LazyWebBrowserDock = lazy(() => import('./panels/BrowserPanel.tsx').then((m) => ({ default: m.WebBrowserDock })));

// P3：演播室按需加载——StudyStudio 静态依赖模板引擎链（study-presets/panel-templates 约 160KB），
// 此前随 ChatScreen 静态进入首屏；带学模式激活时才拉取
const LazyStudyStudio = lazy(() => import('./StudyStudio.tsx').then((m) => ({ default: m.StudyStudio })));

const DRAFT_KEY = '__draft__';
/** Pager 左内边距（与 .pp-pager padding-inline 保持一致，用于精确对齐格位） */
const PAGER_PAD_X = 12;

function ApprovalCard(): React.JSX.Element | null {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const plugins = useStore(app.store, (s) => s.plugins);
  const approval = useStore(app.store, (s) => (s.sessionId ? s.turnActivity[s.sessionId] ?? null : null));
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

export function ChatScreen(): React.JSX.Element {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  // 根因修复：仅订阅低频 turnActivity（流式起止/审批变化），不订阅每帧变更的 s.turns，避免后台或当前吐字驱动整页重渲染
  const turnActivity = useStore(app.store, (s) => s.turnActivity);
  const awaitingMap = useStore(app.store, (s) => s.awaitingInteractiveBySession);
  const sessions = useStore(app.store, (s) => s.sessions);
  const windowedIds = useStore(app.store, (s) => s.windowedSessionIds);
  const windowNotices = useStore(app.store, (s) => s.windowNoticeBySession);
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
  const isLandscape = useLandscape();
  const workspaceRight = useStore(
    app.store,
    (s) => isLandscape && s.workspacePanel.open && !s.workspacePanel.collapsed && s.workspacePanel.mode === 'right',
  );
  const workspaceRightRatio = useStore(app.store, (s) => s.workspacePanel.ratio);

  const bgStreamingCount = Object.keys(turnActivity).filter((id) => id !== sessionId).length;

  // 严格按 windowedSessionIds 自身顺序渲染（绝不按 sessions.updatedAt 重排，彻底消除窗口乱跳）
  const orderedWindowIds = useMemo(() => {
    if (!windowedIds.length) return [];
    const existing = new Set(sessions.map((s) => s.id));
    return windowedIds.filter((id) => existing.has(id));
  }, [windowedIds, sessions]);

  // 虚拟草稿格：已有窗口且用户点击「+ 新对话」(sessionId === null) 时，在末尾出现临时空白新对话格
  const showDraftCell = sessionId === null && orderedWindowIds.length > 0;
  const displayKeys = useMemo(
    () => (showDraftCell ? [...orderedWindowIds, DRAFT_KEY] : orderedWindowIds),
    [orderedWindowIds, showDraftCell],
  );
  const pagerMode = displayKeys.length > 1;
  const activeKey = sessionId ?? (showDraftCell ? DRAFT_KEY : null);
  const activeIdx = useMemo(
    () => (activeKey ? displayKeys.indexOf(activeKey) : -1),
    [displayKeys, activeKey],
  );

  // ----- 双向滚动同步状态机（零抢手、零回弹、免疫 DOM 增删导致的浏览器自动重吸附）-----
  const pagerRef = useRef<HTMLDivElement>(null);
  const userTouchingRef = useRef(false);
  /** 门卫：仅当真实发生过用户手势（触摸/指针/滚轮）后的滚动停稳，才允许反推切换激活会话 */
  const userInitiatedScrollRef = useRef(false);
  const programScrollUntilRef = useRef(0);
  const skipNextAlignForRef = useRef<string | null>(null);
  const prevPagerModeRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const displayKeysRef = useRef(displayKeys);
  displayKeysRef.current = displayKeys;

  const scrollToKey = useCallback((idx: number, behavior: ScrollBehavior): void => {
    const el = pagerRef.current;
    if (!el || idx < 0) return;
    const cell = el.children[idx] as HTMLElement | undefined;
    if (!cell) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const target = Math.min(maxScroll, Math.max(0, cell.offsetLeft - PAGER_PAD_X));
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    programScrollUntilRef.current = Date.now() + (behavior === 'instant' ? 180 : 520);
    if (Math.abs(el.scrollLeft - target) < 2) return;
    el.scrollTo({ left: target, behavior });
  }, []);

  // 结算当前最靠近吸附位的格子：仅在「确实由用户手势发起」且「已停稳」且「非程序滚动期间」提交激活
  const settleActiveFromScroll = useCallback((): void => {
    const el = pagerRef.current;
    if (
      !el ||
      !userInitiatedScrollRef.current ||
      userTouchingRef.current ||
      Date.now() < programScrollUntilRef.current
    ) {
      return;
    }
    userInitiatedScrollRef.current = false;
    const keys = displayKeysRef.current;
    if (keys.length <= 1) return;
    const anchor = el.scrollLeft + PAGER_PAD_X;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < el.children.length && i < keys.length; i++) {
      const child = el.children[i] as HTMLElement;
      const d = Math.abs(child.offsetLeft - anchor);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const targetKey = keys[bestIdx];
    const curKey = app.state.sessionId ?? DRAFT_KEY;
    if (!targetKey || targetKey === curKey) return;
    // 原生 scroll-snap 已将页面停在精准格位，标记跳过随后由 selectSession 触发的程序对齐
    skipNextAlignForRef.current = targetKey;
    if (targetKey === DRAFT_KEY) {
      app.newSession();
    } else {
      void app.selectSession(targetKey);
    }
  }, []);

  // 监听原生 scrollend（现代 Chromium / Android WebView 支持）+ 清理定时器
  useEffect(() => {
    const el = pagerRef.current;
    if (!pagerMode || !el) return;
    const onScrollEnd = (): void => {
      clearTimeout(settleTimerRef.current);
      settleActiveFromScroll();
    };
    el.addEventListener('scrollend', onScrollEnd);
    return () => {
      el.removeEventListener('scrollend', onScrollEnd);
      clearTimeout(settleTimerRef.current);
    };
  }, [pagerMode, settleActiveFromScroll]);

  // 外部变更（抽屉/绿球/点顶栏/前置/关窗/底部滑切/新建）时同步锁门卫并滚动到目标格，
  // 在浏览器因 DOM 增删格子触发 scroll-snap 自发重吸附之前抢先接管控制权
  const orderSignature = displayKeys.join('|');
  useLayoutEffect(() => {
    if (!pagerMode) {
      prevPagerModeRef.current = false;
      return;
    }
    app.ensureWindowedMessagesCached();
    if (activeKey && skipNextAlignForRef.current === activeKey) {
      skipNextAlignForRef.current = null;
      prevPagerModeRef.current = true;
      return;
    }
    skipNextAlignForRef.current = null;
    const enteringPager = !prevPagerModeRef.current;
    prevPagerModeRef.current = true;
    const behavior: ScrollBehavior = enteringPager ? 'instant' : 'smooth';
    // 先同步置位程序滚动门卫，阻止 DOM 孩子增删触发的 browser auto-resnap 误反推切会话
    userInitiatedScrollRef.current = false;
    programScrollUntilRef.current = Date.now() + 520;
    scrollToKey(activeIdx, behavior);
    const raf = window.requestAnimationFrame(() => scrollToKey(activeIdx, behavior));
    return () => window.cancelAnimationFrame(raf);
  }, [pagerMode, activeKey, activeIdx, orderSignature, scrollToKey]);

  const onPagerScroll = useCallback((): void => {
    if (!pagerMode) return;
    if (!userInitiatedScrollRef.current || userTouchingRef.current || Date.now() < programScrollUntilRef.current) return;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(settleActiveFromScroll, 160);
  }, [pagerMode, settleActiveFromScroll]);

  const onPagerTouchStart = useCallback((): void => {
    userTouchingRef.current = true;
    userInitiatedScrollRef.current = true;
    clearTimeout(settleTimerRef.current);
  }, []);

  const onPagerTouchEnd = useCallback((): void => {
    userTouchingRef.current = false;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(settleActiveFromScroll, 180);
  }, [settleActiveFromScroll]);

  const onPagerWheel = useCallback((): void => {
    userInitiatedScrollRef.current = true;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(settleActiveFromScroll, 180);
  }, [settleActiveFromScroll]);

  // 跨 1↔2 窗口升降级保留各会话阅读滚动位，防止翻历史时被拉回底部
  const scrollPositionsRef = useRef<Map<string, SavedScrollPos>>(new Map());
  const [winManagerOpen, setWinManagerOpen] = useState(false);

  // 多窗口退化到单窗口时自动关闭管理 Sheet
  useEffect(() => {
    if (!pagerMode && winManagerOpen) setWinManagerOpen(false);
  }, [pagerMode, winManagerOpen]);

  // 计算全局顶栏「窗口计数钮」的最高优先级后台状态角点：等确认(橙) > 报错(红) > 生成中(蓝) > 完成未读(绿)
  const topbarWinBadgeKind = useMemo<'warn' | 'error' | 'live' | 'done' | null>(() => {
    if (!pagerMode) return null;
    let hasError = false;
    let hasLive = false;
    let hasDone = false;
    for (const id of orderedWindowIds) {
      if (id === sessionId) continue;
      const isLive = Object.prototype.hasOwnProperty.call(turnActivity, id);
      const approval = turnActivity[id];
      if (approval || awaitingMap[id]) return 'warn';
      if (windowNotices[id] === 'error') hasError = true;
      else if (isLive) hasLive = true;
      else if (windowNotices[id] === 'done') hasDone = true;
    }
    if (hasError) return 'error';
    if (hasLive) return 'live';
    if (hasDone) return 'done';
    return null;
  }, [pagerMode, orderedWindowIds, sessionId, turnActivity, awaitingMap, windowNotices]);

  const handleOpenWinManager = useCallback((): void => {
    setWinManagerOpen(true);
  }, []);

  const handleActivateWindow = useCallback((sid: string): void => {
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    skipNextAlignForRef.current = null;
    void app.selectSession(sid);
  }, []);

  const handleMoveWindowFront = useCallback((sid: string): void => {
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    skipNextAlignForRef.current = null;
    app.moveWindowToFront(sid);
  }, []);

  const handleMoveWindowBy = useCallback((sid: string, delta: -1 | 1): void => {
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    skipNextAlignForRef.current = null;
    app.moveWindowBy(sid, delta);
  }, []);

  const handleCloseWindow = useCallback((sid: string): void => {
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    skipNextAlignForRef.current = null;
    scrollPositionsRef.current.delete(sid);
    app.closeWindowedSession(sid);
  }, []);

  const handleCloseOtherWindows = useCallback((keepId: string): void => {
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    skipNextAlignForRef.current = null;
    const saved = scrollPositionsRef.current.get(keepId);
    scrollPositionsRef.current.clear();
    if (saved) scrollPositionsRef.current.set(keepId, saved);
    app.closeOtherWindows(keepId);
  }, []);

  const handleCloseIdleWindows = useCallback((): void => {
    clearTimeout(settleTimerRef.current);
    userInitiatedScrollRef.current = false;
    skipNextAlignForRef.current = null;
    app.closeIdleWindows();
  }, []);

  const handleCancelDraft = useCallback((): void => {
    const lastId = orderedWindowIds[orderedWindowIds.length - 1];
    if (lastId) {
      clearTimeout(settleTimerRef.current);
      userInitiatedScrollRef.current = false;
      skipNextAlignForRef.current = null;
      void app.selectSession(lastId);
    }
  }, [orderedWindowIds]);

  // 跨会话待办检测：后台有会话正在等用户审批或填写交互表单
  const bgAttention = useMemo(() => {
    for (const [sid, approval] of Object.entries(turnActivity)) {
      if (sid === sessionId) continue;
      if (approval) {
        const name = sessions.find((s) => s.id === sid)?.title || '后台会话';
        return { sid, text: `「${name}」等待确认：${approval.label}` };
      }
    }
    for (const [sid, title] of Object.entries(awaitingMap)) {
      if (sid === sessionId) continue;
      const name = sessions.find((s) => s.id === sid)?.title || '后台会话';
      return { sid, text: `「${name}」等待填写：${title}` };
    }
    return null;
  }, [turnActivity, awaitingMap, sessionId, sessions]);

  const toolMap = useMemo(
    () => new Map<string, ToolDef>(caps.flatMap((c) => c.tools.map((t) => [t.name, t] as const))),
    [caps],
  );
  const curMeta = useMemo(() => (sessionId ? sessions.find((s) => s.id === sessionId) ?? null : null), [sessions, sessionId]);
  const title = curMeta?.title ?? '新对话';
  const resolvedModel = useMemo(
    () => resolveActiveModel(settings, curMeta?.modelRef, curMeta?.providerId),
    [settings, curMeta?.modelRef, curMeta?.providerId],
  );

  const hasBgWallpaper = settings.galleryDock.position === 'background';
  const glassClass = hasBgWallpaper && settings.appearance.bubbleGlass ? ' is-wallpaper-glass' : '';
  const emptyNode = useMemo(() => <EmptyState />, []);

  return (
    <div
      className={`pp-screen${glassClass}${studyActive ? ' is-study-focus' : ''}`}
    >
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
        {pagerMode && (
          <button
            type="button"
            className="pp-win-counter"
            data-testid="topbar-win-counter"
            aria-label={`多窗口管理（当前第 ${Math.max(1, activeIdx + 1)} / ${displayKeys.length} 个）`}
            title="切换与管理多窗口"
            onClick={() => setWinManagerOpen(true)}
          >
            <span className="pp-win-counter-num">
              {Math.max(1, activeIdx + 1)}/{displayKeys.length}
            </span>
            {topbarWinBadgeKind && (
              <span className={`pp-win-dot is-${topbarWinBadgeKind}`} aria-hidden="true" />
            )}
          </button>
        )}
        <IconButton label="聊天室" className="pp-panel-btn" data-testid="topbar-chatroom-btn" onClick={() => app.openChatRoom()}>
          <Icon name="message" size={19} />
          {chatroomUnread > 0 && (
            <span className="pp-panel-badge pp-cr-badge">{chatroomUnread > 9 ? '9+' : chatroomUnread}</span>
          )}
        </IconButton>
        <IconButton
          label="工作台面板"
          className="pp-panel-btn"
          onClick={() => app.openPanelHub()}
        >
          <Icon name="apps" size={19} />
          {settings.ui.chrome.showTopbarBadge && artifactsCount > 0 && (
            <span className="pp-panel-badge">{artifactsCount > 9 ? '9+' : artifactsCount}</span>
          )}
        </IconButton>
        <IconButton
          label="设置"
          onClick={() => {
            if (isLandscape) {
              app.openWorkspaceSettings();
              return;
            }
            app.openSettings('home');
          }}
        >
          <Icon name="settings" size={19} />
        </IconButton>
      </header>

      {bgAttention && (
        <div className="pp-attn-bar" role="status">
          <span className="pp-attn-dot" />
          <span className="pp-attn-text">{bgAttention.text}</span>
          <button type="button" className="pp-mini-btn on" onClick={() => handleActivateWindow(bgAttention.sid)}>
            去处理
          </button>
        </div>
      )}

      {studyActive ? (
        <Suspense fallback={<div className="pp-splash"><div className="pp-muted">正在进入演播室…</div></div>}>
          <LazyStudyStudio />
        </Suspense>
      ) : (
        <StageDock zone="top" />
      )}

      <div
        className={`pp-workspace-split${workspaceRight ? ' is-open' : ''}`}
        style={workspaceRight ? ({ ['--workspace-ratio' as string]: `${Math.round(workspaceRightRatio * 100)}%` } as React.CSSProperties) : undefined}
      >
        <section className="pp-workspace-main" data-testid="workspace-left-pane">
          {pagerMode ? (
            <div
              ref={pagerRef}
              className="pp-pager"
              style={browserReserveTop > 0 ? { paddingTop: browserReserveTop } : undefined}
              onScroll={onPagerScroll}
              onTouchStart={onPagerTouchStart}
              onTouchEnd={onPagerTouchEnd}
              onTouchCancel={onPagerTouchEnd}
              onWheel={onPagerWheel}
            >
              {displayKeys.map((key, idx) => {
                // 距当前激活格超过 1 格的远端窗口启用 content-visibility:auto，降内存提流畅且不改当前窗高度
                const isFar = activeIdx >= 0 && Math.abs(idx - activeIdx) > 1;
                return key === DRAFT_KEY ? (
                  <div key={DRAFT_KEY} className={`pp-pager-cell${isFar ? ' is-far' : ''}`}>
                    <div className="pp-win-shell is-active" data-win-sid={DRAFT_KEY}>
                      <div className="pp-win-head">
                        <span className="pp-win-dot is-active" />
                        <span className="pp-win-head-title pp-ellipsis">新对话</span>
                        <button
                          type="button"
                          className="pp-win-close"
                          aria-label="取消新对话"
                          title="返回已有窗口"
                          onClick={handleCancelDraft}
                        >
                          ×
                        </button>
                      </div>
                      <div className="pp-list-wrap">
                        <div className="pp-list">{emptyNode}</div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div key={key} className={`pp-pager-cell${isFar ? ' is-far' : ''}`}>
                    <SessionWindowCell
                      sid={key}
                      isActive={key === sessionId}
                      standalone={false}
                      browserReserveTop={0}
                      toolMap={toolMap}
                      emptyNode={emptyNode}
                      scrollPositionsRef={scrollPositionsRef}
                      onActivate={handleActivateWindow}
                      onOpenManager={handleOpenWinManager}
                      onClose={handleCloseWindow}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <SessionWindowCell
              sid={sessionId}
              isActive={true}
              standalone={true}
              browserReserveTop={browserReserveTop}
              toolMap={toolMap}
              emptyNode={emptyNode}
              scrollPositionsRef={scrollPositionsRef}
            />
          )}
          {/* 根因修复：输入框归属左栏——Composer 是 pp-workspace-main 的直接子元素，
              与消息流同列：分栏时输入框贴左栏底部（CSS .is-open > main > .pp-composer-wrap），
              竖屏时结构与旧版一致，任何形态下都始终渲染 */}
          <Composer />
          {/* 2B：审批卡、待发队列与底栏停靠跟随左栏（分栏时不被右栏工具面板遮住/挤压） */}
          <ApprovalCard />
          <StageDock zone="aboveInput" />
          <NovelStatusBar />
        </section>
        {/* 同一挂载点切换定位，避免旋转或折叠时销毁网页与插件实例。 */}
        <FloatingWorkspaceHost />
      </div>
      <Suspense fallback={null}>
        <LazyWebBrowserDock />
      </Suspense>
      <FloatingInteractiveHost />

      {winManagerOpen && pagerMode && (
        <Sheet
          title={`多窗口（${orderedWindowIds.length}）`}
          onClose={() => setWinManagerOpen(false)}
          footer={
            <>
              <Button
                variant="soft"
                onClick={() => {
                  handleCloseIdleWindows();
                  setWinManagerOpen(false);
                }}
              >
                清理空闲
              </Button>
              {sessionId && orderedWindowIds.length > 1 && (
                <Button
                  variant="soft"
                  onClick={() => {
                    handleCloseOtherWindows(sessionId);
                    setWinManagerOpen(false);
                  }}
                >
                  仅留当前窗
                </Button>
              )}
            </>
          }
        >
          <div className="pp-win-mgr-list">
            {orderedWindowIds.map((id, idx) => {
              const meta = sessions.find((s) => s.id === id);
              const isLive = Object.prototype.hasOwnProperty.call(turnActivity, id);
              const approval = turnActivity[id];
              const notice = windowNotices[id];
              const needsAttn = !!(approval || awaitingMap[id]);
              const isCur = id === sessionId;
              const statusClass = needsAttn
                ? 'is-warn'
                : notice === 'error'
                  ? 'is-error'
                  : isLive
                    ? 'is-live'
                    : notice === 'done'
                      ? 'is-done'
                      : isCur
                        ? 'is-active'
                        : '';
              const statusText = needsAttn
                ? '等确认'
                : notice === 'error'
                  ? '出错'
                  : isLive
                    ? '生成中'
                    : notice === 'done'
                      ? '新回复'
                      : '';
              const modelLabel = meta && (meta.modelRef || meta.providerId)
                ? (resolveActiveModel(settings, meta.modelRef, meta.providerId)?.model.label || meta.modelRef?.modelId || '').slice(0, 12)
                : '';
              return (
                <div key={id} className={`pp-win-mgr-row${isCur ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    className="pp-win-mgr-main"
                    onClick={() => {
                      setWinManagerOpen(false);
                      handleActivateWindow(id);
                    }}
                  >
                    <span className={`pp-win-dot${statusClass ? ` ${statusClass}` : ''}`} />
                    {meta?.pinned && <span className="pp-win-pin-ico">📌</span>}
                    <span className="pp-win-mgr-title pp-ellipsis">{meta?.title || '新对话'}</span>
                    {statusText && <span className={`pp-win-mgr-tag ${statusClass}`}>{statusText}</span>}
                    {modelLabel && <span className="pp-win-model">{modelLabel}</span>}
                  </button>
                  <div className="pp-win-mgr-ops">
                    {idx > 0 && (
                      <button
                        type="button"
                        className="pp-win-act"
                        aria-label="前置到首位"
                        title="前置到首位"
                        onClick={() => handleMoveWindowFront(id)}
                      >
                        <Icon name="toTop" size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="pp-win-act"
                      aria-label="左移一位"
                      title="左移"
                      disabled={idx === 0}
                      onClick={() => handleMoveWindowBy(id, -1)}
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      className="pp-win-act"
                      aria-label="右移一位"
                      title="右移"
                      disabled={idx === orderedWindowIds.length - 1}
                      onClick={() => handleMoveWindowBy(id, 1)}
                    >
                      ›
                    </button>
                    <button
                      type="button"
                      className="pp-win-close"
                      aria-label="关闭此窗口"
                      title="关闭窗口"
                      onClick={() => handleCloseWindow(id)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </Sheet>
      )}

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
    </div>
  );
}
