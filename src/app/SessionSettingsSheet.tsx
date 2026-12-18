/**
 * 会话设置统一上拉面板（SessionSettingsSheet）：
 * 收口原本散落在输入框工具栏的所有低频/中频控制，按 4 个清晰标签页组织：
 * 1. 模型（供应商 → 多模型选择、能力徽章、思考强度、会话级模型锁）
 * 2. 提示·输入（提示词档位、多标签提示词、快捷短语、回车发送、全屏编辑）
 * 3. 执行·权限（AI 自主权限档位 strict/balanced/yolo、长任务、小说流、停靠位、能力速览）
 * 4. 队列·导出（本会话待发队列、导出 Markdown、工作台入口）
 */
import { useEffect, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import {
  getProviderModels,
  resolveActiveModel,
  type AutonomyMode,
  type PromptMode,
  type StageDockPos,
} from '../core/settings.ts';
import { formatTokenCount } from '../core/model-catalog.ts';
import { newId } from '../core/sessions.ts';
import { STUDY_STYLE_META, type StudyStyle } from '../core/study.ts';
import { DEFAULT_FOLLOWUP_TEMPLATE } from '../core/followup.ts';
import type { ThinkingEffort } from '../core/types.ts';
import { Button, Icon, Sheet, Toggle } from './ui.tsx';

type TabId = 'model' | 'prompt' | 'exec' | 'queue';

const EFFORT_OPTIONS: Array<{ id: ThinkingEffort | ''; label: string }> = [
  { id: '', label: '默认' },
  { id: 'off', label: '关闭' },
  { id: 'minimal', label: '极轻' },
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'max', label: '极高' },
];

const AUTONOMY_OPTIONS: Array<{ id: AutonomyMode; label: string; desc: string }> = [
  { id: 'strict', label: '保守', desc: '改配置/装插件/电脑写操作均先确认' },
  { id: 'balanced', label: '标准', desc: '记忆/预览/面板直通，关键写操作确认' },
  { id: 'yolo', label: '自由', desc: 'AI 自主改配置、热部署插件、电脑全自动' },
];

const PROMPT_MODES: Array<{ id: PromptMode; label: string; desc: string }> = [
  { id: 'full', label: '标准', desc: '完整能力与系统提示' },
  { id: 'compact', label: '精简', desc: '精简提示词与记忆' },
  { id: 'bare', label: '极简', desc: '零内置提示与工具' },
];

