/**
 * 多语翻译工作台面板（TranslatePanel）：
 * - 默认目标语言、引擎、专用快模型、整页模式与划词浮标开关持久化至 settings.translate；
 * - 支持「文本翻译」与「网页整页双语/替换翻译」（含原生轻浏览器一键译页 + 任意 URL 双语阅读）；
 * - 兼容 panelProps 传入 { text } 或 { url, autoRun, to }。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { getProviderModels, type TranslateEngineMode, type TranslatePageMode } from '../../core/settings.ts';
import {
  TRANSLATE_LANGS,
  TRANSLATE_NS,
  langLabelOf,
  type BaiduTranslateConfig,
  type BatchTranslateResult,
  type TranslateHistoryItem,
} from '../../core/translate.ts';
import { Button, Field, Icon, Toggle } from '../ui.tsx';

export function TranslatePanel({ initialData }: { initialData?: Record<string, unknown> } = {}): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const trCfg = settings.translate;
  const webBrowser = useStore(app.store, (s) => s.webBrowser);
  const panelProps = useStore(app.store, (s) => s.panelProps);
  const effectiveProps = initialData ?? panelProps;

  const kv = useMemo(
    () => ({
      get: (k: string) => app.pluginKvGet(TRANSLATE_NS, k),
      set: (k: string, v: unknown) => app.pluginKvSet(TRANSLATE_NS, k, v),
      keys: () => app.pluginKvKeys(TRANSLATE_NS),
    }),
    [],
  );

  const [subTab, setSubTab] = useState<'text' | 'page'>('text');
  const [text, setText] = useState('');
  const [to, setTo] = useState(trCfg.defaultTarget || 'auto');
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<TranslateHistoryItem[]>([]);

  const [pageUrl, setPageUrl] = useState(() => webBrowser.url || '');
  const [pageBusy, setPageBusy] = useState(false);
  const [pageProgress, setPageProgress] = useState('');
  const [pageDoc, setPageDoc] = useState<{
    title: string;
    url: string;
    to: string;
    items: BatchTranslateResult[];
  } | null>(null);
  const [showPrefs, setShowPrefs] = useState(false);
  const [appId, setAppId] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const autoRunHandled = useRef('');

  const patchTr = (patch: Partial<typeof trCfg>): void => {
    app.updateSettings({ translate: { ...trCfg, ...patch } });
  };

  useEffect(() => {
    setTo(trCfg.defaultTarget || 'auto');
  }, [trCfg.defaultTarget]);

  const reload = useCallback(async () => {
    const [h, cfg] = await Promise.all([kv.get('history'), kv.get('baiduConfig')]);
    setHistory(Array.isArray(h) ? (h as TranslateHistoryItem[]) : []);
    const c = cfg as Partial<BaiduTranslateConfig> | undefined;
    setAppId(c?.appId ?? '');
    setSecretKey(c?.secretKey ?? '');
  }, [kv]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const runPageUrlTranslate = useCallback(
    async (targetUrl: string, overrideTo?: string): Promise<void> => {
      const clean = targetUrl.trim();
      if (!clean) return;
      setPageBusy(true);
      setPageProgress('正在抓取网页正文…');
      setPageDoc(null);
      try {
        const res = await app.translateUrlPage(clean, {
          to: overrideTo ?? to,
          onProgress: (done, total, items) => {
            setPageProgress(`正在翻译 ${done} / ${total} 段…`);
            setPageDoc({ title: clean, url: clean, to: overrideTo ?? to, items });
          },
        });
        setPageDoc({ title: res.title, url: res.url, to: res.to, items: res.items });
        setPageProgress('');
      } catch (e) {
        setPageProgress('');
        app.toast(`网页翻译失败：${app.errorText(e)}`, 'error');
      } finally {
        setPageBusy(false);
      }
    },
    [to],
  );

  // 接收外部直达参数（对话内嵌卡片 initialData、浮卡「打开面板」或网页版「译页」）
  useEffect(() => {
    if (!effectiveProps) return;
    if (typeof effectiveProps.text === 'string' && effectiveProps.text.trim()) {
      setSubTab('text');
      setText(effectiveProps.text.trim());
    }
    if (typeof effectiveProps.url === 'string' && effectiveProps.url.trim()) {
      const u = effectiveProps.url.trim();
      setSubTab('page');
      setPageUrl(u);
      const overrideTo = typeof effectiveProps.to === 'string' && effectiveProps.to ? effectiveProps.to : undefined;
      if (overrideTo) setTo(overrideTo);
      const key = `${u}|${overrideTo ?? ''}`;
      // 历史消息卡片带 autoRunAt 时仅对 60 秒内新生成的卡片自动发请求，回看历史时只预填 URL 避免重复扣费
      const autoRunAt = typeof effectiveProps.autoRunAt === 'number' ? effectiveProps.autoRunAt : null;
      const freshAutoRun = autoRunAt === null || Date.now() - autoRunAt < 60_000;
      if (effectiveProps.autoRun && freshAutoRun && autoRunHandled.current !== key) {
        autoRunHandled.current = key;
        void runPageUrlTranslate(u, overrideTo);
      }
    }
  }, [effectiveProps, runPageUrlTranslate]);

  const doTranslate = async (): Promise<void> => {
    const clean = text.trim();
    if (!clean || busy) return;
    if (/^https?:\/\/\S+$/i.test(clean)) {
      setSubTab('page');
      setPageUrl(clean);
      void runPageUrlTranslate(clean);
      return;
    }
    setBusy(true);
    try {
      const r = await app.translateText(clean, { to });
      setResult(r.dst);
      await reload();
    } catch (e) {
      app.toast(`翻译失败：${app.errorText(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const translateNativeBrowserNow = async (): Promise<void> => {
    setPageBusy(true);
    try {
      const n = await app.translateActiveBrowserPage({ to, mode: trCfg.pageMode });
      app.toast(n > 0 ? `已译轻浏览器 ${n} 个段落` : '当前网页没有需要翻译的新段落', 'info');
      if (n > 0) app.closePanelHub();
    } catch (e) {
      app.toast(app.errorText(e), 'error');
    } finally {
      setPageBusy(false);
    }
  };

  const saveBaidu = async (): Promise<void> => {
    await kv.set('baiduConfig', { appId: appId.trim(), secretKey: secretKey.trim() });
    app.toast('百度翻译配置已保存（留空则走大模型直译）', 'info');
  };

  const enabledProviders = settings.providers.filter((p) => p.enabled !== false && !!p.baseUrl.trim());
  const nativeBrowserTranslate = app.supports('browser.translate');
  const isUrlInput = /^https?:\/\/\S+$/i.test(text.trim());

  return (
    <div className="pp-stack" data-testid="translate-panel">
      {/* 顶部模式切换 + 默认语言 + 偏好开关 */}
      <div className="pp-row">
        <div className="pp-seg pp-grow">
          <button type="button" className={subTab === 'text' ? 'is-on' : ''} onClick={() => setSubTab('text')}>
            文本翻译
          </button>
          <button type="button" className={subTab === 'page' ? 'is-on' : ''} onClick={() => setSubTab('page')}>
            网页翻译
          </button>
        </div>
        <Button small variant={showPrefs ? 'primary' : 'soft'} data-testid="translate-prefs-toggle" onClick={() => setShowPrefs((v) => !v)}>
          {showPrefs ? '收起偏好' : '偏好'}
        </Button>
      </div>

      {/* 快捷目标语选择（同步设为默认目标语） */}
      <div className="pp-row">
        <select
          className="pp-input pp-input-block pp-grow"
          value={to}
          data-testid="translate-default-lang"
          onChange={(e) => {
            const v = e.target.value;
            setTo(v);
            patchTr({ defaultTarget: v });
          }}
          aria-label="默认目标语种"
        >
          {TRANSLATE_LANGS.map((l) => (
            <option key={l.code} value={l.code}>
              {l.code === 'auto' ? '默认：自动中英互译' : `默认译为：${l.label}`}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`pp-mini-btn${trCfg.pageMode === 'bilingual' ? ' on' : ''}`}
          title="切换整页翻译展示方式"
          onClick={() => patchTr({ pageMode: trCfg.pageMode === 'bilingual' ? 'replace' : 'bilingual' })}
        >
          {trCfg.pageMode === 'bilingual' ? '双语' : '仅译文'}
        </button>
      </div>

      {/* 折叠偏好设置卡 */}
      {showPrefs && (
        <div className="pp-card pp-stack" data-testid="translate-prefs-box">
          <div className="pp-row">
            <div className="pp-card-title pp-grow">翻译偏好与引擎</div>
            <button type="button" className="pp-mini-btn" onClick={() => app.openSettings('services')}>
              全部密钥
            </button>
          </div>

          <Field label="翻译引擎">
            <div className="pp-seg">
              {([
                ['auto', '自动'],
                ['llm', '大模型'],
                ['baidu', '百度 API'],
              ] as Array<[TranslateEngineMode, string]>).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={trCfg.engine === id ? 'is-on' : ''}
                  onClick={() => patchTr({ engine: id })}
                >
                  {label}
                </button>
              ))}
            </div>
          </Field>

          <Field label="整页翻译展示模式">
            <div className="pp-seg">
              {([
                ['bilingual', '双语对照'],
                ['replace', '替换为译文'],
              ] as Array<[TranslatePageMode, string]>).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={trCfg.pageMode === id ? 'is-on' : ''}
                  onClick={() => patchTr({ pageMode: id })}
                >
                  {label}
                </button>
              ))}
            </div>
          </Field>

          <Field label="专用翻译快模型（可选，留空跟随对话模型）">
            <select
              className="pp-input pp-input-block"
              value={trCfg.providerId && trCfg.modelId ? `${trCfg.providerId}::${trCfg.modelId}` : ''}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return patchTr({ providerId: '', modelId: '' });
                const [providerId, modelId] = v.split('::');
                patchTr({ providerId, modelId });
              }}
            >
              <option value="">跟随当前对话模型</option>
              {enabledProviders.flatMap((p) =>
                getProviderModels(p)
                  .filter((m) => m.kind !== 'image')
                  .map((m) => (
                    <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                      {p.name || p.id} / {m.label || m.id}
                    </option>
                  )),
              )}
            </select>
          </Field>

          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-small"><strong>应用内划词浮标</strong></div>
              <div className="pp-muted pp-small">选中对话或面板文字时自动浮出「译」胶囊</div>
            </div>
            <Toggle label="划词翻译浮标" on={trCfg.selectionPopup} onChange={(v) => patchTr({ selectionPopup: v })} />
          </div>

          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-small"><strong>跳过代码块</strong></div>
              <div className="pp-muted pp-small">划词与网页整页翻译默认不翻译代码内容</div>
            </div>
            <Toggle label="跳过代码块" on={trCfg.skipCode} onChange={(v) => patchTr({ skipCode: v })} />
          </div>

          <div className="pp-grid2">
            <Field label="百度 AppID">
              <input className="pp-input pp-input-block" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="留空走大模型" />
            </Field>
            <Field label="百度密钥">
              <input className="pp-input pp-input-block" type="password" value={secretKey} onChange={(e) => setSecretKey(e.target.value)} placeholder="Secret Key" />
            </Field>
          </div>
          <div>
            <Button small variant="soft" onClick={() => void saveBaidu()}>保存百度配置</Button>
          </div>
        </div>
      )}

      {/* 子页 1：文本翻译 */}
      {subTab === 'text' && (
        <div className="pp-stack">
          <textarea
            className="pp-input pp-input-block pp-area"
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="输入要翻译的文字，或直接粘贴网页链接…"
          />
          <div className="pp-row pp-wrap-row">
            <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void doTranslate()}>
              {busy ? '翻译中…' : isUrlInput ? '整页翻译该网址' : '立即翻译'}
            </Button>
            {result && (
              <Button
                variant="soft"
                onClick={() => {
                  void navigator.clipboard?.writeText(result);
                  app.toast('译文已复制', 'info');
                }}
              >
                复制译文
              </Button>
            )}
            {result && (
              <Button
                variant="soft"
                onClick={() => void app.speak(result).catch((e) => app.toast(app.errorText(e), 'error'))}
              >
                <Icon name="volume" size={15} /> 朗读
              </Button>
            )}
          </div>

          {result && (
            <div className="pp-card" style={{ whiteSpace: 'pre-wrap' }}>
              {result}
            </div>
          )}

          {history.length > 0 && (
            <div className="pp-stack">
              <div className="pp-card-title">最近翻译（{history.length}）</div>
              {history.slice(0, 15).map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className="pp-card pp-stack pp-tr-hist-item"
                  onClick={() => {
                    setText(h.src);
                    setResult(h.dst);
                  }}
                >
                  <div className="pp-small pp-muted">
                    [{h.engine === 'baidu' ? '百度' : '大模型'} → {langLabelOf(h.to)}] {h.src.slice(0, 80)}
                  </div>
                  <div className="pp-small">{h.dst.slice(0, 140)}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 子页 2：网页整页翻译 */}
      {subTab === 'page' && (
        <div className="pp-stack" data-testid="translate-page-tab">
          {nativeBrowserTranslate && (
            <div className="pp-card pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">轻浏览器原地译页</div>
                <div className="pp-muted pp-small">
                  {webBrowser.visible && webBrowser.url
                    ? `当前打开：${webBrowser.title || webBrowser.url}`
                    : '在轻浏览器看外文网页时，点顶栏「译」可直接双语/替换整页'}
                </div>
              </div>
              <Button small variant="primary" disabled={pageBusy || !webBrowser.visible} onClick={() => void translateNativeBrowserNow()}>
                译当前页
              </Button>
            </div>
          )}

          <div className="pp-card pp-stack">
            <div className="pp-card-title">网址双语对照阅读</div>
            <div className="pp-row">
              <input
                className="pp-input pp-input-block pp-grow"
                value={pageUrl}
                onChange={(e) => setPageUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && pageUrl.trim()) void runPageUrlTranslate(pageUrl);
                }}
                placeholder="输入任意 https:// 网页地址…"
                data-testid="translate-page-url-input"
              />
              <Button small variant="primary" disabled={pageBusy || !pageUrl.trim()} onClick={() => void runPageUrlTranslate(pageUrl)}>
                {pageBusy ? '翻译中…' : '译页'}
              </Button>
            </div>
            {pageProgress && <div className="pp-muted pp-small">{pageProgress}</div>}
          </div>

          {pageDoc && (
            <div className="pp-stack" data-testid="translate-page-result">
              <div className="pp-row">
                <div className="pp-card-title pp-grow pp-ellipsis">{pageDoc.title}</div>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    const md = pageDoc.items
                      .map((it) => (trCfg.pageMode === 'bilingual' && !it.skipped ? `${it.src}\n${it.dst}` : it.dst))
                      .join('\n\n');
                    void navigator.clipboard?.writeText(md);
                    app.toast('整页译文已复制', 'info');
                  }}
                >
                  复制全文
                </button>
              </div>
              {pageDoc.items.map((it) => (
                <div key={it.id} className="pp-card pp-tr-bi-block">
                  {trCfg.pageMode === 'bilingual' && !it.skipped && (
                    <div className="pp-tr-bi-src">{it.src}</div>
                  )}
                  <div className="pp-tr-bi-dst">{it.dst}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
