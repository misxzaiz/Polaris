/**
 * 回复后继续对话建议（follow-up suggestions）：主回复流式结束后，异步轻量生成
 * 3~4 条下一步提示词建议，chips 形态展示在消息流底部。
 *
 * 设计决策（2026-12-01 定稿，原型 previewId 6222fbb7）：
 * - 生成时机：只在**发起端**的 onSettle 触发（liveTurn settle → index.ts sendToSession
 *   的 hooks.onSettle）。页面重开/切回执行中会话（restoredHooks）不触发——那不是
 *   新回复，出建议反而打扰。
 * - 中断/失败不出建议：message.done{interrupted} 时 liveTurn 不带 interrupted 信息
 *   到 onSettle，所以这里从 store 侧兜底判断——settle 后该消息 streaming=false 且
 *   最后一个 text 块为空（无正文）则跳过。MVP 语义：有正文才值得建议。
 * - 生成通道：cap.ai.chat 单发（同 starter-suggestions Panel 的 generateOne 模式），
 *   独立假会话 id（`fup-${原会话id}` 前缀）+ 事件按 messageId 防串台。不落主会话消息。
 *   静默契约：fup- 前缀 = 建议生成的后台辅助请求，notification-center 据此跳过完成通知。
 *   失败静默降级：不显示 chips，不报错（建议是锦上添花，不是主流程）。
 * - 开关存储：kv（chat-lite/followup-suggestions，走 SRV.kv 同源 HTTP，与
 *   GuardrailRows 同款口径——kv 是插件数据存储纪律，见 AGENTS.md）。默认开启。
 * - 场景演绎类建议：生成 prompt 里要求第 3~4 条是「场景演绎」类（如「演绎：…」），
 *   前端以虚线胶囊区分展示。
 * - 生成要求模板动态化（2026-12-01 用户要求「能动态修改要求而不用重启」）：
 *   模板存 kv（chat-lite/followup-prompt-template），每次生成前现读现用——改 kv
 *   下一轮回复立刻生效，零重启零构建。未设置时用 DEFAULT_PROMPT_TEMPLATE。
 *   模板占位符：{{context}}=最近对话摘要、{{persona}}=用户人设摘要（喂给模型做个性化）。
 * - 上下文加厚：最近 6 轮 + 首条用户消息（会话主话题）+ 近期已问建议去重清单，
 *   模板默认要求「贴合具体话题、有趣、不重复」。
 */

import type { StoreMessage } from './store';
import { getChatHost } from './index';
import { SRV } from './serverApi';

/** 建议条目：text=建议文本（点击填入/直发），disguise=场景演绎类（虚线展示） */
export interface FollowupItem {
  text: string;
  disguise: boolean;
}

/** 生成状态机：idle → generating → ready/error（静默） */
interface FollowupState {
  sessionId: string;
  messageId: string;
  items: FollowupItem[];
  status: 'generating' | 'ready';
}

/* ---------------- 状态与订阅（同插件内轻量事件桥，不走 store） ---------------- */

const listeners = new Set<() => void>();
let current: FollowupState | null = null;
let enabled: boolean | null = null; // null=未加载

export function subscribeFollowup(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  for (const fn of listeners) fn();
}

/** 当前应展示的建议（generating 时返回 null 由 UI 显示占位小字，或不显示） */
export function getFollowup(): FollowupState | null {
  return current;
}

export function clearFollowup(): void {
  current = null;
  notify();
}

/* ---------------- 开关（kv 持久化，默认开启） ---------------- */

export function isFollowupEnabled(): boolean {
  return enabled !== false; // null（未加载/不可达）视为开启：默认可用
}

async function loadEnabled(): Promise<boolean> {
  try {
    const r = await fetch(`${SRV.followupKv}/get?namespace=chat-lite&key=followup-suggestions`, { credentials: 'include' });
    if (!r.ok) return true;
    const j = (await r.json()) as { value?: unknown };
    return j?.value === false ? false : true;
  } catch {
    return true; // kv 不可达：默认开启（不因服务故障关闭功能）
  }
}

