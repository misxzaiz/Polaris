/**
 * house 插件前端：聊天室 Tab（挂进 chat-lite 会话设置面板，chat-settings-tab 容器契约）。
 *
 * 设计（docs/house-plugin-plan.md v3 定稿，2026-12-04）：
 * - 聊天室模式是**会话级开关**：house 服务端按 sessionId 维护「绑定表」——把当前
 *   会话绑定到小屋。开关默认关；不开 = 现有对话行为零变化（用户硬约束：
 *   「不要影响现有的对话，避免我更新后无法继续开发」）。
 * - 开启后：本会话的消息流由 house 触发引擎接管回复路由——用户消息照常落
 *   本会话（渲染/落档链零改动），但回复由小屋成员产生（@指定 / 随机），
 *   以 author 徽标写回本会话。成员各自用独立 chat-store 会话（house-<charId>）
 *   保持独立上下文——「@A 说的事 B 不知道」。
 * - 本 Tab 内容：会话绑定开关 + 成员管理（每人一小节：参与开关/模型/人设/能力）
 *   + 触发规则 + 安全阀（预算/静音）。全部读写走 /api/house/*（同源 cookie），
 *   house 插件被禁用 → fetch 失败 → Tab 内容自动隐藏（P0-4 兜底语义）。
 *
 * 手机端适配：竖排分区 + 触控行高 ≥44px；不依赖 hover。
 */
import { useCallback, useEffect, useState } from 'react';
import { CHANNEL_SESSION_ACTIVE } from '@sdk';
import { SRV_HOUSE, houseFetch, type HouseCharacter, type HouseRules, type HouseBinding } from './houseApi';

/** 能力徽标候选（展示层枚举；服务端注册表才是权威） */
const CAP_KEYS: { key: string; label: string }[] = [
  { key: 'memory', label: '记忆' },
  { key: 'tools', label: '工具' },
  { key: 'invite', label: '邀请AI' },
  { key: 'event', label: '自建事件' },
];

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      type="button"
      className={`house-toggle${on ? ' on' : ''}`}
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
    >
      <i />
    </button>
  );
}

/** 单个成员编辑卡 */
function MemberCard({ c, onUpdate, onKick }: {
  c: HouseCharacter;
  onUpdate: (patch: Partial<HouseCharacter>) => void;
  onKick?: () => void;
}) {
  const [persona, setPersona] = useState(c.persona ?? '');
  // 人设防抖：失焦/5s 静默才写服务端，避免每个按键一次请求
  useEffect(() => {
    setPersona(c.persona ?? '');
  }, [c.id]);
  const commitPersona = useCallback(() => {
    if (persona.trim() && persona !== (c.persona ?? '')) onUpdate({ persona: persona.trim() });
  }, [persona, c.persona, onUpdate]);

  return (
    <div className="house-member-card" data-char={c.id}>
      <div className="house-member-top">
        <span className={`house-avatar cid-${c.id}`} aria-hidden="true">{(c.name ?? '?').slice(0, 1)}</span>
        <div className="house-member-info">
          <b>{c.name}</b>
          <small>{c.guest ? `临时客人${c.checkoutAt ? ` · ${new Date(c.checkoutAt).toLocaleDateString('zh-CN')} 退房` : ''}` : (c.role ?? '住户')}</small>
        </div>
        <Toggle on={c.active !== false} onChange={(v) => onUpdate({ active: v })} label={`${c.name} 参与回复`} />
      </div>
      <div className="house-member-row">
        <span className="house-lbl">模型</span>
        <input
          className="house-input house-model"
          type="text"
          placeholder="跟随全局（留空）"
          defaultValue={c.modelRef?.modelId ?? ''}
          onBlur={(e) => {
            const v = e.target.value.trim();
            onUpdate({ modelRef: v ? { modelId: v } : {} });
          }}
        />
      </div>
      <div className="house-member-row house-member-col">
        <span className="house-lbl">人设</span>
        <textarea
          className="house-input house-persona"
          value={persona}
          rows={3}
          onChange={(e) => setPersona(e.target.value)}
          onBlur={commitPersona}
        />
      </div>
      <div className="house-caps">
        {CAP_KEYS.map((k) => {
          const on = Array.isArray(c.caps) ? c.caps.includes(k.key) : k.key === 'memory';
          return (
            <button
              key={k.key}
              type="button"
              className={`house-cap${on ? ' on' : ''}`}
              aria-pressed={on}
              onClick={() => onUpdate({ caps: toggleCap(c.caps, k.key) })}
            >
              {k.label}
            </button>
          );
        })}
        {c.guest && onKick && (
          <button type="button" className="house-cap house-cap-danger" onClick={onKick}>退房</button>
        )}
      </div>
    </div>
  );
}

function toggleCap(caps: string[] | undefined, key: string): string[] {
  const cur = Array.isArray(caps) && caps.length ? caps : ['memory'];
  return cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];
}

/** 聊天室 Tab 本体（chat-settings-tab 容器渲染） */
/** house /state 响应形状（binding/characters/rules 的类型化视图） */
type HouseStateResp = Partial<{
  binding: HouseBinding;
  characters: HouseCharacter[];
  rules: HouseRules;
}>;

