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
import { useFullscreenLayer } from './useFullscreenLayer.ts';
import { Icon } from './ui.tsx';

// P3：内置模板 ID 固定集合（与 panel-templates/study-presets 的注册表一致，
// 由 panel-templates.test 守恒用例锁住），避免整条模板引擎链随卡片静态入首屏
const BUILTIN_TEMPLATE_IDS = new Set([
  'table', 'checklist', 'dashboard', 'timeline', 'calc',
  'curve', 'stepper', 'sandbox', 'match', 'tree', 'audio_lab',
  'blueprint_sim', 'case_desk', 'flow_sim', 'roleplay_arena',
]);
const isBuiltinTemplateId = (id: string): boolean => BUILTIN_TEMPLATE_IDS.has(id.trim().toLowerCase());

export { extractJsonStringField };

const FALLBACK_STREAM_SRCDOC = `<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><style>html,body{margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif;}</style></head><body><script>(function(){var full='',lastHead='',lastBody='',scheduled=false;var ch=new MessageChannel();ch.port1.onmessage=function(){scheduled=false;try{var doc=new DOMParser().parseFromString(full,'text/html');var nh=doc.head?doc.head.innerHTML:'';if(nh!==lastHead){lastHead=nh;document.head.innerHTML=nh;}var nb=doc.body?doc.body.innerHTML:'';if(nb!==lastBody){lastBody=nb;document.body.innerHTML=nb;}parent.postMessage({type:'pp:stream-height',h:Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0)},'*');}catch(e){}};window.addEventListener('message',function(e){var d=e.data;if(!d)return;if(d.type==='pp:stream-set'){full=String(d.html||'');if(!scheduled){scheduled=true;ch.port2.postMessage(0);}}});parent.postMessage({type:'pp:stream-ready'},'*');})();</script></body></html>`;

export interface HtmlPreviewProps {
  title: string;
  html: string;
  streaming?: boolean;
  height?: number;
  appId?: string;
  pluginId?: string;
  templateId?: string;
  initialData?: unknown;
  /** true 时强制内嵌展开（用于应用架内部预览，不按 floating 模式折叠成一行回溯条） */
  forceInline?: boolean;
}