export function SessionSettingsSheet({
  onClose,
  onInsertPhrase,
  onOpenExpand,
}: {
  onClose: () => void;
  onInsertPhrase: (phrase: string) => void;
  onOpenExpand: () => void;
}): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const sessions = useStore(app.store, (s) => s.sessions);
  const queued = useStore(app.store, (s) => s.queuedTexts);
  const novelState = useStore(app.store, (s) => s.novelState);
  const studyActive = useStore(app.store, (s) => s.studyActive);

  const tab = useStore(app.store, (s) => s.sessionSettingsTab);
  const setTab = (next: TabId): void => app.openSessionSettings(next);
  const [lockMode, setLockMode] = useState<'session' | 'global'>(() => (sessionId ? 'session' : 'global'));
  useEffect(() => {
    if (!sessionId) setLockMode('global');
  }, [sessionId]);
  const [newTagName, setNewTagName] = useState('');
  const [newTagText, setNewTagText] = useState('');
  const [newPhrase, setNewPhrase] = useState('');
  const [followupAdvOpen, setFollowupAdvOpen] = useState(false);

  const patchFollowup = (patch: Partial<typeof settings.followup>): void => {
    app.updateSettings((s) => ({ ...s, followup: { ...s.followup, ...patch } }));
  };
  const enabledProviders = settings.providers.filter((p) => p.enabled !== false && !!p.baseUrl.trim());
  const followupModelDesc =
    settings.followup.providerId && settings.followup.modelId
      ? `专用模型：${settings.followup.modelId}`
      : '随回复同出（零额外等待）';

  const curMeta = sessions.find((s) => s.id === sessionId);
  const resolved = resolveActiveModel(settings, curMeta?.modelRef, curMeta?.providerId);
  const isLocked = !!(curMeta?.modelRef || curMeta?.providerId);

  const pickModel = (providerId: string, modelId: string, effort?: ThinkingEffort | null, toastMsg?: string): void => {
    const ref = { providerId, modelId, ...(effort ? { effort } : {}) };
    if (lockMode === 'session' && sessionId) {
      void app.lockSessionModel(sessionId, ref);
      app.toast(toastMsg ?? `本会话已切换为 ${modelId}`, 'info');
    } else {
      app.updateSettings((s) => ({
        ...s,
        activeProvider: providerId,
        activeModelRef: ref,
        providers: s.providers.map((p) => (p.id === providerId ? { ...p, activeModel: modelId, model: modelId } : p)),
      }));
      app.toast(toastMsg ?? `全局默认已切换为 ${modelId}`, 'info');
    }
  };

  const setEffort = (effort: ThinkingEffort | ''): void => {
    if (!resolved) return;
    const label = EFFORT_OPTIONS.find((o) => o.id === effort)?.label ?? effort;
    pickModel(resolved.provider.id, resolved.model.id, effort || null, `思考强度已设为「${label}」`);
  };

  const toggleTag = (id: string): void => {
    const ids = settings.activePromptTagIds.includes(id)
      ? settings.activePromptTagIds.filter((x) => x !== id)
      : [...settings.activePromptTagIds, id];
    app.updateSettings({ activePromptTagIds: ids });
  };

  const addTag = (): void => {
    const name = newTagName.trim();
    if (!name) return;
    const id = newId('pt');
    app.updateSettings({
      promptTags: [...settings.promptTags, { id, name, text: newTagText.trim() }],
      activePromptTagIds: [...settings.activePromptTagIds, id],
    });
    setNewTagName('');
    setNewTagText('');
  };

  const exportMd = (): void => {
    if (!sessionId) return;
    const meta = sessions.find((x) => x.id === sessionId);
    void app
      .exportSessionMarkdown(sessionId)
      .then((md) => {
        const safe = (meta?.title ?? '会话').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
        const name = `${safe}.md`;
        return app.saveTextFile(name, 'text/markdown', md).then((saved) => {
          if (!saved) {
            const blob = new Blob([md], { type: 'text/markdown' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 4000);
          }
          app.toast('已导出 Markdown', 'info');
        });
      })
      .catch((e) => app.toast(`导出失败：${app.errorText(e)}`, 'error'));
  };

  return (
    <Sheet title="会话设置" onClose={onClose}>
      <div className="pp-ss-tabs" role="tablist">
        {([
          ['model', '模型'],
          ['prompt', '提示·输入'],
          ['exec', '执行·权限'],
          ['queue', `队列${queued.length ? `(${queued.length})` : ''}`],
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

      {tab === 'model' && (
        <div className="pp-stack">
          <div className="pp-row">
            <div className="pp-seg">
              <button
                type="button"
                className={lockMode === 'session' ? 'is-on' : ''}
                disabled={!sessionId}
                onClick={() => setLockMode('session')}
              >
                仅本会话
              </button>
              <button
                type="button"
                className={lockMode === 'global' ? 'is-on' : ''}
                onClick={() => setLockMode('global')}
              >
                全局默认
              </button>
            </div>
            {isLocked && sessionId && (
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => {
                  void app.lockSessionModel(sessionId, null);
                  app.toast('已恢复跟随全局默认模型', 'info');
                }}
              >
                解除会话锁
              </button>
            )}
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => {
                onClose();
                app.openSettings('models');
              }}
            >
              管理供应商
            </button>
          </div>

          {resolved?.model.capabilities.thinking && (
            <div className="pp-ss-block">
              <div className="pp-ss-label">思考强度</div>
              <div className="pp-dock-pos-row">
                {EFFORT_OPTIONS.map((o) => {
                  const cur = resolved.effort ?? '';
                  return (
                    <button
                      key={o.id || 'default'}
                      type="button"
                      className={`pp-mini-btn${cur === o.id ? ' on' : ''}`}
                      onClick={() => setEffort(o.id)}
                    >
                      {o.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {settings.providers.length === 0 ? (
            <div className="pp-card pp-muted">
              还没有模型服务，点右上角「管理供应商」添加（支持一供应商配多个模型）。
            </div>
          ) : (
            <div className="pp-stack">
              {settings.providers.map((p) => {
                const models = getProviderModels(p).filter((m) => m.kind !== 'image');
                if (!models.length) return null;
                return (
                  <div key={p.id} className="pp-ss-provider">
                    <div className="pp-ss-provider-head">
                      <strong>{p.name || '未命名服务'}</strong>
                      <span className="pp-muted pp-small">{models.length} 个模型</span>
                    </div>
                    <div className="pp-stack">
                      {models.map((m) => {
                        const isCur = resolved?.provider.id === p.id && resolved?.model.id === m.id;
                        const c = m.capabilities;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            className={`pp-sheet-item${isCur ? ' on' : ''}`}
                            onClick={() => pickModel(p.id, m.id, isCur ? resolved?.effort : null)}
                          >
                            <span className="pp-ss-model-name">
                              <span>{m.label || m.id}</span>
                              {m.label && m.label !== m.id && <span className="pp-muted pp-small">{m.id}</span>}
                            </span>
                            <span className="pp-cap-badges">
                              {c.vision && <span className="pp-cap-badge">图</span>}
                              {c.tools && <span className="pp-cap-badge">工</span>}
                              {c.thinking && <span className="pp-cap-badge">思</span>}
                              <span className="pp-cap-badge muted">{formatTokenCount(c.maxInputTokens)}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'prompt' && (
        <div className="pp-stack">
          <div className="pp-ss-block">
            <div className="pp-ss-label">提示词档位</div>
            <div className="pp-ss-grid3">
              {PROMPT_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`pp-ss-cardbtn${settings.promptMode === m.id ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ promptMode: m.id })}
                >
                  <strong>{m.label}</strong>
                  <span>{m.desc}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="pp-row pp-card">
            <div className="pp-grow">
              <div className="pp-card-title">回车直接发送</div>
              <div className="pp-muted pp-small">关闭后回车换行，Ctrl/Cmd+Enter 发送</div>
            </div>
            <Toggle on={settings.enterToSend} onChange={(v) => app.updateSettings({ enterToSend: v })} />
          </div>

          <div className="pp-card pp-stack" data-testid="followup-settings-card">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">继续对话建议</div>
                <div className="pp-muted pp-small">回复后生成下一步提示词（点字填入，点箭头直发）</div>
              </div>
              <Toggle
                on={settings.followup.enabled}
                onChange={(v) => patchFollowup({ enabled: v })}
              />
            </div>

            {settings.followup.enabled && (
              <>
                <div className="pp-row">
                  <span className="pp-muted pp-small pp-grow">
                    模型：{followupModelDesc}
                    {settings.followup.template.trim() ? ' · 已自定义模板' : ''}
                  </span>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    data-testid="followup-adv-toggle"
                    onClick={() => setFollowupAdvOpen((v) => !v)}
                  >
                    {followupAdvOpen ? '收起' : '模型与模板'}
                  </button>
                </div>

                {followupAdvOpen && (
                  <div className="pp-stack" data-testid="followup-adv-box">
                    <div className="pp-ss-label">生成方式与模型（默认随主回复顺带同出，0 等待秒出）</div>
                    <select
                      className="pp-input pp-input-block"
                      data-testid="followup-model-select"
                      value={
                        settings.followup.providerId && settings.followup.modelId
                          ? `${settings.followup.providerId}::${settings.followup.modelId}`
                          : ''
                      }
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) return patchFollowup({ providerId: '', modelId: '' });
                        const [pid, mid] = v.split('::');
                        patchFollowup({ providerId: pid, modelId: mid });
                      }}
                    >
                      <option value="">随主回复顺带同出（最快 · 零额外等待）</option>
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

                    <div className="pp-row">
                      <span className="pp-ss-label pp-grow">生成要求模板（支持 {'{{context}}'} / {'{{persona}}'}）</span>
                      {settings.followup.template.trim() && (
                        <button
                          type="button"
                          className="pp-mini-btn"
                          onClick={() => patchFollowup({ template: '' })}
                        >
                          恢复默认
                        </button>
                      )}
                    </div>
                    <textarea
                      className="pp-mini-ta"
                      data-testid="followup-template-input"
                      rows={4}
                      value={settings.followup.template}
                      onChange={(e) => patchFollowup({ template: e.target.value })}
                      placeholder={DEFAULT_FOLLOWUP_TEMPLATE}
                    />
                  </div>
                )}
              </>
            )}
          </div>

          <div className="pp-row">
            <Button small variant="soft" onClick={() => { onClose(); onOpenExpand(); }}>
              <Icon name="maximize" size={14} /> 全屏编写长消息
            </Button>
          </div>

          <div className="pp-ss-block">
            <div className="pp-row">
              <span className="pp-ss-label pp-grow">多标签提示词（点击组合点亮）</span>
              {settings.activePromptTagIds.length > 0 && (
                <button type="button" className="pp-mini-btn" onClick={() => app.updateSettings({ activePromptTagIds: [] })}>
                  全熄
                </button>
              )}
            </div>
            <div className="pp-tags-wrap">
              {settings.promptTags.length === 0 && <span className="pp-muted pp-small">暂无标签，在下方新增。</span>}
              {settings.promptTags.map((t) => {
                const idx = settings.activePromptTagIds.indexOf(t.id);
                const on = idx >= 0;
                return (
                  <div key={t.id} className={`pp-tag-pill${on ? ' on' : ''}`}>
                    <button type="button" className="pp-tag-btn" onClick={() => toggleTag(t.id)}>
                      {on ? `#${idx + 1} ` : '+ '}
                      {t.name}
                    </button>
                    <button
                      type="button"
                      className="pp-tag-del"
                      onClick={() =>
                        app.updateSettings({
                          promptTags: settings.promptTags.filter((x) => x.id !== t.id),
                          activePromptTagIds: settings.activePromptTagIds.filter((x) => x !== t.id),
                        })
                      }
                    >
                      删
                    </button>
                  </div>
                );
              })}
            </div>
            <div className="pp-stack" style={{ marginTop: 6 }}>
              <input className="pp-mini-in" value={newTagName} onChange={(e) => setNewTagName(e.target.value)} placeholder="新标签名（如 写作风格 / 严谨模式）" />
              <textarea className="pp-mini-ta" rows={2} value={newTagText} onChange={(e) => setNewTagText(e.target.value)} placeholder="提示词正文" />
              <button type="button" className="pp-mini-btn on" disabled={!newTagName.trim()} onClick={addTag}>
                新增并点亮
              </button>
            </div>
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">快捷短语（点一下插入输入框）</div>
            <div className="pp-tags-wrap">
              {settings.quickPhrases.map((p, i) => (
                <div key={`${p}-${i}`} className="pp-tag-pill">
                  <button
                    type="button"
                    className="pp-tag-btn"
                    onClick={() => {
                      onInsertPhrase(p);
                      onClose();
                    }}
                  >
                    {p}
                  </button>
                  <button
                    type="button"
                    className="pp-tag-del"
                    onClick={() => app.updateSettings({ quickPhrases: settings.quickPhrases.filter((_, j) => j !== i) })}
                  >
                    删
                  </button>
                </div>
              ))}
            </div>
            <div className="pp-row" style={{ marginTop: 6 }}>
              <input className="pp-mini-in pp-grow" value={newPhrase} onChange={(e) => setNewPhrase(e.target.value)} placeholder="新增快捷短语…" />
              <button
                type="button"
                className="pp-mini-btn on"
                disabled={!newPhrase.trim()}
                onClick={() => {
                  app.updateSettings({ quickPhrases: [...settings.quickPhrases, newPhrase.trim()] });
                  setNewPhrase('');
                }}
              >
                添加
              </button>
            </div>
          </div>
        </div>
      )}

      {tab === 'exec' && (
        <div className="pp-stack">
          <div className="pp-ss-block">
            <div className="pp-ss-label">AI 自主操作自由度</div>
            <div className="pp-ss-grid3">
              {AUTONOMY_OPTIONS.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className={`pp-ss-cardbtn${settings.autonomyMode === o.id ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ autonomyMode: o.id })}
                >
                  <strong>{o.label}</strong>
                  <span>{o.desc}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="pp-card pp-row">
            <div className="pp-grow">
              <div className="pp-card-title">长任务模式</div>
              <div className="pp-muted pp-small">轮数至少 {settings.runtime.longRunMinSteps} 步、操作免逐条确认</div>
            </div>
            <Toggle on={settings.longRun} onChange={(v) => app.updateSettings({ longRun: v })} />
          </div>

          <div className="pp-ss-block">
            <div className="pp-card pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">共视可玩带学模式</div>
                <div className="pp-muted pp-small">上下专注分屏：唯一互动演播台 + 共视共操私教</div>
              </div>
              <Toggle
                on={studyActive}
                onChange={(v) => app.toggleStudyMode(v)}
              />
            </div>
            <div className="pp-dock-pos-row" style={{ marginTop: 6 }}>
              {(['explore', 'socratic', 'story'] as StudyStyle[]).map((st) => (
                <button
                  key={st}
                  type="button"
                  className={`pp-mini-btn${settings.study.style === st ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ study: { ...settings.study, style: st } })}
                >
                  {STUDY_STYLE_META[st].label}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-card pp-row">
            <div className="pp-grow">
              <div className="pp-card-title">无限小说流自动续写</div>
              <div className="pp-muted pp-small">{novelState.running ? `运行中：已续写 ${novelState.done} 段` : '每轮回复结束后自动续写并推送场景图'}</div>
            </div>
            <Toggle
              on={settings.novel.enabled}
              onChange={(v) => {
                app.updateSettings({ novel: { ...settings.novel, enabled: v } });
                if (!v) app.stopNovel(sessionId);
              }}
            />
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">停靠面板位置（StageDock）</div>
            <div className="pp-dock-pos-row">
              {([
                ['hidden', '隐藏'],
                ['top', '顶部'],
                ['aboveInput', '底栏'],
                ['floating', '悬浮'],
                ['background', '背景'],
              ] as Array<[StageDockPos, string]>).map(([pos, label]) => (
                <button
                  key={pos}
                  type="button"
                  className={`pp-mini-btn${settings.galleryDock.position === pos ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ galleryDock: { ...settings.galleryDock, position: pos, collapsed: false } })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-row">
            <Button small variant="soft" onClick={() => { onClose(); app.openSettings('capabilities'); }}>
              能力开关
            </Button>
            <Button small variant="soft" onClick={() => { onClose(); app.openSettings('plugins'); }}>
              插件管理
            </Button>
            <Button small variant="soft" onClick={() => { onClose(); app.openPanelHub('map'); }}>
              打开工作台面板
            </Button>
          </div>
        </div>
      )}

      {tab === 'queue' && (
        <div className="pp-stack">
          <div className="pp-ss-block">
            <div className="pp-row">
              <span className="pp-ss-label pp-grow">本会话待发队列（{queued.length}）</span>
              {queued.length > 0 && (
                <button type="button" className="pp-mini-btn danger" onClick={() => app.clearQueue(sessionId)}>
                  清空
                </button>
              )}
            </div>
            {queued.length === 0 ? (
              <div className="pp-muted pp-small">当前会话流式回复时发送的文字会排队在这里，结束后按序发出。</div>
            ) : (
              <div className="pp-stack">
                {queued.map((t, i) => (
                  <div key={`${i}-${t.slice(0, 10)}`} className="pp-card pp-small">
                    #{i + 1} {t}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pp-row">
            <Button small variant="soft" disabled={!sessionId} onClick={exportMd}>
              <Icon name="download" size={14} /> 导出本会话 Markdown
            </Button>
          </div>
        </div>
      )}
    </Sheet>
  );
}
