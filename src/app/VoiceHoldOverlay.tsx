/**
 * 长按语音录入沉浸式浮层（VoiceHoldOverlay v3）：
 * - 一体化无缝覆盖（.pp-topbar 正下方至 bottom:0），绝不遮挡顶栏；
 * - 中上部大号实时转写卡：双色区分「已定稿文字（稳重主色）」与「当前正在听写尾句（柔和强调色 + 脉动光标）」；
 * - 清晰热区排布：左「✕ 左上取消」｜ 右「↗ 右上发送」｜ 底部「松开 · 填入输入框」；
 * - 支持 finishing 精校收口态，松手无缝衔接不闪灭。
 */
import { useEffect, useRef, useState } from 'react';
import { Icon, Spinner } from './ui.tsx';

export type VoiceHoldZone = 'fill' | 'cancel' | 'send';

const BAR_WEIGHTS = [
  0.26, 0.4, 0.56, 0.72, 0.88, 0.96, 1, 0.84, 0.98,
  0.98, 0.84, 1, 0.96, 0.88, 0.72, 0.56, 0.4, 0.26,
];

function fmtSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function VoiceHoldOverlay({
  zone,
  seconds,
  committedText,
  tailText,
  partialText,
  livePreviewEnabled,
  previewStatus,
  previewNote,
  finishing = false,
}: {
  zone: VoiceHoldZone;
  seconds: number;
  committedText: string;
  tailText: string;
  partialText: string;
  livePreviewEnabled: boolean;
  previewStatus: 'idle' | 'listening' | 'transcribing' | 'error';
  previewNote: string;
  finishing?: boolean;
}): React.JSX.Element {
  const [level, setLevel] = useState(0.18);
  const [tick, setTick] = useState(0);
  const textBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (finishing) return;
    const onLevel = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ level?: number }>).detail;
      const lv = typeof detail?.level === 'number' && Number.isFinite(detail.level) ? detail.level : 0.16;
      setLevel(Math.max(0.1, Math.min(1, lv)));
      setTick((t) => (t + 1) & 31);
    };
    window.addEventListener('polaris:voice-level', onLevel);
    const iv = window.setInterval(() => {
      setTick((t) => (t + 1) & 31);
      setLevel((cur) => (cur > 0.2 ? cur * 0.8 : 0.16));
    }, 140);
    return () => {
      window.removeEventListener('polaris:voice-level', onLevel);
      window.clearInterval(iv);
    };
  }, [finishing]);

  const hasSplit = Boolean(committedText || tailText);
  const shownCommitted = hasSplit ? committedText : '';
  const shownTail = hasSplit ? tailText : partialText;
  const hasAnyText = Boolean(shownCommitted || shownTail);

  useEffect(() => {
    const el = textBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [shownCommitted, shownTail]);

  const dockLabel = finishing
    ? '正在精校转写…'
    : zone === 'cancel'
      ? '松开 · 取消录入'
      : zone === 'send'
        ? '松开 · 直接发送'
        : '松开 · 填入输入框';

  const statusTag = finishing
    ? '精校中'
    : previewStatus === 'transcribing'
      ? '识别中…'
      : previewStatus === 'error'
        ? '预览异常'
        : livePreviewEnabled
          ? '实时听写'
          : '录音中';

  return (
    <div
      className={`pp-voice-overlay is-${finishing ? 'finishing' : zone}`}
      role="status"
      aria-live="polite"
      data-testid="voice-hold-overlay"
      data-zone={zone}
    >
      {/* 上中部：大号通透实时转写气泡（已定稿深色 + 尾句浅强调色 + 脉动光标） */}
      <div className="pp-voice-stage">
        <div className="pp-voice-card">
          <div className="pp-voice-card-head">
            <span className={`pp-voice-status-dot${previewStatus === 'transcribing' || finishing ? ' is-busy' : ''}`} />
            <span className="pp-voice-status-lbl">{statusTag}</span>
            <span className="pp-grow" />
            <span className="pp-voice-timer">{fmtSec(seconds)}</span>
          </div>

          <div className="pp-voice-bubble" ref={textBoxRef} data-testid="voice-live-text">
            {hasAnyText ? (
              <span className="pp-voice-transcript">
                {shownCommitted && (
                  <span className="pp-voice-committed" data-testid="voice-committed-text">
                    {shownCommitted}
                  </span>
                )}
                {shownTail && (
                  <span className="pp-voice-tail" data-testid="voice-tail-text">
                    {shownCommitted && /[A-Za-z0-9]$/.test(shownCommitted) && /^[A-Za-z0-9]/.test(shownTail) ? ' ' : ''}
                    {shownTail}
                  </span>
                )}
                {!finishing && zone !== 'cancel' && <span className="pp-voice-caret" aria-hidden="true" />}
              </span>
            ) : (
              <span className="pp-voice-placeholder">
                {finishing
                  ? '正在生成最终转写文字…'
                  : zone === 'cancel'
                    ? '已移入取消区，松手放弃本段语音'
                    : livePreviewEnabled
                      ? '正在聆听，请直接说话…'
                      : '正在录音中，松手后自动转写…'}
              </span>
            )}
          </div>

          {previewNote && !finishing && (
            <div className="pp-voice-note" data-testid="voice-preview-note">
              实时预览提示：{previewNote}
            </div>
          )}

          <div className="pp-voice-wave" aria-hidden="true">
            {finishing ? (
              <Spinner size={18} />
            ) : (
              BAR_WEIGHTS.map((w, i) => {
                const phase = Math.sin((tick + i * 1.15) * 0.65) * 0.22 + 0.78;
                const h = Math.round(5 + Math.max(0.08, level * w * phase) * 24);
                return <span key={i} className="pp-voice-bar" style={{ height: `${h}px` }} />;
              })
            )}
          </div>
        </div>
      </div>

      {/* 中下部：左上取消 ｜ 右上发送 */}
      {!finishing && (
        <div className="pp-voice-zones">
          <div className={`pp-voice-zone is-cancel${zone === 'cancel' ? ' is-active' : ''}`} data-testid="voice-zone-cancel">
            <span className="pp-voice-zone-dot">
              <Icon name="x" size={19} />
            </span>
            <span>左上取消</span>
          </div>
          <div className={`pp-voice-zone is-send${zone === 'send' ? ' is-active' : ''}`} data-testid="voice-zone-send">
            <span className="pp-voice-zone-dot">
              <Icon name="send" size={18} />
            </span>
            <span>右上发送</span>
          </div>
        </div>
      )}

      {/* 底部：一体化无缝按住底托 */}
      <div className={`pp-voice-dock is-${finishing ? 'finishing' : zone}`}>
        <div className="pp-voice-dock-inner">
          <span className="pp-voice-dock-ic">
            {finishing ? <Spinner size={18} /> : <Icon name={zone === 'cancel' ? 'x' : zone === 'send' ? 'send' : 'mic'} size={19} />}
          </span>
          <span className="pp-voice-dock-text">{dockLabel}</span>
        </div>
      </div>
    </div>
  );
}
