/**
 * 聊天室统一设置与诊断抽屉（精简 3 栏，不凌乱）：
 *   1. 对话与群：快聊↔深度分析、思考强度(兼容 low/high/max)、自主权限档位、模型选择、快捷短语/全屏编辑、群切换与氛围档位、角色管理
 *   2. 情报与定时：一键补齐 10 路全网源、关注话题与动态源(含 browser_watch)、主动节奏/勿扰/日常烟火气/Token 预算与小米离线推送体检
 *   3. 诊断与撤销：运行诊断日志（PulseRunLog）+ AI 变更一键撤销（EvolutionLog）
 */
import { useEffect, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import {
  makeChatroomId,
  normalizeSchedule,
  type ChatRoom,
  type InterestTopic,
  type ProactiveSchedule,
  type RoomPersona,
  type RoomVibeLevel,
  type WatchSource,
} from '../core/chatroom.ts';
import { getProviderModels, type AutonomyMode } from '../core/settings.ts';
import type { ThinkingEffort } from '../core/types.ts';
import type { WatchSourceKind } from '../core/web-search.ts';
import { Button, Icon, Pill, Sheet, Toggle } from './ui.tsx';

type TabId = 'chat' | 'intel' | 'diag';

const EFFORT_CHOICES: Array<{ id: ThinkingEffort | null; label: string }> = [
  { id: null, label: '自动' },
  { id: 'off', label: '关闭' },
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'max', label: '极高' },
];

const AUTONOMY_CHOICES: Array<{ id: AutonomyMode; label: string }> = [
  { id: 'strict', label: '保守' },
  { id: 'balanced', label: '标准' },
  { id: 'yolo', label: '自由' },
];

