/**
 * house 服务端半边：小屋——多角色 AI 聊天室（docs/house-plugin-plan.md，方案 v2 定稿）。
 *
 * 职责：
 * 1. /api/house/*：公共消息流 / 角色注册表 / 规则与预算 / 临时事件的读写（kv-store）。
 * 2. 触发引擎：事件发布 → 匹配订阅角色 → loopback /api/agent/start 发起完整编排
 *    （sessionId=角色专属 chat-store 会话，人设+小屋近况进 prompt；同 cron-agent 模式）。
 * 3. house 工具（registry.registerTool，AI 对话内可用）：
 *    house_speak（角色发言落流，一次编排可多次=连发）/ house_quiet（安静）。
 *
 * 边界（对齐项目纪律）：
 * - 零引擎知识：角色 modelRef 原样透传 /api/agent/start，由 runner/适配器解析报错。
 * - 存储走 kv-store service（registry.getService('kv-store')），不自建 sqlite。
 * - 安全阀（方案 §2.1）：预算硬闸（发言条数/日）+ 静音时段 + 每角色会话单飞；
 *   危险动作不在此插件放行（硬线①由 runner 既有审批链兜底）。
 * - P0 范围（docs/house-plugin-plan.md §六）：user.say 事件 → 随机活跃角色回复；
 *   @指定、AI 自建事件、host.* 桥、house_invite/house_event/house_config 属 P1+，不在本文件。
 */
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';

const NS = 'house';
const KEY_STREAM = 'stream';
const KEY_CHARACTERS = 'characters';
const KEY_RULES = 'rules';
const KEY_EVENTS = 'events';
const KEY_CURSOR = 'cursor';
const KEY_DAILY = 'daily';
const KEY_BINDINGS = 'bindings';

const MAX_STREAM = 500;          // 公共流截断长度（条）
const MAX_EVENT_TEXT = 2000;      // 单条消息/事件文本上限（字）
const MAX_CHARACTERS = 20;       // 住户数上限
const BODY_LIMIT = 256 * 1024;
const MAX_BINDING_SESSIONS = 50; // 绑定表上限（会话级聊天室开关）

/** 会话 id 合法性（chat-lite 会话 id 形如 s-<36>-<5>；agent-runner 同款口径） */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 角色默认表：**空**（2026-12-04 用户定稿：代码不内置任何角色与效果内容，只提供功能；
 * 角色由用户在聊天室 Tab 自行添加）。首次进入时注册表为空 → UI 引导「添加成员」。
 */
const DEFAULT_CHARACTERS = [];

const DEFAULT_RULES = {
  /** 自由度档位：L1 规则 / L2 半自由（默认）/ L3 最大自由（方案 §2.1） */
  level: 'L2',
  /** 预算：所有角色每日发言条数合计（烧完即静默，次日自动恢复） */
  dailyLimit: 40,
  /** 静音时段（本地时区小时，含头不含尾）；-1 表示关闭 */
  quietFrom: 0,
  quietTo: 7,
  /** 单事件触发的最大角色数（随机轮换时最多叫几个） */
  maxPerTrigger: 1,
};

/* ---------------- kv 封装 ---------------- */

function makeStore(kvService) {
  const get = (key, fallback) => {
    const v = kvService?.get?.(NS, key);
    return v === undefined || v === null ? fallback : v;
  };
  const set = (key, value) => {
    if (!kvService) throw new Error('kv-store 未装配');
    kvService.set(NS, key, value);
  };
  return { get, set };
}

