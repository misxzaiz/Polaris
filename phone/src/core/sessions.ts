/**
 * 会话：数据模型、仓储接口、内存实现，以及「会话 → 模型上下文」的转换与 token 估算。
 * 真正落盘的实现见 sessions-idb.ts（浏览器 IndexedDB）。
 */
import type { AiCallTraceDoc, ArtifactDoc, FilePart, GalleryItemDoc, GalleryPersonaDoc, ImagePart, Msg, SessionDoc, SessionMeta, TextPart, UserContent, WireContentPart, WireMessage } from './types.ts';
import type { MemoryItem, MemoryScopeMeta } from './memory/types.ts';

export interface SessionRepo {
  list(): Promise<SessionMeta[]>;
  get(id: string): Promise<SessionDoc | null>;
  put(doc: SessionDoc): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
  listArtifacts?(): Promise<ArtifactDoc[]>;
  getArtifact?(id: string): Promise<ArtifactDoc | null>;
  putArtifact?(doc: ArtifactDoc): Promise<void>;
  removeArtifact?(id: string): Promise<void>;
  listGalleryItems?(): Promise<GalleryItemDoc[]>;
  putGalleryItem?(doc: GalleryItemDoc): Promise<void>;
  removeGalleryItem?(id: string): Promise<void>;
  listGalleryPersonas?(): Promise<GalleryPersonaDoc[]>;
  putGalleryPersona?(doc: GalleryPersonaDoc): Promise<void>;
  removeGalleryPersona?(id: string): Promise<void>;
  savePluginFiles?(pluginId: string, files: Record<string, string>): Promise<void>;
  getPluginFiles?(pluginId: string): Promise<Record<string, string>>;
  removePluginFiles?(pluginId: string): Promise<void>;
  pluginKvGet?(pluginId: string, key: string): Promise<unknown>;
  pluginKvSet?(pluginId: string, key: string, value: unknown): Promise<void>;
  pluginKvDel?(pluginId: string, key: string): Promise<void>;
  pluginKvKeys?(pluginId: string): Promise<string[]>;
  listMemories?(scope?: string): Promise<MemoryItem[]>;
  putMemory?(item: MemoryItem): Promise<void>;
  deleteMemory?(id: string): Promise<void>;
  getMemoryMeta?(scope: string): Promise<MemoryScopeMeta | null>;
  listMemoryMetas?(): Promise<MemoryScopeMeta[]>;
  putMemoryMeta?(meta: MemoryScopeMeta): Promise<void>;
  listAiTraces?(messageId?: string): Promise<AiCallTraceDoc[]>;
  putAiTrace?(doc: AiCallTraceDoc): Promise<void>;
  removeAiTraces?(messageId: string): Promise<void>;
  removeAiTracesBySession?(sessionId: string): Promise<void>;
}

