/**
 * 宣传级跨应用录屏演播工作台（RecorderPanel）：
 * 1. 演播控制台：抖音/B站一键预设、分辨率/帧率/音频/防穿帮配置、大号启停/暂停控制与实时计时；
 * 2. 抖音 / B 站构图安全区可视化小窗：实时示意点赞栏/文案栏遮挡区，所见即所得调整步骤胶囊与特效测试；
 * 3. 作品回放与出片库：
 *    - HTTP 206 Range 流式 <video> 回放 + 彩色 AI 动作锚点进度条（点击直接跳帧）；
 *    - 思考等待时长分析 + 一键复制/下载标准 SRT 字幕（直导剪映/PR）；
 *    - 纯原生 MediaExtractor+MediaMuxer 双滑块无损掐头去尾精剪；
 *    - 存相册 / 系统分享到抖音·B站·剪映；删除按钮严格置于卡片对侧最远端防误触。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  RECORDING_PRESETS,
  alignVideoSize,
  analyzeTimeline,
  buildSrtFromTimeline,
  computeSafeZones,
  formatBytes,
  formatDuration,
  type AudioRecordMode,
  type CapsulePosition,
  type RecorderPresetId,
  type RecordingItem,
  type TargetPlatform,
} from '../../core/screen-recorder.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { Button, Toggle } from '../ui.tsx';

type SubTab = 'studio' | 'library';

/** 抖音 / B 站竖屏安全区实时构图预览小窗 */
function SafeZonePreview({
  platform,
  capsule,
  touchFx,
  stepBadge,
}: {
  platform: TargetPlatform;
  capsule: CapsulePosition;
  touchFx: boolean;
  stepBadge: boolean;
}): React.JSX.Element {
  const layout = useMemo(() => computeSafeZones(platform), [platform]);
  const anchor = capsule === 'hidden' ? null : layout.capsuleAnchors[capsule];

  return (
    <div className="pp-rec-phone-wrap">
      <div className="pp-rec-phone" aria-label="平台安全区构图预览">
        <div className="pp-rec-phone-notch" />
        {/* 平台遮挡警戒区 */}
        {layout.blocked.map((b) => (
          <div
            key={b.id}
            className="pp-rec-zone-blocked"
            style={{
              left: `${b.leftPct}%`,
              top: `${b.topPct}%`,
              width: `${b.widthPct}%`,
              height: `${b.heightPct}%`,
            }}
          >
            <span>{b.label}</span>
          </div>
        ))}

        {/* 实况步骤字幕胶囊预览 */}
        {anchor && (
          <div
            className="pp-rec-capsule-preview"
            style={{
              top: `${anchor.topPct}%`,
              left: capsule === 'mid_bottom' ? '8%' : '12%',
              width: capsule === 'mid_bottom' ? '70%' : '76%',
            }}
          >
            <span className="pp-rec-dot-live" />
            <span className="pp-ellipsis">👆 点击「立即出发」</span>
          </div>
        )}

        {/* AI 触控波纹示意 */}
        {touchFx && (
          <div className="pp-rec-fx-preview" title="AI 点击扩散波纹示意">
            <span className="pp-rec-fx-ring" />
            <span className="pp-rec-fx-core" />
            {stepBadge && <span className="pp-rec-fx-badge">3</span>}
          </div>
        )}
      </div>
      <div className="pp-muted pp-small" style={{ textAlign: 'center', marginTop: 6 }}>
        {platform === 'douyin' ? '抖音 9:16 遮挡参考' : 'B站竖屏遮挡参考'} · 红区为平台按钮遮挡
      </div>
    </div>
  );
}

