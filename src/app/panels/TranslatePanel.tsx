/**
 * 多语翻译工作台面板（TranslatePanel）：支持大模型免 Key 直译与百度翻译切换、历史回看与一键复制。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { app } from '../controller.ts';
import {
  TRANSLATE_LANGS,
  TRANSLATE_NS,
  runTranslate,
  type BaiduTranslateConfig,
  type TranslateHistoryItem,
} from '../../core/translate.ts';
import { Button, Field } from '../ui.tsx';

export function TranslatePanel(): React.JSX.Element {
  const kv = useMemo(
    () => ({
      get: (k: string) => app.pluginKvGet(TRANSLATE_NS, k),
      set: (k: string, v: unknown) => app.pluginKvSet(TRANSLATE_NS, k, v),
      keys: () => app.pluginKvKeys(TRANSLATE_NS),
    }),
    [],
  );

  const [text, setText] = useState('');
  const [to, setTo] = useState('auto');
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<TranslateHistoryItem[]>([]);
  const [showCfg, setShowCfg] = useState(false);
  const [appId, setAppId] = useState('');
  const [secretKey, setSecretKey] = useState('');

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

  const doTranslate = async (): Promise<void> => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      const r = await runTranslate(
        {
          kv,
          relay: (req) => app.relay(req),
          aiComplete: async (prompt, system) => (await app.pluginAiComplete({ prompt, system, maxTokens: 1500 })).text,
        },
        { text, to },
      );
      setResult(r.dst);
      await reload();
    } catch (e) {
      app.toast(`翻译失败：${app.errorText(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const saveBaidu = async (): Promise<void> => {
    await kv.set('baiduConfig', { appId: appId.trim(), secretKey: secretKey.trim() });
    setShowCfg(false);
    app.toast('百度翻译配置已保存（留空则自动使用当前大模型翻译）', 'info');
  };

  return (
    <div className="pp-stack" data-testid="translate-panel">
      <div className="pp-row">
        <select className="pp-input pp-grow" value={to} onChange={(e) => setTo(e.target.value)} aria-label="目标语种">
          {TRANSLATE_LANGS.map((l) => (
            <option key={l.code} value={l.code}>{l.code === 'auto' ? '自动中英互译' : `译为 ${l.label}`}</option>
          ))}
        </select>
        <Button small variant="soft" onClick={() => setShowCfg((v) => !v)}>
          {showCfg ? '收起配置' : '百度Key'}
        </Button>
      </div>

      {showCfg && (
        <div className="pp-card pp-stack">
          <div className="pp-muted pp-small">选填百度翻译 AppID/密钥；未填时直接复用当前已配置的 AI 模型翻译。</div>
          <Field label="百度 AppID">
            <input className="pp-input pp-input-block" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="留空走大模型直译" />
          </Field>
          <Field label="百度密钥">
            <input className="pp-input pp-input-block" type="password" value={secretKey} onChange={(e) => setSecretKey(e.target.value)} placeholder="Secret Key" />
          </Field>
          <Button small variant="primary" onClick={() => void saveBaidu()}>保存</Button>
        </div>
      )}

      <textarea
        className="pp-input pp-input-block pp-area"
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="输入要翻译的文字…"
      />
      <div className="pp-row">
        <Button variant="primary" disabled={busy || !text.trim()} onClick={() => void doTranslate()}>
          {busy ? '翻译中…' : '立即翻译'}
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
            <div key={h.id} className="pp-card pp-stack">
              <div className="pp-small pp-muted">{h.src.slice(0, 80)}</div>
              <div className="pp-small">{h.dst.slice(0, 140)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
