/**
 * 云同步设置面板（panel 槽）。纯 HTTP 消费者：同源 /api/cloud-sync/*，cookie 认证。
 *
 * 面板结构（自上而下）：
 *   连接状态卡（未连接 / 已连接未登录 / 已登录） → 连接设置（连接码或 地址+Key） → 登录/登出
 *   → 同步哪些数据（记忆 / 供应商及是否含 Key / 其他命名空间） → 立即同步 / 测试连接 / 上次结果
 *   → 高级（本机连接码、初始化云表）
 * 文案直白中文；令牌永不回到浏览器，面板只看得到邮箱与脱敏后的 publishable key。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getHostApi } from './host';
import './panel.css';

/* ---------------- 类型（与 server.mjs 的 status 返回对齐） ---------------- */

export interface SyncConfig {
  memory: { enabled: boolean };
  themes: { enabled: boolean };
  providers: { enabled: boolean; includeKeys: boolean };
  kvPrefixes: string[];
}

interface ScopeInfo {
  state: string;
  count?: number;
  secrets?: number;
  includeKeys?: boolean;
}

interface SyncResult {
  ok: boolean;
  error?: string;
  pulled?: number;
  pushed?: number;
  applied?: number;
  deleted?: number;
}

export interface CloudSyncStatus {
  state: 'unconfigured' | 'configured' | 'signed-in';
  configured: boolean;
  url: string;
  userEmail: string;
  deviceName: string;
  hasPublishableKey: boolean;
  publishableKeyMasked: string;
  loggedIn: boolean;
  sessionExpiresAt: number;
  connectionCode: string;
  sync: SyncConfig;
  lastSyncAt: number;
  lastError: string;
  lastResult: SyncResult | null;
  running: boolean;
  scopes: { memory: ScopeInfo; themes: ScopeInfo; providers: ScopeInfo };
  namespaces: string[];
}

/** /config 的 patch 入参：嵌套对象里的字段也只带改动的那一个（服务端逐字段合并） */
interface SyncPatch {
  memory?: { enabled?: boolean };
  themes?: { enabled?: boolean };
  providers?: { enabled?: boolean; includeKeys?: boolean };
  kvPrefixes?: string[];
}

interface Note {
  kind: 'ok' | 'err' | 'info';
  text: string;
}

/* ---------------- HTTP 薄封装 ---------------- */

const SRV = '/api/cloud-sync';

