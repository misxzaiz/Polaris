/**
 * Per-session 附件草稿隔离容器（W0-L1）。
 *
 * 为什么独立于 sessionStorage：附件含 base64 图片正文与缩略图，体积动辄数 MB，
 * 落 sessionStorage 易触发 5MB 配额异常；改为内存 Map 按 sessionId 隔离即可在
 * 切会话时精准恢复/隐藏，同时防止 A 会话异步读文件完成时串台写入 B 会话。
 */

const NO_SESSION_KEY = '__none__';

function bucketKey(sessionId: string | null | undefined): string {
  return sessionId || NO_SESSION_KEY;
}

export interface AttachmentDraftStore<T extends { id: string }> {
  get(sessionId: string | null | undefined): T[];
  set(sessionId: string | null | undefined, items: T[]): T[];
  append(sessionId: string | null | undefined, items: T[]): T[];
  remove(sessionId: string | null | undefined, attachmentId: string): T[];
  clear(sessionId: string | null | undefined): void;
}

export function createAttachmentDraftStore<T extends { id: string }>(): AttachmentDraftStore<T> {
  const buckets = new Map<string, T[]>();

  const get = (sessionId: string | null | undefined): T[] => {
    const list = buckets.get(bucketKey(sessionId));
    return list ? [...list] : [];
  };

  const set = (sessionId: string | null | undefined, items: T[]): T[] => {
    const key = bucketKey(sessionId);
    if (items.length === 0) {
      buckets.delete(key);
      return [];
    }
    const copy = [...items];
    buckets.set(key, copy);
    return [...copy];
  };

  const append = (sessionId: string | null | undefined, items: T[]): T[] => {
    if (items.length === 0) return get(sessionId);
    return set(sessionId, [...get(sessionId), ...items]);
  };

  const remove = (sessionId: string | null | undefined, attachmentId: string): T[] => {
    const cur = get(sessionId);
    return set(sessionId, cur.filter((a) => a.id !== attachmentId));
  };

  const clear = (sessionId: string | null | undefined): void => {
    buckets.delete(bucketKey(sessionId));
  };

  return { get, set, append, remove, clear };
}
