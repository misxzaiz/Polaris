/**
 * HTML 实时预览与应用卡片（v1.2 升级版）：
 * - 流式生成阶段：零闪烁持久沙箱 iframe + DOMParser morph + ready 握手 + 180ms 节流；
 * - 终态渲染阶段：统一走 SandboxedAppFrame（完整 window.polaris SDK + 亮暗色主题同步）；
 * - 伪全屏采用原生 Popover Top-Layer（showPopover() 不重排 DOM、不重载 iframe，自动兼容系统返回键）；
 * - 新增「继续改」按钮，携带 appId 一键让 AI 迭代修改该应用。
 */
import { useEffect, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { extractJsonStringField } from '../core/htmltext.ts';
import { SandboxedAppFrame } from './SandboxedAppFrame.tsx';
import { Icon } from './ui.tsx';

export { extractJsonStringField };

const FALLBACK_STREAM_SRCDOC = `<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><style>html,body{margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif;}</style></head><body><script>(function(){var full='',lastHead='',lastBody='',scheduled=false;var ch=new MessageChannel();ch.port1.onmessage=function(){scheduled=false;try{var doc=new DOMParser().parseFromString(full,'text/html');var nh=doc.head?doc.head.innerHTML:'';if(nh!==lastHead){lastHead=nh;document.head.innerHTML=nh;}var nb=doc.body?doc.body.innerHTML:'';if(nb!==lastBody){lastBody=nb;document.body.innerHTML=nb;}parent.postMessage({type:'pp:stream-height',h:Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0)},'*');}catch(e){}};window.addEventListener('message',function(e){var d=e.data;if(!d)return;if(d.type==='pp:stream-set'){full=String(d.html||'');if(!scheduled){scheduled=true;ch.port2.postMessage(0);}}});parent.postMessage({type:'pp:stream-ready'},'*');})();</script></body></html>`;

export interface HtmlPreviewProps {
  title: string;
  html: string;
  streaming?: boolean;
  height?: number;
  appId?: string;
  pluginId?: string;
  initialData?: unknown;
}

export function HtmlPreviewCard({ title, html, streaming = false, height, appId, pluginId, initialData }: HtmlPreviewProps): React.JSX.Element {
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  const defaultHeight = useStore(app.store, (s) => s.settings.ui.defaultCardHeight);
  const [tab, setTab] = useState<'preview' | 'code'>('preview');
  const [collapsed, setCollapsed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [frameHeight, setFrameHeight] = useState<number>(height ?? defaultHeight);
  const [follow, setFollow] = useState(true);
  const [streamReady, setStreamReady] = useState(false);

  const cardRef = useRef<HTMLDivElement>(null);
  const streamIframeRef = useRef<HTMLIFrameElement>(null);
  const lastSendAt = useRef(0);
  const sendTimer = useRef<number | undefined>(undefined);

  // 原生 Popover Top-Layer 伪全屏（不重排 DOM、不重载 iframe，并兼容系统返回键）
  const enterFs = (): void => {
    const el = cardRef.current as (HTMLDivElement & { showPopover?: () => void }) | null;
    if (el && typeof el.showPopover === 'function') {
      try {
        el.setAttribute('popover', 'manual');
        el.showPopover();
      } catch {
        /* 回退到 CSS fixed */
      }
    }
    setFullscreen(true);
    setCollapsed(false);
    history.pushState({ ppHtmlFs: true }, '');
  };

  const exitFs = (fromPop = false): void => {
    const el = cardRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (el && typeof el.hidePopover === 'function') {
      try {
        el.hidePopover();
      } catch {
        /* ignore */
      }
      el.removeAttribute('popover');
    }
    setFullscreen(false);
    if (!fromPop && history.state?.ppHtmlFs) history.back();
  };

  useEffect(() => {
    if (!fullscreen) return;
    const onPop = (): void => exitFs(true);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') exitFs(false);
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('keydown', onKey);
    };
  }, [fullscreen]);

  // 流式阶段监听 ready / height / follow
  useEffect(() => {
    if (!streaming) return;
    const onMsg = (e: MessageEvent): void => {
      if (!streamIframeRef.current || e.source !== streamIframeRef.current.contentWindow) return;
      const d = e.data as { type?: string; h?: number; on?: boolean } | null;
      if (!d) return;
      if (d.type === 'pp:stream-ready') setStreamReady(true);
      else if (d.type === 'pp:stream-height' && typeof d.h === 'number') {
        setFrameHeight(Math.max(180, Math.min(440, Math.round(d.h) + 12)));
      } else if (d.type === 'pp:stream-follow' && typeof d.on === 'boolean') {
        setFollow(d.on);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [streaming]);

  useEffect(() => {
    if (!streaming || !streamReady || tab !== 'preview') return;
    const flush = (): void => {
      sendTimer.current = undefined;
      lastSendAt.current = Date.now();
      streamIframeRef.current?.contentWindow?.postMessage({ type: 'pp:stream-set', html }, '*');
    };
    const left = Math.max(0, 180 - (Date.now() - lastSendAt.current));
    if (left === 0) flush();
    else if (sendTimer.current === undefined) sendTimer.current = window.setTimeout(flush, left);
    return () => {
      if (sendTimer.current !== undefined) {
        window.clearTimeout(sendTimer.current);
        sendTimer.current = undefined;
      }
    };
  }, [streaming, streamReady, html, tab]);

  const copyCode = (): void => {
    void navigator.clipboard?.writeText(html);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const askIterate = (): void => {
    if (fullscreen) exitFs(false);
    app.closePanelHub();
    const hint = appId
      ? `请基于应用「${title}」（appId: ${appId}）继续优化修改：`
      : `请优化修改上面这个「${title}」HTML 交互页面：`;
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: hint }));
  };

  return (
    <div ref={cardRef} className={`pp-html-card${fullscreen ? ' is-fullscreen' : ''}`}>
      <div className="pp-html-head">
        <span className="pp-html-title">
          <Icon name="code" size={14} />
          <span className="pp-html-title-text">{title || 'HTML 预览'}</span>
          {streaming && <span className="pp-html-live">流式</span>}
        </span>
        <div className="pp-html-actions">
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => {
              setTab((t) => (t === 'preview' ? 'code' : 'preview'));
              setCollapsed(false);
            }}
          >
            {tab === 'preview' ? '源码' : '预览'}
          </button>
          <button
            type="button"
            className="pp-mini-btn"
            aria-label={fullscreen ? '退出全屏' : '全屏'}
            onClick={() => (fullscreen ? exitFs(false) : enterFs())}
          >
            <Icon name={fullscreen ? 'minimize' : 'maximize'} size={13} />
          </button>
          {!fullscreen && (
            <button
              type="button"
              className={`pp-mini-btn${moreOpen ? ' on' : ''}`}
              aria-label="应用卡片更多操作"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <Icon name="more" size={13} />
            </button>
          )}
        </div>
      </div>

      {moreOpen && !fullscreen && (
        <div className="pp-dock-more-bar">
          <div className="pp-dock-pos-row">
            {!streaming && (
              <>
                <button type="button" className="pp-mini-btn" onClick={() => { setMoreOpen(false); askIterate(); }}>
                  让 AI 继续改
                </button>
                <button type="button" className="pp-mini-btn" onClick={() => { copyCode(); setMoreOpen(false); }}>
                  {copied ? '已复制' : '复制源码'}
                </button>
                {appId && (
                  <button
                    type="button"
                    className="pp-mini-btn on"
                    onClick={() => {
                      setMoreOpen(false);
                      void app.upgradeArtifactToPlugin(appId);
                    }}
                  >
                    升级为独立插件
                  </button>
                )}
              </>
            )}
            <button type="button" className="pp-mini-btn" onClick={() => { setCollapsed((v) => !v); setMoreOpen(false); }}>
              {collapsed ? '展开' : '收起'}
            </button>
          </div>
        </div>
      )}

      {!collapsed && (
        <div className="pp-html-body">
          {tab === 'code' ? (
            <pre className="pp-pre pp-html-code">{html || '等待 HTML 代码流…'}</pre>
          ) : (
            <div className="pp-html-stage">
              {streaming ? (
                <iframe
                  ref={streamIframeRef}
                  className="pp-html-iframe"
                  title={title || '实时 HTML 预览'}
                  sandbox="allow-scripts allow-forms allow-pointer-lock"
                  src={bridgeKind === 'shell' ? '/~preview/stream.html' : undefined}
                  srcDoc={bridgeKind === 'shell' ? undefined : FALLBACK_STREAM_SRCDOC}
                  style={{ height: fullscreen ? '100%' : frameHeight }}
                />
              ) : (
                <SandboxedAppFrame
                  title={title || 'HTML 预览'}
                  html={html}
                  pluginId={pluginId}
                  appId={appId}
                  initialData={initialData}
                  height={fullscreen ? '100%' : frameHeight}
                  onResize={(h) => setFrameHeight(Math.max(160, Math.min(720, h)))}
                  onClose={() => fullscreen && exitFs(false)}
                />
              )}
              {streaming && !follow && (
                <button
                  type="button"
                  className="pp-follow-pill"
                  onClick={() => streamIframeRef.current?.contentWindow?.postMessage({ type: 'pp:stream-follow-bottom' }, '*')}
                >
                  回到底部
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