/** 添加成员响应 */
type HouseCharacterResp = Partial<{ character: HouseCharacter }>;

/** 绑定响应 */
type HouseBindResp = Partial<{ binding: HouseBinding }>;

export function HouseChatRoomTab(): JSX.Element | null {
  const [loading, setLoading] = useState(true);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [binding, setBinding] = useState<HouseBinding | null>(null);
  const [chars, setChars] = useState<HouseCharacter[]>([]);
  const [rules, setRules] = useState<HouseRules | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // 添加成员内联表单态（替代初版 window.prompt）
  const [adding, setAdding] = useState(false);
  const [addName, setAddName] = useState('');
  const [addPersona, setAddPersona] = useState('');
  const [addModel, setAddModel] = useState('');

  // 当前活跃会话：经 window 桥取（CHANNEL_SESSION_ACTIVE，chat-lite setup 时写入，
  // shape { sessionId, title }；桥缺失时 Tab 降级为引导提示）。桥只在变更时写、
  // 不派发事件——Tab 挂载/重开时读一次 + 5s 轮询兜底（设置面板打开期间切换会话少见）。
  useEffect(() => {
    const read = (): void => {
      try {
        const w = window as unknown as Record<string, { sessionId?: string | null } | undefined>;
        const s = w[CHANNEL_SESSION_ACTIVE];
        if (s && typeof s.sessionId === 'string' && s.sessionId) setSessionId(s.sessionId);
      } catch { /* 桥缺失：显示引导 */ }
    };
    read();
    const t = setInterval(read, 5000);
    return () => clearInterval(t);
  }, []);

  const load = useCallback(async (sid: string | null): Promise<void> => {
    if (!sid) { setLoading(false); return; }
    try {
      const st = await houseFetch<HouseStateResp>(`${SRV_HOUSE}/state?sid=${encodeURIComponent(sid)}`);
      setBinding(st.binding ?? null);
      setChars(Array.isArray(st.characters) ? st.characters : []);
      setRules(st.rules ?? null);
      setErr('');
    } catch {
      setErr('小屋服务不可用（插件未启用？）');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(sessionId); }, [sessionId, load]);

  const patchChar = useCallback(async (id: string, patch: Record<string, unknown>): Promise<void> => {
    setBusy(true);
    try {
      const r = await houseFetch<HouseCharacterResp>(`${SRV_HOUSE}/characters/update`, {
        method: 'POST',
        body: JSON.stringify({ id, ...patch }),
      });
      if (r.character) setChars((cs) => [...cs.map((c) => (c.id === id ? { ...c, ...(r.character as HouseCharacter) } : c))]);
    } catch { setErr('保存失败，请重试'); } finally { setBusy(false); }
  }, []);

  const toggleBinding = useCallback(async (): Promise<void> => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      const next = !binding?.enabled;
      const r = await houseFetch<HouseBindResp>(`${SRV_HOUSE}/bind`, {
        method: 'POST',
        body: JSON.stringify({ sessionId, enabled: next }),
      });
      setBinding(r.binding ?? null);
      setErr('');
    } catch { setErr('切换失败，请重试'); } finally { setBusy(false); }
  }, [sessionId, binding, busy]);

  /** 置顶小屋开关（v5）：置顶=常驻小屋（AI 可自主发消息）；关=临时聊天室（只回不发） */
  const togglePinned = useCallback(async (): Promise<void> => {
    if (!sessionId || busy) return;
    setBusy(true);
    try {
      const r = await houseFetch<HouseBindResp>(`${SRV_HOUSE}/bind`, {
        method: 'POST',
        body: JSON.stringify({ sessionId, enabled: true, pinned: !binding?.pinned }),
      });
      setBinding(r.binding ?? null);
      setErr('');
    } catch { setErr('切换失败，请重试'); } finally { setBusy(false); }
  }, [sessionId, binding, busy]);

  if (loading) return <div className="house-tab-loading">加载中…</div>;
  if (err && !chars.length) return <div className="house-tab-err">{err}</div>;
  if (!sessionId) {
    return (
      <div className="house-tab-hint">
        先打开一个 AI 对话会话，再来这里开启聊天室（把该会话变成多角色聊天室）。
      </div>
    );
  }

  const on = !!binding?.enabled;

  return (
    <div className="house-tab" data-on={on ? '1' : '0'}>
      <div className="house-row house-row-head">
        <div className="house-row-txt">
          <b>聊天室模式（本会话）</b>
          <small>开启后本会话由小屋成员回复：@名字 指定成员，不 @ 随机；关闭即恢复普通 AI 对话，现有消息不受影响。</small>
        </div>
        <Toggle on={on} onChange={() => void toggleBinding()} label="聊天室模式" />
      </div>

      {on && (
        <>
          <div className="house-row house-row-head">
            <div className="house-row-txt">
              <b>置顶小屋</b>
              <small>置顶=常驻小屋：成员可自主随机发消息（受每日预算/静音时段约束）。不置顶=临时聊天室：只有你发消息成员才回。</small>
            </div>
            <Toggle on={!!binding?.pinned} onChange={() => void togglePinned()} label="置顶小屋" />
          </div>
          <div className="house-sec">成员（每人独立上下文与设置）</div>
          {chars.length === 0 && (
            <div className="house-empty-guide">
              还没有成员。添加一个 AI 成员（名字 + 人设 + 模型），本会话的回复就由它来接。
            </div>
          )}
          {chars.map((c) => (
            <MemberCard
              key={c.id}
              c={c}
              onUpdate={(p) => void patchChar(c.id, p)}
              onKick={() => {
                void houseFetch(`${SRV_HOUSE}/characters/delete`, {
                  method: 'POST',
                  body: JSON.stringify({ id: c.id }),
                }).then(() => setChars((cs) => cs.filter((x) => x.id !== c.id))).catch(() => setErr('退房失败'));
              }}
            />
          ))}

          {/* 添加成员：内联表单（手机端友好；替代初版 window.prompt 的糟糕体验） */}
          {adding ? (
            <div className="house-add-form">
              <div className="house-member-row">
                <span className="house-lbl">名字</span>
                <input className="house-input" type="text" placeholder="如：小满" value={addName}
                  onChange={(e) => setAddName(e.target.value)} autoFocus />
              </div>
              <div className="house-member-row house-member-col">
                <span className="house-lbl">人设（它怎么说话、什么性格）</span>
                <textarea className="house-input house-persona" rows={2} placeholder="如：温柔的邻居姐姐，爱做饭，说话轻声细语"
                  value={addPersona} onChange={(e) => setAddPersona(e.target.value)} />
              </div>
              <div className="house-member-row">
                <span className="house-lbl">模型</span>
                <input className="house-input house-model" type="text" placeholder="跟随全局（留空）"
                  value={addModel} onChange={(e) => setAddModel(e.target.value)} />
              </div>
              <div className="house-add-actions">
                <button type="button" className="house-cap" onClick={() => { setAdding(false); setAddName(''); setAddPersona(''); setAddModel(''); }}>取消</button>
                <button type="button" className="house-cap house-cap-ok" disabled={!addName.trim() || busy} onClick={() => {
                  void (async () => {
                    setBusy(true);
                    try {
                      const r = await houseFetch<HouseCharacterResp>(`${SRV_HOUSE}/characters/create`, {
                        method: 'POST',
                        body: JSON.stringify({
                          name: addName.trim(),
                          persona: addPersona.trim() || '一位聊天室成员',
                          role: '成员',
                          ...(addModel.trim() ? { modelRef: { modelId: addModel.trim() } } : {}),
                        }),
                      });
                      if (r.character) {
                        setChars((cs) => [...cs, r.character as HouseCharacter]);
                        setAdding(false); setAddName(''); setAddPersona(''); setAddModel('');
                        setErr('');
                      }
                    } catch { setErr('添加失败，请重试'); } finally { setBusy(false); }
                  })();
                }}>添加成员</button>
              </div>
            </div>
          ) : (
            <button type="button" className="house-invite-btn" onClick={() => setAdding(true)}>
              ＋ 添加 AI 成员
            </button>
          )}

          {rules && (
            <>
              <div className="house-sec">安全阀</div>
              <div className="house-row">
                <span className="house-lbl">每日发言上限</span>
                <div className="house-range">
                  <input
                    type="range" min={10} max={80} step={5}
                    value={rules.dailyLimit}
                    onChange={(e) => setRules({ ...rules, dailyLimit: Number(e.target.value) })}
                    onMouseUp={() => void houseFetch(`${SRV_HOUSE}/rules/update`, { method: 'POST', body: JSON.stringify({ dailyLimit: rules.dailyLimit }) })}
                    onTouchEnd={() => void houseFetch(`${SRV_HOUSE}/rules/update`, { method: 'POST', body: JSON.stringify({ dailyLimit: rules.dailyLimit }) })}
                    aria-label="每日发言上限"
                  />
                  <b>{rules.dailyLimit} 条</b>
                </div>
              </div>
              <div className="house-row">
                <span className="house-lbl">静音时段<span className="house-sub">（只拦自动触发，@ 永远放行）</span></span>
                <select
                  className="house-input"
                  value={`${rules.quietFrom},${rules.quietTo}`}
                  onChange={(e) => {
                    const [f, t] = e.target.value.split(',').map(Number);
                    setRules({ ...rules, quietFrom: f, quietTo: t });
                    void houseFetch(`${SRV_HOUSE}/rules/update`, { method: 'POST', body: JSON.stringify({ quietFrom: f, quietTo: t }) });
                  }}
                >
                  <option value="0,7">0:00–7:00（默认）</option>
                  <option value="23,8">23:00–8:00</option>
                  <option value="-1,-1">关闭</option>
                </select>
              </div>
            </>
          )}
        </>
      )}
      {err && chars.length > 0 && <div className="house-tab-err">{err}</div>}
    </div>
  );
}
