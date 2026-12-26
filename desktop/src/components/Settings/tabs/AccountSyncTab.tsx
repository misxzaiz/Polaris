/**
 * 设置 → 账号与同步（docs/global-memory-kv-sync-spec.md §8）
 *
 * 三块：云连接（连接码/URL+Key/登录登出/测试/立即同步）、数据范围开关（记忆/主题/
 * 供应商及是否含 Key/插件前缀）、长期记忆管理（列表 + 开关预算 + 遗忘）。
 * 业务全在后端（services::cloud_sync / services::memory），这里只做 invoke 与展示。
 * 配置读写走既有 config 流（localConfig 顶层 account/sync 字段，经父页统一保存）。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cloud, LogIn, LogOut, RefreshCw, ShieldCheck, Trash2, CloudUpload } from 'lucide-react';

import type { Config } from '@/types';
import { invoke } from '@/services/transport';

interface MemoryItemLite {
  id: string;
  kind: string;
  text: string;
  scope: string;
  reason?: string;
  pinned: boolean;
  updatedAt: number;
  deletedAt?: number | null;
}

interface SyncStatus {
  configured: boolean;
  signedIn: boolean;
  userEmail: string;
  lastSyncAt: number;
  lastError: string;
  pulled: number;
  pushed: number;
}

interface AccountSyncTabProps {
  config: Config;
  onConfigChange: (c: Config) => void;
}

/** 解析连接码 `polaris-sync://v1?u=<url>&k=<publishableKey>`（只含公开信息） */
function parseConnectionCode(code: string): { url: string; publishableKey: string } | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith('polaris-sync://v1')) return null;
  try {
    const params = new URLSearchParams(trimmed.slice(trimmed.indexOf('?') + 1));
    const url = (params.get('u') ?? '').trim();
    const publishableKey = (params.get('k') ?? '').trim();
    if (!url || !publishableKey) return null;
    return { url, publishableKey };
  } catch {
    return null;
  }
}