export function newId(prefix = ''): string {
  const u =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 20)
      : `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  return prefix ? `${prefix}_${u}` : u;
}

export function createSession(title = '新对话'): SessionDoc {
  const now = Date.now();
  return { id: newId('s'), title, createdAt: now, updatedAt: now, messages: [] };
}

export function toMeta(d: SessionDoc): SessionMeta {
  const last = d.messages[d.messages.length - 1];
  const providerId = d.modelRef?.providerId ?? d.providerId;
  return {
    id: d.id,
    title: d.title || '新对话',
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    count: d.messages.length,
    preview: last ? contentToText(last.content).slice(0, 80) : '',
    ...(providerId ? { providerId } : {}),
    ...(d.modelRef ? { modelRef: { ...d.modelRef } } : {}),
    ...(d.pinned ? { pinned: true } : {}),
    ...(d.studyMode ? { studyMode: true } : {}),
    ...(d.workMode && d.workMode !== 'general' ? { workMode: d.workMode } : {}),
  };
}

export function contentToText(c: UserContent): string {
  if (typeof c === 'string') return c;
  const out: string[] = [];
  for (const p of c) {
    if (p.type === 'text') out.push(p.text);
    else if (p.type === 'image') out.push(p.name ? `[图片 ${p.name}]` : '[图片]');
    else out.push(p.name ? `[文件 ${p.name}]` : '[文件]');
  }
  return out.join(' ');
}

export function titleFrom(c: UserContent): string {
  const t = contentToText(c).replace(/\s+/g, ' ').trim();
  return t ? (t.length > 24 ? `${t.slice(0, 24)}…` : t) : '新对话';
}

export function hasImages(c: UserContent): boolean {
  return typeof c !== 'string' && c.some((p) => p.type === 'image');
}

/** 粗略估算文本对应的 token 数（中英混合按 ~1.8 字符/token 估算，图片按 ~1000 token）。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const rest = text.length - cjk;
  return Math.ceil(cjk * 0.7 + rest * 0.3);
}

/** 估算一组会话消息 + 系统提示词的上下文 token 占用（优先利用最近一轮服务端返回的真实 promptTokens）。 */
export function estimateContextUsage(
  messages: Msg[],
  systemChars = 0,
): { tokens: number; exact: boolean; lastPromptTokens?: number; totalCompletionTokens: number; cacheReadTokens: number } {
  let lastUsageIdx = -1;
  let lastPromptTokens: number | undefined;
  let totalCompletionTokens = 0;
  let cacheReadTokens = 0;

  for (let i = 0; i < messages.length; i++) {
    const u = messages[i].usage;
    if (u?.completionTokens) totalCompletionTokens += u.completionTokens;
    if (u?.cacheReadTokens) cacheReadTokens += u.cacheReadTokens;
    if (u?.promptTokens !== undefined) {
      lastUsageIdx = i;
      lastPromptTokens = u.promptTokens;
    }
  }

  const msgTokens = (m: Msg): number => {
    let tok = 0;
    if (typeof m.content === 'string') {
      tok += estimateTextTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') tok += estimateTextTokens(p.text);
        else if (p.type === 'image') tok += 1000;
        else tok += estimateTextTokens(p.text ?? p.name);
      }
    }
    for (const t of m.tools ?? []) {
      tok += estimateTextTokens(t.name) + estimateTextTokens(t.result ?? '') + 40;
    }
    return tok + 8;
  };

  if (lastUsageIdx >= 0 && lastPromptTokens !== undefined) {
    let tail = 0;
    // 包含该助手回复本身的 completion + 其后的消息
    const lastMsg = messages[lastUsageIdx];
    tail += lastMsg.usage?.completionTokens ?? msgTokens(lastMsg);
    for (let i = lastUsageIdx + 1; i < messages.length; i++) tail += msgTokens(messages[i]);
    return {
      tokens: lastPromptTokens + tail,
      exact: lastUsageIdx === messages.length - 1,
      lastPromptTokens,
      totalCompletionTokens,
      cacheReadTokens,
    };
  }

  let est = Math.ceil(systemChars * 0.45);
  for (const m of messages) est += msgTokens(m);
  return { tokens: est, exact: false, totalCompletionTokens, cacheReadTokens };
}

/** 会话 → Markdown（可读可分享的导出形态；controller 的导出入口直接用它） */
export function sessionToMarkdown(doc: SessionDoc): string {
  const lines: string[] = [`# ${doc.title}`, '', `> 导出于 ${new Date().toLocaleString('zh-CN')} · ${doc.messages.length} 条消息`, ''];
  for (const m of doc.messages) {
    if (m.role === 'user') {
      lines.push('## 🧑 我', '', contentToText(m.content), '');
    } else {
      lines.push('## 🤖 Polaris', '');
      if (m.reasoning) lines.push('<details><summary>思考过程</summary>', '', m.reasoning, '', '</details>', '');
      if (typeof m.content === 'string' && m.content) lines.push(m.content, '');
      for (const t of m.tools ?? []) {
        lines.push(`> 🔧 **${t.name}**（${t.status}${t.durationMs ? ` · ${(t.durationMs / 1000).toFixed(1)}s` : ''}）`, '');
      }
      if (m.stopped === 'error') lines.push(`> ⚠️ ${m.error ?? '出错了'}`, '');
      if (m.stopped === 'max_steps') lines.push(`> ⏸ ${m.error ?? '已达到单次最大工具轮数'}`, '');
    }
  }
  return lines.join('\n');
}

