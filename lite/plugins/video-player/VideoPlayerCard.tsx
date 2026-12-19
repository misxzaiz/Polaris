/**
 * VideoPlayerCard：video-player 产物卡。
 * - native：HTML5 <video> 直链播放；
 * - hls：hls.js 接管 MSE（Safari 原生 HLS 走 video.src）；
 * - iframe：B站官方嵌入播放器（16:9，sandbox 限权）；
 * - 伪全屏：popover top layer + 主视图 DOM 搬运（同 media-push/bilibili-player 规范）。
 * 手机优先：卡片宽度 100%。
 */
import { useEffect, useRef } from 'react';
import Artplayer from 'artplayer';
import Hls from 'hls.js';

export interface VideoPlayback {
  mode: 'native' | 'hls' | 'iframe' | 'error';
  url?: string;
  format?: string;
  reason?: string;
}

export interface VideoCardData {
  title?: string;
  input?: { type: string; url?: string; bvid?: string; avid?: number; page?: number; format?: string };
  playback: VideoPlayback;
  probed?: boolean;
}

function useArtplayer(mode: 'native' | 'hls', url: string, containerRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !url) return;

    // Safari 原生支持 HLS：直接交给 <video>（容器内 ArtPlayer 会先建 video 元素）
    const videoEl = el.querySelector('video');
    if (mode === 'hls' && !Hls.isSupported() && videoEl && typeof videoEl.canPlayType === 'function' && videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      const art = new Artplayer({
        container: el,
        url,
        type: 'm3u8',
        autoplay: false,
        setting: false,
        miniProgressBar: true,
      });
      return () => { art.destroy(false); };
    }

    // ArtPlayer 5.x 类型要求 customType 必须为 object；native 模式给空对象占位
    const customType = mode === 'hls'
      ? {
          m3u8: function playM3u8(this: Artplayer, video: HTMLVideoElement, src: string) {
            const prev = this.hls as Hls | undefined;
            if (prev) prev.destroy();
            const hls = new Hls();
            hls.loadSource(src);
            hls.attachMedia(video);
            this.hls = hls;
          },
        }
      : {};

    const art = new Artplayer({
      container: el,
      url,
      type: mode === 'hls' ? 'm3u8' : 'mp4',
      autoplay: false,
      setting: false,
      miniProgressBar: true,
      customType,
    });
    return () => { art.destroy(false); };
  }, [mode, url, containerRef]);
}

export function VideoPlayerCard({ data, title }: { data: VideoCardData; title?: string }) {
  const playback = data?.playback;
  const displayTitle = data?.title ?? title ?? '视频';

  const fsRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLDivElement | null>(null);
  const restoreParent = useRef<{ parent: HTMLElement; next: Node | null } | null>(null);
  const openRef = useRef(false);
  const poppedByBack = useRef(false);
  const nativeRef = useRef<HTMLDivElement | null>(null);

  const isIframe = playback?.mode === 'iframe';
  useArtplayer(playback?.mode === 'hls' ? 'hls' : 'native', playback?.url ?? '', nativeRef);

  const closeFs = () => {
    const el = fsRef.current;
    if (el) {
      try { el.hidePopover(); } catch { /* 幂等容错 */ }
      el.removeAttribute('popover');
    }
    const main = mainRef.current;
    const rp = restoreParent.current;
    if (main && rp) {
      try { rp.parent.insertBefore(main, rp.next); } catch { rp.parent.appendChild(main); }
      restoreParent.current = null;
    }
    if (!poppedByBack.current && history.state?.pliteVideoFs) history.back();
    poppedByBack.current = false;
    openRef.current = false;
  };

  const openFs = () => {
    const el = fsRef.current;
    const main = mainRef.current;
    if (!el || !main) return;
    if (typeof (el as unknown as { showPopover?: unknown }).showPopover !== 'function') return;
    restoreParent.current = { parent: main.parentElement!, next: main.nextSibling };
    const stage = el.querySelector('.vp-fs-stage');
    try {
      el.setAttribute('popover', 'manual');
      el.showPopover();
      stage?.appendChild(main);
      history.pushState({ pliteVideoFs: true }, '');
    } catch { return; }
    openRef.current = true;
  };

  useEffect(() => {
    const onPop = () => { if (openRef.current) { poppedByBack.current = true; closeFs(); } };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && openRef.current) closeFs(); };
    window.addEventListener('popstate', onPop);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('keydown', onKey); };
  }, []);

  if (!playback || playback.mode === 'error') {
    return <div className="vp-card vp-card--error">视频卡缺少播放策略（{playback?.reason ?? 'unknown'}）</div>;
  }

  const badge = isIframe
    ? (data.input?.bvid ?? (data.input?.avid ? `av${data.input.avid}` : 'B站'))
    : (playback.format ?? playback.mode).toUpperCase();

  return (
    <>
      <div className="vp-card" ref={mainRef}>
        <div className="vp-card__bar">
          <span className="vp-card__title" title={displayTitle}>{displayTitle}</span>
          <span className="vp-card__badge">{badge}{data.input?.page && data.input.page > 1 ? ` · P${data.input.page}` : ''}</span>
          <button type="button" className="vp-card__fsbtn" onClick={openFs} aria-label="全屏">全屏</button>
        </div>
        {isIframe ? (
          <div className="vp-card__frame">
            <iframe
              src={playback.url}
              title={displayTitle}
              sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"
              allow="autoplay; fullscreen"
              allowFullScreen
              scrolling="no"
              frameBorder={0}
            />
          </div>
        ) : (
          <div className="vp-card__player" ref={nativeRef} />
        )}
      </div>
      {/* 伪全屏容器（popover top layer）：主视图打开时搬进来 */}
      <div className="vp-fs" ref={fsRef}>
        <div className="vp-fs-bar">
          <span className="vp-fs-title">{displayTitle}</span>
          <button type="button" className="vp-fs-close" onClick={closeFs} aria-label="退出全屏">退出</button>
        </div>
        <div className="vp-fs-stage" />
      </div>
    </>
  );
}