/** 切换开关（kv 落盘；返回切换后的值）。失败时返回原值（保持 UI 一致）。 */
export async function toggleFollowupEnabled(): Promise<boolean> {
  const next = !isFollowupEnabled();
  try {
    const r = await fetch(`${SRV.followupKv}/set`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespace: 'chat-lite', key: 'followup-suggestions', value: next }),
    });
    if (r.ok) enabled = next;
  } catch { /* 保持原值 */ }
  if (enabled === next) {
    if (!next) clearFollowup(); // 关闭即隐藏当前建议
    notify();
  }
  return isFollowupEnabled();
}

/** 启动时预载开关（index.ts setup 调用一次；失败静默按默认开启） */
export async function initFollowup(): Promise<void> {
  enabled = await loadEnabled();
  notify();
}

/* ---------------- 生成（onSettle 后异步触发） ---------------- */

/**
 * 默认生成要求模板（kv 未设置时兜底）。占位符：{{context}}（最近对话）、
 * {{persona}}（用户人设摘要）——模板引擎只做这两个替换，其余文本原样透传。
 * 用户可经 kv（chat-lite/followup-prompt-template）覆盖以热改生成要求。
 */
const DEFAULT_PROMPT_TEMPLATE = [
  '你是「继续对话建议」生成器。下面是用户与 AI 的最近对话，请生成 4 条用户可能想继续对话的建议。',
  '要求：',
  '1. 贴合对话的具体话题和脉络——禁止模板化空话（如「详细讲讲」「举个例子」这种万金油），每条都必须只在这个对话语境下才说得通',
  '2. 有趣、有钩子：让人觉得「诶这个我想点」，可以是具体追问、脑洞延伸、抬杠式反问、把话题引向用户在意的事',
  '3. 不重复：对话里已经问过/聊过的内容不要再建议',
  '4. 第 4 条是「场景演绎」类，以「演绎：」开头（假设一个具体场景让 AI 推演）',
  '5. 每条不超过 20 字，口语化，像用户自己会打的话',
  '6. 只输出 JSON 数组，格式：[{"text":"建议1","disguise":false},{"text":"演绎：xxx","disguise":true}]，不要输出任何其他内容',
  '',
  '用户画像（生成时参考，让建议更懂用户）：',
  '{{persona}}',
  '',
  '最近对话：',
  '{{context}}',
].join('\n');

/** 近期已展示过的建议（去重喂给模型；内存态，刷新即清，跨会话共享） */
const recentSuggestions: string[] = [];
const RECENT_SUGGESTIONS_MAX = 12;

/** 用户人设摘要（喂给生成请求做个性化；可随 kv/记忆体系后续扩展，MVP 用轻量静态画像） */
function personaSummary(): string {
  return '小陈，深圳，手机端使用为主；日常关注：基金理财（红利低波/沪深300/黄金）、深圳周末去处、polaris-lite 开发；聊天气氛偏好轻松有趣，不爱模板化套话。';
}