export function HtmlPreviewCard({ title, html, streaming = false, height, appId, pluginId, templateId, initialData, forceInline = false }: HtmlPreviewProps): React.JSX.Element {
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  const defaultHeight = useStore(app.store, (s) => s.settings.ui.defaultCardHeight);
  const interactiveMode = useStore(app.store, (s) => s.settings.ui.interactivePanelMode);
  const [tab, setTab] = useState<'preview' | 'code'>('preview');
  const [inlineExpanded, setInlineExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [saveTplOpen, setSaveTplOpen] = useState(false);
  const [tplId, setTplId] = useState('');
  const [tplName, setTplName] = useState('');
  const [tplHint, setTplHint] = useState('');
  const [copied, setCopied] = useState(false);
  const [frameHeight, setFrameHeight] = useState<number>(height ?? defaultHeight);
  const [follow, setFollow] = useState(true);
  const [streamReady, setStreamReady] = useState(false);

  const cardRef = useRef<HTMLDivElement>(null);
  const streamIframeRef = useRef<HTMLIFrameElement>(null);
  const lastSendAt = useRef(0);
  const sendTimer = useRef<number | undefined>(undefined);

  // 统一 Popover Top-Layer 零重载全屏（与 App.tsx Android 返回键栈协同）
  const fs = useFullscreenLayer(cardRef, {
    onChange: (on) => {
      if (on) setCollapsed(false);
    },
  });
  const fullscreen = fs.fullscreen;
  const enterFs = fs.enter;
  const exitFs = (_fromPop = false): void => fs.exit();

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
    const tplPart = templateId ? `，模板: ${templateId}` : '';
    const hint = appId
      ? `请基于应用「${title}」（appId: ${appId}${tplPart}）继续优化修改：`
      : `请优化修改上面这个「${title}」HTML 交互页面${tplPart ? `（${tplPart.slice(1)}）` : ''}：`;
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: hint }));
  };

  const canSaveAsTemplate = !streaming && !!html.trim() && (!templateId || !isBuiltinTemplateId(templateId));

  const saveAsTemplate = async (): Promise<void> => {
    const id = tplId.trim().toLowerCase() || `tpl_${Date.now().toString(36).slice(-5)}`;
    const name = tplName.trim() || title || id;
    try {
      await app.registerStudyTemplate({
        id,
        name,
        desc: `从交互面板「${title || '未命名'}」沉淀的可复用模板`,
        dataHint: tplHint.trim() || '任意 JSON 对象，模板内通过 window.polaris.getData() 读入',
        html,
        sampleData: initialData && typeof initialData === 'object' && !Array.isArray(initialData)
          ? (initialData as Record<string, unknown>)
          : undefined,
      });
      setSaveTplOpen(false);
      setMoreOpen(false);
      setTplId('');
      setTplName('');
      setTplHint('');
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  const openAsFloating = (): void => {
    const dataObj = initialData && typeof initialData === 'object' && !Array.isArray(initialData)
      ? (initialData as Record<string, unknown>)
      : undefined;
    app.closePanelHub();
    void app.openFloatingInteractivePanel({
      title: title || '交互面板',
      html,
      appId,
      templateId,
      initialData: dataObj,
    });
  };

  const openInStudio = (): void => {
    const dataObj = initialData && typeof initialData === 'object' && !Array.isArray(initialData)
      ? (initialData as Record<string, unknown>)
      : undefined;
    app.closePanelHub();
    void app.promoteFloatingToStudio({
      title: title || '交互面板',
      html,
      templateId,
      initialData: dataObj,
    });
  };

  // 紧凑条上手动选择的形态回写 interactivePanelMode（记住选择：下次 AI 生成的面板默认用同一形态）
  const rememberChoice = (mode: 'floating' | 'inline' | 'studio'): void => {
    if (interactiveMode === mode) return;
    app.updateSettings({ ui: { ...app.state.settings.ui, interactivePanelMode: mode } }, `用户手动选择面板形态：${mode}`);
  };

  // 默认悬浮模式下，消息流保留紧凑回溯条（不重复挂第二个重型 iframe），一键浮起或展开内嵌
  if (!forceInline && !streaming && !fullscreen && !inlineExpanded && interactiveMode === 'floating') {
    return (
      <div className="pp-html-compact" data-testid="html-compact-bar">
        <Icon name="code" size={14} />
        <span className="pp-html-title-text pp-grow">{title || '交互面板'}</span>
        {templateId && <span className="pp-html-live">{templateId}</span>}
        <button type="button" className="pp-mini-btn on" data-testid="html-open-float-btn" onClick={() => { rememberChoice('floating'); openAsFloating(); }}>
          悬浮打开
        </button>
        <button
          type="button"
          className="pp-mini-btn"
          data-testid="html-open-inline-btn"
          onClick={() => { rememberChoice('inline'); setInlineExpanded(true); }}
        >
          内嵌
        </button>
        <button type="button" className="pp-mini-btn" data-testid="html-open-studio-btn" onClick={() => { rememberChoice('studio'); openInStudio(); }}>
          演播室
        </button>
      </div>
    );
  }

  return (
    <div ref={cardRef} className={`pp-html-card${fullscreen ? ' is-fullscreen' : ''}`}>
      <div className="pp-html-head">
        <span className="pp-html-title">
          <Icon name="code" size={14} />
          <span className="pp-html-title-text">{title || 'HTML 预览'}</span>
          {streaming && <span className="pp-html-live">流式</span>}
          {!streaming && templateId && <span className="pp-html-live">模板·{templateId}</span>}
        </span>
        <div className="pp-html-actions">
          {!streaming && !fullscreen && (
            <button type="button" className="pp-mini-btn on" onClick={openAsFloating}>
              悬浮
            </button>
          )}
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
                <button type="button" className="pp-mini-btn" onClick={() => { setMoreOpen(false); openInStudio(); }}>
                  进演播室
                </button>
                <button type="button" className="pp-mini-btn" onClick={() => { setMoreOpen(false); askIterate(); }}>
                  让 AI 继续改
                </button>
                <button type="button" className="pp-mini-btn" onClick={() => { copyCode(); setMoreOpen(false); }}>
                  {copied ? '已复制' : '复制源码'}
                </button>
                {canSaveAsTemplate && (
                  <button
                    type="button"
                    className={`pp-mini-btn${saveTplOpen ? ' on' : ''}`}
                    onClick={() => {
                      if (!tplName) setTplName(title || '');
                      setSaveTplOpen((v) => !v);
                    }}
                  >
                    存为模板
                  </button>
                )}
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
          {saveTplOpen && canSaveAsTemplate && (
            <div className="pp-stack" style={{ marginTop: 8 }}>
              <div className="pp-row">
                <input
                  className="pp-input pp-grow"
                  value={tplId}
                  onChange={(e) => setTplId(e.target.value)}
                  placeholder="模板 ID（如 weather_card）"
                />
                <input
                  className="pp-input pp-grow"
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                  placeholder="模板中文名"
                />
              </div>
              <div className="pp-row">
                <input
                  className="pp-input pp-grow"
                  value={tplHint}
                  onChange={(e) => setTplHint(e.target.value)}
                  placeholder="data 数据格式提示（给 AI 复用看，可选）"
                />
                <button type="button" className="pp-mini-btn on" onClick={() => void saveAsTemplate()}>
                  保存模板
                </button>
              </div>
            </div>
          )}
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
                  layoutMode={fullscreen ? 'fill' : 'auto'}
                  fullscreen={fullscreen}
                  height={fullscreen ? '100%' : frameHeight}
                  minHeight={160}
                  maxHeight={560}
                  onResize={(h) => setFrameHeight(h)}
                  onSetFullscreen={(on) => (on ? enterFs() : exitFs(false))}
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
