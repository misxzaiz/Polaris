/**
 * 会话设置统一上拉面板（SessionSettingsSheet，极简 2 栏纯会话版）：
 * 只保留「此刻这条对话怎么跑」的高频控制，告别与全局应用设置的重复混装：
 * 1. 模型与思考（仅本会话 / 全局默认、思考强度、按供应商选模型）
 * 2. 对话与模式（待发队列[条件]、电脑专注与工作区[在线时]、对话模式单选[常规/带学/小说流]、提示词档位与标签点亮、AI 权限、压缩与导出）
 */
import { useEffect, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import {
  getProviderModels,
  resolveActiveModel,
  type AutonomyMode,
  type PromptMode,
} from '../core/settings.ts';
import { formatTokenCount } from '../core/model-catalog.ts';
import { STUDY_STYLE_META, type StudyStyle } from '../core/study.ts';
import { AUTO_FLOW_PRESETS, type AutoFlowPreset, type AutoFlowTriggerMode } from '../core/auto-flow.ts';
import { POLISH_DIRECTIONS, type PolishDirection } from '../core/promptPolish.ts';
import type { ThinkingEffort } from '../core/types.ts';
import { Button, Field, Icon, Sheet, Toggle } from './ui.tsx';

type ActiveTab = 'model' | 'session' | 'prompt';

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
  { id: 'strict', label: '保守', desc: '写操作与改配置均先确认' },
  { id: 'balanced', label: '标准', desc: '常用直通，关键写操作确认' },
  { id: 'yolo', label: '自由', desc: '全自动放行，免逐条确认' },
];

const PROMPT_MODES: Array<{ id: PromptMode; label: string; desc: string }> = [
  { id: 'full', label: '标准', desc: '完整能力与系统提示' },
  { id: 'compact', label: '精简', desc: '精简提示词与记忆' },
  { id: 'bare', label: '极简', desc: '零内置提示与工具' },
];

