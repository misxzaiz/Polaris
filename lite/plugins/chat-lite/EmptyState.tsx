/** 对话空态：编辑式欢迎页。建议池随机抽样，点击后仅填入输入框，由用户确认后发送。 */
import { useEffect, useState } from 'react';
import { requestCompose } from './index';
import { ArrowUpRightIcon, PolarisMark, RefreshIcon } from './icons';
import { CATEGORY_LABEL, sampleSuggestions, SUGGESTIONS, type CategoryId, type Suggestion } from './suggestions';
import { SRV } from './serverApi';

/** starter-suggestions 插件写入 kv 的池条目（只取渲染所需字段，其余忽略） */
interface PoolItem {
  label?: unknown;
  prompt?: unknown;
  category?: unknown;
  enabled?: unknown;
  source?: unknown;
}

/** 从 kv 池读取可展示建议；任何异常都回退 null（调用方用内置池兜底） */
async function loadPoolSuggestions(): Promise<{ items: Suggestion[]; builtinEnabled: boolean } | null> {
  try {
    const resp = await fetch(`${SRV.kv}/get?namespace=starter-suggestions&key=pool`, { credentials: 'include' });
    if (!resp.ok) return null;
    const j = (await resp.json()) as { value?: { items?: PoolItem[]; settings?: { builtinEnabled?: boolean } } | null };
    const items = j?.value?.items;
    if (!Array.isArray(items) || items.length === 0) return null;
    const builtinEnabled = j?.value?.settings?.builtinEnabled !== false;
    const out: Suggestion[] = [];
    for (const it of items) {
      if (it?.enabled === false) continue;
      // 池级开关：关闭「应用自带开场白」时过滤内置条目（AI/手动建议不受影响）
      if (!builtinEnabled && it?.source === 'builtin') continue;
      const label = typeof it.label === 'string' ? it.label : '';
      const prompt = typeof it.prompt === 'string' ? it.prompt : '';
      if (!label || !prompt) continue;
      const category = (CATEGORY_LABEL as Record<string, string>)[String(it.category)] ? (it.category as CategoryId) : 'explore';
      out.push({ label, prompt, category });
    }
    return out.length > 0 ? { items: out, builtinEnabled } : null;
  } catch {
    return null;
  }
}

/** no-session 偏「建立惊艳感」，no-message 偏「工作流」。 */
const PREFER: Record<'no-session' | 'no-message', CategoryId[]> = {
  'no-session': ['explore', 'tools', 'play'],
  'no-message': ['code', 'write', 'think'],
};

/** 首次登录快速模型配置协议模板（W1-L4：零写死厂商，按协议形态引导用户填入自有端点） */
const QUICK_PROTOCOLS = [
  { id: 'compat', label: '标准 Chat 协议', placeholderUrl: 'https://your-endpoint.example.com/v1', placeholderModel: '输入模型 ID', headers: {} as Record<string, string>, useApiKeyHeader: false },
  { id: 'messages', label: 'Messages 协议', placeholderUrl: 'https://your-endpoint.example.com/v1', placeholderModel: '输入模型 ID', headers: { 'anthropic-version': '2023-06-01' } as Record<string, string>, useApiKeyHeader: true },
];

interface ProviderListResp {
  ok?: boolean;
  configs?: Array<{ enabled?: boolean; hasKey?: boolean; baseURL?: string }>;
}