/** 生成用轻量上下文：最近 N 轮可见文本 + 会话首条用户消息（主话题锚点） */
function recentContext(messages: StoreMessage[], maxTurns = 6): string {
  const visible = messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .filter((m) => !m.streaming)
    .slice(-maxTurns * 2)
    .map((m) => {
      const t = m.role === 'user'
        ? m.content
        : ((m as { blocks?: { type: string; text: string }[] }).blocks?.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n') || m.content);
      return `${m.role === 'user' ? '用户' : 'AI'}：${t.slice(0, 600)}`;
    });
  const first = messages.find((m) => m.role === 'user' && !m.streaming);
  const topic = first?.content ? `\n\n（本会话开场话题：${first.content.slice(0, 120)}）` : '';
  return visible.join('\n\n') + topic;
}

const GEN_TIMEOUT_MS = 30_000;

/**
 * 主回复结束后触发：为该会话生成继续对话建议。
 * 全程静默失败——任何异常都不该打断主流程（调用方 fire-and-forget）。
 */
export function requestFollowup(sessionId: string, messageId: string, messages: StoreMessage[]): void {
  if (!isFollowupEnabled()) return;
  const host = getChatHost();
  if (!host) return;

  // 中断兜底：settle 后消息无正文（stream.error / 空回复）→ 不出建议
  const last = messages[messages.length - 1];
  if (!last || last.id !== messageId) return;
  const blocks = (last as { blocks?: { type: string; text: string }[] }).blocks;
  const body = blocks
    ? blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n').trim()
    : (last.content ?? '').trim();
  if (!body) return;

  current = { sessionId, messageId, items: [], status: 'generating' };
  notify();

  const ctx = recentContext(messages);
  void generate(sessionId, messageId, ctx);
}

/** 读 kv 生成模板（chat-lite/followup-prompt-template）：现读现用实现热改；失败/未设置用默认模板 */
async function loadPromptTemplate(): Promise<string> {
  try {
    const r = await fetch(`${SRV.followupKv}/get?namespace=chat-lite&key=followup-prompt-template`, { credentials: 'include' });
    if (!r.ok) return DEFAULT_PROMPT_TEMPLATE;
    const j = (await r.json()) as { value?: unknown };
    return typeof j?.value === 'string' && j.value.trim() ? j.value : DEFAULT_PROMPT_TEMPLATE;
  } catch {
    return DEFAULT_PROMPT_TEMPLATE; // kv 不可达：用默认模板（不因服务故障不出建议）
  }
}

/**
 * 实际生成流程：读 kv 模板（失败用默认）→ 组 prompt → cap.ai.chat 单发 → 解析落状态。
 * 模板热改：kv chat-lite/followup-prompt-template 改完下一轮回复即生效（现读现用）。
 */
async function generate(sessionId: string, messageId: string, ctx: string): Promise<void> {
  const host = getChatHost();
  if (!host) { current = null; notify(); return; }
  const genMsgId = `fup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const template = await loadPromptTemplate();
  const dedupe = recentSuggestions.length
    ? `\n近期已给过的建议（不要再重复类似方向）：\n${recentSuggestions.slice(-8).join('\n')}`
    : '';
  const prompt = template
    .split('{{context}}').join(ctx)
    .split('{{persona}}').join(personaSummary()) + dedupe;

  let text = '';
  let off: (() => void) | undefined;
  const finish = (ok: boolean): void => {
    off?.();
    if (!current || current.messageId !== messageId) return; // 已被新一轮覆盖：丢弃
    if (!ok) {
      current = null; // 静默降级：不显示 chips
      notify();
      return;
    }
    const items = parseItems(text);
    if (items.length === 0) {
      current = null;
      notify();
      return;
    }
    current = { sessionId, messageId, items, status: 'ready' };
    for (const it of items) {
      recentSuggestions.push(it.text);
      if (recentSuggestions.length > RECENT_SUGGESTIONS_MAX) recentSuggestions.shift();
    }
    notify();
  };

  const timer = setTimeout(() => finish(false), GEN_TIMEOUT_MS);

  off = host.listen('cap.ai.chat:event', (raw) => {
    const ev = (raw ?? {}) as { kind?: string; payload?: { messageId?: string; delta?: string; interrupted?: boolean } };
    const inner = ev.payload ?? {};
    if (inner.messageId && inner.messageId !== genMsgId) return;
    if (ev.kind === 'message.delta' && inner.delta) text += inner.delta;
    else if (ev.kind === 'message.done') {
      clearTimeout(timer);
      finish(!inner.interrupted);
    } else if (ev.kind === 'stream.error') {
      clearTimeout(timer);
      finish(false);
    }
  });

  void host
    // sessionId 用 fup- 前缀独立假 id：与主会话完全隔离（不落档/不受主会话中断影响）。
    // 静默契约：notification-center 按 fup- 前缀跳过完成通知（2026-12-01 用户要求：
    // 建议生成属于后台辅助请求，无论哪个会话都彻底不弹通知）。
    .dispatch({ target: 'cap.ai.chat', action: 'start', payload: { sessionId: `fup-${sessionId}`, messageId: genMsgId, prompt, history: [] } })
    .catch(() => { clearTimeout(timer); finish(false); });
}

/** 解析模型输出：容忍 ```json 包裹 / 前后杂文，抓取第一个合法 JSON 数组 */
function parseItems(raw: string): FollowupItem[] {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const arr = JSON.parse(raw.slice(start, end + 1)) as unknown;
    if (!Array.isArray(arr)) return [];
    const items: FollowupItem[] = [];
    for (const it of arr) {
      const o = it as { text?: unknown; disguise?: unknown };
      if (typeof o?.text !== 'string' || !o.text.trim()) continue;
      items.push({ text: o.text.trim().slice(0, 40), disguise: o.disguise === true });
    }
    return items.slice(0, 4);
  } catch {
    return [];
  }
}
