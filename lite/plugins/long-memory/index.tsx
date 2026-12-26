/**
 * long-memory 插件 UI 半边：长期记忆管理面板（panel 槽位）。
 *
 * 形态与纪律对齐 system-prompt：只消费宿主令牌（plite-tokens.css），HTTP 走
 * 同源 /api/long-memory/*（cookie 认证），不经 cap 授权面——管理面板是纯
 * HTTP 消费者，无 cap 能力申请。开关在 chat-lite 会话设置分区（那边读写同一
 * HTTP 端点），本面板负责条目管理 + 开关同步展示 + 清空/导出。
 */
import { useEffect as useReactEffect, useReducer as useReactReducer, useState } from 'react';
import type { LitePlugin, SlotHostApi } from '@sdk';
import './panel.css';

/* ---------------- 类型 ---------------- */

type MemoryKind = 'fact' | 'config' | 'event' | 'secret';

interface MemoryItem {
  id: string;
  text: string;
  kind: MemoryKind;
  pinned?: boolean;
  reason?: string;
  createdAt?: number;
  updatedAt?: number;
  expiresAt?: number;
}

interface CompileHistoryEntry {
  at: number;
  trigger?: string;
  ok?: boolean;
  chars?: number;
  pending?: number;
  error?: string;
}

interface MemorySettings {
  enabled: boolean;
  injectLimit: number;
  summaryOn: boolean;
  reflectOn: boolean;
  summarizeModel: string;
  count: number;
  pinned?: number;
  secrets?: number;
  events?: number;
  summary?: { updatedAt?: number; chars?: number; basedOn?: number; text?: string } | null;
  compile?: { running?: boolean; lastError?: string; lastAt?: number; history?: CompileHistoryEntry[] };
  reflect?: { running?: boolean; lastAt?: number; lastApplied?: number; lastError?: string; lastSkip?: string };
}

/** 注入体检：每条记忆所处层（buildInjectDetailed 的 allocation 标注） */
type AllocationMap = Record<string, string>;

const KIND_LABEL: Record<MemoryKind, string> = {
  fact: '事实',
  config: '配置',
  event: '事件',
  secret: '凭据',
};

/** kind 徽标文案。云同步可能带回桌面端的 kind（profile / preference 等，Lite 四类之外），
 *  服务端按普通条目（等同 fact）注入；这里统一显示为「其他」，不留空白徽标。 */
function kindLabel(kind: string): string {
  return (KIND_LABEL as Record<string, string>)[kind] ?? '其他';
}

/* ---------------- HTTP 薄封装 ---------------- */

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T | null> {
  try {
    const r = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return (await r.json().catch(() => null)) as T | null;
  } catch {
    return null;
  }
}

const SRV = '/api/long-memory';

/* ---------------- UI ---------------- */