export function ChatRoomConfigSheet(): React.JSX.Element | null {
  const open = useStore(app.store, (s) => s.chatroomConfigOpen);
  const bundle = useStore(app.store, (s) => s.chatroomBundle);
  const activeRoomId = useStore(app.store, (s) => s.activeChatRoomId);
  const chatMode = useStore(app.store, (s) => s.chatroomMode);
  const chatEffort = useStore(app.store, (s) => s.chatroomEffort);
  const settings = useStore(app.store, (s) => s.settings);
  const [tab, setTab] = useState<TabId>('chat');

  const [newTopicTitle, setNewTopicTitle] = useState('');
  const [newTopicKeywords, setNewTopicKeywords] = useState('');
  const [newTopicTtl, setNewTopicTtl] = useState('');

  const [newSrcKind, setNewSrcKind] = useState<WatchSourceKind>('search_query');
  const [newSrcTitle, setNewSrcTitle] = useState('');
  const [newSrcTarget, setNewSrcTarget] = useState('');
  const [testingSrcId, setTestingSrcId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; text: string }>>({});

  const [newPersonaName, setNewPersonaName] = useState('');
  const [newPersonaDesc, setNewPersonaDesc] = useState('');
  const [bgHealth, setBgHealth] = useState<{ ignoringBatteryOpt: boolean; platform: string } | null>(null);

  useEffect(() => {
    if (open && tab === 'intel') {
      void app.getBackgroundHealth().then(setBgHealth);
    }
  }, [open, tab]);

  if (!open || !bundle) return null;

  const close = (): void => app.setChatroomConfigOpen(false);
  const { rooms, personas, topics, sources, schedule, pulseMeta, pulseLogs, evolutionLog } = bundle;

  const modelChoices: Array<{ value: string; label: string }> = [];
  for (const p of settings.providers) {
    if (!p.enabled) continue;
    for (const m of getProviderModels(p)) {
      modelChoices.push({ value: `${p.id}::${m.id}`, label: `${p.name || p.id} / ${m.label || m.id}` });
    }
  }
  const refToVal = (ref?: { providerId: string; modelId: string } | null): string =>
    ref ? `${ref.providerId}::${ref.modelId}` : '';
  const valToRef = (v: string): { providerId: string; modelId: string } | null => {
    if (!v.includes('::')) return null;
    const [providerId, modelId] = v.split('::');
    return providerId && modelId ? { providerId, modelId } : null;
  };

  const updateSchedule = (patch: Partial<ProactiveSchedule>, label: string): void => {
    void app.mutateChatroomFromUi<ProactiveSchedule>('schedule', label, (cur) => ({
      next: normalizeSchedule({ ...cur, ...patch }),
    }));
  };

  const addTopic = async (): Promise<void> => {
    const title = newTopicTitle.trim();
    if (!title) return;
    const keywords = newTopicKeywords
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
    const kws = keywords.length ? keywords : [title];
    const ttlDays = Number(newTopicTtl);
    const now = Date.now();
    const created: InterestTopic = {
      id: makeChatroomId('topic', now),
      title,
      note: title,
      keywords: kws,
      weight: 70,
      origin: 'user',
      enabled: true,
      locked: false,
      expiresAt: Number.isFinite(ttlDays) && ttlDays > 0 ? now + ttlDays * 86_400_000 : null,
      stats: { hits: 0, likes: 0, mutes: 0 },
      updatedAt: now,
    };
    await app.mutateChatroomFromUi<InterestTopic[]>('topics', `新增话题「${title}」`, (cur) => ({
      next: [...cur, created],
    }));
    const src: WatchSource = {
      id: makeChatroomId('src', now),
      kind: 'search_query',
      title: `${title} · 联网搜索`,
      config: { query: kws[0], freshness: 'year' },
      topicIds: [created.id],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    };
    await app.mutateChatroomFromUi<WatchSource[]>('sources', `自动添加搜索源「${src.title}」`, (cur) => ({
      next: [...cur, src],
    }));
    setNewTopicTitle('');
    setNewTopicKeywords('');
    setNewTopicTtl('');
    app.toast(`已添加话题「${title}」`, 'info');
  };

  const addSource = async (): Promise<void> => {
    const target = newSrcTarget.trim();
    if (!target) return;
    const now = Date.now();
    const title = newSrcTitle.trim() || target.slice(0, 28);
    const src: WatchSource = {
      id: makeChatroomId('src', now),
      kind: newSrcKind,
      title,
      config: newSrcKind === 'search_query' ? { query: target, freshness: 'year' } : { url: target },
      topicIds: topics[0] ? [topics[0].id] : [],
      enabled: true,
      failCount: 0,
      updatedAt: now,
    };
    await app.mutateChatroomFromUi<WatchSource[]>('sources', `新增情报源「${title}」`, (cur) => ({
      next: [...cur, src],
    }));
    setNewSrcTitle('');
    setNewSrcTarget('');
    app.toast(`已添加情报源「${title}」`, 'info');
  };

  const testSource = async (id: string): Promise<void> => {
    setTestingSrcId(id);
    try {
      const r = await app.testWatchSourceNow(id);
      setTestResult((prev) => ({ ...prev, [id]: r }));
    } finally {
      setTestingSrcId(null);
    }
  };

  const addPersona = async (): Promise<void> => {
    const name = newPersonaName.trim();
    if (!name) return;
    const created: RoomPersona = {
      id: makeChatroomId('persona'),
      name,
      emoji: '💬',
      persona: newPersonaDesc.trim() || '有脾气有梗的活人搭子，说话短句自然。',
      interests: [],
      talkativeness: 0.78,
      modelRef: null,
    };
    await app.mutateChatroomFromUi<RoomPersona[]>('personas', `新增角色「${name}」`, (cur) => ({
      next: [...cur, created],
    }));
    setNewPersonaName('');
    setNewPersonaDesc('');
    app.toast(`已创建角色「${name}」`, 'info');
  };

  return (
    <Sheet title="对话与群聊设置" onClose={close}>
      <div className="pp-cr-tabs" role="tablist">
        {(
          [
            ['chat', '对话与群'],
            ['intel', '情报与定时'],
            ['diag', `诊断(${pulseLogs.length + evolutionLog.length})`],
          ] as Array<[TabId, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`pp-cr-tab${tab === id ? ' is-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* 分栏 1：对话与群（快聊/深度分析、思考强度、自主权限、模型、群与角色、快捷工具） */}
      {tab === 'chat' && (
        <div className="pp-cr-sheet-body">
          <div className="pp-card pp-cr-form-card">
            <div className="pp-card-title">回复模式 & 思考强度</div>
            <div className="pp-row" style={{ gap: 8 }}>
              <button
                type="button"
                className={`pp-mini-btn pp-grow${chatMode === 'fast' ? ' on' : ''}`}
                data-testid="sheet-mode-fast"
                onClick={() => app.setChatroomMode('fast')}
              >
                快聊秒回
              </button>
              <button
                type="button"
                className={`pp-mini-btn pp-grow${chatMode === 'deep' ? ' on' : ''}`}
                data-testid="sheet-mode-deep"
                onClick={() => app.setChatroomMode('deep')}
              >
                深度分析（先查证再答）
              </button>
            </div>
            <div className="pp-row" style={{ gap: 5, flexWrap: 'wrap' }}>
              <span className="pp-muted pp-small">思考：</span>
              {EFFORT_CHOICES.map((ef) => (
                <button
                  key={String(ef.id)}
                  type="button"
                  className={`pp-mini-btn${chatEffort === ef.id ? ' on' : ''}`}
                  onClick={() => app.setChatroomEffort(ef.id)}
                >
                  {ef.label}
                </button>
              ))}
            </div>
            <div className="pp-row" style={{ gap: 5, flexWrap: 'wrap' }}>
              <span className="pp-muted pp-small">工具权限：</span>
              {AUTONOMY_CHOICES.map((au) => (
                <button
                  key={au.id}
                  type="button"
                  className={`pp-mini-btn${settings.autonomyMode === au.id ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ autonomyMode: au.id })}
                >
                  {au.label}
                </button>
              ))}
            </div>
            <label className="pp-cr-field">
              <span>聊天室模型（留空跟随全局默认）</span>
              <select
                className="pp-input pp-input-block"
                value={refToVal(schedule.chatModelRef)}
                onChange={(e) => updateSchedule({ chatModelRef: valToRef(e.target.value) }, '切换聊天室模型')}
              >
                <option value="">跟随当前默认模型</option>
                {modelChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="pp-row" style={{ gap: 8 }}>
              <Button
                variant="soft"
                small
                onClick={() => {
                  close();
                  window.dispatchEvent(new Event('polaris:compose-expand'));
                }}
              >
                全屏编辑输入框
              </Button>
              <Button
                variant="soft"
                small
                onClick={() => {
                  close();
                  app.openPanelHub();
                }}
              >
                打开工作台面板
              </Button>
            </div>
          </div>

          <div className="pp-cr-section-title">群聊与氛围档位（{rooms.length}）</div>
          {rooms.map((r) => {
            const vibe: RoomVibeLevel = r.vibeLevel || 'lively';
            return (
              <div key={r.id} className="pp-card pp-cr-item-card">
                <div className="pp-row">
                  <div className="pp-grow">
                    <div className="pp-card-title">
                      {r.name} {r.id === activeRoomId && <Pill tone="ok">当前</Pill>}
                    </div>
                    <div className="pp-muted pp-small">
                      {r.mode === 'group' ? '多角色群聊' : '熟人单聊'} ·{' '}
                      {r.memberIds.map((mid) => personas.find((p) => p.id === mid)?.name || mid).join('、')}
                    </div>
                  </div>
                  <Toggle
                    on={r.proactiveEnabled}
                    onChange={(v) =>
                      void app.mutateChatroomFromUi<ChatRoom[]>('rooms', `${v ? '开启' : '关闭'}「${r.name}」主动冒泡`, (cur) => ({
                        next: cur.map((x) => (x.id === r.id ? { ...x, proactiveEnabled: v } : x)),
                      }))
                    }
                  />
                </div>
                <div className="pp-row" style={{ gap: 6 }}>
                  <span className="pp-muted pp-small">氛围：</span>
                  {(
                    [
                      ['chill', '安静'],
                      ['normal', '正常'],
                      ['lively', '热闹话痨'],
                    ] as Array<[RoomVibeLevel, string]>
                  ).map(([lv, lbl]) => (
                    <button
                      key={lv}
                      type="button"
                      className={`pp-mini-btn${vibe === lv ? ' on' : ''}`}
                      onClick={() =>
                        void app.mutateChatroomFromUi<ChatRoom[]>('rooms', `调整「${r.name}」氛围为 ${lbl}`, (cur) => ({
                          next: cur.map((x) => (x.id === r.id ? { ...x, vibeLevel: lv } : x)),
                        }))
                      }
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <div className="pp-cr-item-actions">
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => {
                      void app.selectChatRoom(r.id);
                      close();
                    }}
                  >
                    进入
                  </button>
                  {rooms.length > 1 && (
                    <button
                      type="button"
                      className="pp-mini-btn pp-danger-btn"
                      onClick={() =>
                        void app.mutateChatroomFromUi<ChatRoom[]>('rooms', `删除房间「${r.name}」`, (cur) => ({
                          next: cur.filter((x) => x.id !== r.id),
                        }))
                      }
                    >
                      删除
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          <div className="pp-card pp-cr-form-card">
            <div className="pp-card-title">群友角色（{personas.length}）· 新增角色</div>
            <div className="pp-muted pp-small">
              {personas.map((p) => `${p.emoji || '💬'}${p.name}`).join('  ')}
            </div>
            <input
              className="pp-input pp-input-block"
              placeholder="新角色昵称，如：财经老王"
              value={newPersonaName}
              onChange={(e) => setNewPersonaName(e.target.value)}
            />
            <div className="pp-row" style={{ gap: 8 }}>
              <input
                className="pp-input pp-input-block pp-grow"
                placeholder="性格与擅长方向"
                value={newPersonaDesc}
                onChange={(e) => setNewPersonaDesc(e.target.value)}
              />
              <Button variant="soft" onClick={() => void addPersona()} disabled={!newPersonaName.trim()}>
                添加
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 分栏 2：情报与定时（全网热榜源、关注话题、自定义源、主动节奏与小米后台体检） */}
      {tab === 'intel' && (
        <div className="pp-cr-sheet-body">
          <div className="pp-card pp-cr-item-card">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">一键补齐活人氛围群 & 全网优质情报源</div>
                <div className="pp-muted pp-small">补齐中国政府网、百度热搜、头条热榜、澎湃、B站、知乎日报、少数派、IT之家（保留你的自定义）</div>
              </div>
              <Button variant="soft" small onClick={() => void app.upgradeChatroomPresets()}>
                一键补齐
              </Button>
            </div>
          </div>

          <div className="pp-card pp-cr-form-card">
            <div className="pp-row" style={{ justifyContent: 'space-between' }}>
              <div>
                <div className="pp-card-title">主动逛网与群友冒泡</div>
                <div className="pp-muted pp-small">
                  今日 {pulseMeta.todayGlobalCount}/{schedule.dailyCap} · 上次：{pulseMeta.lastPulseNote}
                </div>
              </div>
              <Toggle on={schedule.enabled} onChange={(v) => updateSchedule({ enabled: v }, v ? '开启主动冒泡' : '关闭主动冒泡')} />
            </div>
            <div className="pp-row" style={{ justifyContent: 'space-between' }}>
              <span className="pp-small">日常烟火气闲聊（饭点/摸鱼/热梗）</span>
              <Toggle
                on={schedule.dailyBanterEnabled}
                onChange={(v) => updateSchedule({ dailyBanterEnabled: v }, v ? '开启日常烟火气' : '关闭日常烟火气')}
              />
            </div>
            <div className="pp-row" style={{ justifyContent: 'space-between' }}>
              <span className="pp-small">久未进群打开自动轻热场</span>
              <Toggle
                on={schedule.ambientWarmth}
                onChange={(v) => updateSchedule({ ambientWarmth: v }, v ? '开启进群热场' : '关闭进群热场')}
              />
            </div>
            <div className="pp-row" style={{ gap: 8 }}>
              <label className="pp-cr-field pp-grow">
                <span>间隔(分)</span>
                <input
                  className="pp-input pp-input-block"
                  type="number"
                  min={15}
                  max={1440}
                  value={schedule.intervalMin}
                  onChange={(e) => updateSchedule({ intervalMin: Number(e.target.value) || 90 }, '修改巡检间隔')}
                />
              </label>
              <label className="pp-cr-field pp-grow">
                <span>每日上限</span>
                <input
                  className="pp-input pp-input-block"
                  type="number"
                  min={1}
                  max={20}
                  value={schedule.dailyCap}
                  onChange={(e) => updateSchedule({ dailyCap: Number(e.target.value) || 6 }, '修改每日上限')}
                />
              </label>
              <label className="pp-cr-field pp-grow">
                <span>Token 软预算</span>
                <input
                  className="pp-input pp-input-block"
                  type="number"
                  min={0}
                  step={5000}
                  value={schedule.dailyTokenBudget}
                  onChange={(e) => updateSchedule({ dailyTokenBudget: Number(e.target.value) || 0 }, '修改 Token 预算')}
                />
              </label>
            </div>
            <div className="pp-row" style={{ justifyContent: 'space-between' }}>
              <span className="pp-small">勿扰时段（{schedule.quietHours.start}~{schedule.quietHours.end}）</span>
              <Toggle
                on={schedule.quietHours.enabled}
                onChange={(v) => updateSchedule({ quietHours: { ...schedule.quietHours, enabled: v } }, v ? '开启勿扰' : '关闭勿扰')}
              />
            </div>
            <div className="pp-row" style={{ gap: 8, justifyContent: 'space-between' }}>
              <Pill tone={bgHealth?.ignoringBatteryOpt ? 'ok' : 'warn'}>
                {bgHealth?.ignoringBatteryOpt ? '离线推送已就绪' : '建议开省电无限制'}
              </Pill>
              <div className="pp-row" style={{ gap: 6 }}>
                <button type="button" className="pp-mini-btn" onClick={() => void app.openBatteryOptSettings()}>
                  省电设置
                </button>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    close();
                    app.openSettings('capabilities');
                  }}
                >
                  搜索引擎
                </button>
              </div>
            </div>
          </div>

          <div className="pp-cr-section-title">关注话题（{topics.length}）</div>
          {topics.map((t) => (
            <div key={t.id} className="pp-card pp-cr-item-card">
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">{t.locked ? '🔒 ' : ''}{t.title}</div>
                  <div className="pp-muted pp-small">权重 {t.weight} · 命中 {t.stats.hits} · 赞 {t.stats.likes}</div>
                </div>
                <Toggle
                  on={t.enabled}
                  onChange={(v) =>
                    void app.mutateChatroomFromUi<InterestTopic[]>('topics', `${v ? '启用' : '停用'}话题「${t.title}」`, (cur) => ({
                      next: cur.map((x) => (x.id === t.id ? { ...x, enabled: v, updatedAt: Date.now() } : x)),
                    }))
                  }
                />
              </div>
              <div className="pp-cr-item-actions">
                <div className="pp-row" style={{ gap: 6 }}>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() =>
                      void app.mutateChatroomFromUi<InterestTopic[]>('topics', `${t.locked ? '解锁' : '锁定'}话题「${t.title}」`, (cur) => ({
                        next: cur.map((x) => (x.id === t.id ? { ...x, locked: !x.locked } : x)),
                      }))
                    }
                  >
                    {t.locked ? '解锁' : '锁定'}
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() =>
                      void app.mutateChatroomFromUi<InterestTopic[]>('topics', `提高「${t.title}」权重`, (cur) => ({
                        next: cur.map((x) => (x.id === t.id ? { ...x, weight: Math.min(100, x.weight + 10) } : x)),
                      }))
                    }
                  >
                    +权重
                  </button>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn pp-danger-btn"
                  onClick={() =>
                    void app.mutateChatroomFromUi<InterestTopic[]>('topics', `删除话题「${t.title}」`, (cur) => ({
                      next: cur.filter((x) => x.id !== t.id),
                    }))
                  }
                >
                  删除
                </button>
              </div>
            </div>
          ))}

          <div className="pp-card pp-cr-form-card">
            <div className="pp-card-title">新增关注方向</div>
            <input
              className="pp-input pp-input-block"
              placeholder="话题名，如：杭州社保补贴 / 周末露营"
              value={newTopicTitle}
              onChange={(e) => setNewTopicTitle(e.target.value)}
            />
            <div className="pp-row" style={{ gap: 8 }}>
              <input
                className="pp-input pp-input-block pp-grow"
                placeholder="关键词（可留空）"
                value={newTopicKeywords}
                onChange={(e) => setNewTopicKeywords(e.target.value)}
              />
              <input
                className="pp-input pp-input-block"
                style={{ width: 82 }}
                type="number"
                placeholder="天数"
                value={newTopicTtl}
                onChange={(e) => setNewTopicTtl(e.target.value)}
              />
              <Button variant="primary" small onClick={() => void addTopic()} disabled={!newTopicTitle.trim()}>
                添加
              </Button>
            </div>
          </div>

          <div className="pp-cr-section-title">动态情报源（{sources.length}）</div>
          {sources.map((src) => {
            const tr = testResult[src.id];
            return (
              <div key={src.id} className="pp-card pp-cr-item-card">
                <div className="pp-row">
                  <div className="pp-grow">
                    <div className="pp-card-title">{src.title}</div>
                    <div className="pp-muted pp-small">
                      [{src.kind}] {src.config.query || src.config.url}
                      {src.failCount > 0 ? ` · 失败 ${src.failCount}` : ''}
                    </div>
                  </div>
                  <Toggle
                    on={src.enabled}
                    onChange={(v) =>
                      void app.mutateChatroomFromUi<WatchSource[]>('sources', `${v ? '启用' : '停用'}情报源「${src.title}」`, (cur) => ({
                        next: cur.map((x) => (x.id === src.id ? { ...x, enabled: v, failCount: v ? 0 : x.failCount } : x)),
                      }))
                    }
                  />
                </div>
                {tr && <div className={`pp-small ${tr.ok ? 'pp-muted' : 'pp-err-text'}`}>{tr.text}</div>}
                <div className="pp-cr-item-actions">
                  <button type="button" className="pp-mini-btn" disabled={testingSrcId === src.id} onClick={() => void testSource(src.id)}>
                    {testingSrcId === src.id ? '试抓中…' : '试抓'}
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn pp-danger-btn"
                    onClick={() =>
                      void app.mutateChatroomFromUi<WatchSource[]>('sources', `删除情报源「${src.title}」`, (cur) => ({
                        next: cur.filter((x) => x.id !== src.id),
                      }))
                    }
                  >
                    删除
                  </button>
                </div>
              </div>
            );
          })}

          <div className="pp-card pp-cr-form-card">
            <div className="pp-card-title">添加自定义源（含后台真浏览器监控）</div>
            <div className="pp-row" style={{ gap: 5, flexWrap: 'wrap' }}>
              {(
                [
                  ['search_query', '联网搜索'],
                  ['rss_atom', 'RSS'],
                  ['json_api', 'JSON'],
                  ['web_watch', '网页变动'],
                  ['browser_watch', '后台浏览器'],
                ] as Array<[WatchSourceKind, string]>
              ).map(([k, lbl]) => (
                <button key={k} type="button" className={`pp-mini-btn${newSrcKind === k ? ' on' : ''}`} onClick={() => setNewSrcKind(k)}>
                  {lbl}
                </button>
              ))}
            </div>
            <input
              className="pp-input pp-input-block"
              placeholder="名称（可选）"
              value={newSrcTitle}
              onChange={(e) => setNewSrcTitle(e.target.value)}
            />
            <div className="pp-row" style={{ gap: 8 }}>
              <input
                className="pp-input pp-input-block pp-grow"
                placeholder={newSrcKind === 'search_query' ? '搜索词' : '完整 https:// 网址'}
                value={newSrcTarget}
                onChange={(e) => setNewSrcTarget(e.target.value)}
              />
              <Button variant="soft" small onClick={() => void addSource()} disabled={!newSrcTarget.trim()}>
                添加
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 分栏 3：运行诊断与 AI 变更一键撤销 */}
      {tab === 'diag' && (
        <div className="pp-cr-sheet-body" data-testid="chatroom-pulse-logs">
          <div className="pp-cr-section-title">最近巡检/调研运行记录（{pulseLogs.length}）</div>
          {pulseLogs.length === 0 ? (
            <div className="pp-card pp-muted pp-small">还没有运行记录。</div>
          ) : (
            pulseLogs.slice(0, 12).map((log) => (
              <div key={log.id} className="pp-card pp-cr-item-card">
                <div className="pp-row" style={{ justifyContent: 'space-between' }}>
                  <div className="pp-card-title">{log.pickedTitle || log.note}</div>
                  <Pill tone={log.status === 'spoken' ? 'ok' : log.status === 'error' ? 'bad' : 'neutral'}>
                    {log.status} · {log.trigger}
                  </Pill>
                </div>
                <div className="pp-muted pp-small">
                  {new Date(log.at).toLocaleString('zh-CN')} · {log.durationMs}ms
                  {log.tokensUsed ? ` · ${log.tokensUsed} tok` : ''}
                </div>
                <div className="pp-small">{log.note}</div>
              </div>
            ))
          )}

          <div className="pp-cr-section-title">AI 与规则变更记录（可一键撤销，{evolutionLog.length}）</div>
          {evolutionLog.length === 0 ? (
            <div className="pp-card pp-muted pp-small">暂无变更记录。</div>
          ) : (
            evolutionLog.slice(0, 15).map((e) => (
              <div key={e.id} className="pp-card pp-cr-item-card">
                <div className="pp-row">
                  <div className="pp-grow">
                    <div className="pp-card-title">{e.summary}</div>
                    <div className="pp-muted pp-small">
                      {new Date(e.at).toLocaleString('zh-CN')} · {e.actor} · {e.target}
                    </div>
                  </div>
                  {e.reverted ? (
                    <Pill tone="neutral">已撤销</Pill>
                  ) : (
                    <button
                      type="button"
                      className="pp-mini-btn"
                      data-testid={`revert-evo-${e.id}`}
                      onClick={() => void app.revertChatroomEvolution(e.id)}
                    >
                      <Icon name="refresh" size={13} /> 撤销
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </Sheet>
  );
}
