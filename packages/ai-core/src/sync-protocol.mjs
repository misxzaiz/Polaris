/**
 * 跨端规范化会话同步协议与多模态前缀指纹（@polaris/ai-core，W3-X5）：
 * - 统一 Phone（at / Array<TextPart|ImagePart|FilePart>）与 Lite（createdAt / string）消息模型；
 * - 增强版 prefixFingerprint 支持多模态数组（修复旧实现碰到数组一律返回 -1 的缺口）；
 * - 提供空端防覆盖守卫（DataSentinel 语义：绝不允许空客户端覆盖非空 Hub）。
 */

export function contentLengthForFingerprint(content) {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') total += part.text.length;
      else if (part.type === 'image') total += part.blobHash ? part.blobHash.length : (typeof part.data === 'string' ? part.data.length : 16);
      else if (part.type === 'file') total += (part.name ? String(part.name).length : 8);
    }
    return total;
  }
  return -1;
}

/** 稳定前缀指纹（djb2），用于增量拉取 sinceIndex 校验 */
export function prefixFingerprint(messages, count) {
  const n = Math.min(Array.isArray(messages) ? messages.length : 0, Math.max(0, count ?? (messages?.length ?? 0)));
  let h = 5381;
  for (let i = 0; i < n; i++) {
    const m = messages[i];
    const token = `${m?.id ?? ''}:${m?.role ?? ''}:${contentLengthForFingerprint(m?.content)}|`;
    for (let j = 0; j < token.length; j++) {
      h = ((h * 33) ^ token.charCodeAt(j)) >>> 0;
    }
  }
  return h.toString(36);
}

/** 将 Phone / Lite 消息归一为跨端标准消息形态（内联大图可替换为 blobHash 引用懒拉） */
export function toCanonicalMessage(msg) {
  const createdAt = typeof msg?.createdAt === 'number'
    ? msg.createdAt
    : (typeof msg?.at === 'number' ? msg.at : Date.now());
  return {
    id: String(msg?.id ?? ''),
    role: msg?.role === 'user' ? 'user' : 'assistant',
    createdAt,
    content: msg?.content ?? '',
    ...(Array.isArray(msg?.blocks) ? { blocks: msg.blocks } : {}),
    ...(Array.isArray(msg?.attachments) ? { attachments: msg.attachments } : {}),
  };
}

/** 空端防覆盖守卫：客户端会话为空而远端非空时禁止整库覆盖推送 */
export function canPushSessionSnapshot(localCount, remoteCount, explicitClear = false) {
  if (explicitClear) return true;
  if (localCount === 0 && remoteCount > 0) return false;
  return true;
}