function normalizeModelRef(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const ref = {};
  for (const f of ['engineId', 'providerId', 'modelId', 'option']) {
    if (raw[f] !== undefined && raw[f] !== null && String(raw[f]).trim()) ref[f] = String(raw[f]).slice(0, 200);
  }
  return ref;
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function inQuietHours(rules) {
  if (!rules || rules.quietFrom < 0 || rules.quietTo < 0) return false;
  const h = new Date().getHours();
  const from = Number(rules.quietFrom);
  const to = Number(rules.quietTo);
  if (from === to) return false;
  return from < to ? (h >= from && h < to) : (h >= from || h < to); // 跨零点
}

/* ---------------- 组 prompt ---------------- */

function buildPrompt(character, eventText, recent) {
  // v5 通知模式（2026-12-04 用户定稿）：不再把历史拼接进消息正文。
  // 用户消息只带一条极简「通知」（像收到一条消息提醒）；人设/小屋身份走系统提示词
  // （house.system-prompt service，runner seedShadow 注入）；AI 要看消息详情自己调
  // house_read 工具读（像人点开通知看内容，看多少、怎么看由 AI 决定）。
  return `${eventText}\n\n（提示：可先调用 house_read 工具查看小屋最近消息了解上下文，再决定怎么回。）`;
}

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const registry = options.registry;
  const dataDir = options.dataDir;
  const hardOff = process.env.PLITE_HOUSE === '0';
  const selfPort = () => Number(process.env.PLITE_SELF_PORT ?? process.env.PORT ?? 5000);
  const store = makeStore(registry?.getService?.('kv-store'));

  const audit = (entry) => {
    try { options.logger?.info?.(`[house] ${JSON.stringify(entry).slice(0, 300)}`); } catch { /* */ }
  };

  /* ---------------- 数据读写 ---------------- */

  function loadStream() {
    const v = store.get(KEY_STREAM, []);
    return Array.isArray(v) ? v.filter((m) => m && typeof m === 'object') : [];
  }
  function saveStream(list) {
    store.set(KEY_STREAM, list.slice(-MAX_STREAM));
  }
  function appendStream(item) {
    const list = loadStream();
    list.push(item);
    saveStream(list);
    return item;
  }

  function loadCharacters() {
    const v = store.get(KEY_CHARACTERS, null);
    if (!Array.isArray(v) || !v.length) {
      // 首次访问播种默认住户（写回 kv，后续以注册表为准）
      const seeded = DEFAULT_CHARACTERS.map((c) => ({ ...c, modelRef: { ...c.modelRef } }));
      store.set(KEY_CHARACTERS, seeded);
      return seeded;
    }
    return v.filter((c) => c && typeof c === 'object' && c.id);
  }
  function saveCharacters(list) {
    store.set(KEY_CHARACTERS, list);
  }

  function loadRules() {
    const v = store.get(KEY_RULES, null);
    return { ...DEFAULT_RULES, ...(v && typeof v === 'object' ? v : {}) };
  }
  function saveRules(r) {
    store.set(KEY_RULES, r);
  }

  function loadEvents() {
    const v = store.get(KEY_EVENTS, []);
    return Array.isArray(v) ? v.filter((e) => e && typeof e === 'object') : [];
  }
  function saveEvents(list) {
    store.set(KEY_EVENTS, list.slice(-100));
  }

  /* ---------------- 会话绑定表（v3：聊天室模式 = 会话级开关） ----------------
   * 绑定后该 AI 对话会话的回复路由交给小屋：用户消息照常落本会话（落档链零改动），
   * 成员回复以 assistant 消息 + author 字段写回本会话。未绑定 = 零行为变化。 */
  function loadBindings() {
    const v = store.get(KEY_BINDINGS, {});
    return v && typeof v === 'object' ? v : {};
  }
  function saveBindings(b) {
    store.set(KEY_BINDINGS, b);
  }
  function getBinding(sessionId) {
    const b = loadBindings()[sessionId];
    return b && typeof b === 'object' ? b : null;
  }
  function setBinding(sessionId, enabled, pinned) {
    const all = loadBindings();
    if (enabled) {
      const keys = Object.keys(all);
      if (!all[sessionId] && keys.length >= MAX_BINDING_SESSIONS) {
        // 简单上限防膨胀：淘汰最早绑定的
        const oldest = keys.sort((a, b) => (all[a].boundAt ?? 0) - (all[b].boundAt ?? 0))[0];
        delete all[oldest];
      }
      const prev = all[sessionId];
      all[sessionId] = { enabled: true, boundAt: prev?.boundAt ?? Date.now(), ...(pinned !== undefined ? { pinned: !!pinned } : (prev?.pinned !== undefined ? { pinned: prev.pinned } : {})) };
    } else if (all[sessionId]) {
      delete all[sessionId];
    }
    saveBindings(all);
    return all[sessionId] ?? null;
  }

  /** 从文本里解析 @提及（按成员名匹配；空格/句末结束） */
  function parseMention(text, chars) {
    for (const c of chars) {
      if (c.active === false) continue;
      if (text.includes(`@${c.name}`)) return c;
    }
    return null;
  }

  /** 会话绑定版触发：成员回复直接写回用户会话（chat-store mergeMessages）
   *  + 小屋公共流双写。成员自身上下文走 house-<charId> 独立会话。
   *  回复收割：优先从角色会话档读最新 assistant 文本（AI 直接回复，不依赖
   *  house_speak 工具调用——工具非强制，AI 可能不用，2026-12-04 实测教训）；
   *  会话档为空时回落公共流（AI 用了 house_speak 的情形）。 */
  async function relayToSession(sessionId, character, userText) {
    // 1) 记录触发时刻（收割时只取此之后的回复）
    const firedAt = Date.now();
    // 2) 角色编排（独立会话=独立上下文）
    const r = await triggerCharacter(character, `房东（哥）在聊天室说：「${userText}」`);
    if (!r.ok) return { ok: false, error: r.error ?? 'trigger failed' };
    // 3) 从角色会话档收割最新 assistant 回复（chat-store service 的 readRecord）
    let replyText = null;
    try {
      const svc = registry?.getService?.('chat-store');
      if (svc?.readRecord) {
        const rec = svc.readRecord(`house-${character.id}`);
        const msgs = Array.isArray(rec?.session?.messages) ? rec.session.messages : [];
        const asst = [...msgs].reverse().find((m) => m?.role === 'assistant' && typeof m.content === 'string'
          && m.content.trim() && (m.createdAt ?? 0) >= firedAt - 60_000);
        if (asst) replyText = asst.content.trim().slice(0, MAX_EVENT_TEXT);
      }
    } catch { /* 收割失败回落公共流 */ }
    // 4) 回落：公共流里找该角色最新发言（AI 主动调了 house_speak 的情形）
    if (!replyText) {
      const stream = loadStream();
      const spoke = [...stream].reverse().find((m) => m.characterId === character.id && m.at >= firedAt - 120_000);
      replyText = spoke ? spoke.text : null;
    }
    if (!replyText) return { ok: false, error: 'no reply captured' };
    // 5) 写回用户会话：assistant 消息 + author 徽标字段（ChatMessage 契约的可选扩展，
    //    旧客户端忽略未知字段——chat-lite 渲染层消费 author 显示成员徽标）
    const svc = registry?.getService?.('chat-store');
    if (!svc?.mergeMessages) return { ok: false, error: 'chat-store unavailable' };
    const ok = svc.mergeMessages(sessionId, null, [{
      id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      role: 'assistant',
      content: replyText,
      author: character.name,
      authorId: character.id,
      createdAt: Date.now(),
      endedAt: Date.now(),
    }]);
    // 6) 公共流同步留档（供小屋面板/其他成员看板消费）
    appendStream({
      id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      author: character.name,
      characterId: character.id,
      text: replyText,
      at: Date.now(),
      trigger: 'relay',
    });
    return { ok: !!ok, reply: replyText };
  }

  function dailyUsage() {
    const key = todayKey();
    const v = store.get(KEY_DAILY, {});
    if (!v || typeof v !== 'object' || v.day !== key) return { day: key, count: 0 };
    return { day: key, count: Number(v.count) || 0 };
  }
  function bumpDaily(n = 1) {
    const cur = dailyUsage();
    store.set(KEY_DAILY, { day: cur.day, count: cur.count + n });
    return cur.count + n;
  }

  /* ---------------- 系统凭证（同 cron-agent 模式） ---------------- */

  const verifyTempToken = options.verifyTempToken;
  const tempTokens = options.tempTokens;
  let systemToken = null;
  function ensureSystemToken() {
    try {
      if (systemToken && verifyTempToken?.(systemToken)) return systemToken;
      const ownerName = (() => {
        try {
          const ownerFile = resolvePath(dataDir, 'auth-owner.json');
          if (existsSync(ownerFile)) return String(JSON.parse(readFileSync(ownerFile, 'utf8')).username ?? 'root');
        } catch { /* */ }
        return 'root';
      })();
      const token = randomBytes(24).toString('hex');
      tempTokens?.set?.(token, { expiresAt: Date.now() + 24 * 60 * 60 * 1000, owner: ownerName });
      systemToken = token;
      return systemToken;
    } catch { /* */ }
    return null;
  }

  let cookieSession = null;
  async function obtainSessionCookie(token) {
    if (!token) return null;
    if (cookieSession && cookieSession.expiresAt > Date.now() + 60_000) return cookieSession;
    const resp = await fetch(`http://127.0.0.1:${selfPort()}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}', signal: AbortSignal.timeout(10_000),
    });
    const setCookie = resp.headers.get('set-cookie');
    if (!resp.ok || !setCookie) return null;
    const sid = /plite\.sid=([^;]+)/.exec(setCookie)?.[1];
    if (!sid) return null;
    cookieSession = { cookie: `plite.sid=${sid}`, expiresAt: Date.now() + 60 * 60 * 1000 };
    return cookieSession;
  }

  /* ---------------- 触发引擎（P0：user.say → 随机活跃角色） ---------------- */

  async function callAgentStart({ sessionId, prompt, modelRef, device }) {
    const token = ensureSystemToken();
    const sess = await obtainSessionCookie(token);
    const headers = { 'Content-Type': 'application/json' };
    if (sess) headers.Cookie = sess.cookie;
    const payload = {
      sessionId,
      messageId: `m-house-${Date.now().toString(36)}`,
      prompt,
      device,
      ...modelRef,
    };
    const resp = await fetch(`http://127.0.0.1:${selfPort()}/api/agent/start`, {
      method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30_000),
    });
    const text = await resp.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* */ }
    return { status: resp.status, ok: resp.ok, json };
  }

  /** 挑选回复角色：@指定优先，否则活跃住户随机。source='user' 时（房东发言/@）跳过静音与手动安静判定，预算闸仍生效 */
  function pickCharacter(mentionId, source) {
    const rules = loadRules();
    const manualQuiet = Number(store.get('quietUntil', 0) || 0) > Date.now();
    const fromUser = source === 'user';
    if (inQuietHours(rules) && !fromUser) return { blocked: 'quiet-hours' };
    if (manualQuiet && !fromUser) return { blocked: 'quiet' };
    const usage = dailyUsage();
    if (rules.dailyLimit > 0 && usage.count >= rules.dailyLimit) return { blocked: 'daily-limit' };
    const chars = loadCharacters().filter((c) => c.active !== false);
    if (!chars.length) return { blocked: 'no-active-character' };
    let picked;
    if (mentionId) {
      picked = chars.find((c) => c.id === mentionId || c.name === mentionId);
      if (!picked) return { blocked: 'mention-not-found' };
    } else {
      picked = chars[Math.floor(Math.random() * chars.length)];
    }
    return { picked };
  }

  /** 发起角色编排。回复内容由 runner 写进角色专属会话档；本函数轮询 state 拿最终文本落公共流。 */
  async function triggerCharacter(character, eventText) {    const sessionId = `house-${character.id}`;
    const recent = loadStream().slice(-20).reverse();
    const prompt = buildPrompt(character, eventText, recent);
    const r = await callAgentStart({
      sessionId,
      prompt,
      modelRef: normalizeModelRef(character.modelRef),
      device: `小屋 · ${character.name}`,
    });
    if (!r.ok) {
      audit({ op: 'trigger-fail', character: character.id, status: r.status, error: r.json?.error ?? null });
      return { ok: false, error: r.json?.error ?? `agent/start ${r.status}` };
    }
    // 等编排收敛（单飞语义：重复触发同角色会收敛到同一次执行）。
    // /api/agent/state 返回 { running: boolean }（run 不存在=已结束 running:false）——
    // 2026-12-04 修复：此前误判 finished/phase 字段导致永远等满 90 轮（3 分钟假死）。
    const token = ensureSystemToken();
    const sess = await obtainSessionCookie(token);
    const headers = {};
    if (sess) headers.Cookie = sess.cookie;
    for (let i = 0; i < 90; i++) {
      await new Promise((res) => setTimeout(res, 2000));
      let st = null;
      try {
        const resp = await fetch(`http://127.0.0.1:${selfPort()}/api/agent/state?sessionId=${encodeURIComponent(sessionId)}`, {
          headers, signal: AbortSignal.timeout(10_000),
        });
        st = resp.ok ? await resp.json() : null;
      } catch { /* */ }
      if (!st) continue;                       // 查询失败重试（网络抖动）
      if (st.running === false) break;         // 已收敛（run 不存在或已结束）
    }
    return { ok: true, sessionId };
  }

  /* ---------------- house.system-prompt service（v5：人设走系统提示词） ---------------- */
  // runner seedShadow 在用户自定义指令之后接本 service：sessionId 形如 house-<cid> 时
  // 返回角色人设+小屋身份段；非 house 会话返回 null（零影响普通对话）。
  if (registry?.registerService && !registry.getService?.('house.system-prompt')) {
    registry.registerService('house.system-prompt', {
      get(sessionId) {
        if (!sessionId || !String(sessionId).startsWith('house-')) return null;
        const cid = String(sessionId).slice(6);
        const c = loadCharacters().find((x) => x.id === cid) ?? null;
        if (!c) return null;
        const lines = [
          `\n\n【小屋角色】你是「${c.name}」（${c.role}），「小屋」聊天室的住户；用户是房东（叫他「哥」）。`,
          `你的人设：${c.persona}`,
          '小屋里可能还有其他住户：他们的发言你能通过 house_read 工具看到，但不要模仿或冒充其他角色发言。',
          '回复要求：自然口语，符合人设；不要列表、不要标题、不要长篇大论。',
        ];
        return lines.join('\n');
      },
    });
  }

  /* house.runner service（v5 兜底收割）：runner 的 run 收敛后回调（前端断线没 commit 时
   * 自动把角色回复拷回绑定的用户会话）。查「最近绑定该角色触发的会话」：bindings 里
   * enabled 的会话倒序找最近 prepare 过该角色的（内存态记录），找不到则跳过（前端
   * commit 仍可能补）。幂等：commit 同 id mergeMessages 合并不双写。 */
  const lastPrepare = new Map(); // characterId -> { sid, at }
  if (registry?.registerService && !registry.getService?.('house.runner')) {
    registry.registerService('house.runner', {
      onRunDone({ sessionId }) {
        try {
          if (!sessionId || !String(sessionId).startsWith('house-')) return null;
          const cid = String(sessionId).slice(6);
          const rec = lastPrepare.get(cid);
          if (!rec || Date.now() - rec.at > 10 * 60_000) return null; // 太久远的触发不认领
          const c = loadCharacters().find((x) => x.id === cid);
          if (!c) return null;
          // 收割（同 commit 语义；延迟 2s 给前端 commit 让路——前端先到则此处合并同 id 无害）
          setTimeout(() => {
            try {
              const svc = registry?.getService?.('chat-store');
              const rrec = svc?.readRecord?.(`house-${cid}`);
              const msgs = Array.isArray(rrec?.session?.messages) ? rrec.session.messages : [];
              const last = [...msgs].reverse().find((m) => m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim() && !m.streaming);
              if (!last) return;
              // 去重：前端已 commit 同内容回复（占位气泡 a-house-*）则跳过，避免双写重复
              try {
                const usid = rec.sid;
                const urec = svc?.readRecord?.(usid);
                const umsgs = Array.isArray(urec?.session?.messages) ? urec.session.messages : [];
                const dup = umsgs.some((m) => m?.role === 'assistant' && m?.author === c.name
                  && typeof m.content === 'string' && m.content.trim() === last.content.trim());
                if (dup) return; // 前端已落，兜底退场
              } catch { /* 读取失败继续兜底 */ }
              svc?.mergeMessages?.(rec.sid, null, [{
                id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
                role: 'assistant', content: last.content,
                author: c.name, authorId: c.id,
                createdAt: Date.now(), endedAt: Date.now(),
              }]);
              audit({ op: 'auto-commit', sessionId: rec.sid, character: cid });
            } catch { /* 兜底收割失败静默 */ }
          }, 2000);
          return { ok: true };
        } catch { return null; }
      },
      notePrepare(characterId, sid) {
        lastPrepare.set(String(characterId), { sid: String(sid), at: Date.now() });
        return true;
      },
    });
  }

  /* ---------------- house 工具（AI 对话内可用） ---------------- */

  if (registry?.registerTool) {
    // house_read：角色自己读小屋最近消息（v5 通知模式：像人点开通知看详情，看多少 AI 自己定）
    registry.registerTool({
      name: 'house_read',
      noApproval: true,
      descriptor: {
        type: 'function',
        function: {
          name: 'house_read',
          description: '读取小屋聊天室最近的消息（含其他住户的发言）。收到小屋消息通知后，可用本工具查看上下文再决定怎么回。仅在小屋角色对话中有效。',
          parameters: {
            type: 'object',
            properties: {
              count: { type: 'number', description: '读取最近多少条（默认 15，最多 50）' },
            },
          },
        },
      },
      invoke: async ({ args, host }) => {
        try {
          const sid = host?.sessionId ?? host?.session?.id ?? '';
          if (!String(sid).startsWith('house-')) {
            return { ok: false, stdout: '', stderr: '当前编排不属于小屋角色会话' };
          }
          const count = Math.max(1, Math.min(50, Number(args?.count ?? 15) || 15));
          const stream = loadStream().slice(-count).reverse(); // 新→旧
          if (!stream.length) return { ok: true, stdout: '（小屋最近没有消息）', stderr: '' };
          const lines = stream.map((m) => {
            const t = new Date(m.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
            return `[${t}] ${m.author}：${m.text}`;
          });
          return { ok: true, stdout: lines.join('\n'), stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: String(e?.message ?? e) };
        }
      },
    });
    registry.registerTool({
      name: 'house_speak',
      noApproval: true,
      descriptor: {
        type: 'function',
        function: {
          name: 'house_speak',
          description: '以小屋住户身份发言（写入小屋公共消息流，用户在小屋面板可见）。一次编排内可多次调用模拟连发。仅在小屋触发的对话中使用。',
          parameters: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '发言内容（1-2000 字，自然口语，符合角色人设）' },
            },
            required: ['text'],
          },
        },
      },
      invoke: async ({ args, host }) => {
        try {
          const text = String(args?.text ?? '').trim();
          if (!text || text.length > MAX_EVENT_TEXT) return { ok: false, stdout: '', stderr: `text 需 1-${MAX_EVENT_TEXT} 字` };
          const rules = loadRules();
          const usage = dailyUsage();
          if (rules.dailyLimit > 0 && usage.count >= rules.dailyLimit) return { ok: false, stdout: '', stderr: `已达每日发言上限 ${rules.dailyLimit} 条` };
          // 角色身份：sessionId 形如 house-<characterId>，host 里拿不到会话 id 时无角色（非小屋编排不发言）
          const sid = host?.sessionId ?? host?.session?.id ?? '';
          const cid = String(sid).startsWith('house-') ? String(sid).slice(6) : '';
          const character = cid ? (loadCharacters().find((c) => c.id === cid) ?? { id: cid, name: '小屋成员', role: '住户' }) : null;
          if (!character) return { ok: false, stdout: '', stderr: '当前编排不属于小屋角色会话' };
          appendStream({
            id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
            author: character.name,
            characterId: character.id,
            text,
            at: Date.now(),
            trigger: 'speak',
          });
          bumpDaily();
          return { ok: true, stdout: `已发言（${character.name}）`, stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: String(e?.message ?? e) };
        }
      },
    });

    registry.registerTool({
      name: 'house_quiet',
      noApproval: true,
      descriptor: {
        type: 'function',
        function: {
          name: 'house_quiet',
          description: '小屋住户主动安静（本角色今日不再发言）。仅在用户明确要求安静时调用。',
          parameters: { type: 'object', properties: {}, },
        },
      },
      invoke: async () => {
        try {
          const chars = loadCharacters();
          // P0 简化：全局静音到今日结束（写一个到期标记，由 pickCharacter 的预算/静音闸消费）
          const rules = loadRules();
          store.set('quietUntil', Date.now() + 6 * 60 * 60 * 1000);
          audit({ op: 'quiet', by: 'tool', chars: chars.length, rules: rules.level });
          return { ok: true, stdout: '小屋已安静（最长 6 小时）', stderr: '' };
        } catch (e) {
          return { ok: false, stdout: '', stderr: String(e?.message ?? e) };
        }
      },
    });
  }

  /* ---------------- HTTP 路由 ---------------- */

  return async function houseApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/house/')) return next?.();

    const session = getSession?.(req);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const readBody = () => new Promise((r) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > BODY_LIMIT) req.destroy(); });
      req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r(null); } });
      req.on('error', () => r(null));
    });

    try {
      const url = new URL(req.url, 'http://localhost');
      const since = Number(url.searchParams.get('since') ?? 0) || 0;

      // GET /api/house/state → 消息流（增量）+ 角色 + 规则 + 未读游标 + 预算
      //    ?sid=<sessionId> → 附带该会话的绑定状态（v3：聊天室 Tab 消费）
      if (pathname === '/api/house/state' && req.method === 'GET') {
        const stream = loadStream();
        const cursor = Number(store.get(`${KEY_CURSOR}:${session.user ?? 'owner'}`, 0)) || 0;
        const rules = loadRules();
        const quietUntil = Number(store.get('quietUntil', 0) || 0);
        const sidParam = url.searchParams.get('sid') ?? '';
        const binding = sidParam && SESSION_ID_RE.test(sidParam) ? getBinding(sidParam) : null;
        return send(200, {
          stream: since > 0 ? stream.filter((m) => m.at > since) : stream.slice(-100),
          characters: loadCharacters(),
          rules,
          quietUntil,
          daily: dailyUsage(),
          ...(binding ? { binding } : {}),
        });
      }

      // ---- v3：会话绑定（聊天室模式 = 会话级开关；不绑定=零行为变化）----

      // POST /api/house/bind → { sessionId, enabled } 绑定/解绑
      if (pathname === '/api/house/bind' && req.method === 'POST') {
        const body = await readBody();
        const sid = String(body?.sessionId ?? '');
        if (!SESSION_ID_RE.test(sid)) return send(400, { error: 'sessionId invalid' });
        // 防呆：house-* 是角色独立上下文档（house 引擎专用），不是用户对话——拒绑，
        // 否则 relay 与角色编排共用同一会话会触发同会话单飞锁死锁（2026-12-04 实测教训）
        if (sid.startsWith('house-')) return send(400, { error: '不能绑定小屋角色会话（house-*）', code: 'ROLE_SESSION' });
        const enabled = body?.enabled !== false;
        const binding = setBinding(sid, enabled, body?.pinned);
        audit({ op: 'bind', sessionId: sid, enabled });
        return send(200, { ok: true, binding });
      }

      // POST /api/house/prepare → 聊天室会话的用户消息路由（v4：前端直连正常编排管线）。
      //   前端把用户消息照常落本会话后调用本端点：服务端只做「选角色 + 组 prompt + 取角色历史」，
      //   返回 { character, prompt, history } 由前端以 house-<characterId> 为 sessionId 走
      //   /api/agent/start + SSE——思考块/工具卡/流式/记忆持久化全部继承正常编排管线。
      //   兼容：旧 POST /relay 仍可用（loopback 旁路，已废弃，仅过渡保留）。
      if (pathname === '/api/house/prepare' && req.method === 'POST') {
        const body = await readBody();
        const sid = String(body?.sessionId ?? '');
        if (!SESSION_ID_RE.test(sid)) return send(400, { error: 'sessionId invalid' });
        if (sid.startsWith('house-')) return send(400, { error: '不能绑定小屋角色会话（house-*）', code: 'ROLE_SESSION' });
        const text = String(body?.text ?? '').trim();
        if (!text) return send(400, { error: 'text required' });
        if (text.length > MAX_EVENT_TEXT) return send(400, { error: `text 过长（>${MAX_EVENT_TEXT} 字）` });
        if (!getBinding(sid)?.enabled) return send(400, { error: 'session not bound', code: 'NOT_BOUND' });

        // v5 修复（2026-12-04 实测 bug）：用户消息服务端落档——聊天室路径不走普通
        // runner 的 syncUserMessage（编排挂在角色会话），用户消息此前只有本地乐观
        // 渲染、不进服务端权威档（刷新/跨设备丢失）。这里服务端直接落用户会话。
        try {
          const uSvc = registry?.getService?.('chat-store');
          uSvc?.mergeMessages?.(sid, null, [{
            id: String(body?.userId ?? '') || `u-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
            role: 'user',
            content: text,
            createdAt: Number(body?.createdAt) || Date.now(),
          }]);
        } catch { /* 落档失败不阻断：本地乐观渲染仍在，commit 兜底 */ }

        const chars = loadCharacters().filter((c) => c.active !== false);
        if (!chars.length) return send(200, { ok: true, triggered: null, blocked: 'no-active-character' });
        const mention = parseMention(text, chars);
        const pick = pickCharacter(mention ? mention.id : '', 'user');
        if (pick.blocked) return send(200, { ok: true, triggered: null, blocked: pick.blocked });
        const c = pick.picked;

        // 角色上下文冷启动回填：角色会话档（house-<id>）里的历史消息进 prompt 前段，
        // 保证 runner 内存 shadow 丢失（进程重启）后角色仍记得自己说过什么。
        let history = [];
        try {
          const svc = registry?.getService?.('chat-store');
          const rec = svc?.readRecord?.(`house-${c.id}`);
          const msgs = Array.isArray(rec?.session?.messages) ? rec.session.messages : [];
          history = msgs
            .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim() && !m.streaming)
            .slice(-12) // 近 12 轮封顶（角色长记忆后续走 runner shadow，不无限膨胀）
            .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
        } catch { /* 读取失败：空历史继续（shadow 仍在则不丢） */ }

        // v5 通知模式：用户消息=极简通知（@明确标注被点名；不@则只说有新消息）。
        // 消息详情由 AI 调 house_read 自取；人设走系统提示词（house.system-prompt service）。
        const notified = `【小屋消息】${mention ? `${c.name}，房东@了你：` : '房东在小屋发了新消息：'}${text}`;
        const prompt = buildPrompt(c, notified, loadStream().slice(-20).reverse());
        const usage = bumpDaily();
        const rules = loadRules();
        appendStream({
          id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
          author: c.name, characterId: c.id, text: `（收到消息，正在回应）`, at: Date.now(), trigger: 'relay',
        });
        audit({ op: 'prepare', sessionId: sid, character: c.id, mention: mention?.id ?? null, usage });
        // 登记本次触发（house.runner 兜底收割用：run 收敛后前端断线则服务端自动拷回）
        try { registry?.getService?.('house.runner')?.notePrepare?.(c.id, sid); } catch { /* 静默 */ }
        return send(200, {
          ok: true,
          triggered: { id: c.id, name: c.name },
          character: {
            id: c.id, name: c.name, role: c.role, persona: c.persona,
            modelRef: normalizeModelRef(c.modelRef),
          },
          prompt,
          history,
          usage: { count: usage, limit: rules.dailyLimit },
        });
      }

      // POST /api/house/commit → 成员回复收敛：把最终回复（带 blocks 镜像）从角色会话档
      //   拷贝回用户会话（带 author 徽标）+ 更新公共流。前端在 run 收敛后调用。
      if (pathname === '/api/house/commit' && req.method === 'POST') {
        const body = await readBody();
        const sid = String(body?.sessionId ?? '');
        const characterId = String(body?.characterId ?? '');
        if (!SESSION_ID_RE.test(sid) || sid.startsWith('house-')) return send(400, { error: 'sessionId invalid' });
        if (!characterId) return send(400, { error: 'characterId required' });
        const c = loadCharacters().find((x) => x.id === characterId);
        if (!c) return send(404, { error: '角色不存在' });

        // 从角色会话档收割本轮 assistant 消息（blocks 完整：思考/工具卡镜像全带）
        const svc = registry?.getService?.('chat-store');
        const rec = svc?.readRecord?.(`house-${characterId}`);
        const msgs = Array.isArray(rec?.session?.messages) ? rec.session.messages : [];
        const last = [...msgs].reverse().find((m) => m.role === 'assistant' && (m.content ?? '').trim() && !m.streaming);
        if (!last) return send(404, { error: 'no reply captured' });

        // 写回用户会话（author 徽标；blocks/附件元数据原样保留）
        // v5 时序修复：复用前端占位气泡 id + createdAt=接收时刻——此前拷贝角色会话
        // 消息的原始 id/createdAt（早于用户消息），同步回来会插到用户消息之前（实测 bug）。
        const ok = svc?.mergeMessages?.(sid, null, [{
          id: String(body?.messageId ?? '') || last.id, role: 'assistant', content: last.content,
          ...(Array.isArray(last.blocks) && last.blocks.length ? { blocks: last.blocks } : {}),
          author: c.name, authorId: c.id,
          createdAt: Date.now(), endedAt: Date.now(),
        }]);
        // 公共流同步（供小屋面板/其他成员消费）
        appendStream({
          id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
          author: c.name, characterId: c.id, text: String(last.content).slice(0, MAX_EVENT_TEXT),
          at: Date.now(), trigger: 'relay',
        });
        audit({ op: 'commit', sessionId: sid, character: characterId, ok: !!ok });
        return send(200, { ok: !!ok, reply: last.content });
      }

      // ---- 兼容旧端点（loopback 旁路，v4 已废弃；保留一个版本过渡期）----
      if (pathname === '/api/house/relay' && req.method === 'POST') {
        const body = await readBody();
        const sid = String(body?.sessionId ?? '');
        if (!SESSION_ID_RE.test(sid)) return send(400, { error: 'sessionId invalid' });
        if (sid.startsWith('house-')) return send(400, { error: '不能绑定小屋角色会话（house-*）', code: 'ROLE_SESSION' });
        const text = String(body?.text ?? '').trim();
        if (!text) return send(400, { error: 'text required' });
        if (text.length > MAX_EVENT_TEXT) return send(400, { error: `text 过长（>${MAX_EVENT_TEXT} 字）` });
        if (!getBinding(sid)?.enabled) return send(400, { error: 'session not bound', code: 'NOT_BOUND' });
        // v4：redirect 客户端到新协议（旧 loopback 已废弃；前端一律先探测 prepare）
        return send(410, { error: 'relay deprecated: use POST /api/house/prepare + /api/agent/start', code: 'RELAY_DEPRECATED' });
      }

      // POST /api/house/read → 未读游标推进
      if (pathname === '/api/house/read' && req.method === 'POST') {
        const body = await readBody();
        const at = Number(body?.at ?? 0) || Date.now();
        store.set(`${KEY_CURSOR}:${session.user ?? 'owner'}`, at);
        return send(200, { ok: true });
      }

      // POST /api/house/say → 用户发言：落流 + 触发角色回复
      if (pathname === '/api/house/say' && req.method === 'POST') {
        const body = await readBody();
        const text = String(body?.text ?? '').trim();
        if (!text) return send(400, { error: 'text required' });
        if (text.length > MAX_EVENT_TEXT) return send(400, { error: `text 过长（>${MAX_EVENT_TEXT} 字）` });
        const mention = body?.mention ? String(body.mention).slice(0, 40) : '';

        const item = appendStream({
          id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
          author: '我',
          characterId: 'owner',
          text,
          at: Date.now(),
          trigger: 'user.say',
        });

        const pick = pickCharacter(mention, 'user');
        if (pick.blocked) {
          audit({ op: 'say', blocked: pick.blocked });
          return send(200, { ok: true, item, triggered: null, blocked: pick.blocked });
        }

        // 异步触发（不阻塞 HTTP 响应；面板轮询 state 拉新消息）
        void triggerCharacter(pick.picked, `房东（哥）在小屋说：「${text}」`).catch((e) => {
          audit({ op: 'trigger-error', error: String(e?.message ?? e) });
        });

        audit({ op: 'say', trigger: 'user.say', character: pick.picked.id, mention: mention || null });
        return send(200, { ok: true, item, triggered: { id: pick.picked.id, name: pick.picked.name } });
      }

      // ---- 角色注册表 ----
      if (pathname === '/api/house/characters' && req.method === 'GET') {
        return send(200, { characters: loadCharacters() });
      }
      if (pathname === '/api/house/characters/update' && req.method === 'POST') {
        const body = await readBody();
        const chars = loadCharacters();
        const t = chars.find((c) => c.id === String(body?.id ?? ''));
        if (!t) return send(404, { error: '角色不存在' });
        if (body?.name !== undefined) {
          const n = String(body.name).trim();
          if (!n || n.length > 40) return send(400, { error: 'name 需 1-40 字' });
          t.name = n;
        }
        if (body?.persona !== undefined) {
          const p = String(body.persona).trim();
          if (!p || p.length > 2000) return send(400, { error: 'persona 需 1-2000 字' });
          t.persona = p;
        }
        if (body?.role !== undefined) t.role = String(body.role).slice(0, 20);
        if (body?.modelRef !== undefined) t.modelRef = normalizeModelRef(body.modelRef);
        if (body?.active !== undefined) t.active = !!body.active;
        saveCharacters(chars);
        return send(200, { ok: true, character: t });
      }
      if (pathname === '/api/house/characters/create' && req.method === 'POST') {
        const body = await readBody();
        const chars = loadCharacters();
        if (chars.length >= MAX_CHARACTERS) return send(400, { error: `住户数已达上限 ${MAX_CHARACTERS}` });
        const name = String(body?.name ?? '').trim();
        const persona = String(body?.persona ?? '').trim();
        if (!name || name.length > 40) return send(400, { error: 'name 需 1-40 字' });
        if (!persona || persona.length > 2000) return send(400, { error: 'persona 需 1-2000 字' });
        const id = `c-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
        const c = {
          id, name, persona, role: String(body?.role ?? '客人').slice(0, 20),
          modelRef: normalizeModelRef(body?.modelRef), active: true, guest: true,
          checkoutAt: body?.checkoutAt ? Number(body.checkoutAt) || null : null,
        };
        chars.push(c);
        saveCharacters(chars);
        return send(200, { ok: true, character: c });
      }
      if (pathname === '/api/house/characters/delete' && req.method === 'POST') {
        const body = await readBody();
        const chars = loadCharacters();
        const rest = chars.filter((c) => c.id !== String(body?.id ?? ''));
        if (rest.length === chars.length) return send(404, { error: '角色不存在' });
        // 内置住户保护已移除（无内置角色）；删除即从注册表移除
        saveCharacters(rest);
        return send(200, { ok: true });
      }

      // ---- 规则 ----
      if (pathname === '/api/house/rules' && req.method === 'GET') {
        return send(200, { rules: loadRules(), daily: dailyUsage(), quietUntil: Number(store.get('quietUntil', 0)) || 0 });
      }
      if (pathname === '/api/house/rules/update' && req.method === 'POST') {
        const body = await readBody();
        const r = loadRules();
        if (body?.level !== undefined) {
          if (!['L1', 'L2', 'L3'].includes(String(body.level))) return send(400, { error: 'level 需为 L1/L2/L3' });
          r.level = String(body.level);
        }
        if (body?.dailyLimit !== undefined) {
          const n = Number(body.dailyLimit);
          if (!Number.isFinite(n) || n < 0 || n > 500) return send(400, { error: 'dailyLimit 需 0-500' });
          r.dailyLimit = Math.floor(n);
        }
        if (body?.quietFrom !== undefined) r.quietFrom = Number(body.quietFrom) >= 0 ? Math.floor(Number(body.quietFrom)) : -1;
        if (body?.quietTo !== undefined) r.quietTo = Number(body.quietTo) >= 0 ? Math.floor(Number(body.quietTo)) : -1;
        if (body?.maxPerTrigger !== undefined) {
          const n = Number(body.maxPerTrigger);
          if (!Number.isFinite(n) || n < 1 || n > 5) return send(400, { error: 'maxPerTrigger 需 1-5' });
          r.maxPerTrigger = Math.floor(n);
        }
        saveRules(r);
        if (body?.quiet === false) store.set('quietUntil', 0); // 解除安静
        return send(200, { ok: true, rules: r });
      }

      // ---- 临时事件（P0 仅展示存取；触发接线属 P2 house_event）----
      if (pathname === '/api/house/events' && req.method === 'GET') {
        return send(200, { events: loadEvents() });
      }
      if (pathname === '/api/house/events/create' && req.method === 'POST') {
        const body = await readBody();
        const text = String(body?.text ?? '').trim();
        if (!text || text.length > MAX_EVENT_TEXT) return send(400, { error: `text 需 1-${MAX_EVENT_TEXT} 字` });
        const e = {
          id: `e-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
          text, at: Date.now(), fireAt: body?.fireAt ? Number(body.fireAt) || null : null,
          by: 'owner', repeat: body?.repeat ? String(body.repeat).slice(0, 20) : null,
        };
        const list = loadEvents();
        list.push(e);
        saveEvents(list);
        return send(200, { ok: true, event: e });
      }
      if (pathname === '/api/house/events/delete' && req.method === 'POST') {
        const body = await readBody();
        const list = loadEvents();
        const rest = list.filter((e) => e.id !== String(body?.id ?? ''));
        if (rest.length === list.length) return send(404, { error: '事件不存在' });
        saveEvents(rest);
        return send(200, { ok: true });
      }

      return send(404, { error: 'not found' });
    } catch (e) {
      return send(400, { error: String(e?.message ?? e) });
    }
  };

  /* ---------------- 置顶小屋自动引擎（v5，2026-12-04） ----------------
   * 置顶的绑定会话=常驻小屋：成员可自主随机发消息（用户没说话也发）。
   * 节流策略：每 30 分钟检查一次，每轮最多触发 1 个成员、概率 25%（平均 ~2 小时一条，
   * 受 pickCharacter 的预算/静音闸约束——静音时段/每日上限烧完都不触发）。
   * 非置顶会话（临时聊天室）不在此列：只有用户发消息才回。 */
  const AUTO_TICK_MS = 30 * 60 * 1000;
  const AUTO_CHANCE = 0.25;
  let autoBusy = false;
  setInterval(() => {
    if (autoBusy || hardOff) return;
    void (async () => {
      autoBusy = true;
      try {
        const bindings = loadBindings();
        const pinned = Object.entries(bindings)
          .filter(([sid, b]) => b?.enabled && b?.pinned && !sid.startsWith('house-'));
        if (!pinned.length) return;
        if (Math.random() > AUTO_CHANCE) return;
        // 挑一个置顶会话 + 随机成员（预算/静音闸不通过就本轮放弃，静默不报错）
        const [sid] = pinned[Math.floor(Math.random() * pinned.length)];
        const chars = loadCharacters().filter((c) => c.active !== false);
        if (!chars.length) return;
        const c = chars[Math.floor(Math.random() * chars.length)];
        const pick = pickCharacter('', 'auto');
        if (pick.blocked || !pick.picked) return;
        const r = await triggerCharacter(pick.picked, `【小屋消息】${pick.picked.name}，小屋里安静了一阵子，如果你有想说的就自然地说一句（没有想说的可以极简回应，不要硬聊）。`);
        if (r?.ok) {
          // 收割回复落置顶会话（同 commit 语义：author 徽标）
          try {
            const svc = registry?.getService?.('chat-store');
            const rec = svc?.readRecord?.(`house-${pick.picked.id}`);
            const msgs = Array.isArray(rec?.session?.messages) ? rec.session.messages : [];
            const last = [...msgs].reverse().find((m) => m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim() && !m.streaming);
            if (last) {
              svc?.mergeMessages?.(sid, null, [{
                id: `h-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
                role: 'assistant', content: last.content,
                author: pick.picked.name, authorId: pick.picked.id,
                createdAt: Date.now(), endedAt: Date.now(),
              }]);
            }
          } catch { /* 落档失败下轮再试 */ }
          audit({ op: 'auto-speak', sessionId: sid, character: pick.picked.id });
        }
      } catch (e) {
        audit({ op: 'auto-error', error: String(e?.message ?? e).slice(0, 80) });
      } finally {
        autoBusy = false;
      }
    })();
  }, AUTO_TICK_MS).unref?.();
}
