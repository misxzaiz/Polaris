/**
 * 手机端长期记忆中心（Mobile-First 390×844）：
 * - Tab 1 画像总览：统计概览、待审核收件箱、矛盾待确认审校、AI 画像总览在线查看/编辑与一键汇编；
 * - Tab 2 记忆清单：多作用域切换、分类筛选、搜索、快速添加、每条注入层徽章与展开内联编辑（删除远离高频区）；
 * - Tab 3 体检与设置：实时注入体检预览（静态缓存层 vs 动态召回层）、反思/汇编开关、辅助模型与可撤销变更日志。
 */
import { useMemo, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import {
  GLOBAL_MEMORY_SCOPE,
  MEMORY_KIND_LABELS,
  emptyScopeMeta,
  type AllocationLayer,
  type MemoryItem,
  type MemoryKind,
} from '../../core/memory/types.ts';
import { getProviderModels } from '../../core/settings.ts';
import { Button, Field, Icon, relativeTime } from '../ui.tsx';

type MemTab = 'overview' | 'items' | 'inspect';
type KindFilter = 'all' | MemoryKind | 'inactive';

const KIND_OPTIONS: MemoryKind[] = ['rule', 'profile', 'preference', 'fact', 'episode', 'secret'];

function scopeDisplayName(scope: string, petNames: Map<string, string>): string {
  if (scope === GLOBAL_MEMORY_SCOPE) return '全局记忆';
  if (scope.startsWith('pet.')) {
    const petName = petNames.get(scope);
    return petName ? `桌宠 · ${petName}` : `桌宠 (${scope.slice(4)})`;
  }
  return scope;
}

function layerTone(layer?: AllocationLayer): string {
  if (!layer) return '';
  if (layer === '置顶') return 'is-pin';
  if (layer === '已汇编进总览' || layer === '快照保底') return 'is-static';
  if (layer === '汇编后新增' || layer === '相关召回') return 'is-dyn';
  if (layer === '待审核') return 'is-warn';
  return 'is-muted';
}

export function MemoryCenterPanel(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const snapshot = useStore(app.store, (s) => s.memorySnapshot);
  const petBundle = useStore(app.store, (s) => s.petBundle);

  const [tab, setTab] = useState<MemTab>('overview');
  const [scope, setScope] = useState<string>(GLOBAL_MEMORY_SCOPE);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [query, setQuery] = useState('');
  const [testPrompt, setTestPrompt] = useState('');

  // 新增表单
  const [newText, setNewText] = useState('');
  const [newKind, setNewKind] = useState<MemoryKind>('preference');
  const [newPinned, setNewPinned] = useState(false);

  // 编辑状态
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind>('fact');
  const [editPinned, setEditPinned] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // 总览编辑与汇编中状态
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const [compiling, setCompiling] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const memCfg = settings.memory;

  const petNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const ch of petBundle?.characters ?? []) {
      if (ch.memoryScope) m.set(ch.memoryScope, ch.name);
    }
    return m;
  }, [petBundle]);

  const scopes = useMemo(() => {
    const set = new Set<string>([GLOBAL_MEMORY_SCOPE]);
    for (const it of snapshot.items) set.add(it.scope);
    for (const s of Object.keys(snapshot.metas)) set.add(s);
    for (const ch of petBundle?.characters ?? []) {
      if (ch.memoryScope) set.add(ch.memoryScope);
    }
    return [...set];
  }, [snapshot, petBundle]);

  const scopedItems = useMemo(() => snapshot.items.filter((it) => it.scope === scope), [snapshot.items, scope]);
  const meta = snapshot.metas[scope] ?? emptyScopeMeta(scope);

  const activeItems = useMemo(() => scopedItems.filter((it) => it.status === 'active'), [scopedItems]);
  const pendingItems = useMemo(() => scopedItems.filter((it) => it.status === 'pending'), [scopedItems]);
  const pinnedCount = useMemo(() => activeItems.filter((it) => it.pinned).length, [activeItems]);

  const preview = useMemo(
    () => app.previewMemoryInjection(testPrompt, scope),
    [snapshot, settings.memory, settings.promptMode, testPrompt, scope],
  );

  const allocById = useMemo(() => {
    const m = new Map<string, AllocationLayer>();
    for (const a of preview.allocation) m.set(a.id, a.layer);
    return m;
  }, [preview.allocation]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scopedItems.filter((it) => {
      if (kindFilter === 'inactive') {
        if (it.status === 'active') return false;
      } else {
        if (it.status !== 'active' && it.status !== 'pending') return false;
        if (kindFilter !== 'all' && it.kind !== kindFilter) return false;
      }
      if (!q) return true;
      return `${it.text} ${it.reason ?? ''} ${it.entities.join(' ')}`.toLowerCase().includes(q);
    });
  }, [scopedItems, kindFilter, query]);

  const modelChoices = useMemo(() => {
    const out: Array<{ value: string; label: string }> = [];
    for (const p of settings.providers) {
      if (!p.enabled) continue;
      for (const m of getProviderModels(p)) {
        out.push({ value: `${p.id}::${m.id}`, label: `${p.name || p.id} / ${m.label || m.id}` });
      }
    }
    return out;
  }, [settings.providers]);

  const patchMemCfg = (patch: Partial<typeof memCfg>): void => {
    app.updateSettings({ memory: { ...memCfg, ...patch } });
  };

  const handleAdd = async (): Promise<void> => {
    const text = newText.trim();
    if (!text) return;
    const res = await app.addMemoryItem({
      text,
      scope,
      kind: newKind,
      pinned: newPinned || newKind === 'rule',
      source: 'user',
    });
    if (res.ok) {
      setNewText('');
      setNewPinned(false);
      app.toast(res.deduped ? '已合并更新相似记忆' : '已添加记忆', 'info');
    } else {
      app.toast(res.error || '添加失败', 'error');
    }
  };

  const startEdit = (it: MemoryItem): void => {
    setEditingId(it.id);
    setEditText(it.text);
    setEditKind(it.kind);
    setEditPinned(it.pinned);
    setConfirmDeleteId(null);
  };

  const saveEdit = async (): Promise<void> => {
    if (!editingId) return;
    const text = editText.trim();
    if (!text) return;
    await app.updateMemoryItem(editingId, { text, kind: editKind, pinned: editPinned });
    setEditingId(null);
    setConfirmDeleteId(null);
    app.toast('记忆已更新', 'info');
  };

  const handleCompile = async (): Promise<void> => {
    setCompiling(true);
    try {
      await app.compileMemoryNow(scope);
    } finally {
      setCompiling(false);
    }
  };

  return (
    <div className="pp-stack pp-mem-center" data-testid="memory-center-panel">
      {/* 顶部摘要条 + 作用域选择器 */}
      <div className="pp-card pp-stack">
        <div className="pp-row pp-wrap-row">
          <div className="pp-grow">
            <div className="pp-card-title">记忆中心</div>
            <div className="pp-muted pp-small">
              活跃 {activeItems.length} · 置顶 {pinnedCount}
              {pendingItems.length > 0 ? ` · 待审 ${pendingItems.length}` : ''}
              {meta.conflicts.length > 0 ? ` · 矛盾 ${meta.conflicts.length}` : ''}
              {' · 约 '}
              {preview.estimatedTokens} tok
            </div>
          </div>
          <button
            type="button"
            className={`pp-mini-btn${memCfg.enabled ? ' on' : ''}`}
            onClick={() => patchMemCfg({ enabled: !memCfg.enabled })}
          >
            {memCfg.enabled ? '记忆已开' : '记忆已关'}
          </button>
          <Button small variant="soft" disabled={compiling || activeItems.length === 0} onClick={() => void handleCompile()}>
            {compiling ? '汇编中…' : '立即汇编'}
          </Button>
        </div>

        {scopes.length > 1 && (
          <div className="pp-tags-wrap">
            {scopes.map((sc) => (
              <button
                key={sc}
                type="button"
                className={`pp-mini-btn${scope === sc ? ' on' : ''}`}
                onClick={() => {
                  setScope(sc);
                  setEditingId(null);
                  setEditingSummary(false);
                }}
              >
                {scopeDisplayName(sc, petNames)}
              </button>
            ))}
          </div>
        )}

        <div className="pp-ss-tabs" role="tablist">
          {([
            ['overview', `画像总览${pendingItems.length + meta.conflicts.length > 0 ? `(${pendingItems.length + meta.conflicts.length})` : ''}`],
            ['items', `记忆清单(${activeItems.length})`],
            ['inspect', '体检与设置'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`pp-ss-tab${tab === id ? ' is-active' : ''}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Tab 1: 画像总览 + 待审收件箱 + 矛盾审校 */}
      {tab === 'overview' && (
        <div className="pp-stack">
          {pendingItems.length > 0 && (
            <div className="pp-card pp-stack">
              <div className="pp-card-title">待审核新记忆（{pendingItems.length}）</div>
              <div className="pp-muted pp-small">后台反思提取到的候选项，点「采纳」后才会参与对话注入。</div>
              {pendingItems.map((it) => (
                <div key={it.id} className="pp-mem-item">
                  <div className="pp-mem-head">
                    <span className="pp-mem-badge is-warn">{MEMORY_KIND_LABELS[it.kind]}</span>
                    <span className="pp-muted pp-small">{relativeTime(it.createdAt)}</span>
                  </div>
                  <div className="pp-mem-text">{it.text}</div>
                  {it.reason && <div className="pp-muted pp-small">理由：{it.reason}</div>}
                  <div className="pp-row pp-wrap-row">
                    <Button small variant="primary" onClick={() => void app.approveMemoryItem(it.id)}>
                      采纳
                    </Button>
                    <Button small variant="ghost" onClick={() => void app.rejectMemoryItem(it.id)}>
                      忽略
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {meta.conflicts.length > 0 && (
            <div className="pp-card pp-stack">
              <div className="pp-card-title">矛盾待确认（{meta.conflicts.length}）</div>
              <div className="pp-muted pp-small">汇编时发现两条互相冲突的记忆，请选择保留哪一条（另一条将标记为已替代，可随时恢复）。</div>
              {meta.conflicts.map((c) => (
                <div key={c.id} className="pp-mem-item">
                  <div className="pp-muted pp-small">冲突说明：{c.note}</div>
                  <div className="pp-mem-conflict-box">
                    <div><strong>A：</strong>{c.aText}</div>
                    <div><strong>B：</strong>{c.bText}</div>
                  </div>
                  <div className="pp-row pp-wrap-row">
                    <Button small variant="soft" onClick={() => void app.resolveMemoryConflict(scope, c.id, 'keepA')}>
                      保留 A
                    </Button>
                    <Button small variant="soft" onClick={() => void app.resolveMemoryConflict(scope, c.id, 'keepB')}>
                      保留 B
                    </Button>
                    <Button small variant="ghost" onClick={() => void app.resolveMemoryConflict(scope, c.id, 'dismiss')}>
                      忽略提示
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">AI 画像总览</div>
                <div className="pp-muted pp-small">
                  放入 system 静态层保缓存命中
                  {meta.lastCompileAt ? ` · 上次汇编 ${relativeTime(meta.lastCompileAt)}` : ''}
                  {meta.summaryDirty ? ' · 有变更待重编' : ''}
                </div>
              </div>
              {!editingSummary ? (
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    setSummaryDraft(meta.summary);
                    setEditingSummary(true);
                  }}
                >
                  编辑
                </button>
              ) : (
                <button type="button" className="pp-mini-btn" onClick={() => setEditingSummary(false)}>
                  取消
                </button>
              )}
            </div>

            {editingSummary ? (
              <div className="pp-stack">
                <textarea
                  className="pp-input pp-input-block pp-area"
                  rows={8}
                  value={summaryDraft}
                  onChange={(e) => setSummaryDraft(e.target.value)}
                  placeholder="输入或修改结构化用户画像总览…"
                />
                <div className="pp-row">
                  <Button
                    small
                    variant="primary"
                    onClick={() => {
                      void app.saveManualMemorySummary(scope, summaryDraft).then(() => setEditingSummary(false));
                    }}
                  >
                    保存总览
                  </Button>
                </div>
              </div>
            ) : meta.summary ? (
              <pre className="pp-mem-pre">{meta.summary}</pre>
            ) : (
              <div className="pp-muted pp-small">
                暂无编译总览（新增满 5 条记忆后自动汇编，也可点右上角「立即汇编」手动生成；当前自动降级为最新快照保底注入）。
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: 结构化记忆清单 */}
      {tab === 'items' && (
        <div className="pp-stack">
          {/* 快速添加卡片 */}
          <div className="pp-card pp-stack">
            <div className="pp-card-title">新增长期记忆</div>
            <textarea
              className="pp-input pp-input-block pp-area"
              rows={2}
              value={newText}
              onChange={(e) => setNewText(e.target.value)}
              placeholder="例如：回答尽量简短直给 / 我常住杭州 / 别使用花哨表情…"
            />
            <div className="pp-row pp-wrap-row">
              <select
                className="pp-input pp-mem-select"
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as MemoryKind)}
                aria-label="记忆分类"
              >
                {KIND_OPTIONS.map((k) => (
                  <option key={k} value={k}>
                    {MEMORY_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={`pp-mini-btn${newPinned || newKind === 'rule' ? ' on' : ''}`}
                onClick={() => setNewPinned((v) => !v)}
              >
                {newPinned || newKind === 'rule' ? '已置顶' : '置顶规则'}
              </button>
              <span className="pp-grow" />
              <Button small variant="primary" disabled={!newText.trim()} onClick={() => void handleAdd()}>
                添加
              </Button>
            </div>
          </div>

          {/* 搜索与分类筛选 */}
          <div className="pp-card pp-stack">
            <input
              className="pp-input pp-input-block"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索记忆正文、实体或理由…"
              aria-label="搜索记忆"
            />
            <div className="pp-tags-wrap">
              <button
                type="button"
                className={`pp-mini-btn${kindFilter === 'all' ? ' on' : ''}`}
                onClick={() => setKindFilter('all')}
              >
                全部活跃
              </button>
              {KIND_OPTIONS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`pp-mini-btn${kindFilter === k ? ' on' : ''}`}
                  onClick={() => setKindFilter(k)}
                >
                  {MEMORY_KIND_LABELS[k]}
                </button>
              ))}
              <button
                type="button"
                className={`pp-mini-btn${kindFilter === 'inactive' ? ' on' : ''}`}
                onClick={() => setKindFilter('inactive')}
              >
                已替代/归档
              </button>
            </div>

            {filteredItems.length === 0 ? (
              <div className="pp-muted pp-small">当前筛选条件下暂无记忆条目。</div>
            ) : (
              <div className="pp-stack">
                {filteredItems.map((it) => {
                  const isEditing = editingId === it.id;
                  const layer = allocById.get(it.id);
                  return (
                    <div key={it.id} className="pp-mem-item">
                      <div className="pp-mem-head">
                        <span className="pp-mem-badge">{MEMORY_KIND_LABELS[it.kind]}</span>
                        {layer && <span className={`pp-mem-badge ${layerTone(layer)}`}>{layer}</span>}
                        {it.hitCount > 0 && <span className="pp-muted pp-small">召回 {it.hitCount} 次</span>}
                        <span className="pp-grow" />
                        <span className="pp-muted pp-small">{relativeTime(it.updatedAt)}</span>
                      </div>

                      {isEditing ? (
                        <div className="pp-stack">
                          <textarea
                            className="pp-input pp-input-block pp-area"
                            rows={3}
                            value={editText}
                            onChange={(e) => setEditText(e.target.value)}
                          />
                          <div className="pp-row pp-wrap-row">
                            <select
                              className="pp-input pp-mem-select"
                              value={editKind}
                              onChange={(e) => setEditKind(e.target.value as MemoryKind)}
                            >
                              {KIND_OPTIONS.map((k) => (
                                <option key={k} value={k}>
                                  {MEMORY_KIND_LABELS[k]}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className={`pp-mini-btn${editPinned ? ' on' : ''}`}
                              onClick={() => setEditPinned((v) => !v)}
                            >
                              {editPinned ? '已置顶' : '置顶'}
                            </button>
                          </div>
                          <div className="pp-row pp-wrap-row">
                            <Button small variant="primary" onClick={() => void saveEdit()}>
                              保存
                            </Button>
                            <Button small variant="ghost" onClick={() => setEditingId(null)}>
                              取消
                            </Button>
                            <span className="pp-grow" />
                            {confirmDeleteId === it.id ? (
                              <button
                                type="button"
                                className="pp-mini-btn danger"
                                onClick={() => {
                                  void app.forgetMemoryItem(it.id, true).then(() => {
                                    setEditingId(null);
                                    setConfirmDeleteId(null);
                                  });
                                }}
                              >
                                确认永久删除
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="pp-mini-btn danger"
                                onClick={() => setConfirmDeleteId(it.id)}
                              >
                                删除条目
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="pp-mem-text">{it.text}</div>
                          {it.reason && <div className="pp-muted pp-small">来源说明：{it.reason}</div>}
                          <div className="pp-row pp-wrap-row">
                            {it.status === 'active' && (
                              <button
                                type="button"
                                className={`pp-mini-btn${it.pinned ? ' on' : ''}`}
                                onClick={() => void app.updateMemoryItem(it.id, { pinned: !it.pinned })}
                              >
                                {it.pinned ? '取消置顶' : '置顶'}
                              </button>
                            )}
                            {(it.status === 'superseded' || it.status === 'archived') && (
                              <button
                                type="button"
                                className="pp-mini-btn"
                                onClick={() => void app.restoreMemoryItem(it.id)}
                              >
                                恢复生效
                              </button>
                            )}
                            <button type="button" className="pp-mini-btn" onClick={() => startEdit(it)}>
                              编辑
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 3: 注入体检 + 配置 + 活动日志 */}
      {tab === 'inspect' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-card-title">实时注入体检</div>
            <div className="pp-muted pp-small">
              输入一句模拟提问，查看下一轮实际发送的静态缓存层（放 system）与动态召回层（合并进当轮 user），验证是否命中与 Token 占用。
            </div>
            <input
              className="pp-input pp-input-block"
              value={testPrompt}
              onChange={(e) => setTestPrompt(e.target.value)}
              placeholder="输入一句测试问题，测试自动召回命中…"
            />
            <div className="pp-muted pp-small">
              静态层 {preview.staticChars} 字 · 动态层 {preview.dynamicChars} 字 · 总估算约 {preview.estimatedTokens} tokens
            </div>
            {preview.staticText ? (
              <details open>
                <summary className="pp-small">静态层（system 尾部 · 保 Prompt Cache）</summary>
                <pre className="pp-mem-pre">{preview.staticText}</pre>
              </details>
            ) : (
              <div className="pp-muted pp-small">静态层为空</div>
            )}
            {preview.dynamicText ? (
              <details open>
                <summary className="pp-small">动态层（当轮新增 + 相关召回）</summary>
                <pre className="pp-mem-pre">{preview.dynamicText}</pre>
              </details>
            ) : (
              <div className="pp-muted pp-small">动态层为空（无未汇编新增且本句未命中额外召回）</div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-card-title">记忆引擎设置</div>
            <div className="pp-row pp-wrap-row">
              <button
                type="button"
                className={`pp-mini-btn${memCfg.reflectOn ? ' on' : ''}`}
                onClick={() => patchMemCfg({ reflectOn: !memCfg.reflectOn })}
              >
                对话后自动反思：{memCfg.reflectOn ? '开' : '关'}
              </button>
              <button
                type="button"
                className={`pp-mini-btn${memCfg.reviewMode ? ' on' : ''}`}
                onClick={() => patchMemCfg({ reviewMode: !memCfg.reviewMode })}
              >
                审核模式：{memCfg.reviewMode ? '先待审' : '静默入库'}
              </button>
              <button
                type="button"
                className={`pp-mini-btn${memCfg.summaryOn ? ' on' : ''}`}
                onClick={() => patchMemCfg({ summaryOn: !memCfg.summaryOn })}
              >
                画像自动汇编：{memCfg.summaryOn ? '开' : '关'}
              </button>
            </div>

            <Field label="记忆辅助模型（反思与汇编）" hint="建议选便宜快速的轻量模型；留空则复用当前主对话模型。">
              <select
                className="pp-input pp-input-block"
                value={memCfg.modelOverride}
                onChange={(e) => patchMemCfg({ modelOverride: e.target.value })}
              >
                <option value="">跟随当前会话默认模型</option>
                {modelChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>

            <div className="pp-row pp-wrap-row">
              <Field label="注入字符上限" hint="全量模式总预算">
                <input
                  type="number"
                  className="pp-input pp-mem-num"
                  min={600}
                  max={16000}
                  step={200}
                  value={memCfg.injectLimit}
                  onChange={(e) => patchMemCfg({ injectLimit: Number(e.target.value) || 4200 })}
                />
              </Field>
              <Field label="经历类有效期（天）" hint="命中召回自动续期">
                <input
                  type="number"
                  className="pp-input pp-mem-num"
                  min={1}
                  max={365}
                  value={memCfg.episodeTtlDays}
                  onChange={(e) => patchMemCfg({ episodeTtlDays: Number(e.target.value) || 14 })}
                />
              </Field>
            </div>
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-card-title">最近活动日志（可一键撤销）</div>
            {meta.history.length === 0 ? (
              <div className="pp-muted pp-small">暂无后台反思或汇编记录。</div>
            ) : (
              [...meta.history].reverse().map((h) => {
                const canUndo =
                  !h.undone && ((h.addedIds?.length ?? 0) > 0 || (h.supersededIds?.length ?? 0) > 0);
                return (
                  <div key={h.id} className="pp-row pp-wrap-row pp-mem-log-row">
                    <span className={`pp-mem-badge ${h.ok ? 'is-static' : 'is-warn'}`}>
                      {h.kind === 'reflect' ? '反思' : h.kind === 'compile' ? '汇编' : '变更'}
                    </span>
                    <span className="pp-grow pp-small">
                      {h.detail}
                      {h.undone ? '（已撤销）' : ''}
                    </span>
                    <span className="pp-muted pp-small">{relativeTime(h.at)}</span>
                    {canUndo && (
                      <button
                        type="button"
                        className="pp-mini-btn"
                        onClick={() => void app.undoMemoryHistory(scope, h.id)}
                      >
                        撤销
                      </button>
                    )}
                  </div>
                );
              })
            )}

            <div className="pp-row pp-mem-danger-zone">
              <span className="pp-muted pp-small pp-grow">危险操作：清空当前作用域全部记忆与总览</span>
              {confirmClear ? (
                <div className="pp-row">
                  <Button small variant="ghost" onClick={() => setConfirmClear(false)}>
                    取消
                  </Button>
                  <button
                    type="button"
                    className="pp-mini-btn danger"
                    onClick={() => {
                      void app.clearMemoryScope(scope).then(() => setConfirmClear(false));
                    }}
                  >
                    确认清空
                  </button>
                </div>
              ) : (
                <button type="button" className="pp-mini-btn danger" onClick={() => setConfirmClear(true)}>
                  <Icon name="x" size={12} /> 清空当前作用域
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