export class MemoryRepo implements SessionRepo {
  private docs = new Map<string, SessionDoc>();
  private artifacts = new Map<string, ArtifactDoc>();
  private galleryItems = new Map<string, GalleryItemDoc>();
  private galleryPersonas = new Map<string, GalleryPersonaDoc>();
  private pluginFiles = new Map<string, Record<string, string>>();
  private pluginKv = new Map<string, unknown>();
  private memories = new Map<string, MemoryItem>();
  private memoryMetas = new Map<string, MemoryScopeMeta>();

  async list(): Promise<SessionMeta[]> {
    return [...this.docs.values()]
      .sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1))
      .map(toMeta);
  }
  async get(id: string): Promise<SessionDoc | null> {
    return this.docs.get(id) ?? null;
  }
  async put(doc: SessionDoc): Promise<void> {
    this.docs.set(doc.id, doc);
  }
  async remove(id: string): Promise<void> {
    this.docs.delete(id);
  }
  async clear(): Promise<void> {
    this.docs.clear();
  }
  async listArtifacts(): Promise<ArtifactDoc[]> {
    return [...this.artifacts.values()].sort((a, b) => (a.pinned === b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1));
  }
  async getArtifact(id: string): Promise<ArtifactDoc | null> {
    return this.artifacts.get(id) ?? null;
  }
  async putArtifact(doc: ArtifactDoc): Promise<void> {
    this.artifacts.set(doc.id, doc);
  }
  async removeArtifact(id: string): Promise<void> {
    this.artifacts.delete(id);
  }
  async listGalleryItems(): Promise<GalleryItemDoc[]> {
    return [...this.galleryItems.values()].sort((a, b) => a.at - b.at);
  }
  async putGalleryItem(doc: GalleryItemDoc): Promise<void> {
    this.galleryItems.set(doc.id, doc);
  }
  async removeGalleryItem(id: string): Promise<void> {
    this.galleryItems.delete(id);
  }
  async listGalleryPersonas(): Promise<GalleryPersonaDoc[]> {
    return [...this.galleryPersonas.values()].sort((a, b) => a.at - b.at);
  }
  async putGalleryPersona(doc: GalleryPersonaDoc): Promise<void> {
    this.galleryPersonas.set(doc.id, doc);
  }
  async removeGalleryPersona(id: string): Promise<void> {
    this.galleryPersonas.delete(id);
  }
  async savePluginFiles(pluginId: string, files: Record<string, string>): Promise<void> {
    this.pluginFiles.set(pluginId, { ...files });
  }
  async getPluginFiles(pluginId: string): Promise<Record<string, string>> {
    return { ...(this.pluginFiles.get(pluginId) ?? {}) };
  }
  async removePluginFiles(pluginId: string): Promise<void> {
    this.pluginFiles.delete(pluginId);
  }
  async pluginKvGet(pluginId: string, key: string): Promise<unknown> {
    return this.pluginKv.get(`${pluginId}:${key}`);
  }
  async pluginKvSet(pluginId: string, key: string, value: unknown): Promise<void> {
    this.pluginKv.set(`${pluginId}:${key}`, value);
  }
  async pluginKvDel(pluginId: string, key: string): Promise<void> {
    this.pluginKv.delete(`${pluginId}:${key}`);
  }
  async pluginKvKeys(pluginId: string): Promise<string[]> {
    const prefix = `${pluginId}:`;
    return [...this.pluginKv.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }
  async listMemories(scope?: string): Promise<MemoryItem[]> {
    const all = [...this.memories.values()];
    return scope ? all.filter((m) => m.scope === scope) : all;
  }
  async putMemory(item: MemoryItem): Promise<void> {
    this.memories.set(item.id, item);
  }
  async deleteMemory(id: string): Promise<void> {
    this.memories.delete(id);
  }
  async getMemoryMeta(scope: string): Promise<MemoryScopeMeta | null> {
    return this.memoryMetas.get(scope) ?? null;
  }
  async listMemoryMetas(): Promise<MemoryScopeMeta[]> {
    return [...this.memoryMetas.values()];
  }
  async putMemoryMeta(meta: MemoryScopeMeta): Promise<void> {
    this.memoryMetas.set(meta.scope, meta);
  }
}

