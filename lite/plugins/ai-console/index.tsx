/**
 * ai-console 插件 UI 半边：AI 中枢——提示词栈 / 记忆概览 / 治理巡检 的统一只读主控台。
 *
 * 定位（plans/prompt-memory-console-plan.md）：只读 + 深链，不收编编辑器——
 * 自定义指令仍归「提示词」面板（system-prompt）、记忆条目编辑仍归「记忆」面板
 * （long-memory），本面板回答三个此前无处可看的问题：
 *   ① 每轮对话实际发给模型的 system prompt 是什么、每层谁贡献的（prompt.snapshot）
 *   ② 记忆压缩（汇编）产物、反思活动现在是什么状态
 *   ③ 提示词分层架构里哪些已知冲突已修、哪些还在
 *
 * 纯 HTTP 消费者（/api/agent/*、/api/chat/sessions、/api/long-memory/*），无 cap 申请。
 */
import { useEffect as useReactEffect, useState } from 'react';
import { CHANNEL_PANEL_INTENT, type LitePlugin, type SlotHostApi } from '@sdk';
import './panel.css';

const AGENT_SRV = '/api/agent';
const CHAT_SRV = '/api/chat';
const LM_SRV = '/api/long-memory';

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
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

/** 跳到指定右栏面板（宿主 SlotOutlet 消费 CHANNEL_PANEL_INTENT） */
function gotoPanel(title: string): void {
  window.dispatchEvent(new CustomEvent(CHANNEL_PANEL_INTENT, { detail: { slot: 'panel', title } }));
}

function fmtTime(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/* ---------------- 类型 ---------------- */

interface PromptLayer { layer: string; chars: number; text: string }
interface PromptTool { name: string; chars: number; description: string }

interface PromptSnapshot {
  sessionId: string;
  runId: string;
  capturedAt: number;
  engineId?: string;
  engineKind?: string;
  /** 引擎 resolveModel 产物：新快照为展示串（provider/activeModel），旧快照可能是对象 */
  model?: string | { provider?: string; activeModel?: string };
  ctxWindow?: number;
  device?: string;
  workspace?: string;
  systemChars?: number;
  layers: PromptLayer[];
  tools: PromptTool[];
  toolCount?: number;
  hasAttachments?: boolean;
  timeNote?: string;
  guardrail?: { enabled?: boolean; maxTurns?: number; maxToolCalls?: number };
}

interface ChatSessionMeta { id: string; title?: string; updatedAt?: number }
interface MemorySettingsBrief {
  enabled?: boolean;
  count?: number;
  pinned?: number;
  secrets?: number;
  summary?: { chars?: number; basedOn?: number; updatedAt?: number; text?: string } | null;
  compile?: { running?: boolean; lastError?: string; lastAt?: number; history?: { at: number; trigger?: string; ok?: boolean; chars?: number; error?: string }[] };
  reflect?: { lastAt?: number; lastApplied?: number; lastError?: string; lastSkip?: string };
}

/* ---------------- 主组件 ---------------- */

type Tab = 'prompt' | 'memory' | 'governance';

export function AiConsolePanel(): JSX.Element {
  const [tab, setTab] = useState<Tab>('prompt');
  const [note, setNote] = useState('');

  return (
    <div className="ac-panel">
      <div className="ac-tabs" role="tablist">
        {([['prompt', '提示词栈'], ['memory', '记忆'], ['governance', '巡检']] as [Tab, string][]).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id}
            className={`ac-tab ${tab === id ? 'active' : ''}`}
            onClick={() => { setTab(id); setNote(''); }}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'prompt' && <PromptTab setNote={setNote} />}
      {tab === 'memory' && <MemoryTab setNote={setNote} />}
      {tab === 'governance' && <GovernanceTab />}
      {note && <div className="ac-note">{note}</div>}
    </div>
  );
}

/* ---------------- Tab A：提示词栈 ---------------- */

