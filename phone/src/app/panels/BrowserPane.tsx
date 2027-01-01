import { Suspense, lazy, useLayoutEffect, useRef, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { Icon, IconButton } from '../ui.tsx';

// P3：BrowserPanel 本体按需加载，工作区只常驻轻量外壳（地址栏 + 原生视口槽）
const LazyBrowserPanel = lazy(() => import('./BrowserPanel.tsx').then((m) => ({ default: m.BrowserPanel })));

/** Android 网页是主 WebView 的兄弟视图。相对主视图测量，由原生补齐系统栏偏移。 */
function NativeBrowserSlot({ active }: { active: boolean }): React.JSX.Element {
  const slot = useRef<HTMLDivElement>(null);
  const measure = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const el = slot.current;
    if (!el || !active) return;
    let last = '';
    const sync = (): void => {
      const r = el.getBoundingClientRect();
      const covered = document.querySelector('.pp-sheet-backdrop, .pp-drawer-backdrop, [aria-modal="true"]');
      const rect = !covered && !document.hidden && r.width > 0 && r.height > 0 ? {
        left: Math.max(0, r.left / innerWidth), top: Math.max(0, r.top / innerHeight),
        right: Math.min(1, r.right / innerWidth), bottom: Math.min(1, r.bottom / innerHeight),
      } : null;
      const key = JSON.stringify(rect);
      if (key === last) return;
      last = key;
      app.updateBrowserViewport(rect);
    };
    measure.current = sync;
    const resize = new ResizeObserver(sync);
    resize.observe(el);
    // 流式消息的文本变化无需测量整个工作区；只关心新打开或关闭的遮罩。
    const overlays = new MutationObserver((records) => {
      if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some((node) =>
        node instanceof Element && (node.matches('.pp-sheet-backdrop, .pp-drawer-backdrop, [aria-modal="true"]') || node.querySelector('[aria-modal="true"]')),
      ))) sync();
    });
    overlays.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', sync);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      resize.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', sync);
      document.removeEventListener('visibilitychange', sync);
      measure.current = () => {};
      app.updateBrowserViewport(null);
    };
  }, [active]);
  // 平移悬浮窗不会改变内容尺寸，需在定位提交后重测。
  useLayoutEffect(() => measure.current());
  return <div ref={slot} className="pp-browser-slot" data-testid="native-browser-slot" />;
}

/** 只挂网页内容，不再嵌套 fixed 悬浮窗。 */
export function BrowserPane({ active }: { active: boolean }): React.JSX.Element {
  const wb = useStore(app.store, (s) => s.webBrowser);
  const native = app.supports('browser.viewport');
  const url = wb.workspace && wb.visible ? wb.url : '';
  const [draft, setDraft] = useState<string | null>(null);
  const [home, setHome] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const address = draft ?? url;
  const fail = (e: unknown): void => setError(app.errorText(e));
  const navigate = (op: Parameters<typeof app.navigateWorkspaceBrowser>[0]): void => {
    setHome(false);
    setError('');
    if (!native) { setRevision((n) => n + 1); return; }
    void app.navigateWorkspaceBrowser(op).catch(fail);
  };
  const submit = (): void => {
    if (!address.trim()) return;
    setError('');
    setHome(false);
    if (address.trim() === url) navigate('reload');
    else void app.openBrowser({ url: address.trim(), workspace: true }).catch(fail);
    setDraft(null);
  };
  return (
    <div className="pp-browser-pane">
      <form className="pp-browser-nav" onSubmit={(e) => { e.preventDefault(); e.currentTarget.querySelector('input')?.blur(); submit(); }}>
        {url && native && <IconButton label="网页后退" onClick={() => navigate('back')}><Icon name="back" size={18} /></IconButton>}
        <input inputMode="url" autoComplete="off" spellCheck={false} aria-label="网址或 BV 号"
          data-testid="browser-url-input" placeholder="输入网址或 BV 号" value={address} onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => { setError(''); setDraft(e.target.value); }} onKeyDown={(e) => { if (e.key === 'Escape') setDraft(null); }} />
        {draft !== null || !url ? <IconButton label="打开网址" type="submit" disabled={!address.trim()}><Icon name="chevron" size={18} /></IconButton>
          : <IconButton label="刷新网页" onClick={() => navigate('reload')}><Icon name="refresh" size={16} /></IconButton>}
        {url && <IconButton label={home ? '返回网页' : '网址与历史'} aria-expanded={home} onClick={() => setHome(!home)}><Icon name={home ? 'x' : 'clock'} size={17} /></IconButton>}
      </form>
      {error && <div role="alert" className="pp-small pp-browser-error">{error}</div>}
      {(!url || home) && <div className="pp-browser-home">
        {url && native && <div className="pp-row pp-wrap-row">
          <button type="button" className="pp-mini-btn" onClick={() => navigate('forward')}>前进</button>
          <button type="button" className="pp-mini-btn" onClick={() => navigate('next')}>切换网页</button>
          <button type="button" className="pp-mini-btn" onClick={() => navigate('ua')}>切换手机 / 电脑版</button>
          <button type="button" className="pp-mini-btn" onClick={() => { setHome(false); void app.translateActiveBrowserPage().catch(fail); }}>翻译网页</button>
        </div>}
        <Suspense fallback={<div className="pp-muted pp-small" style={{ padding: 12 }}>正在加载浏览器…</div>}>
          <LazyBrowserPanel embedded onOpened={() => { setHome(false); setDraft(null); }} />
        </Suspense>
      </div>}
      {url && <div className="pp-browser-content" hidden={home}>
        {native ? <NativeBrowserSlot active={active && !home} /> : wb.kind === 'video' ? (
          <video key={revision} className="pp-webb-video" src={url} controls autoPlay playsInline />
        ) : (
          <iframe key={revision} className="pp-webb-iframe" src={wb.embedUrl || url} title={wb.title || '网页'}
            allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowFullScreen referrerPolicy="no-referrer" />
        )}
      </div>}
    </div>
  );
}