const DEFAULT_FILE_TEXT_LIMIT = 8000;

function toWire(c: UserContent, fileTextLimit: number): string | WireContentPart[] {
  if (typeof c === 'string') return c;
  const parts: WireContentPart[] = [];
  for (const p of c) {
    if (p.type === 'text') {
      parts.push({ type: 'text', text: p.text });
    } else if (p.type === 'image') {
      if (p.tempPath) {
        parts.push({ type: 'text', text: `[图片附件已保存：${p.tempPath}]` });
      }
      parts.push({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } });
    } else {
      const loc = p.tempPath ? `（临时路径：${p.tempPath}，可用 temp_files 工具读取/处理）` : '';
      const body = p.text
        ? `【附件：${p.name}${loc}】\n${p.text.length > fileTextLimit ? `${p.text.slice(0, fileTextLimit)}\n…（内容过长已截断，请用 temp_files(action="read", path="${p.tempPath || p.name}", offset=${fileTextLimit}) 续读）` : p.text}`
        : `【附件：${p.name}（${p.mime || '未知类型'}，${p.size} 字节，未读取内容${p.tempPath ? `，临时路径：${p.tempPath}` : ''}）】`;
      parts.push({ type: 'text', text: body });
    }
  }
  return parts;
}

function stripImages(c: UserContent): UserContent {
  if (typeof c === 'string') return c;
  return c.map((p): TextPart | ImagePart | FilePart =>
    p.type === 'image'
      ? {
          type: 'text',
          text: p.tempPath
            ? `[图片附件 ${p.name ?? ''} 已保存至 ${p.tempPath}；当前模型未直传原图，如需查看图片内容请调用 look({ path: "${p.tempPath}" })]`
            : `[图片 ${p.name ?? ''} 已省略]`,
        }
      : p,
  );
}

export interface ContextOptions {
  system: string;
  /** 上下文的粗略字符预算 */
  maxChars?: number;
  /** 最近多少条带图的消息保留图片（其余以文字占位，避免反复上传） */
  imageTurns?: number;
  /** 模型不支持看图时设为 false：所有图片都换成文字占位 */
  images?: boolean;
  /** 小模型阶梯裁剪：超过预算触发比例时一次裁到目标比例，保本地小模型 KV Cache 连续 */
  steppedTrim?: boolean;
  steppedTrimTriggerRatio?: number;
  steppedTrimTargetRatio?: number;
  fileTextLimit?: number;
  /** 非破坏摘要压缩：若存在，则用该摘要替换 coveredUntilMsgId（含）之前的所有历史消息 */
  compactSummary?: string;
  coveredUntilMsgId?: string;
  /** 合并进最后一条 user 消息开头的当轮动态前缀（如当前时刻 + 动态记忆），不改写 system 缓存且不产生连续 user */
  turnPrefix?: string;
}

/** 估算单条 Msg 实际发往模型的有效字符数（排除 reasoning、base64 原图与 UI 元数据，避免过早截断）。 */
export function estimateMsgWireChars(m: Msg, fileTextLimit = DEFAULT_FILE_TEXT_LIMIT, keepImage = false): number {
  let chars = 16;
  if (m.role === 'user') {
    if (typeof m.content === 'string') {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text.length;
        else if (p.type === 'image') chars += keepImage ? 1800 : 80;
        else chars += Math.min(fileTextLimit, p.text?.length ?? 0) + (p.name?.length ?? 0) + 40;
      }
    }
    return chars;
  }
  const blocks = Array.isArray(m.blocks) && m.blocks.length ? m.blocks : null;
  if (blocks) {
    for (const b of blocks) {
      if (b.type === 'text') chars += b.text.length;
      else if (b.type === 'tool' && b.trace.status !== 'running') {
        chars += (b.trace.name?.length ?? 0) + (b.trace.result?.length ?? 0) + 32;
        try {
          chars += JSON.stringify(b.trace.args ?? {}).length;
        } catch {
          chars += 64;
        }
      }
    }
    return chars;
  }
  if (typeof m.content === 'string') chars += m.content.length;
  for (const t of m.tools ?? []) {
    if (t.status === 'running') continue;
    chars += (t.name?.length ?? 0) + (t.result?.length ?? 0) + 32;
    try {
      chars += JSON.stringify(t.args ?? {}).length;
    } catch {
      chars += 64;
    }
  }
  return chars;
}