function PromptTab({ setNote }: { setNote: (s: string) => void }): JSX.Element {
  const [sessions, setSessions] = useState<ChatSessionMeta[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [snap, setSnap] = useState<PromptSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [openLayer, setOpenLayer] = useState<string | null>(null);
  const [openTools, setOpenTools] = useState(false);
  const [openTool, setOpenTool] = useState<string | null>(null);

  useReactEffect(() => {
    (async () => {
      const r = await getJson<{ sessions?: ChatSessionMeta[] }>(`${CHAT_SRV}/sessions`);
      const list = (r?.sessions ?? []).filter((s) => !s.id.startsWith('_')) // 排除 mock/临时会话
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 30);
      setSessions(list);
      if (list[0]?.id) setSessionId(list[0].id);
    })();
  }, []);

  useReactEffect(() => {
    if (!sessionId) return;
    setLoading(true);
    setSnap(null);
    (async () => {
      const r = await getJson<{ ok?: boolean; snapshot?: PromptSnapshot; error?: string }>(
        `${AGENT_SRV}/prompt-preview?sessionId=${encodeURIComponent(sessionId)}`,
      );
      if (r?.snapshot) setSnap(r.snapshot);
      else if (r?.error === 'NO_SNAPSHOT') setNote('该会话还没有发起过 AI 回复：先在会话里发一条消息，再回来看快照。');
      else if (r) setNote('暂无快照数据');
      else setNote('加载失败');
      setLoading(false);
    })();
  }, [sessionId]);

  return (
    <div className="ac-body">
      <label className="ac-row">
        <span className="ac-row-label">会话</span>
        <select className="ac-select" value={sessionId} onChange={(e) => setSessionId(e.target.value)} aria-label="选择会话">
          {sessions.length === 0 && <option value="">（暂无会话）</option>}
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>{(s.title || s.id).slice(0, 24)} · {fmtTime(s.updatedAt)}</option>
          ))}
        </select>
      </label>

      {loading && <div className="ac-empty">加载中…</div>}

      {snap && (
        <>
          <div className="ac-meta-card">
            <div className="ac-meta-grid">
              <span>引擎</span><b>{snap.engineId || '—'}{snap.engineKind === 'agent' ? '（agent 型）' : ''}</b>
              <span>模型</span><b>{typeof snap.model === 'string' ? (snap.model || '—') : snap.model ? [snap.model.provider, snap.model.activeModel].filter(Boolean).join('/') || '—' : '—'}</b>
              <span>上下文窗</span><b>{snap.ctxWindow ? `${Math.round(snap.ctxWindow / 1000)}k` : '—'}</b>
              <span>system</span><b>{snap.systemChars ?? 0} 字 / {snap.layers.length} 层</b>
              <span>工具</span><b>{snap.toolCount ?? 0} 个</b>
              <span>设备</span><b>{snap.device || '—'}</b>
              <span>工作区</span><b>{snap.workspace || '未绑定'}</b>
              <span>附件</span><b>{snap.hasAttachments ? '有' : '无'}</b>
              <span>护栏</span><b>{snap.guardrail?.enabled === false ? '关' : `轮次≤${snap.guardrail?.maxTurns ?? '—'} · 工具≤${snap.guardrail?.maxToolCalls ?? '—'}`}</b>
              <span>快照时间</span><b>{fmtTime(snap.capturedAt)}</b>
            </div>
            {snap.timeNote && <div className="ac-timenote">{snap.timeNote}</div>}
          </div>

          <div className="ac-section-title">system prompt 分层（点击展开全文）</div>
          <div className="ac-layers">
            {snap.layers.map((l, i) => (
              <div key={`${l.layer}-${i}`} className="ac-layer">
                <button type="button" className="ac-layer-head" onClick={() => setOpenLayer(openLayer === `${l.layer}-${i}` ? null : `${l.layer}-${i}`)} aria-expanded={openLayer === `${l.layer}-${i}`}>
                  <span className="ac-layer-tag">{l.layer}</span>
                  <span className="ac-layer-chars">{l.chars} 字</span>
                  <svg className={`ac-caret ${openLayer === `${l.layer}-${i}` ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </button>
                {openLayer === `${l.layer}-${i}` && <div className="ac-layer-text">{l.text}</div>}
              </div>
            ))}
          </div>

          <button type="button" className="ac-section-toggle" onClick={() => setOpenTools(!openTools)} aria-expanded={openTools}>
            工具清单（{snap.toolCount ?? 0} 个，description 也占上下文）
            <svg className={`ac-caret ${openTools ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          {openTools && (
            <div className="ac-tools">
              {snap.tools.map((t, i) => (
                <div key={`${t.name}-${i}`} className="ac-tool">
                  <button type="button" className="ac-layer-head" onClick={() => setOpenTool(openTool === t.name ? null : t.name)} aria-expanded={openTool === t.name}>
                    <span className="ac-layer-tag mono">{t.name}</span>
                    <span className="ac-layer-chars">{t.chars} 字</span>
                    <svg className={`ac-caret ${openTool === t.name ? 'open' : ''}`} viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  </button>
                  {openTool === t.name && <div className="ac-layer-text">{t.description || '（无描述）'}</div>}
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {!loading && !snap && <div className="ac-empty">选择会话后加载该会话最近一次 AI 回复的提示词快照。</div>}
    </div>
  );
}

/* ---------------- Tab B：记忆概览 ---------------- */

function MemoryTab({ setNote }: { setNote: (s: string) => void }): JSX.Element {
  const [st, setSt] = useState<MemorySettingsBrief | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [q, setQ] = useState('');
  const [previewText, setPreviewText] = useState<string | null>(null);

  const reload = async (): Promise<void> => {
    const r = await getJson<MemorySettingsBrief>(`${LM_SRV}/settings`);
    setSt(r);
  };
  useReactEffect(() => { void reload(); }, []);

  const recompile = async (): Promise<void> => {
    setCompiling(true);
    const r = await postJson<{ ok?: boolean; chars?: number; skipped?: string; error?: string }>(`${LM_SRV}/compile`, {});
    setCompiling(false);
    if (r?.ok) setNote(`汇编完成：${r.chars ?? 0} 字`);
    else if (r?.skipped) setNote(`汇编跳过：${r.skipped}${r.error ? `（${r.error}）` : ''}`);
    else setNote('汇编失败');
    await reload();
  };

  const runPreview = async (): Promise<void> => {
    const r = await getJson<{ injected?: string | null }>(`${LM_SRV}/preview?q=${encodeURIComponent(q)}`);
    setPreviewText(r?.injected ?? '（记忆关闭或无记忆，当前没有注入任何内容）');
  };

  return (
    <div className="ac-body">
      <div className="ac-meta-card">
        <div className="ac-meta-grid">
          <span>记忆开关</span><b>{st?.enabled ? '开' : '关'}</b>
          <span>条目</span><b>{st?.count ?? 0} 条{st?.pinned ? `（置顶 ${st.pinned}）` : ''}{st?.secrets ? ` · 凭据 ${st.secrets} 不注入` : ''}</b>
          <span>压缩产物</span><b>{st?.summary ? `${st.summary.chars ?? 0} 字 · ${fmtTime(st.summary.updatedAt)}` : '未生成'}</b>
          <span>上次反思</span><b>{st?.reflect?.lastAt ? `${fmtTime(st.reflect.lastAt)} 抽 ${st.reflect.lastApplied ?? 0} 条${st?.reflect.lastSkip ? ` · ${st.reflect.lastSkip}` : ''}` : '从未运行'}</b>
          <span>上次汇编</span><b>{st?.compile?.lastAt ? fmtTime(st.compile.lastAt) : '—'}{st?.compile?.lastError ? `（异常：${st.compile.lastError}）` : ''}</b>
        </div>
      </div>

      <div className="ac-acts">
        <button type="button" className="ac-btn" disabled={compiling} onClick={() => void recompile()}>{compiling ? '汇编中…' : '立即汇编'}</button>
        <button type="button" className="ac-btn" onClick={() => gotoPanel('记忆')}>打开「记忆」面板编辑</button>
        <button type="button" className="ac-btn" onClick={() => gotoPanel('提示词')}>打开「提示词」面板</button>
      </div>

      <div className="ac-section-title">注入体检（模拟一条用户消息，看记忆会带什么进场）</div>
      <div className="ac-row">
        <input className="ac-input" value={q} placeholder="样例消息，可留空" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void runPreview(); }} />
        <button type="button" className="ac-btn" onClick={() => void runPreview()}>{previewText === null ? '体检' : '重测'}</button>
      </div>
      {previewText !== null && <div className="ac-doc">{previewText}</div>}
      <div className="ac-hint">压缩产物全文、逐条层标注、活动流水与四项配置在「记忆」面板（long-memory）里。</div>
    </div>
  );
}

/* ---------------- Tab C：治理巡检 ---------------- */

const LAYERS: { name: string; source: string; authority: string }[] = [
  { name: '身份 / 日期 / 实例 / 设备 / 工作区', source: 'agent-runner seedShadow（内置）', authority: '代码，不可配' },
  { name: '工具纪律（通用/bash-files/交互/面板/浏览器）', source: 'agent-runner seedShadow（内置，agent 型引擎自动去 bash/files 段）', authority: '代码' },
  { name: '引擎提示 systemHint', source: '引擎适配器声明（codebuddy）', authority: '引擎插件' },
  { name: '自定义指令', source: 'system-prompt 插件（多 profile + 会话覆盖 + 20 版历史）', authority: '「提示词」面板' },
  { name: '长期记忆四层', source: 'long-memory（置顶/总览/保鲜/auto-recall）', authority: '「记忆」面板 + memory 工具' },
  { name: '技能附录', source: 'skill-loader（技能索引 + AGENTS.md/CLAUDE.md）', authority: '「技能」面板 + 工作区文件' },
  { name: '工具描述', source: '各工具插件 tool.mjs descriptor + MCP 动态拉取', authority: '各插件' },
  { name: '每轮伪 user（精确时间 / 护栏收敛 / 自愈五连）', source: 'agent-runner runLoop', authority: '代码' },
];

const CHECKS: { item: string; status: 'done' | 'none'; note?: string }[] = [
  { item: 'codebuddy 与宿主 bash/files 纪律同屏矛盾', status: 'done', note: 'agent 型引擎自动省略宿主 bash/files 两段' },
  { item: '自定义指令 vs 记忆段优先级话术冲突', status: 'done', note: '两侧统一：纪律 > 自定义指令 > 记忆参考' },
  { item: '日期时间重复注入 + system 段时间打断缓存', status: 'done', note: 'system 只留日期，精确时间在每轮伪 user' },
  { item: '记忆压缩产物/注入体检/反思活动不可见', status: 'done', note: '「记忆」面板 + 本面板已补齐' },
  { item: 'interactive 工具双描述（前端/服务端）', status: 'none', note: '两份各服务不同消费通道，语义一致，暂不动' },
  { item: 'runner 不可用回落通道无 system 段', status: 'none', note: '回落是降级路径，保持裸奔（runner 恢复即回主通道）' },
  { item: 'runnerBridge payload 的 system 死参数', status: 'none', note: '无人传、服务端不读，无害；该文件正被其他工作流活跃编辑，避免同文件冲突暂不动' },
];

function GovernanceTab(): JSX.Element {
  return (
    <div className="ac-body">
      <div className="ac-section-title">system prompt 分层架构（权威归属）</div>
      <div className="ac-gov-list">
        {LAYERS.map((l) => (
          <div key={l.name} className="ac-gov-row">
            <b>{l.name}</b>
            <span>来源：{l.source}</span>
            <span>修改入口：{l.authority}</span>
          </div>
        ))}
      </div>
      <div className="ac-section-title">冲突巡检</div>
      <div className="ac-gov-list">
        {CHECKS.map((c) => (
          <div key={c.item} className="ac-gov-row">
            <b>{c.status === 'done' ? '已治理' : '暂不处理'} · {c.item}</b>
            {c.note && <span>{c.note}</span>}
          </div>
        ))}
      </div>
      <div className="ac-hint">完整规划见仓库 plans/prompt-memory-console-plan.md。</div>
    </div>
  );
}

/* ---------------- 插件声明 ---------------- */

export const aiConsolePlugin: LitePlugin = {
  manifest: {
    id: 'ai-console',
    name: 'AI 中枢',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      // order 36：设置(35)与台账(43)之间的空闲带——统一管理台主位
      slots: [{ slot: 'panel', component: 'AiConsolePanel', order: 36, title: '中枢' }],
    },
  },
  setup(_a: SlotHostApi) {
    /* 纯 HTTP 消费者，无 cap 申请 */
  },
};

export default aiConsolePlugin;