export function AccountSyncTab({ config, onConfigChange }: AccountSyncTabProps) {
  const { t } = useTranslation('settings');
  /** 本页统一反馈条（对齐 personal-hub 的本地消息习惯，不引全局 toast） */
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const show = (kind: 'ok' | 'err', text: string) => {
    setMsg({ kind, text });
    window.setTimeout(() => setMsg(null), 4000);
  };
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<string>('');
  const [memories, setMemories] = useState<MemoryItemLite[]>([]);
  const [memConfig, setMemConfig] = useState({ enabled: true, injectLimit: 4200, staticBudget: 2400, dynamicBudget: 1600 });

  const account = config.account ?? { backend: 'none', url: '', publishableKey: '', userEmail: '', deviceId: '', deviceName: '' };
  const sync = config.sync ?? { memory: { enabled: true }, themes: { enabled: true }, providers: { enabled: false, includeKeys: true }, kvPrefixes: [] };

  const refreshStatus = useCallback(async () => {
    try {
      const s = await invoke<SyncStatus>('cloud_sync_status');
      setStatus(s);
    } catch {
      /* 引擎未装配（非 Tauri 环境）时静默 */
    }
  }, []);

  const refreshMemories = useCallback(async () => {
    try {
      const r = await invoke<{ items: MemoryItemLite[] }>('memory_list', {});
      setMemories(r.items ?? []);
      const cfg = await invoke<{ enabled: boolean; injectLimit: number; staticBudget: number; dynamicBudget: number }>('memory_get_config');
      setMemConfig(cfg);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    void refreshMemories();
  }, [refreshStatus, refreshMemories]);

  const patchConfig = (patch: { account?: Record<string, unknown>; sync?: Record<string, unknown> }) => {
    onConfigChange({
      ...config,
      account: { ...account, ...patch.account } as Config['account'],
      sync: { ...sync, ...patch.sync } as Config['sync'],
    });
  };

  const applyCode = () => {
    const parsed = parseConnectionCode(codeInput);
    if (!parsed) {
      show('err', t('accountSync.codeInvalid', '连接码格式应为 polaris-sync://v1?u=...&k=...'));
      return;
    }
    patchConfig({ account: { backend: 'supabase', url: parsed.url, publishableKey: parsed.publishableKey } });
    setCodeInput('');
    show('ok', t('accountSync.codeApplied', '已填入连接信息，保存后可登录'));
  };

  const signIn = async () => {
    setBusy('signin');
    try {
      await invoke('cloud_sync_sign_in', { email, password });
      setPassword('');
      await refreshStatus();
      show('ok', t('accountSync.signedIn', '登录成功'));
    } catch (e) {
      show('err', String(e));
    } finally {
      setBusy('');
    }
  };

  const signOut = async () => {
    setBusy('signout');
    try {
      await invoke('cloud_sync_sign_out');
      await refreshStatus();
    } catch (e) {
      show('err', String(e));
    } finally {
      setBusy('');
    }
  };

  const testConnection = async () => {
    setBusy('test');
    try {
      const result = await invoke<string>('cloud_sync_test');
      show('ok', result);
    } catch (e) {
      show('err', String(e));
    } finally {
      setBusy('');
    }
  };

  const syncNow = async () => {
    setBusy('sync');
    try {
      const s = await invoke<SyncStatus>('cloud_sync_now');
      setStatus(s);
      show(s.lastError ? 'err' : 'ok', s.lastError || t('accountSync.syncDone', '同步完成'));
    } catch (e) {
      show('err', String(e));
    } finally {
      setBusy('');
    }
  };

  const forget = async (id: string) => {
    try {
      await invoke('memory_forget', { id });
      await refreshMemories();
    } catch (e) {
      show('err', String(e));
    }
  };

  const saveMemConfig = async (patch: Partial<typeof memConfig>) => {
    const next = { ...memConfig, ...patch };
    setMemConfig(next);
    try {
      await invoke('memory_set_config', next);
    } catch (e) {
      show('err', String(e));
    }
  };

  const card = 'border border-border rounded-lg p-4 space-y-3';
  const label = 'text-xs font-medium text-text-primary';
  const input = 'w-full px-2 py-1.5 text-xs rounded border border-border bg-background-surface text-text-primary';

  return (
    <div className="space-y-4">
      {msg && (
        <div className={`text-xs px-3 py-2 rounded border ${msg.kind === 'ok' ? 'border-success/30 text-success bg-success/5' : 'border-error/30 text-error bg-error/5'}`}>
          {msg.text}
        </div>
      )}
      {/* 云连接 */}
      <div className={card}>
        <div className="flex items-center gap-2">
          <Cloud size={14} />
          <span className={label}>{t('accountSync.connectionTitle', '云连接（可选，自带 Supabase）')}</span>
        </div>
        {account.backend === 'supabase' && account.url ? (
          <div className="text-xs text-text-secondary">
            <div className="font-mono break-all">{account.url}</div>
            {status?.userEmail && <div>{status.userEmail}</div>}
          </div>
        ) : (
          <p className="text-xs text-text-tertiary">
            {t('accountSync.notConfigured', '未配置云连接。不连云也可用：配对主机即可经局域网同步。')}
          </p>
        )}
        <div className="flex gap-2">
          <input
            className={input}
            placeholder="polaris-sync://v1?u=...&k=..."
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value)}
          />
          <button type="button" className="px-3 py-1.5 text-xs rounded bg-primary text-white shrink-0" onClick={applyCode}>
            {t('accountSync.applyCode', '填入连接码')}
          </button>
        </div>
        {account.backend === 'supabase' && account.url && (
          <div className="flex flex-wrap gap-2">
            {status?.signedIn ? (
              <button type="button" className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded border border-border" disabled={busy === 'signout'} onClick={signOut}>
                <LogOut size={12} /> {t('accountSync.signOut', '登出')}
              </button>
            ) : (
              <div className="flex gap-2 w-full">
                <input className={input} placeholder="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                <input className={input} type="password" placeholder="password" value={password} onChange={(e) => setPassword(e.target.value)} />
                <button type="button" className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-primary text-white shrink-0" disabled={busy === 'signin'} onClick={signIn}>
                  <LogIn size={12} /> {t('accountSync.signIn', '登录')}
                </button>
              </div>
            )}
            <button type="button" className="px-3 py-1.5 text-xs rounded border border-border" disabled={busy === 'test'} onClick={testConnection}>
              {t('accountSync.test', '测试连接')}
            </button>
            <button type="button" className="inline-flex items-center gap-1 px-3 py-1.5 text-xs rounded border border-border" disabled={busy === 'sync'} onClick={syncNow}>
              <RefreshCw size={12} className={busy === 'sync' ? 'animate-spin' : ''} /> {t('accountSync.syncNow', '立即同步')}
            </button>
          </div>
        )}
        {status?.lastError && (
          <p className="text-xs text-warning">{status.lastError}</p>
        )}
        {status?.lastSyncAt ? (
          <p className="text-[11px] text-text-muted">
            {t('accountSync.lastSync', '上次同步')}: {new Date(status.lastSyncAt).toLocaleString()}（↓{status.pulled} ↑{status.pushed}）
          </p>
        ) : null}
      </div>

      {/* 数据范围 */}
      <div className={card}>
        <div className="flex items-center gap-2">
          <ShieldCheck size={14} />
          <span className={label}>{t('accountSync.scopesTitle', '同步哪些数据（默认拒绝）')}</span>
        </div>
        {([
          ['memory', t('accountSync.scopeMemory', '长期记忆（不含凭据类）')],
          ['themes', t('accountSync.scopeThemes', '主题')],
        ] as const).map(([key, text]) => (
          <label key={key} className="flex items-center gap-2 text-xs text-text-secondary">
            <input
              type="checkbox"
              checked={sync[key].enabled}
              onChange={(e) => patchConfig({ sync: { ...sync, [key]: { enabled: e.target.checked } } })}
            />
            {text}
          </label>
        ))}
        <label className="flex items-center gap-2 text-xs text-text-secondary">
          <input
            type="checkbox"
            checked={sync.providers.enabled}
            onChange={(e) => patchConfig({ sync: { ...sync, providers: { ...sync.providers, enabled: e.target.checked } } })}
          />
          {t('accountSync.scopeProviders', '模型供应商（含 API Key，敏感）')}
        </label>
        {sync.providers.enabled && (
          <label className="flex items-center gap-2 text-xs text-text-tertiary pl-6">
            <input
              type="checkbox"
              checked={sync.providers.includeKeys}
              onChange={(e) => patchConfig({ sync: { ...sync, providers: { ...sync.providers, includeKeys: e.target.checked } } })}
            />
            {t('accountSync.includeKeys', '携带 API Key（关闭则对端自行填写）')}
          </label>
        )}
        <p className="text-[11px] text-text-muted">
          {t('accountSync.scopesNote', '设备本地的状态、端口、遥测与凭据永不上云。')}
        </p>
      </div>

      {/* 长期记忆管理 */}
      <div className={card}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CloudUpload size={14} />
            <span className={label}>{t('accountSync.memoryTitle', '长期记忆')}</span>
          </div>
          <label className="flex items-center gap-2 text-xs text-text-secondary">
            <input type="checkbox" checked={memConfig.enabled} onChange={(e) => saveMemConfig({ enabled: e.target.checked })} />
            {t('accountSync.memoryEnabled', '注入对话')}
          </label>
        </div>
        <p className="text-[11px] text-text-muted">
          {t('accountSync.memoryNote', '关闭仅停用注入与写入，已有记忆保留；AI 对话中会自动记录值得长期记住的信息。')}
        </p>
        <div className="max-h-64 overflow-y-auto space-y-1">
          {memories.length === 0 && (
            <p className="text-xs text-text-muted py-2">{t('accountSync.noMemories', '暂无记忆。对话中 AI 会自动记录重要偏好。')}</p>
          )}
          {memories.map((m) => (
            <div key={m.id} className="flex items-start gap-2 px-2 py-1.5 rounded border border-border/60 text-xs">
              <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary">{m.kind}</span>
              <div className="min-w-0 flex-1">
                <div className="text-text-primary break-all">{m.text}</div>
                <div className="text-[10px] text-text-muted">{new Date(m.updatedAt).toLocaleString()}{m.reason ? ` · ${m.reason}` : ''}</div>
              </div>
              <button type="button" className="shrink-0 p-1 rounded hover:bg-background-hover text-text-muted hover:text-error" title={t('accountSync.forget', '遗忘')} onClick={() => void forget(m.id)}>
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