/** 把文本前缀安全合并进一条 user WireMessage（兼容纯文本与多模态数组，避免产生连续 user 消息）。 */
export function prependToUserWire(msg: WireMessage, prefix: string): WireMessage {
  const clean = prefix.trim();
  if (!clean) return msg;
  if (typeof msg.content === 'string') {
    return { ...msg, content: `${clean}\n\n${msg.content}` };
  }
  if (Array.isArray(msg.content)) {
    return { ...msg, content: [{ type: 'text', text: `${clean}\n` }, ...msg.content] };
  }
  return { ...msg, content: clean };
}

/** 将一批 Msg 展开为 WireMessage[]（供主对话与精确边界压缩共用，消除 Msg/Wire 不对齐）。 */
export function msgsToWire(msgs: Msg[], fileTextLimit = DEFAULT_FILE_TEXT_LIMIT, keepImages = false): WireMessage[] {
  const out: WireMessage[] = [];
  for (const raw of msgs) {
    const m = !keepImages && raw.role === 'user' && hasImages(raw.content)
      ? { ...raw, content: stripImages(raw.content) }
      : raw;
    if (m.role === 'user') {
      out.push({ role: 'user', content: toWire(m.content, fileTextLimit) });
      continue;
    }
    const blocks = Array.isArray(m.blocks) && m.blocks.length ? m.blocks : null;
    if (blocks) {
      let pendingText = '';
      let pendingCalls: Array<{ id: string; name: string; args: Record<string, unknown>; result: string }> = [];
      const flushStep = (): void => {
        if (pendingCalls.length) {
          out.push({
            role: 'assistant',
            content: pendingText.trim() ? pendingText : null,
            tool_calls: pendingCalls.map((t) => ({
              id: t.id,
              type: 'function',
              function: { name: t.name, arguments: JSON.stringify(t.args) },
            })),
          });
          for (const t of pendingCalls) out.push({ role: 'tool', tool_call_id: t.id, content: t.result });
          pendingText = '';
          pendingCalls = [];
        } else if (pendingText.trim()) {
          out.push({ role: 'assistant', content: pendingText });
          pendingText = '';
        }
      };
      for (const b of blocks) {
        if (b.type === 'text') {
          if (pendingCalls.length) flushStep();
          pendingText += b.text;
        } else if (b.type === 'tool') {
          if (b.trace.status === 'running') continue;
          pendingCalls.push({
            id: b.trace.id,
            name: b.trace.name,
            args: b.trace.args,
            result: b.trace.result ?? '',
          });
        }
      }
      flushStep();
      continue;
    }
    const calls = (m.tools ?? []).filter((t) => t.status !== 'running');
    if (calls.length) {
      out.push({
        role: 'assistant',
        content: typeof m.content === 'string' && m.content ? m.content : null,
        tool_calls: calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })),
      });
      for (const t of calls) out.push({ role: 'tool', tool_call_id: t.id, content: t.result ?? '' });
    } else if (typeof m.content === 'string' && m.content) {
      out.push({ role: 'assistant', content: m.content });
    }
  }
  return out;
}

