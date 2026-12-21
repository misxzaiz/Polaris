/** 工具调用卡片：支持交互表单卡、画图卡、HTML 实时预览、交互地图、面板内嵌与插件视图。 */
import { Component, useEffect, useState } from 'react';
import type { ToolDef } from '../core/loop.ts';
import type { ToolCardData, ToolTrace } from '../core/types.ts';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { EmbeddedPanelCard } from './EmbeddedPanelCard.tsx';
import { extractJsonStringField, HtmlPreviewCard } from './HtmlPreviewCard.tsx';
import { ImageLightbox } from './ImageLightbox.tsx';
import { InteractiveCard } from './InteractiveCard.tsx';
import { MediaCard } from './MediaCard.tsx';
import { InteractiveMapCanvas } from './panels/MapTransitPanel.tsx';
import { Icon, Spinner, type IconName } from './ui.tsx';

class CardErrorBoundary extends Component<{ children: React.ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { err: e.message || '卡片渲染出错' };
  }
  render() {
    if (this.state.err) return <div className="pp-note pp-note-error">卡片渲染失败：{this.state.err}</div>;
    return this.props.children;
  }
}

function KvCard({ card }: { card: ToolCardData }): React.JSX.Element {
  const entries = card.data.entries ?? [];
  return (
    <div className="pp-dyn-card">
      <div className="pp-dyn-card-head">{card.title}</div>
      <div className="pp-kv-list">
        {entries.map((e, i) => (
          <div key={i} className="pp-kv-row">
            <span className="pp-kv-k">{e.label}</span>
            <span className="pp-kv-v">{e.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function GalleryCard({ card }: { card: ToolCardData }): React.JSX.Element {
  const images = card.data.images ?? [];
  const [zoomIdx, setZoomIdx] = useState<number | null>(null);
  return (
    <div className="pp-dyn-card">
      <div className="pp-dyn-card-head pp-row">
        <span className="pp-grow">{card.title}</span>
        {card.kind === 'image' && (
          <button type="button" className="pp-mini-btn" onClick={() => app.openPanelHub('gallery')}>
            画廊
          </button>
        )}
      </div>
      <div className={card.kind === 'image' && images.length === 1 ? 'pp-card-img-single' : 'pp-card-gal'}>
        {images.map((im, i) => (
          <figure key={i} className="pp-card-gal-item" onClick={() => setZoomIdx(i)} style={{ cursor: 'pointer' }}>
            <img src={im.url} alt={im.caption ?? ''} loading="lazy" />
            {im.caption && <figcaption>{im.caption}</figcaption>}
          </figure>
        ))}
      </div>
      {zoomIdx !== null && (
        <ImageLightbox
          images={images.map((im) => ({ url: im.url, title: im.caption || card.title, prompt: im.prompt || im.caption }))}
          initialIndex={zoomIdx}
          onClose={() => setZoomIdx(null)}
        />
      )}
    </div>
  );
}

function ActionsCard({ card }: { card: ToolCardData }): React.JSX.Element {
  const actions = card.data.actions ?? [];
  return (
    <div className="pp-dyn-card">
      <div className="pp-dyn-card-head">{card.title}</div>
      <div className="pp-tags-wrap" style={{ padding: 10 }}>
        {actions.map((act, i) => (
          <button
            key={i}
            type="button"
            className={`pp-mini-btn${act.style === 'primary' ? ' on' : ''}`}
            onClick={() => {
              const text = act.prompt || act.value || act.label;
              window.dispatchEvent(new CustomEvent('polaris:ask', { detail: text }));
            }}
          >
            {act.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function CardRenderer({ card, onAsk }: { card: ToolCardData; onAsk?: (text: string) => void }): React.JSX.Element | null {
  return (
    <CardErrorBoundary>
      {card.kind === 'interactive' && card.data.interactive && <InteractiveCard payload={card.data.interactive} />}
      {card.kind === 'media' && card.data.mediaItems && <MediaCard items={card.data.mediaItems} />}
      {card.kind === 'map' && <MapCard card={card} onAsk={onAsk} />}
      {card.kind === 'kv' && <KvCard card={card} />}
      {(card.kind === 'gallery' || card.kind === 'image') && <GalleryCard card={card} />}
      {(card.kind === 'iframe' || card.kind === 'panel') && <EmbeddedPanelCard card={card} />}
      {card.kind === 'html' && (
        <HtmlPreviewCard
          title={card.title}
          html={card.data.html ?? ''}
          height={card.data.height}
          appId={card.data.appId}
          pluginId={card.data.pluginId}
          templateId={card.data.templateId}
          initialData={card.data.initialData}
        />
      )}
      {card.kind === 'actions' && <ActionsCard card={card} />}
    </CardErrorBoundary>
  );
}

function LiveElapsed({ since }: { since: number }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const sec = Math.floor((now - since) / 1000);
  return <span className="pp-tool-live">{sec >= 60 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${sec} 秒`}</span>;
}

function ArgsBlock({ args }: { args: Record<string, unknown> }): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const keys = Object.keys(args);
  if (!keys.length) return null;
  const pretty = JSON.stringify(args, null, 2);
  const line = pretty.replace(/\s+/g, ' ').trim();
  const preview = line.length > 72 ? `${line.slice(0, 72)}…` : line;
  return (
    <>
      <button type="button" className="pp-args-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="pp-args-label">参数</span>
        {!open && <span className="pp-args-preview">{preview}</span>}
        <Icon name="down" size={13} className={`pp-tool-chev${open ? ' is-open' : ''}`} />
      </button>
      {open && <pre className="pp-pre">{pretty.length > 6000 ? `${pretty.slice(0, 6000)}\n…` : pretty}</pre>}
    </>
  );
}

function OutputCopy({ text }: { text: string }): React.JSX.Element | null {
  const [copied, setCopied] = useState(false);
  if (!text.trim()) return null;
  return (
    <button
      type="button"
      className="pp-out-copy"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

export function MapCard({ card }: { card: ToolCardData; onAsk?: (text: string) => void }): React.JSX.Element {
  const markers = card.data.markers ?? [];
  const route = card.data.route;
  const m = markers[0];
  if (!m) return <div className="pp-mapcard pp-muted">没有可显示的位置</div>;

  const ask = (t: string): void => {
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: t }));
  };

  return (
    <div className="pp-mapcard">
      <div className="pp-mapcard-title">
        <Icon name="pin" size={14} />
        <span className="pp-grow">{card.title}</span>
        <span className="pp-muted pp-mono">
          {m.lat.toFixed(3)}, {m.lon.toFixed(3)}
        </span>
      </div>
      <InteractiveMapCanvas markers={markers} route={route} height={210} />
      {route?.summary && (
        <div className="pp-mapcard-route">
          <div className="pp-small"><strong>{route.summary}</strong></div>
          {route.steps && route.steps.length > 0 && (
            <div className="pp-muted pp-small">{route.steps.slice(0, 3).join(' · ')}</div>
          )}
        </div>
      )}
      <div className="pp-mapcard-btns">
        <button type="button" className="pp-map-btn" onClick={() => app.openPanelHub('map')}>
          地图面板
        </button>
        <button type="button" className="pp-map-btn" onClick={() => ask(`规划坐地铁/公交去${m.name}的路线`)}>
          地铁怎么去
        </button>
        <button type="button" className="pp-map-btn" onClick={() => ask(`${m.name}（${m.lat}, ${m.lon}）附近有什么地铁站和好吃的`)}>
          附近地铁
        </button>
        <a className="pp-map-btn" href={`geo:${m.lat},${m.lon}?q=${encodeURIComponent(m.name)}`} target="_blank" rel="noreferrer">
          地图 App
        </a>
      </div>
    </div>
  );
}

export const CAP_ICONS: Record<string, IconName> = {
  clipboard: 'clipboard',
  notify: 'bell',
  device: 'phone',
  location: 'pin',
  voice: 'volume',
  web: 'globe',
  time: 'clock',
  computer: 'cpu',
  html_preview: 'code',
  map: 'map',
  gallery: 'image',
  interactive: 'sliders',
  study: 'spark',
  phone_control: 'phone',
  browser: 'globe',
  vision: 'eye',
  temp_files: 'folder',
  media: 'image',
  pet: 'spark',
  chatroom: 'message',
  self_ops: 'sliders',
};

export function summaryOf(trace: ToolTrace, tool?: ToolDef): string {
  if (tool?.summary) {
    try {
      const s = tool.summary(trace.args);
      if (s) return s;
    } catch {
      /* ignore */
    }
  }
  const a = trace.args;
  const first = [a.title, a.prompt, a.cmd, a.path, a.url, a.text, a.query, a.panelId, a.ms].find((v) => typeof v === 'string' || typeof v === 'number');
  const s = String(first ?? '');
  return s.length > 90 ? `${s.slice(0, 90)}…` : s;
}

function statusText(t: ToolTrace): string {
  if (t.status === 'running') return '执行中';
  if (t.status === 'denied') return '已拒绝';
  if (t.status === 'error') return '出错';
  return t.durationMs !== undefined ? `${(t.durationMs / 1000).toFixed(1)} 秒` : '完成';
}

function DiffResultView({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <pre className="pp-pre pp-pre-result pp-diff-pre">
      {lines.map((line, idx) => {
        const cls =
          line.startsWith('+') && !line.startsWith('+++')
            ? 'pp-diff-add'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'pp-diff-del'
              : line.startsWith('@@')
                ? 'pp-diff-hunk'
                : '';
        return (
          <span key={idx} className={`pp-diff-line${cls ? ` ${cls}` : ''}`}>
            {line}
            {idx < lines.length - 1 ? '\n' : ''}
          </span>
        );
      })}
    </pre>
  );
}

function extractJobId(trace: ToolTrace): string | null {
  if (trace.name === 'computer_job' && typeof trace.args.jobId === 'string') return trace.args.jobId;
  if (trace.name === 'computer_exec' && trace.args.background === true && trace.result) {
    const m = /\b(job_[a-f0-9]+)\b/.exec(trace.result);
    return m ? m[1] : null;
  }
  return null;
}

export function ToolCard({ trace, tool, onAsk }: { trace: ToolTrace; tool?: ToolDef; onAsk?: (text: string) => void }) {
  const previewLimit = useStore(app.store, (s) => s.settings.ui.toolOutputPreviewChars);
  const [open, setOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [stoppingJob, setStoppingJob] = useState(false);
  useEffect(() => {
    setOpen(trace.status === 'running' && trace.name !== 'render_html' && trace.name !== 'interactive');
  }, [trace.status, trace.name]);

  const label = tool?.label ?? trace.name;
  const summary = summaryOf(trace, tool);
  const mono = trace.name.startsWith('computer_');
  const img = trace.image ? `data:${trace.image.mime};base64,${trace.image.data}` : null;
  const isDiffResult =
    trace.status === 'done' &&
    !!trace.result &&
    (trace.name === 'computer_edit' || (trace.name === 'computer_git' && trace.args.action === 'diff'));
  const editBadge =
    trace.name === 'computer_edit' && trace.result
      ? /\+(\d+)\s*\/\s*-(\d+)/.exec(trace.result)
      : null;
  const bgJobId = extractJobId(trace);
  const canStopJob = !!bgJobId && trace.result && !/已终止|\[done\]|\[failed\]|\[stopped\]/.test(trace.result);

  const streamingHtml =
    trace.name === 'render_html' && trace.status === 'running' && !trace.card && trace.argsText
      ? extractJsonStringField(trace.argsText, 'html')
      : '';
  const streamingTitle =
    trace.name === 'render_html' && trace.argsText ? extractJsonStringField(trace.argsText, 'title') || '交互预览' : '交互预览';

  return (
    <div className={`pp-tool pp-tool-${trace.status}`}>
      <button type="button" className="pp-tool-row" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="pp-tool-ic">
          <Icon name={CAP_ICONS[tool?.capability ?? ''] ?? 'spark'} size={16} />
        </span>
        <span className="pp-tool-main">
          <span className="pp-tool-label">
            {label}
            {editBadge && (
              <span className="pp-diff-badge">
                <span className="pp-diff-add-num">+{editBadge[1]}</span>
                <span className="pp-diff-del-num">-{editBadge[2]}</span>
              </span>
            )}
          </span>
          {summary && <span className={`pp-tool-summary${mono ? ' is-mono' : ''}`}>{summary}</span>}
        </span>
        <span className="pp-tool-status">
          {trace.status === 'running' ? (
            <>
              <Spinner size={13} />
              {trace.startedAt !== undefined && <LiveElapsed since={trace.startedAt} />}
            </>
          ) : (
            <>
              <Icon name={trace.status === 'done' ? 'check' : 'x'} size={14} />
              <span>{statusText(trace)}</span>
            </>
          )}
          <Icon name="down" size={14} className={`pp-tool-chev${open ? ' is-open' : ''}`} />
        </span>
      </button>

      {streamingHtml && <HtmlPreviewCard title={streamingTitle} html={streamingHtml} streaming />}
      {trace.card && <CardRenderer card={trace.card} onAsk={onAsk} />}

      {open && (
        <div className="pp-tool-detail">
          {img && (
            <button type="button" className="pp-tool-img-btn" onClick={() => setZoomed(true)} title="点击放大查看桌面截图">
              <img className="pp-tool-img" src={img} alt="工具返回的图片" />
            </button>
          )}
          <ArgsBlock args={trace.args} />
          {trace.result && (
            <>
              <div className="pp-detail-head">
                <span className="pp-args-label">输出</span>
                <div className="pp-detail-actions">
                  {canStopJob && bgJobId && (
                    <button
                      type="button"
                      className="pp-mini-btn"
                      disabled={stoppingJob}
                      onClick={() => {
                        setStoppingJob(true);
                        void app.stopComputerJob(bgJobId).finally(() => setStoppingJob(false));
                      }}
                    >
                      {stoppingJob ? '停止中…' : '停止任务'}
                    </button>
                  )}
                  <OutputCopy text={trace.result} />
                </div>
              </div>
              {isDiffResult ? (
                <DiffResultView
                  text={
                    trace.result.length > previewLimit
                      ? `${trace.result.slice(0, previewLimit)}\n…（共 ${trace.result.length} 字）`
                      : trace.result
                  }
                />
              ) : (
                <pre className="pp-pre pp-pre-result">
                  {trace.result.length > previewLimit ? `${trace.result.slice(0, previewLimit)}\n…（共 ${trace.result.length} 字）` : trace.result}
                </pre>
              )}
            </>
          )}
        </div>
      )}

      {zoomed && img && (
        <div className="pp-tool-lightbox" role="dialog" aria-label="图片放大预览" onClick={() => setZoomed(false)}>
          <img src={img} alt="放大预览" onClick={(e) => e.stopPropagation()} />
          <button type="button" className="pp-tool-lightbox-close" onClick={() => setZoomed(false)}>
            关闭
          </button>
        </div>
      )}
    </div>
  );
}
