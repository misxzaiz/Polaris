/** 设置：提示词、记忆与快捷语（系统提示词、提示词标签、长期记忆、快捷短语、开场建议池）。 */
import { Suspense, lazy, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { DEFAULT_SYSTEM_PROMPT } from '../../core/settings.ts';
import { newId } from '../../core/sessions.ts';
import { GLOBAL_MEMORY_SCOPE } from '../../core/memory/types.ts';
import { Button, Field, Icon, IconButton } from '../ui.tsx';

// P3：两个管理面板按需加载（展开时才进入内存），不再静态回引进设置首屏分块
const LazySuggestionsPanel = lazy(() => import('../panels/SuggestionsPanel.tsx').then((m) => ({ default: m.SuggestionsPanel })));
const LazyMemoryCenterPanel = lazy(() => import('../panels/MemoryCenterPanel.tsx').then((m) => ({ default: m.MemoryCenterPanel })));

export function PromptsPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const memorySnapshot = useStore(app.store, (s) => s.memorySnapshot);

  const [newTagName, setNewTagName] = useState('');
  const [newTagText, setNewTagText] = useState('');
  const [note, setNote] = useState('');
  const [newPhrase, setNewPhrase] = useState('');
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [showMemoryCenter, setShowMemoryCenter] = useState(false);

  const dirty = settings.systemPrompt.trim() !== DEFAULT_SYSTEM_PROMPT.trim();
  const globalActive = memorySnapshot.items.filter((x) => x.scope === GLOBAL_MEMORY_SCOPE && x.status === 'active');
  const globalPending = memorySnapshot.items.filter((x) => x.scope === GLOBAL_MEMORY_SCOPE && x.status === 'pending');
  const globalConflicts = memorySnapshot.metas[GLOBAL_MEMORY_SCOPE]?.conflicts.length ?? 0;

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

  const addNote = (): void => {
    const t = note.trim();
    if (!t) return;
    void app.addMemoryItem({ text: t, scope: GLOBAL_MEMORY_SCOPE, kind: 'preference', source: 'user' }).then((res) => {
      if (res.ok) app.toast(res.deduped ? '已更新已有相似记忆' : '已记住', 'info');
    });
    setNote('');
  };

  return (
    <div className="pp-page pp-stack" data-testid="settings-prompts-page">
      {/* 系统提示词 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-card-title pp-grow">系统提示词</div>
          {dirty && (
            <Button small variant="ghost" onClick={() => app.updateSettings({ systemPrompt: DEFAULT_SYSTEM_PROMPT })}>
              恢复默认
            </Button>
          )}
        </div>
        <Field hint="告诉 AI 你希望它怎么回答。运行环境（时间、设备、可用能力、电脑连接状态）会在每次发送时自动附加。">
          <textarea
            className="pp-input pp-input-block pp-area"
            rows={7}
            value={settings.systemPrompt}
            onChange={(e) => app.updateSettings({ systemPrompt: e.target.value })}
          />
        </Field>
      </div>

      {/* 多标签提示词 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">多标签提示词</div>
            <div className="pp-muted pp-small">点击点亮组合，在「会话设置」里也可一键开关。</div>
          </div>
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
        <div className="pp-stack">
          <input
            className="pp-input pp-input-block"
            value={newTagName}
            onChange={(e) => setNewTagName(e.target.value)}
            placeholder="新标签名（如 写作风格 / 严谨模式）"
          />
          <textarea
            className="pp-input pp-input-block pp-area"
            rows={2}
            value={newTagText}
            onChange={(e) => setNewTagText(e.target.value)}
            placeholder="提示词正文"
          />
          <div>
            <Button small variant="primary" disabled={!newTagName.trim()} onClick={addTag}>
              新增并点亮
            </Button>
          </div>
        </div>
      </div>

      {/* 结构化长期记忆与记忆中心入口 */}
      <div className="pp-card pp-stack">
        <div className="pp-row pp-wrap-row">
          <div className="pp-grow">
            <div className="pp-card-title">
              长期记忆（{globalActive.length}
              {globalPending.length > 0 ? ` · 待审 ${globalPending.length}` : ''}
              {globalConflicts > 0 ? ` · 矛盾 ${globalConflicts}` : ''}）
            </div>
            <div className="pp-muted pp-small">
              动静分离四层注入保缓存，支持对话后自动反思、双时态冲突更新与跨会话检索。
            </div>
          </div>
          <button
            type="button"
            className={`pp-mini-btn${settings.memory.enabled ? ' on' : ''}`}
            onClick={() => app.updateSettings({ memory: { ...settings.memory, enabled: !settings.memory.enabled } })}
          >
            {settings.memory.enabled ? '已启用' : '已停用'}
          </button>
          <Button small variant="soft" onClick={() => setShowMemoryCenter((v) => !v)}>
            {showMemoryCenter ? '收起中心' : '记忆中心'}
          </Button>
        </div>

        <div className="pp-inline">
          <input
            className="pp-input pp-input-block"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addNote()}
            placeholder="快速添加一条长期偏好或背景…"
          />
          <IconButton label="添加" onClick={addNote} disabled={!note.trim()}>
            <Icon name="plus" size={18} />
          </IconButton>
        </div>

        {!showMemoryCenter && globalActive.length > 0 && (
          <div className="pp-stack">
            {globalActive.slice(0, 5).map((m) => (
              <div key={m.id} className="pp-row pp-memory">
                {m.pinned && <span className="pp-mem-badge is-pin">置顶</span>}
                <span className="pp-grow pp-small">{m.text}</span>
              </div>
            ))}
            {globalActive.length > 5 && (
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => setShowMemoryCenter(true)}
              >
                展开全部 {globalActive.length} 条 · 编辑/画像总览/注入体检
              </button>
            )}
          </div>
        )}

        {showMemoryCenter && (
          <Suspense fallback={<div className="pp-card pp-muted">正在加载记忆中心…</div>}>
            <LazyMemoryCenterPanel />
          </Suspense>
        )}
      </div>

      {/* 快捷短语 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">快捷短语（{settings.quickPhrases.length}）</div>
        <div className="pp-muted pp-small">在输入框左侧「+」菜单或键入 /p1 即可一键插入。</div>
        <div className="pp-tags-wrap">
          {settings.quickPhrases.length === 0 && <span className="pp-muted pp-small">暂无快捷短语。</span>}
          {settings.quickPhrases.map((p, i) => (
            <div key={`${p}-${i}`} className="pp-tag-pill">
              <span className="pp-tag-btn">{p}</span>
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
        <div className="pp-inline">
          <input
            className="pp-input pp-input-block"
            value={newPhrase}
            onChange={(e) => setNewPhrase(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && newPhrase.trim()) {
                app.updateSettings({ quickPhrases: [...settings.quickPhrases, newPhrase.trim()] });
                setNewPhrase('');
              }
            }}
            placeholder="新增快捷短语…"
          />
          <Button
            small
            variant="primary"
            disabled={!newPhrase.trim()}
            onClick={() => {
              app.updateSettings({ quickPhrases: [...settings.quickPhrases, newPhrase.trim()] });
              setNewPhrase('');
            }}
          >
            添加
          </Button>
        </div>
      </div>

      {/* 开场建议池 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">新会话开场建议池</div>
            <div className="pp-muted pp-small">管理空白对话页的推荐提问卡片，AI 也可通过工具实时增改。</div>
          </div>
          <Button small variant="soft" onClick={() => setShowSuggestions((v) => !v)}>
            {showSuggestions ? '收起' : '管理'}
          </Button>
        </div>
        {showSuggestions && (
          <Suspense fallback={<div className="pp-card pp-muted">正在加载建议池…</div>}>
            <LazySuggestionsPanel />
          </Suspense>
        )}
      </div>
    </div>
  );
}
