/**
 * CommandsPanel：「命令」管理面板（panel 槽 order 37）。
 * - 快捷片段 CRUD（cap.kv 持久化，模板 {{var}} 弹表单补全）；
 * - 插件自定义命令查看（window[CHANNEL_CHAT_COMMANDS] 登记表，事件驱动刷新）；
 * - 使用说明（命令三种类型 + 触发方式）。
 */
import { useCallback, useEffect, useState } from 'react';
import { CHANNEL_CHAT_COMMANDS, CHANNEL_CHAT_COMMANDS_EVENT, type ChatCommandContribution } from '@sdk';
import { loadSnippets, saveSnippets, type Snippet } from './slash/providers';
import { parseTemplateVars } from './slash/core';
import { commandController } from './slash/controller';

interface Draft {
  id: string | null;
  title: string;
  template: string;
  hint: string;
}

const EMPTY_DRAFT: Draft = { id: null, title: '', template: '', hint: '' };

function newId(): string {
  return `sn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function CommandsPanel() {
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [contribs, setContribs] = useState<ChatCommandContribution[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [msg, setMsg] = useState('');

  const refreshSnippets = useCallback(() => {
    void loadSnippets().then((list) => setSnippets(list));
  }, []);

  const refreshContribs = useCallback(() => {
    const w = window as unknown as Record<string, unknown>;
    const reg = w[CHANNEL_CHAT_COMMANDS] as Map<string, ChatCommandContribution> | undefined;
    const list: ChatCommandContribution[] = [];
    reg?.forEach((c) => {
      if (c) list.push(c);
    });
    setContribs(list);
  }, []);

  useEffect(() => {
    refreshSnippets();
    refreshContribs();
    window.addEventListener(CHANNEL_CHAT_COMMANDS_EVENT, refreshContribs);
    window.addEventListener('chat-commands-snippets-changed', refreshSnippets);
    return () => {
      window.removeEventListener(CHANNEL_CHAT_COMMANDS_EVENT, refreshContribs);
      window.removeEventListener('chat-commands-snippets-changed', refreshSnippets);
    };
  }, [refreshSnippets, refreshContribs]);

  const persist = async (list: Snippet[], note: string): Promise<void> => {
    const ok = await saveSnippets(list);
    setMsg(ok ? note : '保存失败（kv 不可用）');
    if (ok) {
      commandController.invalidateRoot();
      setDraft(null);
    }
  };

  const submitDraft = (): void => {
    if (!draft) return;
    const title = draft.title.trim().replace(/^\//, '');
    if (!title || !draft.template.trim()) {
      setMsg('标题与模板不能为空');
      return;
    }
    const now = Date.now();
    if (draft.id) {
      persist(
        snippets.map((s) =>
          s.id === draft.id ? { ...s, title, template: draft.template, hint: draft.hint.trim() || undefined, updatedAt: now } : s,
        ),
        '已保存',
      );
    } else {
      persist(
        [
          ...snippets,
          { id: newId(), title, template: draft.template, hint: draft.hint.trim() || undefined, enabled: true, createdAt: now, updatedAt: now },
        ],
        '已新增',
      );
    }
  };

  const toggle = (s: Snippet): void => {
    persist(snippets.map((x) => (x.id === s.id ? { ...x, enabled: !x.enabled, updatedAt: Date.now() } : x)), s.enabled ? '已停用' : '已启用');
  };

  const remove = (s: Snippet): void => {
    persist(snippets.filter((x) => x.id !== s.id), '已删除');
  };

  const vars = draft ? parseTemplateVars(draft.template) : [];

  return (
    <div className="ccmd-panel">
      <div className="ccmd-toolbar">
        <strong>快捷片段</strong>
        <span className="ccmd-count">{snippets.length} 条</span>
        <button
          type="button"
          onClick={() => {
            setDraft({ ...EMPTY_DRAFT });
            setMsg('');
          }}
        >
          + 新增
        </button>
      </div>

      {draft ? (
        <div className="ccmd-form">
          <label className="ccmd-form-field">
            <span>命令名（输入 / 后出现）</span>
            <input value={draft.title.startsWith('/') ? draft.title : `/${draft.title}`} onChange={(e) => setDraft({ ...draft, title: e.target.value.replace(/^\//, '') })} placeholder="/review" />
          </label>
          <label className="ccmd-form-field">
            <span>文本模板（{'{{变量}}'} 会弹表单补全；{'{{date}} {{time}} {{weekday}} {{timeOfDay}}'} 自动填）</span>
            <textarea rows={4} value={draft.template} onChange={(e) => setDraft({ ...draft, template: e.target.value })} placeholder="请 review {{file}}，关注 {{focus}}" />
          </label>
          {vars.length > 0 ? <div className="ccmd-vars">表单变量：{vars.map((v) => `{{${v}}}`).join('、')}</div> : null}
          <label className="ccmd-form-field">
            <span>说明（列表副文本）</span>
            <input value={draft.hint ?? ''} onChange={(e) => setDraft({ ...draft, hint: e.target.value })} placeholder="可选" />
          </label>
          <div className="ccmd-form-btns">
            <button type="button" onClick={() => setDraft(null)}>取消</button>
            <button type="button" className="primary" onClick={submitDraft}>保存</button>
          </div>
        </div>
      ) : null}

      <div className="ccmd-body">
        {snippets.length === 0 && !draft ? <div className="ccmd-empty">还没有快捷片段。新增一条试试：模板里写 {'{{变量}}'}，选中命令时会弹表单让你填。</div> : null}
        {snippets.map((s) => (
          <div key={s.id} className={`ccmd-item${s.enabled ? '' : ' off'}`}>
            <div className="ccmd-item-main">
              <div className="ccmd-item-title">/{s.title}</div>
              <div className="ccmd-item-hint">{s.hint || s.template}</div>
            </div>
            <div className="ccmd-actions">
              <button type="button" onClick={() => setDraft({ id: s.id, title: s.title, template: s.template, hint: s.hint ?? '' })}>编辑</button>
              <button type="button" onClick={() => toggle(s)}>{s.enabled ? '停用' : '启用'}</button>
              <button type="button" onClick={() => remove(s)}>删除</button>
            </div>
          </div>
        ))}
        {msg ? <div className="ccmd-msg">{msg}</div> : null}
      </div>

      <div className="ccmd-toolbar">
        <strong>插件自定义命令</strong>
        <span className="ccmd-count">{contribs.length} 条</span>
      </div>
      <div className="ccmd-body">
        {contribs.length === 0 ? <div className="ccmd-empty">还没有插件登记命令。插件在 setup 时往命令登记表（@sdk 的 CHANNEL_CHAT_COMMANDS）放命令即可（见 docs/plugin-commands.md）。</div> : null}
        {contribs.map((c) => (
          <div key={c.id} className="ccmd-item">
            <div className="ccmd-item-main">
              <div className="ccmd-item-title">
                {c.title} <span className="ccmd-kind">{c.kind}</span>
              </div>
              <div className="ccmd-item-hint">
                {c.hint || ''} {c.group ? `· 分组 ${c.group}` : ''} · {c.id}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="ccmd-help">
        <strong>用法</strong>
        <p>在输入框敲 <code>/</code> 弹出命令面板：↑↓ 选择、Enter 确认、Esc 关闭；继续输入即过滤（支持中文别名）。</p>
        <p>命令三种类型：<b>带入</b>=把命令写进输入框继续补参数（如 /goal、/技能名）；<b>文本</b>=展开模板/提示词正文；<b>执行</b>=立即动作（切面板/切会话等）。带「补全」标记的命令选中后进入二级列表（/面板 /会话 /文件 /mcp /提示词）。</p>
        <p>/goal 命令族：发送 <code>/goal 目标</code> 登记（AI 立即实施，不自动催办）；<code>/goal</code> 查看、<code>/goal-done</code> 完成、<code>/goal-abandon</code> 放弃。AI 侧可用 session_goal 工具查询。</p>
      </div>
    </div>
  );
}
