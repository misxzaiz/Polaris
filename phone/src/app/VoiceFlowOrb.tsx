/**
 * 语音朗读 × 无限模式统一悬浮球（VoiceFlowOrb）：
 * - 零占对话垂直阅读空间，绝不遮盖 .pp-topbar 或输入区；
 * - 复用 core/floating-orbs.ts 物理几何（任意拖拽、距边 ≤56px 自动吸附、贴边静止微缩、与双导航球自动错开）；
 * - 收起态：46px 环形进度球（外圈 SVG 实时朗读进度 + 无限轮次微标 + 滑走时附着迷你「定位」胶囊）；
 * - 展开态：锚定式悬浮控制卡（左球向右展、右球向左展），大触控播放/上句/下句/进度条/倍速/点读/定位/无限模式/插话/睡眠/设置/停止。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import {
  CLICK_SLOP,
  EDGE_PAD,
  clampPos,
  nearEdge,
  panelGeom,
  snapPos,
  spreadOrbs,
  type OrbPt,
} from '../core/floating-orbs.ts';
import { Icon } from './ui.tsx';

const VORB_SIZE = 46;
const VORB_TUCK_MS = 2500;
const VORB_TUCK_RATIO = 0.34;
const VORB_POS_KEY = 'polaris-phone.voice-orb.pos.v1';
const SPEEDS = [0.8, 1.0, 1.25, 1.5, 1.75, 2.0];
const SLEEP_STEPS = [0, 15, 30, 60];

function loadSavedPos(vw: number, vh: number): OrbPt {
  const def = clampPos({ x: vw - EDGE_PAD - VORB_SIZE / 2, y: Math.round(vh * 0.68) }, VORB_SIZE, vw, vh);
  try {
    const raw = localStorage.getItem(VORB_POS_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw) as Partial<OrbPt>;
    if (typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)) {
      return clampPos({ x: p.x, y: p.y }, VORB_SIZE, vw, vh);
    }
  } catch { /* ignore */ }
  return def;
}

