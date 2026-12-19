/**
 * VideoPanel：视频面板——贴链接解析播放（/api/video/resolve）。
 * 手机优先：输入区纵向堆叠，错误信息大字号可读。
 */
import { useCallback, useEffect, useState } from 'react';

interface ResolveResult {
  ok: boolean;
  error?: string;
  code?: string;
  playback?: { mode: string; url?: string; format?: string };
  input?: { type: string; bvid?: string; avid?: number; page?: number };
}

export function VideoPanel() {
  const [linkInput, setLinkInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; err?: boolean }>({ text: '' });
  const [playing, setPlaying] = useState<{ title: string; playback: { mode: string; url?: string; format?: string }; badge: string } | null>(null);

  const flash = useCallback((text: string, err = false) => {
    setMsg({ text, err });
    if (text) window.setTimeout(() => setMsg({ text: '' }), 3000);
  }, []);

  const resolveLink = useCallback(async () => {
    const u = linkInput.trim();
    if (!u) { flash('请粘贴视频链接（直链或B站）', true); return; }
    setBusy(true);
    try {
      const res = await fetch(`/api/video/resolve?url=${encodeURIComponent(u)}`);
      const j = (await res.json().catch(() => ({}))) as ResolveResult;
      if (!res.ok || j.ok === false) {
        flash(j.error ?? `解析失败（HTTP ${res.status}）`, true);
        return;
      }
      const pb = j.playback!;
      const badge = pb.mode === 'iframe'
        ? (j.input?.bvid ?? (j.input?.avid ? `av${j.input.avid}` : 'B站'))
        : String(pb.format ?? pb.mode).toUpperCase();
      setPlaying({ title: j.input?.bvid ?? badge, playback: pb, badge });
    } catch (e) {
      flash(`解析失败：${(e as Error).message}`, true);
    } finally {
      setBusy(false);
    }
  }, [linkInput, flash]);

  // Esc 退出内嵌播放
  useEffect(() => {
    if (!playing) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPlaying(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing]);

  return (
    <div className="vp-panel">
      <div className="vp-panel__row">
        <input
          className="vp-panel__input"
          value={linkInput}
          placeholder="粘贴视频链接：mp4/m3u8 直链，或B站链接/BV号"
          onChange={(e) => setLinkInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void resolveLink(); }}
        />
        <button type="button" className="vp-panel__btn" disabled={busy} onClick={() => void resolveLink()}>
          {busy ? '解析中…' : '解析播放'}
        </button>
      </div>

      {msg.text ? <div className={`vp-panel__msg${msg.err ? ' vp-panel__msg--err' : ''}`}>{msg.text}</div> : null}

      {playing ? (
        <div className="vp-panel__stage">
          <div className="vp-panel__stagebar">
            <span className="vp-panel__stagetitle">{playing.title}</span>
            <span className="vp-panel__stagebadge">{playing.badge}</span>
            <button type="button" className="vp-panel__stageclose" onClick={() => setPlaying(null)}>关闭</button>
          </div>
          {playing.playback.mode === 'iframe' ? (
            <div className="vp-panel__frame">
              <iframe
                src={playing.playback.url}
                title={playing.title}
                sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"
                allow="autoplay; fullscreen"
                allowFullScreen
                scrolling="no"
                frameBorder={0}
              />
            </div>
          ) : playing.playback.mode === 'hls' ? (
            <video className="vp-panel__video" src={playing.playback.url} controls playsInline preload="metadata" />
          ) : (
            <video className="vp-panel__video" src={playing.playback.url} controls playsInline preload="metadata" />
          )}
        </div>
      ) : null}
    </div>
  );
}