function QuickProviderCard({ onDone }: { onDone: () => void }) {
  const [protoId, setProtoId] = useState('compat');
  const [name, setName] = useState('');
  const [baseURL, setBaseURL] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const activeProto = QUICK_PROTOCOLS.find((x) => x.id === protoId) ?? QUICK_PROTOCOLS[0];

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = baseURL.trim();
    const key = apiKey.trim();
    const mid = model.trim();
    if (!url || !key || !mid) {
      setErr('请填写端点 URL、API Key 与模型 ID');
      return;
    }
    setSaving(true);
    setErr('');
    try {
      const id = `prov-${Date.now().toString(36)}`;
      const headers: Record<string, string> = { ...activeProto.headers };
      if (activeProto.useApiKeyHeader) headers['x-api-key'] = key;
      const resp = await fetch(`${SRV.providers}/save`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: {
            id,
            name: name.trim() || activeProto.label,
            baseURL: url,
            apiKey: key,
            headers,
            models: [{ id: mid }],
            activeModel: mid,
            enabled: true,
            isDefault: true,
          },
        }),
      });
      const j = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!resp.ok || j.ok === false) {
        setErr(j.error || `保存失败（HTTP ${resp.status}）`);
        return;
      }
      await fetch(`${SRV.providers}/set-default`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      }).catch(() => undefined);
      onDone();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : '网络请求失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="chat-onboard-card" onSubmit={(e) => void handleSave(e)} data-testid="quick-provider-setup">
      <div className="chat-onboard-head">
        <strong>30 秒配置你的第一个模型</strong>
        <span>密钥仅存于本机服务端，不暴露给浏览器</span>
      </div>
      <div className="chat-onboard-presets">
        {QUICK_PROTOCOLS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`chat-onboard-preset${protoId === p.id ? ' on' : ''}`}
            onClick={() => { setProtoId(p.id); setErr(''); }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="chat-onboard-fields">
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="配置名称（可选，如「主力模型」）" aria-label="配置名称" />
        <input type="url" value={baseURL} onChange={(e) => setBaseURL(e.target.value)} placeholder={`Base URL（如 ${activeProto.placeholderUrl}）`} aria-label="模型端点 URL" />
        <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="API Key" aria-label="API Key" autoComplete="off" />
        <input type="text" value={model} onChange={(e) => setModel(e.target.value)} placeholder={activeProto.placeholderModel} aria-label="默认模型 ID" />
      </div>
      {err && <div className="chat-onboard-err" role="alert">{err}</div>}
      <div className="chat-onboard-foot">
        <button type="submit" className="chat-onboard-submit" disabled={saving}>
          {saving ? '保存中…' : '保存并开始对话'}
        </button>
      </div>
    </form>
  );
}

export function EmptyState({ variant }: { variant: 'no-session' | 'no-message' }) {
  const first = variant === 'no-session';
  // 首帧直接用内置池同步抽样（无闪烁）；kv 池到达后替换为合并池
  const [pool, setPool] = useState<Suggestion[]>(SUGGESTIONS);
  const [needsProvider, setNeedsProvider] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch(`${SRV.providers}/list`, { credentials: 'include' })
      .then((r) => (r.ok ? (r.json() as Promise<ProviderListResp>) : null))
      .then((j) => {
        if (!alive || !j || !Array.isArray(j.configs)) return;
        const ready = j.configs.some((c) => c.enabled !== false && c.hasKey && Boolean(c.baseURL));
        setNeedsProvider(!ready);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    const refresh = () => {
      void loadPoolSuggestions().then((remote) => {
        if (alive && remote) setPool(remote.items);
      });
    };
    refresh();
    // 池子被 starter-suggestions 更新（AI 工具 / 定时任务 / 面板）后即时刷新，避免界面停留旧数据
    window.addEventListener('suggestions-changed', refresh);
    return () => {
      alive = false;
      window.removeEventListener('suggestions-changed', refresh);
    };
  }, []);

  const [items, setItems] = useState<Suggestion[]>([]);

  useEffect(() => {
    setItems(sampleSuggestions({ count: 4, prefer: PREFER[variant], source: pool }));
  }, [variant, pool]);

  const reshuffle = () => {
    setItems((prev) => sampleSuggestions({ count: 4, prefer: PREFER[variant], exclude: prev.map((s) => s.prompt), source: pool }));
  };

  return (
    <div className="chat-empty" data-testid={`chat-empty-${variant}`}>
      <div className="chat-empty-logo" aria-hidden="true"><PolarisMark size={38} /></div>
      <span className="chat-empty-eyebrow">Polaris · Private Intelligence</span>
      <h2>{first ? '思考，从此刻展开。' : '开启一段新的对话'}</h2>
      <p>{first ? '一个安静、专注的智能工作空间。' : '选择下面的起点，或直接输入你的想法。'}</p>
      {needsProvider && <QuickProviderCard onDone={() => setNeedsProvider(false)} />}
      <div className="chat-empty-chips">
        {items.map((s, index) => (
          <button key={s.prompt} className="chat-empty-chip" onClick={() => requestCompose(s.prompt)}>
            <span className="chat-empty-chip-index">{String(index + 1).padStart(2, '0')}</span>
            <span className="chat-empty-chip-copy">
              <span className="chat-empty-chip-category">
                <i className={`chat-empty-dot dot-${s.category}`} aria-hidden="true" />
                {CATEGORY_LABEL[s.category]}
              </span>
              <strong>{s.label}</strong>
            </span>
            <ArrowUpRightIcon />
          </button>
        ))}
      </div>
      <div className="chat-empty-foot">
        <button type="button" className="chat-empty-refresh" onClick={reshuffle}>
          <RefreshIcon />
          <span>换一批</span>
        </button>
        <span className="chat-empty-hint">
          {first ? '输入 / 唤起命令 · Alt+←/→ 切会话 · Ctrl+B 收放侧栏' : '也可以从左侧切回之前的会话 · Esc 中断生成'}
        </span>
      </div>
    </div>
  );
}