/** 单条录屏回放、时间轴锚点、SRT 导出与无损裁剪卡片 */
function RecordingCard({
  item,
  onChanged,
}: {
  item: RecordingItem;
  onChanged: () => void;
}): React.JSX.Element {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [trimOpen, setTrimOpen] = useState(false);
  const [trimStartSec, setTrimStartSec] = useState(0);
  const [trimEndSec, setTrimEndSec] = useState(Math.max(1, Math.round((item.durationMs || 1000) / 100) / 10));
  const [trimming, setTrimming] = useState(false);
  const [includeHints, setIncludeHints] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const durationSec = Math.max(0.5, (item.durationMs || 1000) / 1000);
  const analysis = useMemo(() => analyzeTimeline(item.events ?? [], item.durationMs), [item.events, item.durationMs]);
  const srtText = useMemo(
    () => buildSrtFromTimeline(item.events ?? [], item.durationMs, { includeThinkingHints: includeHints }),
    [item.events, item.durationMs, includeHints],
  );

  useEffect(() => {
    setTrimStartSec(0);
    setTrimEndSec(Math.round(durationSec * 10) / 10);
  }, [durationSec, item.id]);

  const seekTo = (ms: number): void => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, ms / 1000);
    void v.play().catch(() => {});
  };

  const copySrt = async (): Promise<void> => {
    if (!srtText) {
      app.toast('该视频没有记录到 AI 操作字幕节点', 'info');
      return;
    }
    try {
      await navigator.clipboard.writeText(srtText);
      app.toast('已复制 SRT 字幕，可直接粘贴/导入剪映', 'info');
    } catch {
      const blob = new Blob([srtText], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${item.id}.srt`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      app.toast('已导出 .srt 字幕文件', 'info');
    }
  };

  const downloadSrt = (): void => {
    if (!srtText) {
      app.toast('暂无可导出的时间轴字幕', 'info');
      return;
    }
    const blob = new Blob([srtText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${item.id}.srt`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    app.toast('已下载 .srt 字幕文件', 'info');
  };

  const runTrim = async (): Promise<void> => {
    if (trimEndSec <= trimStartSec + 0.3) {
      app.toast('结束时间至少要比开始时间多 0.3 秒', 'error');
      return;
    }
    setTrimming(true);
    try {
      await app.trimScreenRecording(item.id, Math.round(trimStartSec * 1000), Math.round(trimEndSec * 1000));
      setTrimOpen(false);
      onChanged();
    } finally {
      setTrimming(false);
    }
  };

  const markers = (item.events ?? []).filter((e) => e.kind !== 'thinking_end' && e.kind !== 'pause' && e.kind !== 'resume');

  return (
    <div className="pp-card pp-stack">
      <div className="pp-row pp-wrap-row">
        <div className="pp-grow" style={{ minWidth: 160 }}>
          <div className="pp-card-title">{item.title}</div>
          <div className="pp-muted pp-small">
            {formatDuration(item.durationMs)} · {item.width}×{item.height}@{item.fps}fps · {formatBytes(item.sizeBytes)}
            {item.savedToGallery ? ' · 已存相册' : ''}
          </div>
          {analysis.actionCount > 0 && (
            <div className="pp-small" style={{ marginTop: 3 }}>
              {analysis.actionCount} 步操控 · {analysis.appSwitches} 次切应用
              {analysis.thinkingMs >= 1500
                ? ` · 思考等待 ${formatDuration(analysis.thinkingMs)}（剪映加速可省 ${Math.round(analysis.saveRatio * 100)}%）`
                : ''}
            </div>
          )}
        </div>
        <Button small variant={expanded ? 'primary' : 'soft'} onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起回放' : '回放 / 精剪'}
        </Button>
      </div>

      {expanded && (
        <div className="pp-stack">
          <video
            ref={videoRef}
            className="pp-rec-video"
            src={item.videoUrl}
            controls
            playsInline
            preload="metadata"
          />

          {/* 彩色动作时间轴锚点条 */}
          {markers.length > 0 && (
            <div className="pp-stack" style={{ gap: 6 }}>
              <div className="pp-small pp-muted">点击彩色锚点直达对应 AI 操作帧：</div>
              <div className="pp-rec-timeline-bar">
                {markers.map((ev, idx) => {
                  const pct = Math.max(0, Math.min(98, (ev.tMs / Math.max(1, item.durationMs)) * 100));
                  const cls =
                    ev.kind === 'thinking_start'
                      ? 'is-think'
                      : ev.kind === 'app_switch'
                        ? 'is-app'
                        : ev.kind === 'done'
                          ? 'is-done'
                          : 'is-act';
                  return (
                    <button
                      key={`${ev.tMs}-${idx}`}
                      type="button"
                      className={`pp-rec-marker ${cls}`}
                      style={{ left: `${pct}%` }}
                      title={`${formatDuration(ev.tMs)} · ${ev.label}`}
                      onClick={() => seekTo(ev.tMs)}
                    />
                  );
                })}
              </div>
              <div className="pp-rec-chips">
                {markers.slice(0, 14).map((ev, idx) => (
                  <button
                    key={`chip-${ev.tMs}-${idx}`}
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => seekTo(ev.tMs)}
                  >
                    {formatDuration(ev.tMs)} {ev.label.slice(0, 14)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 无损掐头去尾面板 */}
          {trimOpen && (
            <div className="pp-rec-trim-box pp-stack">
              <div className="pp-row pp-wrap-row">
                <strong className="pp-small">无损掐头去尾（毫秒级不掉画质）</strong>
                <span className="pp-grow" />
                <span className="pp-small pp-muted">
                  保留 {trimStartSec.toFixed(1)}s ~ {trimEndSec.toFixed(1)}s（共 {Math.max(0, trimEndSec - trimStartSec).toFixed(1)}s）
                </span>
              </div>
              <label className="pp-small">
                起点（{trimStartSec.toFixed(1)}s）
                <input
                  type="range"
                  min={0}
                  max={Math.max(0.5, durationSec - 0.5)}
                  step={0.1}
                  value={trimStartSec}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setTrimStartSec(Math.min(v, trimEndSec - 0.4));
                    if (videoRef.current) videoRef.current.currentTime = v;
                  }}
                  style={{ width: '100%' }}
                />
              </label>
              <label className="pp-small">
                终点（{trimEndSec.toFixed(1)}s）
                <input
                  type="range"
                  min={0.5}
                  max={durationSec}
                  step={0.1}
                  value={trimEndSec}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setTrimEndSec(Math.max(v, trimStartSec + 0.4));
                    if (videoRef.current) videoRef.current.currentTime = v;
                  }}
                  style={{ width: '100%' }}
                />
              </label>
              <div className="pp-row">
                <Button small variant="primary" disabled={trimming} onClick={() => void runTrim()}>
                  {trimming ? '无损导出中…' : '生成精剪版并存相册'}
                </Button>
                <Button small variant="soft" onClick={() => setTrimOpen(false)}>
                  取消
                </Button>
              </div>
            </div>
          )}

          {/* SRT 选项 */}
          {markers.length > 0 && (
            <div className="pp-row pp-wrap-row">
              <label className="pp-row pp-small" style={{ gap: 6 }}>
                <input type="checkbox" checked={includeHints} onChange={(e) => setIncludeHints(e.target.checked)} />
                SRT 含 [可加速] 思考段提示
              </label>
              <span className="pp-grow" />
              <button type="button" className="pp-mini-btn" onClick={() => void copySrt()}>
                复制 SRT
              </button>
              <button type="button" className="pp-mini-btn" onClick={downloadSrt}>
                下载 .srt
              </button>
            </div>
          )}
        </div>
      )}

      {/* 底部操作条：高频正向操作靠左，删除按钮严格推到最右端且二次确认防误触 */}
      <div className="pp-row pp-wrap-row" style={{ gap: 6 }}>
        <Button small variant="primary" onClick={() => void app.shareScreenRecording(item.id, item.title)}>
          分享发视频
        </Button>
        <Button small variant="soft" onClick={() => void app.saveScreenRecordingToGallery(item.id)}>
          {item.savedToGallery ? '重存相册' : '存相册'}
        </Button>
        <Button
          small
          variant="soft"
          onClick={() => {
            setExpanded(true);
            setTrimOpen((v) => !v);
          }}
        >
          掐头去尾
        </Button>
        <span className="pp-grow" />
        {confirmDelete ? (
          <>
            <button
              type="button"
              className="pp-mini-btn danger"
              onClick={async () => {
                setConfirmDelete(false);
                await app.deleteScreenRecording(item.id);
                onChanged();
              }}
            >
              确认删除
            </button>
            <button type="button" className="pp-mini-btn" onClick={() => setConfirmDelete(false)}>
              取消
            </button>
          </>
        ) : (
          <button type="button" className="pp-mini-btn danger" onClick={() => setConfirmDelete(true)}>
            删
          </button>
        )}
      </div>
    </div>
  );
}

export function RecorderPanel(): React.JSX.Element {
  const prefs = useStore(app.store, (s) => s.recorderPrefs);
  const live = useStore(app.store, (s) => s.recorderState);
  const recordings = useStore(app.store, (s) => s.recordings);
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  const [subTab, setSubTab] = useState<SubTab>('studio');
  const [customTitle, setCustomTitle] = useState('');
  const [markInput, setMarkInput] = useState('');
  const [tick, setTick] = useState(0);

  const isShell = bridgeKind === 'shell';
  const isRecording = live.status === 'recording';
  const isPaused = live.status === 'paused';
  const isCountdown = live.status === 'countdown';
  const isBusy = isRecording || isPaused || isCountdown;

  // 录屏中每 500ms 刷新一次计时器显示
  useEffect(() => {
    void app.refreshScreenRecorder();
  }, []);

  useEffect(() => {
    if (!isBusy) return;
    const id = window.setInterval(() => {
      setTick((n) => n + 1);
      if (isShell) void app.pollScreenRecorderStatus();
    }, 1000);
    return () => window.clearInterval(id);
  }, [isBusy, isShell]);

  const alignedPreview = useMemo(() => {
    const sw = typeof window !== 'undefined' ? Math.round((window.screen?.width || 390) * (window.devicePixelRatio || 2.75)) : 1080;
    const sh = typeof window !== 'undefined' ? Math.round((window.screen?.height || 844) * (window.devicePixelRatio || 2.75)) : 2400;
    return alignVideoSize(sw, sh, prefs.resolution);
  }, [prefs.resolution]);

  const applyPreset = (id: RecorderPresetId): void => {
    const found = RECORDING_PRESETS.find((p) => p.id === id);
    if (!found) return;
    app.updateRecorderPrefs(found.patch);
  };

  const liveElapsedDisplay = useMemo(() => {
    void tick;
    return formatDuration(live.elapsedMs || 0);
  }, [live.elapsedMs, tick]);

  return (
    <div className="pp-stack">
      {/* 顶部子导航 + 状态胶囊 */}
      <div className="pp-row pp-wrap-row">
        <div className="pp-seg">
          <button type="button" className={subTab === 'studio' ? 'is-on' : ''} onClick={() => setSubTab('studio')}>
            演播控制台
          </button>
          <button
            type="button"
            className={subTab === 'library' ? 'is-on' : ''}
            onClick={() => {
              setSubTab('library');
              void app.refreshRecordings();
            }}
          >
            作品库{recordings.length ? `(${recordings.length})` : ''}
          </button>
        </div>
        <span className="pp-grow" />
        <span className={`pp-rec-status-pill is-${live.status}`}>
          {isRecording
            ? `● 录制中 ${liveElapsedDisplay}`
            : isPaused
              ? `⏸ 已暂停 ${liveElapsedDisplay}`
              : isCountdown
                ? `倒计时 ${live.countdownLeft ?? 3}…`
                : live.showcaseActive
                  ? '✨ 特效已开'
                  : '待命'}
        </span>
      </div>

      {!isShell && (
        <div className="pp-card pp-small pp-muted">
          当前为桌面/网页预览模式：所有预设、抖音/B站构图安全区与 AI 时间轴配置均已就绪；跨应用 <code>MediaProjection</code> 硬件录屏与全局悬浮触控特效将在安装 Android APK 后直接启用。
        </div>
      )}

      {subTab === 'studio' && (
        <div className="pp-stack">
          {/* 主控台大卡片 */}
          <div className="pp-card pp-stack">
            <div className="pp-row pp-wrap-row">
              <div className="pp-grow">
                <div className="pp-card-title">跨应用宣传录屏</div>
                <div className="pp-muted pp-small">
                  支持连续录制 Polaris 与外部 App（微信/高德/浏览器等），自动采集 AI 触控特效与操作字幕时间轴
                </div>
              </div>
              <span className="pp-small pp-mono">
                {alignedPreview.width}×{alignedPreview.height} · {prefs.fps}fps
              </span>
            </div>

            {!isBusy && (
              <input
                className="pp-input pp-input-block"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder="作品标题（选填，例如：AI自动高德导航演示）"
              />
            )}

            <div className="pp-row pp-wrap-row" style={{ gap: 8 }}>
              {!isBusy ? (
                <Button
                  variant="primary"
                  onClick={() => void app.startScreenRecording(customTitle.trim() || undefined)}
                >
                  ● 开始跨应用录屏
                </Button>
              ) : (
                <>
                  {isRecording && (
                    <Button variant="soft" onClick={() => void app.pauseScreenRecording()}>
                      ⏸ 暂停（跳隐私页）
                    </Button>
                  )}
                  {isPaused && (
                    <Button variant="primary" onClick={() => void app.resumeScreenRecording()}>
                      ▶ 继续录制
                    </Button>
                  )}
                  <Button variant="danger" onClick={() => void app.stopScreenRecording()}>
                    ■ 停止并保存成片
                  </Button>
                </>
              )}
              <Button
                small
                variant={prefs.showcaseOnlyMode ? 'primary' : 'soft'}
                onClick={() => void app.toggleShowcaseOnly(!prefs.showcaseOnlyMode)}
              >
                {prefs.showcaseOnlyMode ? '✨ 独立特效：已开' : '✨ 仅开特效(配系统录屏)'}
              </Button>
            </div>

            {/* 录制中快捷打章节标记 */}
            {isBusy && (
              <div className="pp-row" style={{ gap: 6 }}>
                <input
                  className="pp-input pp-grow"
                  value={markInput}
                  onChange={(e) => setMarkInput(e.target.value)}
                  placeholder="输入亮点字幕（同步写入胶囊与 SRT）…"
                />
                <Button
                  small
                  variant="soft"
                  onClick={() => {
                    const txt = markInput.trim();
                    if (!txt) return;
                    void app.markScreenRecording('note', txt);
                    setMarkInput('');
                  }}
                >
                  打字幕标
                </Button>
              </div>
            )}

            {live.lastError && <div className="pp-note pp-note-error">{live.lastError}</div>}
          </div>

          {/* 抖音 / B 站快捷预设 */}
          <div className="pp-card pp-stack">
            <div className="pp-card-title">发片规格预设</div>
            <div className="pp-rec-preset-grid">
              {RECORDING_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`pp-rec-preset-btn${prefs.presetId === p.id ? ' is-on' : ''}`}
                  onClick={() => applyPreset(p.id)}
                >
                  <div className="pp-rec-preset-name">{p.label}</div>
                  <div className="pp-muted pp-small">{p.desc}</div>
                </button>
              ))}
            </div>

            <div className="pp-row pp-wrap-row" style={{ gap: 8 }}>
              <label className="pp-small pp-row" style={{ gap: 6 }}>
                清晰度
                <select
                  className="pp-input"
                  value={prefs.resolution}
                  onChange={(e) => app.updateRecorderPrefs({ resolution: Number(e.target.value) === 720 ? 720 : 1080 })}
                >
                  <option value={1080}>1080p 高清</option>
                  <option value={720}>720p 轻量</option>
                </select>
              </label>
              <label className="pp-small pp-row" style={{ gap: 6 }}>
                帧率
                <select
                  className="pp-input"
                  value={prefs.fps}
                  onChange={(e) => app.updateRecorderPrefs({ fps: Number(e.target.value) === 60 ? 60 : 30 })}
                >
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
              </label>
              <label className="pp-small pp-row" style={{ gap: 6 }}>
                声音
                <select
                  className="pp-input"
                  value={prefs.audioMode}
                  onChange={(e) => app.updateRecorderPrefs({ audioMode: e.target.value as AudioRecordMode })}
                >
                  <option value="none">静音（推荐配BGM）</option>
                  <option value="mic">麦克风口播</option>
                </select>
              </label>
            </div>
          </div>

          {/* 宣传演出视觉层 + 安全区可视化小窗 */}
          <div className="pp-card pp-stack">
            <div className="pp-row pp-wrap-row">
              <div className="pp-card-title">宣传演出视觉层 & 平台安全区</div>
              <span className="pp-grow" />
              <div className="pp-seg">
                <button
                  type="button"
                  className={prefs.previewPlatform === 'douyin' ? 'is-on' : ''}
                  onClick={() => app.updateRecorderPrefs({ previewPlatform: 'douyin' })}
                >
                  抖音
                </button>
                <button
                  type="button"
                  className={prefs.previewPlatform === 'bilibili' ? 'is-on' : ''}
                  onClick={() => app.updateRecorderPrefs({ previewPlatform: 'bilibili' })}
                >
                  B站
                </button>
              </div>
            </div>

            <div className="pp-rec-visual-row">
              <SafeZonePreview
                platform={prefs.previewPlatform}
                capsule={prefs.showcaseCapsule}
                touchFx={prefs.showcaseTouchFx}
                stepBadge={prefs.showStepBadge}
              />
              <div className="pp-stack pp-grow" style={{ minWidth: 180 }}>
                <div className="pp-row">
                  <span className="pp-small pp-grow">AI 点击波纹 & 滑动轨迹</span>
                  <Toggle
                    on={prefs.showcaseTouchFx}
                    onChange={(v) => {
                      app.updateRecorderPrefs({ showcaseTouchFx: v });
                    }}
                    label="AI 触控特效"
                  />
                </div>
                <div className="pp-row">
                  <span className="pp-small pp-grow">波纹步数角标</span>
                  <Toggle
                    on={prefs.showStepBadge}
                    onChange={(v) => {
                      app.updateRecorderPrefs({ showStepBadge: v });
                    }}
                    label="步数角标"
                  />
                </div>
                <label className="pp-small pp-stack" style={{ gap: 4 }}>
                  <span>安全区字幕胶囊位置</span>
                  <select
                    className="pp-input"
                    value={prefs.showcaseCapsule}
                    onChange={(e) => app.updateRecorderPrefs({ showcaseCapsule: e.target.value as CapsulePosition })}
                  >
                    <option value="top">顶部安全区（推荐）</option>
                    <option value="mid_bottom">中下安全区（避开文案）</option>
                    <option value="hidden">隐藏胶囊（仅纯画面）</option>
                  </select>
                </label>
                <div className="pp-row pp-wrap-row" style={{ gap: 6 }}>
                  <Button small variant="soft" onClick={() => void app.demoShowcaseFx('tap')}>
                    试看点击波纹
                  </Button>
                  <Button small variant="soft" onClick={() => void app.demoShowcaseFx('swipe')}>
                    试看滑动轨迹
                  </Button>
                </div>
              </div>
            </div>
          </div>

          {/* 零穿帮控录设置 */}
          <div className="pp-card pp-stack">
            <div className="pp-card-title">零穿帮控录 & 自动收尾</div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small"><strong>起录 3 秒倒计时</strong></div>
                <div className="pp-muted pp-small">跳过系统授权弹窗，让第一帧就干净</div>
              </div>
              <Toggle
                on={prefs.countdownSec === 3}
                onChange={(v) => {
                  app.updateRecorderPrefs({ countdownSec: v ? 3 : 0 });
                }}
                label="起录倒计时"
              />
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small"><strong>摇一摇停止录屏</strong></div>
                <div className="pp-muted pp-small">无需下拉通知栏，杜绝结尾穿帮</div>
              </div>
              <Toggle
                on={prefs.shakeToStop}
                onChange={(v) => {
                  app.updateRecorderPrefs({ shakeToStop: v });
                }}
                label="摇一摇停止"
              />
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small"><strong>随 AI 任务完成自动停录</strong></div>
                <div className="pp-muted pp-small">本轮对话执行完毕延迟 1.5 秒自动收尾保存</div>
              </div>
              <Toggle
                on={prefs.autoStopOnTaskDone}
                onChange={(v) => {
                  app.updateRecorderPrefs({ autoStopOnTaskDone: v });
                }}
                label="随任务自动停"
              />
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small"><strong>自动无损裁尾（{prefs.autoTrimTailMs}ms）</strong></div>
                <div className="pp-muted pp-small">停录后自动切掉末尾摇晃或点击动作</div>
              </div>
              <select
                className="pp-input"
                value={prefs.autoTrimTailMs}
                onChange={(e) => app.updateRecorderPrefs({ autoTrimTailMs: Number(e.target.value) || 0 })}
              >
                <option value={0}>关闭</option>
                <option value={600}>0.6 秒</option>
                <option value={800}>0.8 秒（推荐）</option>
                <option value={1200}>1.2 秒</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {subTab === 'library' && (
        <div className="pp-stack">
          <div className="pp-row">
            <span className="pp-small pp-muted pp-grow">
              共 {recordings.length} 条录屏作品（自动备份到系统相册 Movies/Polaris）
            </span>
            <Button small variant="soft" onClick={() => void app.refreshRecordings()}>
              刷新
            </Button>
          </div>
          {recordings.length === 0 ? (
            <div className="pp-card pp-muted pp-small">
              还没有录制作品。切回「演播控制台」点「开始跨应用录屏」，然后让 AI 帮你操作外部应用（例如高德地图、浏览器、微信），录完会自动出现在这里并附带操作时间轴与 SRT 字幕。
            </div>
          ) : (
            recordings.map((item) => (
              <RecordingCard key={item.id} item={item} onChanged={() => void app.refreshRecordings()} />
            ))
          )}
        </div>
      )}
    </div>
  );
}
