/**
 * 统一沙箱交互应用容器（终态白屏彻底根治版）：
 * - 为什么之前「流式过程看得到，输出完与插件面板反而白屏」：
 *   1) Android 壳主页面 CSP 为 script-src 'self'，W3C 规范强制 blob:/srcdoc iframe 继承创建者 CSP，拦截所有内联脚本；
 *   2) React 18 StrictMode 下 useMemo 创建的 blobUrl 在首轮 cleanup 就被 revoke，二次挂载时 iframe 加载死链必白屏；
 *   3) 流式阶段走真实 HTTP 路径 /~preview/stream.html（自带独立 SANDBOX_CSP），因此过程能看到。
 * - 彻底根治：
 *   - 壳/开发桥/9827 预览环境：统一 POST /~preview/stage 写入注入好主题与 window.polaris SDK 的完整 HTML，
 *     拿到真实同源 URL `/~preview/doc/<id>`（带独立 SANDBOX_CSP，零继承、零 revoke、全放行内联 JS/CSS）；
 *   - 纯静态浏览器环境（无本地服务）：直接用 srcDoc 渲染，彻底告别 blobUrl 竞态！
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { buildSandboxedDocument } from '../core/htmltext.ts';
import { useIframeBridge, type SandboxRuntimeError } from './iframeBridge.ts';

export { buildSandboxedDocument };

export interface SandboxedAppFrameProps {
  title: string;
  html?: string;
  src?: string;
  pluginId?: string;
  appId?: string;
  panelId?: string;
  initialData?: unknown;
  height?: number | string;
  layoutMode?: 'fill' | 'auto';
  fullscreen?: boolean;
  minHeight?: number;
  maxHeight?: number;
  className?: string;
  onResize?: (h: number, auto?: boolean) => void;
  onClose?: () => void;
  onSetFullscreen?: (on: boolean) => void;
}

function resolveTheme(scheme: 'system' | 'light' | 'dark'): 'light' | 'dark' {
  if (scheme === 'dark') return 'dark';
  if (scheme === 'light') return 'light';
  return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
}

export function SandboxedAppFrame({
  title,
  html,
  src,
  pluginId,
  appId,
  panelId,
  initialData,
  height = 320,
  layoutMode,
  fullscreen = false,
  minHeight,
  maxHeight,
  className,
  onResize,
  onClose,
  onSetFullscreen,
}: SandboxedAppFrameProps): React.JSX.Element {
  const scheme = useStore(app.store, (s) => s.settings.appearance.scheme);
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  const pluginRev = useStore(app.store, (s) => (pluginId ? s.pluginRevisions[pluginId] ?? 0 : 0));
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialSchemeRef = useRef(scheme);
  const [loadedHtml, setLoadedHtml] = useState<string>(html ?? '');
  const [loadErr, setLoadErr] = useState<string>('');
  const [runtimeErr, setRuntimeErr] = useState<SandboxRuntimeError | null>(null);
  const [renderTarget, setRenderTarget] = useState<{ mode: 'url'; url: string } | { mode: 'srcDoc'; doc: string } | null>(null);

  const effectiveLayout: 'fill' | 'auto' = layoutMode ?? (height === '100%' || fullscreen ? 'fill' : 'auto');
  const isFill = effectiveLayout === 'fill' || height === '100%';

  const onRuntimeError = useCallback((err: SandboxRuntimeError) => {
    setRuntimeErr(err);
  }, []);

  const handleResize = useCallback(
    (h: number, auto?: boolean) => {
      if (isFill) return;
      const lo = minHeight ?? 120;
      const hi = maxHeight ?? 560;
      onResize?.(Math.max(lo, Math.min(hi, h)), auto);
    },
    [isFill, minHeight, maxHeight, onResize],
  );

  useIframeBridge(iframeRef, {
    pluginId: pluginId ?? appId,
    panelId: panelId || (pluginId ? `plugin:${pluginId}` : appId ? `app:${appId}` : undefined),
    title,
    initialData,
    layoutMode: effectiveLayout,
    fullscreen,
    onResize: handleResize,
    onClose,
    onSetFullscreen,
    onRuntimeError,
  });

  // 主题变化时热广播给已挂载沙箱，不重载 iframe、不丢插件运行状态
  useEffect(() => {
    initialSchemeRef.current = scheme;
    const theme = resolveTheme(scheme);
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: 'polaris:theme', theme }, '*');
    } catch {
      /* ignore */
    }
  }, [scheme]);

  // 1. 获取原始 HTML 源码（直接传入 / 同源 /~plugins/ 拉取 / 本地 IDB 兜底）；pluginRev 变化时自动热刷
  useEffect(() => {
    setRuntimeErr(null);
    if (html !== undefined && pluginRev === 0) {
      setLoadedHtml(html);
      setLoadErr('');
      return;
    }
    let alive = true;
    setLoadErr('');
    const load = async (): Promise<void> => {
      if (src && src.startsWith('/~plugins/')) {
        try {
          const bust = `${src}${src.includes('?') ? '&' : '?'}r=${pluginRev}`;
          const r = await fetch(bust, { cache: 'no-store' });
          if (r.ok) {
            const text = await r.text();
            if (alive) setLoadedHtml(text);
            return;
          }
        } catch {
          /* 回落 IDB */
        }
      }
      if (pluginId) {
        const files = await app.getPluginFiles(pluginId);
        const text = files['index.html'] ?? Object.values(files)[0];
        if (text && alive) {
          setLoadedHtml(text);
          return;
        }
      }
      if (html !== undefined && alive) {
        setLoadedHtml(html);
        return;
      }
      if (alive) setLoadErr('未能加载该插件页面资源');
    };
    void load();
    return () => {
      alive = false;
    };
  }, [html, src, pluginId, pluginRev]);

  // 2. 组装带主题与 window.polaris SDK 的最终文档，并优先通过 /~preview/stage 获取带独立 SANDBOX_CSP 的同源 URL
  useEffect(() => {
    if (!loadedHtml) {
      setRenderTarget(null);
      return;
    }
    let alive = true;
    const fullDoc = buildSandboxedDocument(loadedHtml, initialData, initialSchemeRef.current);

    if (bridgeKind === 'shell') {
      void fetch('/~preview/stage', {
        method: 'POST',
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
        body: fullDoc,
      })
        .then(async (r) => {
          if (!r.ok) throw new Error(`stage HTTP ${r.status}`);
          const j = (await r.json()) as { ok?: boolean; url?: string };
          if (alive && j?.ok && j.url) {
            setRenderTarget({ mode: 'url', url: j.url });
          } else if (alive) {
            setRenderTarget({ mode: 'srcDoc', doc: fullDoc });
          }
        })
        .catch(() => {
          if (alive) setRenderTarget({ mode: 'srcDoc', doc: fullDoc });
        });
    } else {
      setRenderTarget({ mode: 'srcDoc', doc: fullDoc });
    }

    return () => {
      alive = false;
    };
  }, [loadedHtml, initialData, bridgeKind]);

  const askAiFix = (): void => {
    if (!runtimeErr) return;
    const target = appId
      ? `应用「${title}」（appId: ${appId}）`
      : pluginId
        ? `插件「${title}」（pluginId: ${pluginId}）`
        : `交互页面「${title}」`;
    let snippet = '';
    if (runtimeErr.line > 0 && loadedHtml) {
      const lines = loadedHtml.split('\n');
      const start = Math.max(0, runtimeErr.line - 6);
      const end = Math.min(lines.length, runtimeErr.line + 5);
      snippet = `\n- 报错附近源码（供精准修改，可优先用 app_act plugin.edit_file）：\n\`\`\`html\n${lines
        .slice(start, end)
        .map((l, idx) => `${start + idx + 1}: ${l}`)
        .join('\n')
        .slice(0, 600)}\n\`\`\``;
    }
    const prompt = `刚才运行的${target}出现运行时错误：\n- 报错：${runtimeErr.message}${runtimeErr.line ? `（第 ${runtimeErr.line} 行）` : ''}${runtimeErr.stack ? `\n- 堆栈：${runtimeErr.stack.slice(0, 300)}` : ''}${snippet}\n请直接定位问题并修复更新（插件优先用 plugin.edit_file 局部修复，避免改丢已有功能）。`;
    app.closePanelHub();
    onClose?.();
    void app.send(prompt);
  };

  if (loadErr) return <div className="pp-note pp-note-error">{loadErr}</div>;
  if (!renderTarget) {
    return (
      <div
        className={`pp-sandbox-wrap pp-sandbox-loading${isFill ? ' is-fill' : ''}`}
        style={!isFill && typeof height === 'number' ? { height } : undefined}
      >
        <div className="pp-muted pp-dock-tip">正在加载交互视图…</div>
      </div>
    );
  }

  return (
    <div className={`pp-sandbox-wrap${isFill ? ' is-fill' : ''}`}>
      <iframe
        ref={iframeRef}
        className={className ?? 'pp-html-iframe'}
        title={title}
        src={renderTarget.mode === 'url' ? renderTarget.url : undefined}
        srcDoc={renderTarget.mode === 'srcDoc' ? renderTarget.doc : undefined}
        sandbox="allow-scripts allow-forms allow-pointer-lock"
        referrerPolicy="no-referrer"
        style={
          isFill
            ? { height: '100%', flex: '1 1 auto', minHeight: 0 }
            : { height, minHeight: 0 }
        }
      />
      {runtimeErr && (
        <div className="pp-sandbox-err" role="alert">
          <div className="pp-sandbox-err-msg">
            <strong>运行报错</strong>：{runtimeErr.message}
            {runtimeErr.line > 0 ? ` (L${runtimeErr.line})` : ''}
          </div>
          <div className="pp-row">
            <button type="button" className="pp-mini-btn" onClick={() => setRuntimeErr(null)}>
              忽略
            </button>
            <button type="button" className="pp-mini-btn on" onClick={askAiFix}>
              让 AI 自动修复
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