function fmtTime(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function LongMemoryPanel(): JSX.Element {
  const [, force] = useReactReducer((x: number) => x + 1, 0);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [filterKind, setFilterKind] = useState<'all' | 'fact' | 'config' | 'event' | 'secret' | 'pinned'>('all');
  const [compiling, setCompiling] = useState(false);
  const [q, setQ] = useState('');
  const [note, setNote] = useState('');
  const [newText, setNewText] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // —— AI 中枢可见性补齐（P0）：压缩产物 / 配置 / 体检 / 活动流水 ——
  const [showSummary, setShowSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState<string | null>(null); // null=查看态，字符串=编辑态
  const [showConfig, setShowConfig] = useState(false);
  const [cfgLimit, setCfgLimit] = useState('');
  const [cfgSummaryOn, setCfgSummaryOn] = useState(true);
  const [cfgReflectOn, setCfgReflectOn] = useState(true);
  const [cfgModel, setCfgModel] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [previewQ, setPreviewQ] = useState('');
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [allocMap, setAllocMap] = useState<AllocationMap>({});
  const [showActivity, setShowActivity] = useState(false);

  // 初次加载 + 手动刷新共用
  const reload = async (): Promise<void> => {
    const [s, list, pv] = await Promise.all([
      getJson<MemorySettings>(`${SRV}/settings`),
      getJson<{ items: MemoryItem[] }>(`${SRV}/items`),
      getJson<{ allocation?: { id: string; layer: string }[] }>(`${SRV}/preview`),
    ]);
    if (s) {
      setSettings(s);
      setCfgLimit(String(s.injectLimit ?? ''));
      setCfgSummaryOn(s.summaryOn !== false);
      setCfgReflectOn(s.reflectOn !== false);
      setCfgModel(String(s.summarizeModel ?? ''));
    }
    setItems(Array.isArray(list?.items) ? list.items : []);
    const map: AllocationMap = {};
    for (const a of pv?.allocation ?? []) map[a.id] = a.layer;
    setAllocMap(map);
    force();
  };

  useReactEffect(() => { void reload(); }, []);

  /** 手工编辑记忆总览（压缩产物正文；保持 basedOn 不变） */
  const saveSummary = async (): Promise<void> => {
    if (summaryDraft === null) return;
    const text = summaryDraft.trim();
    if (!text) { setNote('失败：总览正文不能为空'); return; }
    const r = await postJson<{ ok?: boolean; error?: string }>(`${SRV}/summary`, { text });
    if (r?.ok) { setSummaryDraft(null); setNote('总览已保存'); await reload(); }
    else setNote(`失败：${r?.error ?? '保存失败'}`);
  };

  /** 保存四个配置项（注入上限/自动编译/反思开关/汇编模型） */
  const saveConfig = async (): Promise<void> => {
    const r = await postJson<MemorySettings>(`${SRV}/settings`, {
      injectLimit: Number(cfgLimit) > 0 ? Number(cfgLimit) : undefined,
      summaryOn: cfgSummaryOn,
      reflectOn: cfgReflectOn,
      summarizeModel: cfgModel.trim(),
    });
    if (r) { setNote('配置已保存（下一次注入生效）'); await reload(); }
    else setNote('失败：配置保存失败');
  };

  /** 注入体检：按样例消息看真实注入段（含 auto-recall 命中） */
  const runPreview = async (): Promise<void> => {
    const r = await getJson<{ injected?: string | null }>(`${SRV}/preview?q=${encodeURIComponent(previewQ)}`);
    setPreviewText(r?.injected ?? (r ? '（记忆关闭或无记忆，当前没有注入任何内容）' : null));
    force();
  };

  const toggleEnabled = async (): Promise<void> => {
    if (!settings) return;
    const next = await postJson<MemorySettings>(`${SRV}/settings`, { enabled: !settings.enabled });
    if (next && typeof next.enabled === 'boolean') {
      setSettings(next);
      setNote(next.enabled ? '已开启：新对话将注入记忆，AI 也会主动记录' : '已关闭：停用注入与写入，记忆保留不清空');
    } else {
      setNote('操作失败（服务不可用？）');
    }
    force();
  };

  const addItem = async (): Promise<void> => {
    const text = newText.trim();
    if (!text) return;
    const r = await postJson<{ id?: string; error?: string }>(`${SRV}/items`, { text, kind: 'fact', reason: '面板手动添加' });
    if (r?.id) {
      setNewText('');
      setNote('已添加');
      await reload();
    } else {
      setNote(`添加失败：${r?.error ?? '服务不可用'}`);
    }
  };

  const saveEdit = async (): Promise<void> => {
    if (!editingId) return;
    const text = editDraft.trim();
    if (!text) return;
    const r = await postJson<{ ok?: boolean; error?: string }>(`${SRV}/update`, { id: editingId, text });
    if (r?.ok) {
      setEditingId(null);
      setNote('已保存');
      await reload();
    } else {
      setNote(`保存失败：${r?.error ?? '服务不可用'}`);
    }
  };

  const delItem = async (id: string): Promise<void> => {
    const r = await postJson<{ ok?: boolean; error?: string }>(`${SRV}/delete`, { id });
    if (r?.ok) {
      setNote('已删除');
      await reload();
    } else {
      setNote(`删除失败：${r?.error ?? '服务不可用'}`);
    }
  };

  const togglePin = async (it: MemoryItem): Promise<void> => {
    const r = await postJson<{ ok?: boolean; error?: string }>(`${SRV}/update`, { id: it.id, pinned: it.pinned !== true });
    if (r?.ok) {
      setNote(it.pinned === true ? '已取消置顶' : '已置顶：将永远注入对话上下文');
      await reload();
    } else {
      setNote(`操作失败：${r?.error ?? '服务不可用'}`);
    }
  };

  const recompile = async (): Promise<void> => {
    setCompiling(true);
    setNote('正在汇编记忆总览…');
    const r = await postJson<{ ok?: boolean; chars?: number; error?: string; skipped?: string }>(`${SRV}/compile`, {});
    setCompiling(false);
    if (r?.ok) {
      setNote(`总览已更新（${r.chars ?? 0} 字）`);
    } else {
      setNote(`汇编未执行：${r?.error || r?.skipped || '服务不可用'}`);
    }
    await reload();
  };

  const clearAll = async (): Promise<void> => {
    const r = await postJson<{ ok?: boolean; cleared?: number }>(`${SRV}/clear`, {});
    setConfirmClear(false);
    setNote(r?.ok ? `已清空 ${r.cleared ?? 0} 条` : '清空失败');
    await reload();
  };

  const exportJson = (): void => {
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), items }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `long-memory-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const shown = items.filter((it) => {
    const kindOk = filterKind === 'all'
      || (filterKind === 'pinned' ? it.pinned === true : it.kind === filterKind);
    return kindOk &&
      (!q || it.text.toLowerCase().includes(q.toLowerCase()) || String(it.reason ?? '').toLowerCase().includes(q.toLowerCase()));
  });

  return (
    <div className="lm-panel">
      <div className="lm-head">
        <button
          type="button"
          className={`lm-switch ${settings?.enabled ? 'on' : ''}`}
          onClick={() => void toggleEnabled()}
          aria-pressed={!!settings?.enabled}
          title={settings?.enabled ? '点击关闭：停用注入与写入，记忆保留' : '点击开启：新对话注入记忆，AI 主动记录'}
        >
          <span className="lm-switch-knob" aria-hidden="true" />
        </button>
        <div className="lm-head-info">
          <span className="lm-head-title">长期记忆</span>
          <span className="lm-head-sub">
            {settings === null ? '加载中…' : settings.enabled
              ? `已开启 · ${settings.count} 条${settings.pinned ? ` · 置顶 ${settings.pinned}` : ''}${settings.secrets ? ` · 凭据 ${settings.secrets}（不注入）` : ''}`
              : `已关闭 · ${settings.count} 条保留`}
          </span>
          {settings?.enabled && (
            <span className="lm-head-sub">
              {settings.summary
                ? `总览 ${settings.summary.chars ?? 0} 字 · ${fmtTime(settings.summary.updatedAt)}`
                : '总览未生成（攒批自动汇编）'}
              {settings.compile?.lastError ? ' · 汇编异常（回落原文注入）' : ''}
            </span>
          )}
        </div>
        <div className="lm-head-acts">
          {settings?.enabled && (
            <button type="button" className="lm-btn lm-btn-ghost" disabled={compiling} onClick={() => void recompile()} title="重新汇编记忆总览（注入用的摘要文档）">
              {compiling ? '汇编中…' : '汇编'}
            </button>
          )}
          <button type="button" className="lm-btn" onClick={() => void reload()} title="重新加载">刷新</button>
        </div>
      </div>

      {/* —— 压缩产物（记忆总览）：此前只露字数，正文无处看（可见性缺口） —— */}
      <div className="lm-card">
        <button type="button" className="lm-card-head" onClick={() => setShowSummary(!showSummary)} aria-expanded={showSummary}>
          <span>记忆总览（AI 压缩产物）</span>
          <span className="lm-card-meta">
            {settings?.summary ? `${settings.summary.chars ?? 0} 字 · 覆盖至 ${settings.summary.basedOn ? fmtTime(settings.summary.basedOn).slice(0, 10) : '—'}` : '未生成'}
          </span>
          <svg className={`lm-card-caret ${showSummary ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {showSummary && (
          <div className="lm-card-body">
            {summaryDraft === null ? (
              <>
                <div className="lm-doc">{settings?.summary?.text || '（还没有总览。攒批自动汇编，或点右上「汇编」立即生成。）'}</div>
                <div className="lm-card-acts">
                  <button type="button" className="lm-btn" disabled={!settings?.summary?.text} onClick={() => setSummaryDraft(settings?.summary?.text ?? '')}>编辑</button>
                  <button type="button" className="lm-btn lm-btn-ghost" disabled={compiling} onClick={() => void recompile()}>{compiling ? '汇编中…' : '重新汇编'}</button>
                </div>
              </>
            ) : (
              <>
                <textarea
                  className="lm-doc-edit"
                  value={summaryDraft}
                  rows={8}
                  maxLength={3000}
                  onChange={(e) => setSummaryDraft(e.target.value)}
                />
                <div className="lm-card-acts">
                  <button type="button" className="lm-btn" onClick={() => void saveSummary()}>保存</button>
                  <button type="button" className="lm-btn lm-btn-ghost" onClick={() => setSummaryDraft(null)}>取消</button>
                  <span className="lm-card-meta">{summaryDraft.length}/3000 字</span>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* —— 配置区：四个此前只有 API 没有 UI 的配置项 —— */}
      <div className="lm-card">
        <button type="button" className="lm-card-head" onClick={() => setShowConfig(!showConfig)} aria-expanded={showConfig}>
          <span>注入配置</span>
          <span className="lm-card-meta">上限 {settings?.injectLimit ?? '—'} 字 · 总览{settings?.summaryOn !== false ? '开' : '关'} · 反思{settings?.reflectOn !== false ? '开' : '关'}</span>
          <svg className={`lm-card-caret ${showConfig ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {showConfig && (
          <div className="lm-card-body">
            <label className="lm-cfg-row">
              <span>注入上限（字符，≤30000）</span>
              <input className="lm-cfg-input" type="number" min={1} max={30000} value={cfgLimit} onChange={(e) => setCfgLimit(e.target.value)} />
            </label>
            <label className="lm-cfg-row">
              <span>自动汇编总览（压缩）</span>
              <button type="button" className={`lm-switch ${cfgSummaryOn ? 'on' : ''}`} onClick={() => setCfgSummaryOn(!cfgSummaryOn)} aria-pressed={cfgSummaryOn}><span className="lm-switch-knob" aria-hidden="true" /></button>
            </label>
            <label className="lm-cfg-row">
              <span>会话结束反思抽取</span>
              <button type="button" className={`lm-switch ${cfgReflectOn ? 'on' : ''}`} onClick={() => setCfgReflectOn(!cfgReflectOn)} aria-pressed={cfgReflectOn}><span className="lm-switch-knob" aria-hidden="true" /></button>
            </label>
            <label className="lm-cfg-row">
              <span>汇编/反思用模型（留空=会话默认）</span>
              <input className="lm-cfg-input" value={cfgModel} placeholder="如 glm-5.3-flash" onChange={(e) => setCfgModel(e.target.value)} />
            </label>
            <div className="lm-card-acts">
              <button type="button" className="lm-btn" onClick={() => void saveConfig()}>保存配置</button>
            </div>
          </div>
        )}
      </div>

      {/* —— 注入体检：看这段记忆实际会以什么样子进入 system prompt —— */}
      <div className="lm-card">
        <button type="button" className="lm-card-head" onClick={() => setShowPreview(!showPreview)} aria-expanded={showPreview}>
          <span>注入体检</span>
          <span className="lm-card-meta">每条记忆标注所处层</span>
          <svg className={`lm-card-caret ${showPreview ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {showPreview && (
          <div className="lm-card-body">
            <div className="lm-add">
              <input
                className="lm-add-input"
                value={previewQ}
                placeholder="模拟用户消息（测 auto-recall 命中，可留空）"
                onChange={(e) => setPreviewQ(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void runPreview(); }}
              />
              <button type="button" className="lm-btn" onClick={() => void runPreview()}>{previewText === null ? '体检' : '重测'}</button>
            </div>
            {previewText !== null && <div className="lm-doc lm-doc-plain">{previewText}</div>}
            <div className="lm-card-meta">条目列表里每条记忆右侧的徽标 = 当前所处注入层。</div>
          </div>
        )}
      </div>

      {/* —— 活动流水：编译历史 + 反思状态（此前全程静默） —— */}
      <div className="lm-card">
        <button type="button" className="lm-card-head" onClick={() => setShowActivity(!showActivity)} aria-expanded={showActivity}>
          <span>活动流水</span>
          <span className="lm-card-meta">
            {settings?.reflect ? (settings.reflect.lastAt ? `上次反思 ${fmtTime(settings.reflect.lastAt)} · 抽 ${settings.reflect.lastApplied ?? 0} 条${settings.reflect.lastSkip ? ` · ${settings.reflect.lastSkip}` : ''}` : '反思从未运行') : ''}
          </span>
          <svg className={`lm-card-caret ${showActivity ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
        {showActivity && (
          <div className="lm-card-body">
            {(settings?.compile?.history?.length ?? 0) === 0 ? (
              <div className="lm-empty">还没有编译记录（攒批自动汇编后这里会出现流水）。</div>
            ) : (
              <div className="lm-history">
                {settings!.compile!.history!.map((h, i) => (
                  <div key={`${h.at}-${i}`} className="lm-history-row">
                    <span className="lm-history-time">{fmtTime(h.at)}</span>
                    <span className="lm-history-trigger">{h.trigger ?? ''}</span>
                    <span className={`lm-history-result ${h.ok ? 'ok' : 'err'}`}>
                      {h.ok ? `成功 ${h.chars ?? 0} 字` : `失败 ${h.error ?? '失败'}`}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {settings?.compile?.lastError && <div className="lm-note lm-note-err">上次汇编异常：{settings.compile.lastError}（注入回落原文，数据不丢）</div>}
            {settings?.reflect?.lastError && <div className="lm-note lm-note-err">上次反思异常：{settings.reflect.lastError}</div>}
          </div>
        )}
      </div>

      <div className="lm-add">
        <input
          className="lm-add-input"
          value={newText}
          placeholder="手动添加一条记忆（如：用户偏好中文回复）"
          onChange={(e) => setNewText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void addItem(); }}
        />
        <button type="button" className="lm-btn" disabled={!newText.trim()} onClick={() => void addItem()}>添加</button>
      </div>

      <div className="lm-toolbar">
        <select className="lm-select" value={filterKind} onChange={(e) => setFilterKind(e.target.value as typeof filterKind)} aria-label="筛选类型">
          <option value="all">全部类型</option>
          <option value="pinned">置顶要求</option>
          <option value="fact">对话事实</option>
          <option value="config">配置偏好</option>
          <option value="event">事件快照</option>
          <option value="secret">凭据（不注入）</option>
        </select>
        <input className="lm-search" value={q} placeholder="搜索记忆…" onChange={(e) => setQ(e.target.value)} />
        <span className="lm-count">{shown.length} 条</span>
        <div className="lm-toolbar-acts">
          <button type="button" className="lm-btn lm-btn-ghost" disabled={items.length === 0} onClick={exportJson} title="导出全部记忆为 JSON">导出</button>
          <button type="button" className="lm-btn lm-btn-danger" disabled={items.length === 0} onClick={() => setConfirmClear(true)}>清空</button>
        </div>
      </div>

      {confirmClear && (
        <div className="lm-confirm">
          <span>确认清空全部 {items.length} 条记忆？此操作不可恢复（导出可先备份）。</span>
          <button type="button" className="lm-btn lm-btn-danger" onClick={() => void clearAll()}>确认清空</button>
          <button type="button" className="lm-btn" onClick={() => setConfirmClear(false)}>取消</button>
        </div>
      )}

      <div className="lm-list">
        {shown.length === 0 ? (
          <div className="lm-empty">
            {items.length === 0
              ? '暂无记忆。开启后，AI 会在对话中主动记录值得长期记住的信息；也可在上方手动添加。'
              : '没有匹配的记忆条目。'}
          </div>
        ) : shown.map((it) => (
          <div key={it.id} className={`lm-item-wrap ${openId === it.id ? 'lm-item-open' : ''}`}>
            <div
              className="lm-item"
              role="button"
              tabIndex={0}
              aria-expanded={openId === it.id}
              onClick={() => { if (editingId !== it.id) setOpenId(openId === it.id ? null : it.id); }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { if (editingId !== it.id) { setOpenId(openId === it.id ? null : it.id); e.preventDefault(); } } }}
            >
              <span className={`lm-item-kind ${it.kind}`} title={kindLabel(it.kind)}>
                {kindLabel(it.kind)}
              </span>
              {it.pinned === true && (
                <svg className="lm-item-pin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <title>置顶：用户强调的要求，永远注入</title>
                  <path d="M12 3v10m0 0l4-4m-4 4L8 9M5 17h14M12 17v4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
              {allocMap[it.id] && (
                <span className={`lm-layer-badge ${allocMap[it.id].startsWith('未注入') ? 'off' : ''}`} title={`当前注入层：${allocMap[it.id]}`}>
                  {allocMap[it.id].replace('（预算截断）', '*')}
                </span>
              )}
              {editingId === it.id ? (
                <>
                  <input
                    className="lm-item-edit"
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void saveEdit(); if (e.key === 'Escape') setEditingId(null); }}
                    autoFocus
                  />
                  <button type="button" className="lm-btn" onClick={() => void saveEdit()}>保存</button>
                  <button type="button" className="lm-btn lm-btn-ghost" onClick={() => setEditingId(null)}>取消</button>
                </>
              ) : (
                <>
                  <span className="lm-item-text">{it.text}</span>
                  <svg className="lm-item-caret" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </>
              )}
            </div>
            {editingId !== it.id && openId === it.id && (
              <div className="lm-detail">
                <div className="lm-detail-text">{it.text}</div>
                <div className="lm-detail-meta">
                  {it.reason && <div className="lm-detail-reason"><b>理由：</b>{it.reason}</div>}
                  <div className="lm-detail-time">记录于 {fmtTime(it.createdAt)}{it.updatedAt ? ` · 更新于 ${fmtTime(it.updatedAt)}` : ''}</div>
                  {it.kind === 'event' && it.expiresAt && (
                    <div className="lm-detail-time">{it.expiresAt < Date.now() ? '已过期（不再注入，recall 仍可见）' : `过期时间 ${fmtTime(it.expiresAt)}（之后不再注入）`}</div>
                  )}
                  {it.kind === 'secret' && <div className="lm-detail-time">凭据类：永不注入对话上下文</div>}
                  <div className="lm-detail-acts">
                    <button type="button" className="lm-btn" onClick={() => void togglePin(it)} title={it.pinned === true ? '取消置顶' : '置顶：永远注入'}>{it.pinned === true ? '取顶' : '置顶'}</button>
                    <button type="button" className="lm-btn" onClick={() => { setEditingId(it.id); setEditDraft(it.text); }} title="编辑">改</button>
                    <button type="button" className="lm-btn lm-btn-danger" onClick={() => void delItem(it.id)} title="删除">删</button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="lm-foot">
        <span className={`lm-note ${note.startsWith('失败') || note.includes('失败') ? 'lm-note-err' : ''}`}>{note}</span>
      </div>
    </div>
  );
}

/* ---------------- 插件声明 ---------------- */

export const longMemoryPlugin: LitePlugin = {
  manifest: {
    id: 'long-memory',
    name: '长期记忆',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      // title ≤4 字防 panel tab 截断；order 避开已占用段（system-prompt=44）
      slots: [{ slot: 'panel', component: 'LongMemoryPanel', order: 45, title: '记忆' }],
    },
  },
  setup(_a: SlotHostApi) {
    /* 无 cap 申请：面板是纯 HTTP 消费者 */
  },
};

export default longMemoryPlugin;