function savePos(p: OrbPt): void {
  try { localStorage.setItem(VORB_POS_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}

function PauseIcon({ size = 16 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="4" width="4" height="16" rx="1.2" />
      <rect x="14" y="4" width="4" height="16" rx="1.2" />
    </svg>
  );
}

function PrevIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

function NextIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

function InfinityIcon({ size = 18 }: { size?: number }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z" />
    </svg>
  );
}

function flowPhaseText(phase: string, triggerMode: string): string {
  if (phase === 'interject_paused') return '插话暂挂';
  if (phase === 'paused') return '已暂停';
  if (phase === 'running_turn') return 'AI 生成中';
  if (phase === 'waiting_watermark') return '等语音水位';
  if (phase === 'waiting_manual') return '等手动/耳机步进';
  if (phase === 'waiting_delay') return '倒计时续跑';
  return triggerMode === 'watermark' ? '语音水位' : triggerMode === 'manual' ? '手动步进' : '定时囤积';
}

export function VoiceFlowOrb(): React.JSX.Element | null {
  const voice = useStore(app.store, (s) => s.voice);
  const novelState = useStore(app.store, (s) => s.novelState);
  const tts = useStore(app.store, (s) => s.settings.tts);
  const orbsCfg = useStore(app.store, (s) => s.settings.ui.orbs);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const page = useStore(app.store, (s) => s.page);
  const drawerOpen = useStore(app.store, (s) => s.drawerOpen);
  const panelHubOpen = useStore(app.store, (s) => s.panelHubOpen);
  const sessionSettingsOpen = useStore(app.store, (s) => s.sessionSettingsOpen);

  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [tucked, setTucked] = useState(false);
  const [vp, setVp] = useState(() => ({
    vw: typeof window !== 'undefined' ? window.innerWidth : 390,
    vh: typeof window !== 'undefined' ? window.innerHeight : 844,
  }));
  const [pos, setPos] = useState<OrbPt>(() => loadSavedPos(vp.vw, vp.vh));

  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
  const tuckTimer = useRef<number | undefined>(undefined);

  const voiceLive = voice.playing || voice.paused || voice.waiting;
  const flowLive = novelState.running;
  const shouldShow =
    page === 'chat' &&
    !drawerOpen &&
    !panelHubOpen &&
    !sessionSettingsOpen &&
    tts.orbMode !== 'off' &&
    (tts.orbMode === 'always' || voiceLive || flowLive);

  // 弹窗/抽屉打开时自动收起展开卡
  useEffect(() => {
    if (!shouldShow && open) setOpen(false);
  }, [shouldShow, open]);

  // 键盘 Escape 收起展开卡
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // 视口尺寸变化重新夹取
  useEffect(() => {
    const onResize = (): void => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setVp({ vw, vh });
      setPos((p) => clampPos(p, VORB_SIZE, vw, vh));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const scheduleTuck = useCallback(
    (p: OrbPt) => {
      window.clearTimeout(tuckTimer.current);
      if (open || !nearEdge(p, vp.vw)) {
        setTucked(false);
        return;
      }
      tuckTimer.current = window.setTimeout(() => setTucked(true), VORB_TUCK_MS);
    },
    [open, vp.vw],
  );

  useEffect(() => {
    scheduleTuck(pos);
    return () => window.clearTimeout(tuckTimer.current);
  }, [pos, scheduleTuck]);

  const geom = useMemo(
    () => panelGeom(pos, 296, flowLive ? 390 : 320, vp.vw, vp.vh),
    [pos, flowLive, vp.vw, vp.vh],
  );

  if (!shouldShow) return null;

  const isPlayingNow = voice.playing && !voice.paused;
  const onRight = pos.x > vp.vw / 2;
  const tuckShift = tucked && !dragging && !open
    ? (onRight ? VORB_SIZE * VORB_TUCK_RATIO : -VORB_SIZE * VORB_TUCK_RATIO)
    : 0;

  // 外圈 SVG 进度计算
  const r = 20;
  const circ = 2 * Math.PI * r;
  const progress = voiceLive && voice.totalUnits > 0
    ? Math.max(0.05, Math.min(1, (voice.unitIndex + 1) / voice.totalUnits))
    : flowLive
      ? 0.35
      : 0;
  const dashOffset = circ * (1 - progress);

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    window.clearTimeout(tuckTimer.current);
    setTucked(false);
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y, moved: false };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) > CLICK_SLOP) {
      d.moved = true;
      setDragging(true);
      if (open) setOpen(false);
    }
    if (d.moved) {
      setPos(clampPos({ x: d.ox + dx, y: d.oy + dy }, VORB_SIZE, vp.vw, vp.vh));
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragging(false);
    if (!d) return;
    if (!d.moved) {
      setOpen((v) => !v);
      return;
    }
    let next = clampPos(snapPos(pos, VORB_SIZE, vp.vw), VORB_SIZE, vp.vw, vp.vh);
    if (orbsCfg?.enabled) {
      if (orbsCfg.dirPos) [next] = spreadOrbs(next, orbsCfg.dirPos, vp.vw, vp.vh);
      if (orbsCfg.actPos) [next] = spreadOrbs(next, orbsCfg.actPos, vp.vw, vp.vh);
    }
    setPos(next);
    savePos(next);
    scheduleTuck(next);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  const cycleRate = (): void => {
    const next = SPEEDS.find((x) => x > tts.rate + 0.01) ?? SPEEDS[0];
    app.setVoiceRate(next);
  };

  const cycleSleep = (): void => {
    const idx = SLEEP_STEPS.indexOf(tts.sleepMinutes);
    const next = SLEEP_STEPS[(idx + 1) % SLEEP_STEPS.length];
    app.updateSettings({ tts: { ...tts, sleepMinutes: next } });
    app.configureVoiceSleep(next, tts.sleepRounds);
  };

  const cycleHighlight = (): void => {
    const order = ['sentence', 'block', 'off'] as const;
    const next = order[(order.indexOf(tts.highlightMode) + 1) % order.length];
    app.updateSettings({ tts: { ...tts, highlightMode: next } });
  };

  const showLocatePill = !open && voiceLive && !voice.following && !dragging;

  return (
    <>
      {open && <div className="pp-vorb-mask" onClick={() => setOpen(false)} aria-hidden="true" />}

      {/* 球体 + 滑走附着迷你「定位」胶囊 */}
      <div
        className={`pp-vorb-wrap${dragging ? ' is-drag' : ''}${tucked && !open ? ' is-tucked' : ''}`}
        style={{
          left: pos.x - VORB_SIZE / 2,
          top: pos.y - VORB_SIZE / 2,
          transform: tuckShift ? `translateX(${tuckShift}px)` : undefined,
        }}
      >
        {showLocatePill && (
          <button
            type="button"
            className={`pp-vorb-locate${onRight ? ' is-left' : ' is-right'}`}
            onClick={(e) => {
              e.stopPropagation();
              app.voiceSnapBack();
            }}
          >
            定位
          </button>
        )}

        <button
          type="button"
          className={`pp-vorb${isPlayingNow ? ' is-playing' : ''}${open ? ' is-open' : ''}${voice.waiting ? ' is-waiting' : ''}`}
          data-testid="voice-flow-orb"
          aria-label={open ? '收起语音与无限控制' : '展开语音与无限控制'}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          <svg className="pp-vorb-ring" width={VORB_SIZE} height={VORB_SIZE} viewBox="0 0 46 46" aria-hidden="true">
            <circle className="pp-vorb-ring-bg" cx="23" cy="23" r={r} />
            {(voiceLive || flowLive) && (
              <circle
                className={`pp-vorb-ring-fg${voice.waiting || voice.loading ? ' is-spin' : ''}`}
                cx="23"
                cy="23"
                r={r}
                strokeDasharray={circ}
                strokeDashoffset={voice.waiting || voice.loading ? circ * 0.72 : dashOffset}
              />
            )}
          </svg>
          <span className="pp-vorb-ico">
            {isPlayingNow ? (
              <PauseIcon size={15} />
            ) : voiceLive ? (
              <Icon name="play" size={15} />
            ) : flowLive ? (
              <InfinityIcon size={18} />
            ) : (
              <Icon name="volume" size={17} />
            )}
          </span>
          {flowLive && (
            <span className="pp-vorb-badge">
              {novelState.done > 0 ? `${novelState.done}` : '∞'}
            </span>
          )}
        </button>
      </div>

      {/* 锚定式展开悬浮控制卡 */}
      {open && (
        <div
          className="pp-vorb-panel"
          data-testid="voice-flow-panel"
          role="dialog"
          aria-label="语音朗读与无限模式控制"
          style={{
            left: geom.left,
            top: geom.top,
            width: geom.width,
            maxHeight: geom.maxHeight,
          }}
        >
          {/* 1. 顶栏 */}
          <div className="pp-vorb-head">
            <span className={`pp-vorb-dot${isPlayingNow || flowLive ? ' is-live' : ''}`} />
            <span className="pp-vorb-title">
              {flowLive ? `${novelState.presetName}` : '语音朗读'}
            </span>
            {voiceLive && (
              <span className="pp-vorb-count">
                {voice.waiting ? '等待下一轮' : voice.loading ? '合成中' : `${voice.unitIndex + 1}/${Math.max(1, voice.totalUnits)}`}
              </span>
            )}
            <button type="button" className="pp-vorb-close" aria-label="收起" onClick={() => setOpen(false)}>
              <Icon name="x" size={15} />
            </button>
          </div>

          {/* 2. 语音朗读主控区 */}
          {voiceLive ? (
            <div className="pp-vorb-sec">
              <div className="pp-vorb-caption">
                {voice.currentText || (voice.waiting ? '等待 AI 生成下一轮后自动续播…' : '准备朗读…')}
              </div>
              {voice.error && <div className="pp-small" style={{ color: 'var(--danger)' }}>{voice.error}</div>}
              {voice.totalUnits > 1 && (
                <input
                  type="range"
                  className="pp-range"
                  min={0}
                  max={Math.max(0, voice.totalUnits - 1)}
                  value={Math.min(voice.unitIndex, Math.max(0, voice.totalUnits - 1))}
                  onChange={(e) => app.voiceSeek(Number(e.target.value))}
                />
              )}
              <div className="pp-vorb-transport">
                <button type="button" className="pp-vorb-tbtn" aria-label="上一句" onClick={() => app.voicePrev()}>
                  <PrevIcon />
                </button>
                <button
                  type="button"
                  className="pp-vorb-tbtn is-main"
                  aria-label={isPlayingNow ? '暂停' : '继续'}
                  onClick={() => (isPlayingNow ? app.voicePause() : app.voiceResume())}
                >
                  {isPlayingNow ? <PauseIcon size={18} /> : <Icon name="play" size={18} />}
                </button>
                <button type="button" className="pp-vorb-tbtn" aria-label="下一句" onClick={() => app.voiceNext()}>
                  <NextIcon />
                </button>
              </div>
              <div className="pp-vorb-chips3">
                <button type="button" className="pp-mini-btn" onClick={cycleRate}>
                  倍速 {tts.rate}x
                </button>
                <button
                  type="button"
                  className={`pp-mini-btn${tts.tapToPlay ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ tts: { ...tts, tapToPlay: !tts.tapToPlay } })}
                >
                  点读{tts.tapToPlay ? '开' : '关'}
                </button>
                <button
                  type="button"
                  className={`pp-mini-btn${!voice.following ? ' on' : ''}`}
                  onClick={() => app.voiceSnapBack()}
                >
                  回朗读处
                </button>
              </div>
            </div>
          ) : (
            <div className="pp-vorb-sec">
              <button
                type="button"
                className="pp-btn pp-btn-primary"
                style={{ width: '100%' }}
                disabled={!sessionId}
                onClick={() => {
                  if (sessionId) void app.resumeVoiceSession(sessionId);
                }}
              >
                <Icon name="volume" size={16} />
                <span>{sessionId && app.hasVoiceCursor(sessionId) ? '继续上次朗读' : '朗读最新回复'}</span>
              </button>
              <div className="pp-vorb-chips3">
                <button type="button" className="pp-mini-btn" onClick={cycleRate}>
                  倍速 {tts.rate}x
                </button>
                <button
                  type="button"
                  className={`pp-mini-btn${tts.tapToPlay ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ tts: { ...tts, tapToPlay: !tts.tapToPlay } })}
                >
                  点读{tts.tapToPlay ? '开' : '关'}
                </button>
                <button type="button" className="pp-mini-btn" onClick={cycleHighlight}>
                  高亮:{tts.highlightMode === 'sentence' ? '句' : tts.highlightMode === 'block' ? '段' : '关'}
                </button>
              </div>
            </div>
          )}

          {/* 3. 无限模式联动区 */}
          {flowLive && (
            <div className="pp-vorb-sec pp-vorb-flow">
              <div className="pp-row" style={{ gap: 6 }}>
                <span className="pp-novel-tag">{novelState.presetName}</span>
                <span className="pp-small pp-muted pp-grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {flowPhaseText(novelState.phase, novelState.triggerMode)} · 已跑 {novelState.done} 轮
                  {novelState.left === Infinity ? '' : ` / 余${novelState.left}`}
                </span>
              </div>
              <div className="pp-vorb-chips3">
                <button type="button" className="pp-mini-btn" onClick={() => app.stepAutoFlow(sessionId)}>
                  下一轮
                </button>
                <button type="button" className="pp-mini-btn" onClick={() => app.toggleAutoFlowPause(sessionId)}>
                  {novelState.paused ? '继续续跑' : '暂停续跑'}
                </button>
                <button
                  type="button"
                  className={`pp-mini-btn${voice.interjecting ? ' on' : ''}`}
                  onClick={() => (voice.interjecting ? app.voiceResumeMainline() : app.voiceBeginInterject())}
                >
                  {voice.interjecting ? '回主线' : '插话'}
                </button>
              </div>
            </div>
          )}

          {/* 4. 辅助配置行 */}
          <div className="pp-vorb-aux">
            <button type="button" className="pp-mini-btn" onClick={cycleSleep}>
              睡眠:{tts.sleepMinutes > 0 ? `${tts.sleepMinutes}分` : '关'}
            </button>
            <button type="button" className="pp-mini-btn" onClick={cycleHighlight}>
              高亮:{tts.highlightMode === 'sentence' ? '句' : tts.highlightMode === 'block' ? '段' : '关'}
            </button>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => {
                setOpen(false);
                app.openSettings('services');
              }}
            >
              设置
            </button>
          </div>

          {/* 5. 底部隔离破坏区（远离高频播控） */}
          {(voiceLive || flowLive) && (
            <div className="pp-vorb-danger-row">
              {voiceLive && (
                <button
                  type="button"
                  className="pp-mini-btn danger pp-grow"
                  onClick={() => {
                    app.voiceStop();
                    if (!flowLive) setOpen(false);
                  }}
                >
                  停止朗读
                </button>
              )}
              {flowLive && (
                <button
                  type="button"
                  className="pp-mini-btn danger pp-grow"
                  onClick={() => {
                    app.stopNovel(sessionId);
                    if (!voiceLive) setOpen(false);
                  }}
                >
                  停止无限
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