export function buildContext(msgs: Msg[], o: ContextOptions): WireMessage[] {
  const maxChars = o.maxChars ?? 80_000;
  const fileTextLimit = o.fileTextLimit ?? DEFAULT_FILE_TEXT_LIMIT;
  const triggerRatio = o.steppedTrimTriggerRatio ?? 0.55;
  const targetRatio = o.steppedTrimTargetRatio ?? 0.25;

  // 若会话已有非破坏压缩摘要，仅发送被覆盖点之后的新消息 + 前置摘要
  let effectiveMsgs = msgs;
  let injectedSummary = '';
  if (o.compactSummary && o.coveredUntilMsgId) {
    const cutIdx = msgs.findIndex((m) => m.id === o.coveredUntilMsgId);
    if (cutIdx >= 0 && cutIdx < msgs.length - 1) {
      effectiveMsgs = msgs.slice(cutIdx + 1);
      injectedSummary = o.compactSummary;
    }
  }

  // 预计算哪些 user 消息保留原图，以准确估算有效字符数（不再把 base64 与 reasoning 算进去）
  const imgKeepMask = new Array<boolean>(effectiveMsgs.length).fill(false);
  let imgAllowance = o.images === false ? 0 : (o.imageTurns ?? 3);
  for (let i = effectiveMsgs.length - 1; i >= 0; i--) {
    if (effectiveMsgs[i].role === 'user' && hasImages(effectiveMsgs[i].content)) {
      if (imgAllowance > 0) {
        imgKeepMask[i] = true;
        imgAllowance -= 1;
      }
    }
  }
  const costs = effectiveMsgs.map((m, i) => estimateMsgWireChars(m, fileTextLimit, imgKeepMask[i]));

  let start = 0;

  if (o.steppedTrim && effectiveMsgs.length > 2) {
    const sysCost = o.system.length + injectedSummary.length + (o.turnPrefix?.length ?? 0);
    const total = sysCost + costs.reduce((a, b) => a + b, 0);
    const triggerBudget = Math.max(1024, Math.floor(maxChars * triggerRatio));
    if (total > triggerBudget) {
      const targetBudget = Math.max(512, Math.floor(triggerBudget * targetRatio));
      let used = sysCost;
      start = effectiveMsgs.length - 1;
      for (let i = effectiveMsgs.length - 1; i >= 0; i--) {
        used += costs[i];
        if (used > targetBudget && i < effectiveMsgs.length - 1) {
          start = i + 1;
          break;
        }
        start = i;
      }
    }
  } else {
    let used = injectedSummary.length + (o.turnPrefix?.length ?? 0);
    for (let i = effectiveMsgs.length - 1; i >= 0; i--) {
      used += costs[i];
      if (used > maxChars && i < effectiveMsgs.length - 1) {
        start = i + 1;
        break;
      }
    }
  }
  while (start < effectiveMsgs.length && effectiveMsgs[start].role !== 'user') start++;

  const picked = effectiveMsgs.slice(start).map((m, idx) => {
    const keepImg = imgKeepMask[start + idx];
    if (m.role === 'user' && hasImages(m.content) && !keepImg) {
      return { ...m, content: stripImages(m.content) };
    }
    return m;
  });

  const out: WireMessage[] = [];
  if (o.system.trim()) out.push({ role: 'system', content: o.system });

  const bodyWire = msgsToWire(picked, fileTextLimit, true);

  // 将 [历史对话摘要] 合并进第一条 user 消息（避免在严格交替协议下出现连续两条 user）
  if (injectedSummary) {
    const sumHeader = `[历史对话摘要]\n${injectedSummary}`;
    if (bodyWire.length > 0 && bodyWire[0].role === 'user') {
      bodyWire[0] = prependToUserWire(bodyWire[0], sumHeader);
    } else {
      bodyWire.unshift({ role: 'user', content: sumHeader });
    }
  }

  // 将当轮动态前缀（精确时间 + 本轮动态记忆）合并进最后一条 user 消息，保 system 缓存且不造连续 user
  if (o.turnPrefix?.trim() && bodyWire.length > 0) {
    const lastIdx = bodyWire.length - 1;
    if (bodyWire[lastIdx].role === 'user') {
      bodyWire[lastIdx] = prependToUserWire(bodyWire[lastIdx], o.turnPrefix);
    }
  }

  out.push(...bodyWire);
  return out;
}
