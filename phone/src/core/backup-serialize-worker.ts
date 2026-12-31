/**
 * 备份序列化 Worker（体验修复计划第 5 批）。
 *
 * 根因：自动快照的 JSON.stringify + structuredClone + 超限时的反复重编码全部在主线程上，
 * 会话多、附件大时每轮备份都卡 UI 数百毫秒到数秒（diag 'backup.serialize' 可观测）。
 *
 * 做法：把 serializeBackupWithSizeGuard 的纯计算搬进 Worker。
 * - 主线程只组装 payload（读库已有 getAllDocs 单次全量）并 postMessage 过去（结构化克隆由浏览器完成）；
 * - Worker 里做 stringify / 体积守卫 / 必要的裁剪与重编码，回传最终 json 字符串；
 * - Worker 不可用（老 WebView / 测试环境）时回退主线程同步执行，行为不变。
 *
 * 超限裁剪策略与主线程版完全一致（见 serializeBackupWithSizeGuard 注释）。
 */

/// <reference lib="webworker" />
import { serializeBackupWithSizeGuard, MAX_AUTO_BACKUP_BYTES } from './backup.ts';

export interface BackupSerializeRequest {
  payload: Record<string, unknown> & { sessions?: unknown[] };
  maxBytes?: number;
}

export interface BackupSerializeResponse {
  json: string;
  bytes: number;
  trimmedAttachments: number;
}

export function serializeInWorkerScope(req: BackupSerializeRequest): BackupSerializeResponse {
  return serializeBackupWithSizeGuard(req.payload as never, req.maxBytes ?? MAX_AUTO_BACKUP_BYTES);
}

if (typeof self !== 'undefined' && typeof (self as { onmessage?: unknown }).onmessage !== 'undefined') {
  self.onmessage = (ev: MessageEvent<BackupSerializeRequest>): void => {
    try {
      const out = serializeInWorkerScope(ev.data);
      (self as unknown as Worker).postMessage(out);
    } catch (e) {
      (self as unknown as Worker).postMessage({ error: e instanceof Error ? e.message : String(e) });
    }
  };
}