export function SessionSettingsSheet({
  onClose,
  draftText,
}: {
  onClose: () => void;
  draftText: string;
}): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const sessions = useStore(app.store, (s) => s.sessions);
  const queued = useStore(app.store, (s) => s.queuedTexts);
  const novelState = useStore(app.store, (s) => s.novelState);
  const studyActive = useStore(app.store, (s) => s.studyActive);
  const computerAvailable = useStore(app.store, (s) => s.capStatus.computer?.available === true);
  const computerInfo = useStore(app.store, (s) => s.capStatus.computer?.info ?? null);
  const workMode = useStore(app.store, (s) => s.activeWorkMode);
  const activeWs = useStore(app.store, (s) => s.activeComputerWorkspace);

  const rawTab = useStore(app.store, (s) => s.sessionSettingsTab);
  const tab: ActiveTab = rawTab === 'model' || rawTab === 'prompt' ? rawTab : 'session';
  const setTab = (next: ActiveTab): void => app.openSessionSettings(next);

  const [lockMode, setLockMode] = useState<'session' | 'global'>(() => (sessionId ? 'session' : 'global'));
  const [traceOpen, setTraceOpen] = useState(false);
  useEffect(() => {
    if (!sessionId) setLockMode('global');
  }, [sessionId]);

  // 提示词润色（prompt tab）：原文快照可编辑；结果走版本栈（history + cursor），确认后才回填。
  const polishCfg = settings.polish;
  const [polishSource, setPolishSource] = useState(draftText);
  const [polishDirection, setPolishDirection] = useState<PolishDirection>(
    (polishCfg.direction as PolishDirection) || 'structured',
  );
  const [polishIterations, setPolishIterations] = useState(polishCfg.iterations);
  const [polishHistory, setPolishHistory] = useState<string[]>([]);
  const [polishCursor, setPolishCursor] = useState(-1);
  const [polishing, setPolishing] = useState(false);
  const polishResult = polishCursor >= 0 ? polishHistory[polishCursor] ?? '' : '';
  const polishDisabled = !polishSource.trim() || polishSource.trim().startsWith('/') || polishing;

  // 供应商 + 模型下拉选项（复刻 ChatRoomConfigSheet 的现成写法）
  const polishModelChoices: Array<{ value: string; label: string }> = [];
  for (const p of settings.providers) {
    if (!p.enabled) continue;
    for (const m of getProviderModels(p)) {
      polishModelChoices.push({ value: `${p.id}::${m.id}`, label: `${p.name || p.id} / ${m.label || m.id}` });
    }
  }
  const polishModelVal = (polishCfg.providerId && polishCfg.modelId)
    ? `${polishCfg.providerId}::${polishCfg.modelId}`
    : '';

  const updatePolishCfg = (patch: Partial<typeof polishCfg>, hint?: string): void => {
    app.updateSettings({ polish: { ...polishCfg, ...patch } });
    if (hint) app.toast(hint, 'info');
  };

  const runPolish = (): void => {
    if (polishDisabled) return;
    setPolishing(true);
    const modelRef = (polishCfg.providerId && polishCfg.modelId)
      ? { providerId: polishCfg.providerId, modelId: polishCfg.modelId }
      : null;
    void app
      .polishText({ text: polishSource, direction: polishDirection, iterations: polishIterations, modelRef })
      .then((rounds) => {
        if (rounds.length) {
          setPolishHistory(rounds);
          setPolishCursor(rounds.length - 1);
        }
      })
      .catch((e) => app.toast(`润色失败：${app.errorText(e)}`, 'error'))
      .finally(() => setPolishing(false));
  };

  const setPolishResultAtCursor = (text: string): void => {
    setPolishHistory((prev) => prev.map((v, i) => (i === polishCursor ? text : v)));
  };

  const fillPolishResult = (): void => {
    const clean = polishResult.trim();
    if (!clean) return;
    onClose();
    app.fillComposer(clean);
    app.toast('已回填输入框', 'info');
  };

  const curMeta = sessions.find((s) => s.id === sessionId);
  const resolved = resolveActiveModel(settings, curMeta?.modelRef, curMeta?.providerId);
  const isLocked = !!(curMeta?.modelRef || curMeta?.providerId);
  const wsNames = Object.keys(settings.computer.workspaces);
  const curWs = activeWs || settings.computer.defaultWorkspace || '';
  const isComputerFocus = workMode === 'computer';

  const activeChatMode: 'normal' | 'study' | 'novel' = studyActive ? 'study' : settings.novel.enabled ? 'novel' : 'normal';

  const switchChatMode = (mode: 'normal' | 'study' | 'novel'): void => {
    if (mode === 'study') {
      if (settings.novel.enabled) {
        app.updateSettings({ novel: { ...settings.novel, enabled: false } });
        app.stopNovel(sessionId);
      }
      if (!studyActive) app.toggleStudyMode(true);
    } else if (mode === 'novel') {
      if (studyActive) app.toggleStudyMode(false);
      app.updateSettings({ novel: { ...settings.novel, enabled: true } });
    } else {
      if (studyActive) app.toggleStudyMode(false);
      if (settings.novel.enabled) {
        app.updateSettings({ novel: { ...settings.novel, enabled: false } });
        app.stopNovel(sessionId);
      }
    }
  };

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
          ['model', '模型与思考'],
          ['session', `对话与模式${queued.length ? `(${queued.length})` : ''}`],
          ['prompt', '提示词'],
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
          <div className="pp-row pp-wrap-row">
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
              管理模型服务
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

          {settings.providers.filter((p) => p.enabled !== false).length === 0 ? (
            <div className="pp-card pp-muted">
              {settings.providers.length === 0
                ? '还没有模型服务，点上方「管理模型服务」添加（支持一供应商配多个模型）。'
                : '所有模型服务均已停用，点上方「管理模型服务」开启至少一个。'}
            </div>
          ) : (
            <div className="pp-stack">
              {settings.providers
                .filter((p) => p.enabled !== false)
                .map((p) => {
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

      {tab === 'session' && (
        <div className="pp-stack">
          {queued.length > 0 && (
            <div className="pp-card pp-stack">
              <div className="pp-row">
                <span className="pp-card-title pp-grow">本会话待发队列（{queued.length}）</span>
                <button type="button" className="pp-mini-btn danger" onClick={() => app.clearQueue(sessionId)}>
                  清空
                </button>
              </div>
              {queued.map((t, i) => (
                <div key={`${i}-${t.slice(0, 10)}`} className="pp-muted pp-small">
                  #{i + 1} {t}
                </div>
              ))}
            </div>
          )}

          {computerAvailable && computerInfo && (
            <div className="pp-card pp-stack" data-testid="session-computer-card">
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">电脑专注模式</div>
                  <div className="pp-muted pp-small">
                    已连「{computerInfo.name}」· {computerInfo.shell}
                    {computerInfo.caps.gui ? ' · GUI' : ''}（开启后收敛无关手机工具）
                  </div>
                </div>
                <Toggle
                  label="电脑专注模式"
                  on={isComputerFocus}
                  onChange={(v) => void app.setSessionWorkMode(v ? 'computer' : 'general', sessionId)}
                />
              </div>
              {wsNames.length > 0 && (
                <div className="pp-ss-block">
                  <div className="pp-ss-label">本会话优先工作区</div>
                  <div className="pp-dock-pos-row">
                    {wsNames.map((name) => (
                      <button
                        key={name}
                        type="button"
                        className={`pp-mini-btn${curWs === name ? ' on' : ''}`}
                        onClick={() => void app.setSessionComputerWorkspace(curWs === name ? '' : name, sessionId)}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="pp-ss-block">
            <div className="pp-row">
              <span className="pp-ss-label pp-grow">语音朗读</span>
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => {
                  onClose();
                  app.openSettings('services');
                }}
              >
                外部 TTS / 调校
              </button>
              {sessionId && (
                <button
                  type="button"
                  className="pp-mini-btn on"
                  onClick={() => {
                    onClose();
                    void app.resumeVoiceSession(sessionId);
                  }}
                >
                  {app.hasVoiceCursor(sessionId) ? '继续上次朗读' : '朗读最新回复'}
                </button>
              )}
            </div>
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">对话模式</div>
            <div className="pp-ss-grid3">
              {([
                ['normal', '常规对话', '全能问答与工具协作'],
                ['study', '互动带学', '上下分屏可玩演播台'],
                ['novel', '无限模式', '面试/小说/播客连续跑'],
              ] as const).map(([id, label, desc]) => (
                <button
                  key={id}
                  type="button"
                  className={`pp-ss-cardbtn${activeChatMode === id ? ' on' : ''}`}
                  onClick={() => switchChatMode(id)}
                >
                  <strong>{label}</strong>
                  <span>{desc}</span>
                </button>
              ))}
            </div>
            {activeChatMode === 'study' && (
              <div className="pp-dock-pos-row" style={{ marginTop: 6 }}>
                <span className="pp-muted pp-small">带学风格：</span>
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
            )}
            {activeChatMode === 'novel' && (() => {
              const curPreset = AUTO_FLOW_PRESETS.find((x) => x.id === settings.novel.presetId) ?? AUTO_FLOW_PRESETS[0];
              return (
                <div className="pp-voice-subcard" style={{ marginTop: 8 }}>
                  <div className="pp-tags-wrap">
                    {AUTO_FLOW_PRESETS.map((p: AutoFlowPreset) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`pp-mini-btn${settings.novel.presetId === p.id ? ' on' : ''}`}
                        title={p.desc}
                        onClick={() =>
                          app.updateSettings({
                            novel: {
                              ...settings.novel,
                              presetId: p.id,
                              triggerMode: p.triggerMode,
                              systemPrompt: p.systemPrompt,
                              cues: [...p.cues],
                              sceneTag: p.sceneTag,
                              summaryEvery: p.summaryEvery,
                              summaryPrompt: p.summaryPrompt,
                              watermarkMessages: p.watermarkMessages,
                              watermarkSentences: p.watermarkSentences,
                              prewarmTts: p.prewarmTts,
                            },
                          })
                        }
                      >
                        {p.short}
                      </button>
                    ))}
                  </div>
                  <div className="pp-muted pp-small">{curPreset.desc}</div>
                  <div className="pp-seg" style={{ width: '100%' }}>
                    {([
                      ['watermark', '语音水位'],
                      ['timer', '定时囤积'],
                      ['manual', '手动步进'],
                    ] as Array<[AutoFlowTriggerMode, string]>).map(([m, label]) => (
                      <button
                        key={m}
                        type="button"
                        className={settings.novel.triggerMode === m ? 'is-on' : ''}
                        onClick={() => app.updateSettings({ novel: { ...settings.novel, triggerMode: m } })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="pp-grid2">
                    <Field label="最大轮数（0=不限）">
                      <input
                        className="pp-input pp-input-block"
                        type="number"
                        min={0}
                        max={500}
                        value={settings.novel.maxRounds}
                        onChange={(e) => app.updateSettings({ novel: { ...settings.novel, maxRounds: Number(e.target.value) || 0 } })}
                      />
                    </Field>
                    {settings.novel.triggerMode === 'watermark' ? (
                      <Field label="触发水位（余消息条）">
                        <input
                          className="pp-input pp-input-block"
                          type="number"
                          min={0}
                          max={5}
                          value={settings.novel.watermarkMessages}
                          onChange={(e) => app.updateSettings({ novel: { ...settings.novel, watermarkMessages: Number(e.target.value) || 0 } })}
                        />
                      </Field>
                    ) : (
                      <Field label="轮间延迟 (ms)">
                        <input
                          className="pp-input pp-input-block"
                          type="number"
                          min={300}
                          max={60000}
                          step={300}
                          value={settings.novel.delayMs}
                          onChange={(e) => app.updateSettings({ novel: { ...settings.novel, delayMs: Number(e.target.value) || 1200 } })}
                        />
                      </Field>
                    )}
                  </div>
                  <div className="pp-row">
                    <span className="pp-small pp-muted pp-grow">防重题摘要 & 语音预热</span>
                    <button
                      type="button"
                      className={`pp-mini-btn${settings.novel.summaryEnabled ? ' on' : ''}`}
                      onClick={() => app.updateSettings({ novel: { ...settings.novel, summaryEnabled: !settings.novel.summaryEnabled } })}
                    >
                      摘要{settings.novel.summaryEnabled ? '开' : '关'}
                    </button>
                    <button
                      type="button"
                      className={`pp-mini-btn${settings.novel.prewarmTts ? ' on' : ''}`}
                      onClick={() => app.updateSettings({ novel: { ...settings.novel, prewarmTts: !settings.novel.prewarmTts } })}
                    >
                      预热{settings.novel.prewarmTts ? '开' : '关'}
                    </button>
                  </div>
                  <div className="pp-row">
                    {novelState.running ? (
                      <>
                        <span className="pp-muted pp-small pp-grow">
                          {novelState.presetName} · 已跑 {novelState.done} 轮
                        </span>
                        <button type="button" className="pp-mini-btn" onClick={() => app.stepAutoFlow(sessionId)}>
                          下一轮
                        </button>
                        <button type="button" className="pp-mini-btn danger" onClick={() => app.stopNovel(sessionId)}>
                          停止
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="pp-muted pp-small pp-grow">发消息即开跑，也可直接启动本会话</span>
                        {sessionId && (
                          <button
                            type="button"
                            className="pp-mini-btn on"
                            onClick={() => {
                              app.startAutoFlow(sessionId);
                              onClose();
                            }}
                          >
                            启动本会话
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })()}
          </div>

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

          <div className="pp-ss-block">
            <div className="pp-row">
              <span className="pp-ss-label pp-grow">叠加提示词标签</span>
              {settings.activePromptTagIds.length > 0 && (
                <button type="button" className="pp-mini-btn" onClick={() => app.updateSettings({ activePromptTagIds: [] })}>
                  全熄
                </button>
              )}
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => {
                  onClose();
                  app.openSettings('prompts');
                }}
              >
                管理标签
              </button>
            </div>
            <div className="pp-tags-wrap">
              {settings.promptTags.length === 0 ? (
                <span className="pp-muted pp-small">暂无标签，可点右上角「管理标签」创建。</span>
              ) : (
                settings.promptTags.map((t) => {
                  const idx = settings.activePromptTagIds.indexOf(t.id);
                  const on = idx >= 0;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`pp-mini-btn${on ? ' on' : ''}`}
                      onClick={() => toggleTag(t.id)}
                    >
                      {on ? `#${idx + 1} ` : '+ '}
                      {t.name}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">AI 自主权限（全局）</div>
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

          <div className="pp-row pp-wrap-row">
            <Button
              small
              variant="soft"
              disabled={!sessionId}
              onClick={() => {
                if (!sessionId) return;
                onClose();
                void app.compactSession(sessionId);
              }}
            >
              压缩上下文
            </Button>
            <Button small variant="soft" disabled={!sessionId} onClick={exportMd}>
              <Icon name="download" size={14} /> 导出 Markdown
            </Button>
            <Button
              small
              variant="soft"
              disabled={!sessionId}
              onClick={() => {
                if (!sessionId) return;
                void Promise.all(
                  (app.store.get().messagesBySession[sessionId] ?? [])
                    .filter((m) => m.role === 'assistant' && m.aiTrace)
                    .map((m) => app.openAiTraceDetails(m.id)),
                ).then(() => setTraceOpen(true));
              }}
            >
              AI 调用记录
            </Button>
            <Button
              small
              variant="ghost"
              onClick={() => {
                onClose();
                app.openSettings('behavior');
              }}
            >
              更多对话设置
            </Button>
          </div>
        </div>
      )}

      {tab === 'prompt' && (
        <div className="pp-stack">
          <div className="pp-ss-block">
            <div className="pp-ss-label">润色方向</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {POLISH_DIRECTIONS.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className={`pp-ss-cardbtn${polishDirection === d.id ? ' on' : ''}`}
                  style={{ flex: '1 1 44%', minWidth: 0 }}
                  onClick={() => { setPolishDirection(d.id); updatePolishCfg({ direction: d.id }); }}
                >
                  <strong>{d.label}</strong>
                </button>
              ))}
            </div>
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">原文快照（可编辑）</div>
            <textarea
              className="pp-input pp-input-block"
              rows={5}
              value={polishSource}
              placeholder="可在此直接修改要润色的原文"
              onChange={(e) => setPolishSource(e.target.value)}
              disabled={polishing}
            />
            {polishSource.trim().startsWith('/') && (
              <div className="pp-small pp-muted" style={{ marginTop: 6 }}>
                斜杠命令暂不支持润色。
              </div>
            )}
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">润色设置</div>
            <div className="pp-row pp-wrap-row" style={{ gap: 8 }}>
              <label className="pp-cr-field" style={{ flex: '1 1 100%' }}>
                <span>迭代轮次（上一轮结果作下一轮输入）</span>
                <select
                  className="pp-input pp-input-block"
                  value={polishIterations}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    setPolishIterations(n);
                    updatePolishCfg({ iterations: n });
                  }}
                  disabled={polishing}
                >
                  {[1, 2, 3, 4, 5].map((n) => (
                    <option key={n} value={n}>{n === 1 ? '单轮' : `${n} 轮迭代`}</option>
                  ))}
                </select>
              </label>
              <label className="pp-cr-field" style={{ flex: '1 1 100%' }}>
                <span>润色模型（留空跟随当前会话模型）</span>
                <select
                  className="pp-input pp-input-block"
                  value={polishModelVal}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!v.includes('::')) updatePolishCfg({ providerId: '', modelId: '' });
                    else {
                      const [providerId, modelId] = v.split('::');
                      updatePolishCfg({ providerId, modelId });
                    }
                  }}
                  disabled={polishing}
                >
                  <option value="">跟随当前默认模型</option>
                  {polishModelChoices.map((c) => (
                    <option key={c.value} value={c.value}>{c.label}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          <div className="pp-ss-block">
            <div className="pp-ss-label">
              润色结果（可编辑）
              {polishHistory.length > 1 && (
                <span className="pp-muted pp-small"> · 版本 {polishCursor + 1}/{polishHistory.length}</span>
              )}
            </div>
            <textarea
              className="pp-input pp-input-block"
              rows={6}
              value={polishResult}
              placeholder={polishing ? '正在润色…' : '点下方「开始润色」生成，结果可在此直接修改'}
              onChange={(e) => setPolishResultAtCursor(e.target.value)}
              disabled={polishing}
            />
          </div>

          <div className="pp-row pp-wrap-row">
            <Button small variant="soft" disabled={polishDisabled} onClick={runPolish}>
              {polishing ? `润色中…${polishIterations > 1 ? ` 1/${polishIterations}` : ''}` : '开始润色'}
            </Button>
            <Button small variant="ghost" disabled={polishCursor <= 0 || polishing} onClick={() => setPolishCursor((c) => c - 1)}>
              撤销
            </Button>
            <Button small variant="ghost" disabled={polishCursor < 0 || polishCursor >= polishHistory.length - 1 || polishing} onClick={() => setPolishCursor((c) => c + 1)}>
              重做
            </Button>
          </div>
          <div className="pp-row pp-wrap-row">
            <Button small variant="ghost" disabled={!polishResult || polishing} onClick={() => setPolishResultAtCursor('')}>
              清空当前版本
            </Button>
            <Button small variant="ghost" disabled={polishing} onClick={() => { setPolishSource(draftText); setPolishHistory([]); setPolishCursor(-1); }}>
              重置为输入框草稿
            </Button>
            <Button small variant="primary" disabled={!polishResult.trim() || polishing} onClick={fillPolishResult}>
              回填输入框
            </Button>
          </div>
        </div>
      )}

      {traceOpen && sessionId && (
        <Sheet title="本会话 AI 调用" onClose={() => setTraceOpen(false)}>
          <div className="pp-stack">
            {(app.store.get().messagesBySession[sessionId] ?? [])
              .filter((m) => m.role === 'assistant' && m.aiTrace)
              .map((m) => (
                <div key={m.id} className="pp-note">
                  <div>{new Date(m.at).toLocaleTimeString('zh-CN')} · {m.aiTrace!.callCount} 次调用 · {m.aiTrace!.toolCallCount} 个工具</div>
                  <div className="pp-muted pp-small">
                    {m.aiTrace!.streamIncomplete ? '流中断；' : ''}
                    {m.aiTrace!.lengthTruncated ? '长度截断；' : ''}
                    {m.aiTrace!.hasError ? '有异常' : '正常'}
                  </div>
                  {(app.store.get().aiTraceDetails[m.id] ?? []).map((detail) => (
                    <details key={detail.callId}>
                      <summary>{detail.callId} · {detail.kind}</summary>
                      <pre className="pp-pre">{detail.request.bodyRaw}</pre>
                    </details>
                  ))}
                </div>
              ))}
          </div>
        </Sheet>
      )}
    </Sheet>
  );
}