async function api<T>(path: string, body?: unknown): Promise<T> {
  const hasBody = body !== undefined;
  const r = await fetch(`${SRV}${path}`, {
    method: hasBody ? 'POST' : 'GET',
    credentials: 'include',
    headers: hasBody ? { 'Content-Type': 'application/json' } : undefined,
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  let json: unknown = null;
  try { json = await r.json(); } catch { /* 非 JSON（网关错误页等） */ }
  const detail = (json as { error?: string } | null)?.error;
  if (!r.ok) throw new Error(detail || `请求失败（HTTP ${r.status}）`);
  return json as T;
}

/* ---------------- 小工具 ---------------- */

function fmtTime(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** 服务端硬性不漫游的两类：cloud-sync（含登录令牌）、long-memory（走「长期记忆」并过滤凭据） */
const PREFIX_DENIED = ['cloud-sync', 'long-memory', 'memory', 'polaris'];

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 细线图标（内联 SVG，对齐 lucide 语义；不用 emoji / 符号字符） */
function Icon({ name, size = 14 }: { name: 'cloud' | 'cloudOff' | 'refresh' | 'check' | 'copy'; size?: number }) {
  const paths: Record<string, JSX.Element> = {
    cloud: <path d="M17.5 19a4.5 4.5 0 0 0 .42-8.98 7 7 0 0 0-13.36-1.9A4.5 4.5 0 0 0 5.5 19h12z" />,
    cloudOff: (
      <>
        <path d="M17.5 19H9a7 7 0 0 1-4.2-12.6" />
        <path d="M7.3 5.3A7 7 0 0 1 19 10.1a4.5 4.5 0 0 1 2.2 7.7" />
        <path d="m2 2 20 20" />
      </>
    ),
    refresh: (
      <>
        <path d="M3 12a9 9 0 0 1 15.6-6.2L21 8" />
        <path d="M21 3v5h-5" />
        <path d="M21 12a9 9 0 0 1-15.6 6.2L3 16" />
        <path d="M3 21v-5h5" />
      </>
    ),
    check: <path d="M20 6 9 17l-5-5" />,
    copy: (
      <>
        <rect x="9" y="9" width="13" height="13" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </>
    ),
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

/* ---------------- 面板 ---------------- */

export function CloudSyncPanel() {
  const [status, setStatus] = useState<CloudSyncStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<Note | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // 连接设置
  const [connectionCode, setConnectionCode] = useState('');
  const [showManual, setShowManual] = useState(false);
  const [editingConnection, setEditingConnection] = useState(false);
  const [url, setUrl] = useState('');
  const [publishableKey, setPublishableKey] = useState('');
  const [prefilled, setPrefilled] = useState(false);
  const urlTouched = useRef(false);

  // 登录
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  // 数据清单 / 高级
  const [newPrefix, setNewPrefix] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pat, setPat] = useState('');
  const [projectRef, setProjectRef] = useState('');

  const noteTimer = useRef<number | undefined>(undefined);
  const flash = useCallback((next: Note) => {
    setNote(next);
    window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(null), next.kind === 'err' ? 8000 : 4000);
  }, []);
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);

  const reload = useCallback(async (): Promise<CloudSyncStatus | null> => {
    try {
      const s = await api<CloudSyncStatus>('/status');
      setStatus(s);
      setLoadError('');
      return s;
    } catch (e) {
      setLoadError(errText(e));
      return null;
    }
  }, []);

  // 首次装配：读状态；未连接时带入个人空间（personal-hub）已填的连接参数（规格 §8 迁移读取，只读不回写）
  useEffect(() => {
    let alive = true;
    (async () => {
      const s = await reload();
      if (!alive || !s || s.configured) return;
      const host = getHostApi();
      if (!host) return;
      try {
        const res = await host.dispatch<{ value?: { supabaseUrl?: string; supabaseAnonKey?: string } | null }>({
          target: 'cap.config',
          action: 'get',
          payload: { namespace: 'personal-hub', key: 'config' },
        });
        const v = res.ok ? res.data?.value : null;
        if (alive && v?.supabaseUrl && v?.supabaseAnonKey) {
          setUrl(v.supabaseUrl);
          setPublishableKey(v.supabaseAnonKey);
          setPrefilled(true);
          urlTouched.current = true;
        }
      } catch { /* 读不到就手填 */ }
    })();
    return () => { alive = false; };
  }, [reload]);

  // 已保存的地址回填到表单（用户没改过才回填）
  useEffect(() => {
    if (status?.url && !urlTouched.current && !prefilled) setUrl(status.url);
  }, [status, prefilled]);

  const run = useCallback(async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (busy) return undefined;
    setBusy(label);
    try {
      return await fn();
    } catch (e) {
      flash({ kind: 'err', text: errText(e) });
      return undefined;
    } finally {
      setBusy('');
    }
  }, [busy, flash]);

  const saveConnectionCode = () => void run('save-code', async () => {
    await api('/account', { connectionCode });
    setConnectionCode('');
    setEditingConnection(false);
    flash({ kind: 'ok', text: '连接已保存。接下来登录账号。' });
    await reload();
  });

  const saveManual = () => void run('save-manual', async () => {
    await api('/account', { url: url.trim(), publishableKey: publishableKey.trim() });
    setEditingConnection(false);
    flash({ kind: 'ok', text: '连接已保存。接下来登录账号。' });
    await reload();
  });

  const disconnect = () => void run('disconnect', async () => {
    if (!window.confirm('断开连接会清掉这台设备上的云端地址与登录，本地数据不受影响。确定吗？')) return;
    await api('/account', { backend: 'none' });
    setPassword('');
    flash({ kind: 'info', text: '已断开连接。' });
    await reload();
  });

  const signIn = (e: React.FormEvent) => {
    e.preventDefault();
    void run('sign-in', async () => {
      await api('/sign-in', { email: email.trim(), password });
      setPassword('');
      flash({ kind: 'ok', text: `已登录：${email.trim()}。正在后台同步。` });
      await reload();
    });
  };

  const signOut = () => void run('sign-out', async () => {
    await api('/sign-out', {});
    flash({ kind: 'info', text: '已登出。' });
    await reload();
  });

  const patchConfig = (patch: SyncPatch) => void run('config', async () => {
    const r = await api<{ sync: SyncConfig }>('/config', patch);
    setStatus((prev) => (prev ? { ...prev, sync: r.sync } : prev));
  });

  const togglePrefix = (prefix: string, on: boolean) => {
    const cur = status?.sync.kvPrefixes ?? [];
    patchConfig({ kvPrefixes: on ? [...cur, prefix] : cur.filter((p) => p !== prefix) });
  };

  const addPrefix = () => {
    const p = newPrefix.trim();
    if (!PREFIX_RE.test(p)) { flash({ kind: 'err', text: '命名空间只能用字母、数字、点、下划线和连字符。' }); return; }
    if (PREFIX_DENIED.includes(p)) { flash({ kind: 'err', text: `「${p}」不允许同步：里面放着登录令牌或凭据。` }); return; }
    if (status?.sync.kvPrefixes.includes(p)) { setNewPrefix(''); return; }
    setNewPrefix('');
    togglePrefix(p, true);
  };

  const syncNow = () => void run('sync', async () => {
    const r = await api<SyncResult & { status: CloudSyncStatus }>('/sync-now', {});
    if (r.ok) {
      flash({ kind: 'ok', text: `同步完成：拉取 ${r.pulled ?? 0} 条，推送 ${r.pushed ?? 0} 条。` });
      setStatus(r.status);
    } else {
      flash({ kind: 'err', text: `同步出错：${r.error ?? '未知错误'}` });
      await reload();
    }
  });

  const testConnection = () => void run('test', async () => {
    const r = await api<{ ok: boolean; message: string }>('/test', {});
    setTestResult(r);
  });

  const initSchema = () => void run('init-schema', async () => {
    const r = await api<{ message: string }>('/init-schema', { pat: pat.trim(), projectRef: projectRef.trim() });
    setPat('');
    flash({ kind: 'ok', text: r.message });
  });

  const copyConnectionCode = () => void run('copy', async () => {
    const code = status?.connectionCode ?? '';
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      flash({ kind: 'ok', text: '连接码已复制。只含公开信息，可以发给自己的其他设备。' });
    } catch {
      flash({ kind: 'err', text: '复制失败：请手动选中下方连接码复制。' });
    }
  });

  const sync = status?.sync;
  const state = status?.state ?? 'unconfigured';
  const prefixOptions = Array.from(new Set([...(status?.namespaces ?? []), ...(sync?.kvPrefixes ?? [])]))
    .filter((p) => !PREFIX_DENIED.includes(p))
    .sort();

  /* ---------------- 渲染 ---------------- */

  const sectionTitle = (text: string) => <div className="cs-sec-title">{text}</div>;

  return (
    <div className="cs-root">
      <div className="cs-topbar">
        <span className="cs-title">云同步</span>
        <button type="button" className="cs-btn-ghost" title="刷新状态" aria-label="刷新状态" onClick={() => void reload()}>
          <Icon name="refresh" size={14} />
        </button>
      </div>

      <div className="cs-body">
        {loadError && <div className="cs-alert cs-alert-err">读取状态失败：{loadError}</div>}

        {/* ---- 连接状态卡 ---- */}
        <div className={`cs-card cs-card-${state}`}>
          <span className="cs-card-icon"><Icon name={state === 'unconfigured' ? 'cloudOff' : 'cloud'} size={22} /></span>
          <div className="cs-card-main">
            {state === 'unconfigured' && (
              <>
                <div className="cs-card-title">还没连接云端</div>
                <div className="cs-card-desc">粘贴桌面端生成的连接码，或自己填 Supabase 地址和 publishable key。</div>
              </>
            )}
            {state === 'configured' && (
              <>
                <div className="cs-card-title">已连接云端，还没登录</div>
                <div className="cs-card-desc cs-mono">{status?.url}</div>
                <div className="cs-card-desc">登录后才会开始同步。</div>
              </>
            )}
            {state === 'signed-in' && (
              <>
                <div className="cs-card-title">已登录</div>
                <div className="cs-card-desc">{status?.userEmail}</div>
                <div className="cs-card-desc">这台设备：{status?.deviceName} · 登录态有效至 {fmtTime(status?.sessionExpiresAt)}</div>
              </>
            )}
          </div>
        </div>

        {/* ---- 连接设置 ---- */}
        {(state === 'unconfigured' || editingConnection) && (
          <section className="cs-section">
            {sectionTitle('连接云端')}
            <label className="cs-label" htmlFor="cs-connection-code">连接码（推荐）</label>
            <textarea
              id="cs-connection-code"
              className="cs-input cs-textarea"
              value={connectionCode}
              onChange={(e) => setConnectionCode(e.target.value)}
              placeholder="polaris-sync://v1?u=...&k=..."
              autoComplete="off"
              spellCheck={false}
            />
            <button type="button" className="cs-btn-primary" disabled={!!busy || !connectionCode.trim()} onClick={saveConnectionCode}>
              保存连接码
            </button>

            <button type="button" className="cs-link" onClick={() => setShowManual((v) => !v)}>
              {showManual ? '收起手动填写' : '没有连接码？手动填写'}
            </button>
            {showManual && (
              <div className="cs-form">
                {prefilled && <div className="cs-hint">已带入「个人空间」里填的连接参数，可以改。</div>}
                <div>
                  <label className="cs-label" htmlFor="cs-url">Supabase 地址</label>
                  <input id="cs-url" className="cs-input" value={url} autoComplete="off" spellCheck={false}
                    placeholder="https://xxxx.supabase.co"
                    onChange={(e) => { urlTouched.current = true; setUrl(e.target.value); }} />
                </div>
                <div>
                  <label className="cs-label" htmlFor="cs-key">publishable key（公开 key）</label>
                  <input id="cs-key" className="cs-input" value={publishableKey} autoComplete="off" spellCheck={false}
                    placeholder="sb_publishable_..."
                    onChange={(e) => { urlTouched.current = true; setPublishableKey(e.target.value); }} />
                </div>
                <button type="button" className="cs-btn-outline" disabled={!!busy || !url.trim() || !publishableKey.trim()} onClick={saveManual}>
                  保存地址和 key
                </button>
              </div>
            )}
            {editingConnection && (
              <button type="button" className="cs-link" onClick={() => setEditingConnection(false)}>取消修改</button>
            )}
          </section>
        )}

        {/* ---- 登录 / 登出 ---- */}
        {state === 'configured' && (
          <section className="cs-section">
            {sectionTitle('登录账号')}
            <form className="cs-form" onSubmit={signIn}>
              <div>
                <label className="cs-label" htmlFor="cs-email">邮箱</label>
                <input id="cs-email" className="cs-input" type="email" value={email} autoComplete="email"
                  placeholder="you@example.com" onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div>
                <label className="cs-label" htmlFor="cs-password">密码</label>
                <input id="cs-password" className="cs-input" type="password" value={password} autoComplete="current-password"
                  placeholder="这个 Supabase 项目的账号密码" onChange={(e) => setPassword(e.target.value)} />
              </div>
              <button type="submit" className="cs-btn-primary" disabled={!!busy || !email.trim() || !password}>登录</button>
            </form>
            <div className="cs-row-between">
              <button type="button" className="cs-link" disabled={!!busy} onClick={() => { setEditingConnection(true); setShowManual(true); }}>修改连接</button>
              <button type="button" className="cs-link cs-link-danger" disabled={!!busy} onClick={disconnect}>断开连接</button>
            </div>
          </section>
        )}

        {state === 'signed-in' && (
          <section className="cs-section">
            <div className="cs-row-between">
              <button type="button" className="cs-link" disabled={!!busy} onClick={() => { setEditingConnection(true); setShowManual(true); }}>修改连接</button>
              <button type="button" className="cs-btn-outline" disabled={!!busy} onClick={signOut}>登出</button>
            </div>
            {editingConnection && (
              <button type="button" className="cs-link" onClick={() => setEditingConnection(false)}>取消修改</button>
            )}
          </section>
        )}

        {/* ---- 同步哪些数据 ---- */}
        {status?.configured && sync && (
          <section className="cs-section">
            {sectionTitle('同步哪些数据')}
            <label className="cs-check">
              <input type="checkbox" checked={sync.memory.enabled} disabled={!!busy}
                onChange={(e) => patchConfig({ memory: { enabled: e.target.checked } })} />
              <span className="cs-check-main">
                <span className="cs-check-title">长期记忆</span>
                <span className="cs-check-desc">
                  {status.scopes.memory.count ?? 0} 条会同步
                  {status.scopes.memory.secrets ? `；其中 ${status.scopes.memory.secrets} 条凭据只留在本机，不上传` : ''}。
                </span>
              </span>
            </label>
            <label className="cs-check">
              <input type="checkbox" checked={sync.providers.enabled} disabled={!!busy}
                onChange={(e) => patchConfig({ providers: { enabled: e.target.checked } })} />
              <span className="cs-check-main">
                <span className="cs-check-title">模型供应商配置</span>
                <span className="cs-check-desc">把供应商列表（地址、模型清单等，共 {status.scopes.providers.count ?? 0} 个）同步到云端。</span>
              </span>
            </label>
            {sync.providers.enabled && (
              <label className="cs-check cs-check-sub">
                <input type="checkbox" checked={sync.providers.includeKeys} disabled={!!busy}
                  onChange={(e) => patchConfig({ providers: { includeKeys: e.target.checked } })} />
                <span className="cs-check-main">
                  <span className="cs-check-title">连同 API Key 一起同步</span>
                  <span className="cs-check-desc">不勾的话只同步地址和模型清单，Key 留在各设备本地。</span>
                </span>
              </label>
            )}
            <div className="cs-check cs-check-disabled">
              <span className="cs-check-main">
                <span className="cs-check-title">主题</span>
                <span className="cs-check-desc">这一端暂不支持同步主题，先跳过。</span>
              </span>
            </div>

            <div className="cs-subhead">其他数据（按命名空间）</div>
            <div className="cs-hint">勾中的命名空间会整包上传，里面如果有密钥也会跟着上传，确认后再勾。</div>
            {prefixOptions.length === 0 && <div className="cs-hint">还没有发现可同步的数据。</div>}
            {prefixOptions.map((p) => {
              const on = sync.kvPrefixes.includes(p);
              return (
                <label key={p} className="cs-check cs-check-row">
                  <input type="checkbox" checked={on} disabled={!!busy} onChange={(e) => togglePrefix(p, e.target.checked)} />
                  <span className="cs-check-title cs-mono">{p}</span>
                  {on && <span className="cs-tag">同步中</span>}
                </label>
              );
            })}
            <div className="cs-row">
              <input className="cs-input" value={newPrefix} autoComplete="off" spellCheck={false}
                placeholder="手动添加命名空间，例如 pocket-ledger"
                onChange={(e) => setNewPrefix(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addPrefix(); } }} />
              <button type="button" className="cs-btn-outline" disabled={!!busy || !newPrefix.trim()} onClick={addPrefix}>添加</button>
            </div>
          </section>
        )}

        {/* ---- 操作与上次结果 ---- */}
        {status?.configured && (
          <section className="cs-section">
            {sectionTitle('同步')}
            <div className="cs-row">
              <button type="button" className="cs-btn-primary" disabled={!!busy || !status.loggedIn} onClick={syncNow}>
                {busy === 'sync' ? '同步中...' : '立即同步'}
              </button>
              <button type="button" className="cs-btn-outline" disabled={!!busy} onClick={testConnection}>测试连接</button>
            </div>
            <div className="cs-hint">
              {status.lastSyncAt ? `上次同步：${fmtTime(status.lastSyncAt)}` : '还没同步过。'}
              {' '}后台每 30 秒检查本地改动，每 5 分钟拉取一次云端。
            </div>
            {status.lastError && <div className="cs-alert cs-alert-err">同步出错：{status.lastError}</div>}
            {testResult && (
              <div className={`cs-alert ${testResult.ok ? 'cs-alert-ok' : 'cs-alert-err'}`}>{testResult.message}</div>
            )}
          </section>
        )}

        {/* ---- 高级 ---- */}
        <section className="cs-section">
          <button type="button" className="cs-link" onClick={() => setShowAdvanced((v) => !v)}>
            {showAdvanced ? '收起高级选项' : '高级选项'}
          </button>
          {showAdvanced && (
            <div className="cs-form">
              {status?.configured && (
                <div>
                  <div className="cs-subhead">本机连接码</div>
                  <div className="cs-hint">发给桌面端或另一台 Lite，可直接连上同一个云端。只含公开信息，不含登录。</div>
                  <textarea className="cs-input cs-textarea cs-mono" readOnly rows={3} value={status.connectionCode} />
                  <button type="button" className="cs-btn-outline" disabled={!!busy} onClick={copyConnectionCode}>
                    <Icon name="copy" size={12} /> 复制连接码
                  </button>
                </div>
              )}
              <div>
                <div className="cs-subhead">初始化云表</div>
                <div className="cs-hint">新 Supabase 项目执行一次即可：自动建 polaris_kv 表、推送函数和行级安全策略（可重复执行）。</div>
                <div>
                  <label className="cs-label" htmlFor="cs-pat">个人访问令牌（PAT）</label>
                  <input id="cs-pat" className="cs-input" type="password" value={pat} autoComplete="off"
                    placeholder="在 supabase.com/dashboard/account/tokens 生成"
                    onChange={(e) => setPat(e.target.value)} />
                </div>
                <div>
                  <label className="cs-label" htmlFor="cs-ref">项目 ref</label>
                  <input id="cs-ref" className="cs-input" value={projectRef} autoComplete="off" spellCheck={false}
                    placeholder="地址里 .supabase.co 前面那一段"
                    onChange={(e) => setProjectRef(e.target.value)} />
                </div>
                <button type="button" className="cs-btn-outline" disabled={!!busy || !pat.trim() || !projectRef.trim()} onClick={initSchema}>
                  执行建表
                </button>
                <div className="cs-hint">令牌只在这一次请求里使用，不会保存。</div>
              </div>
            </div>
          )}
        </section>

        {note && <div className={`cs-alert ${note.kind === 'err' ? 'cs-alert-err' : note.kind === 'ok' ? 'cs-alert-ok' : 'cs-alert-info'}`}>{note.text}</div>}
      </div>
    </div>
  );
}

export default CloudSyncPanel;
