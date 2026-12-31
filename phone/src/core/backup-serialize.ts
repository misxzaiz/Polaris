/**
 * 备份序列化的主线程入口（第 5 批）：优先把重活交给 backup-serialize-worker，
 * Worker 不可用时回退主线程同步执行（与旧行为完全一致）。
 */
import { serializeBackupWithSizeGuard, MAX_AUTO_BACKUP_BYTES, type BackupGuardResult } from './backup.ts';

let cachedWorker: Worker | null = null;
let workerBroken = false;

/** 测试注入点：node 测试环境没有 Worker，直接走同步回退 */
export function __setWorkerBrokenForTest(on: boolean): void {
  workerBroken = on;
}

function getWorker(): Worker | null {
  if (workerBroken) return null;
  if (cachedWorker) return cachedWorker;
  if (typeof Worker === 'undefined') return null;
  try {
    // Vite 会把这段 new URL 编译成独立的 worker chunk；失败（老 WebView）则回退
    cachedWorker = new Worker(new URL('./backup-serialize-worker.ts', import.meta.url), { type: 'module' });
    return cachedWorker;
  } catch {
    workerBroken = true;
    return null;
  }
}

/**
 * 备份序列化：Worker 可用时后台编码（主线程只做 postMessage 的结构化克隆），
 * 不可用或失败时回退主线程同步执行。语义与 serializeBackupWithSizeGuard 完全一致。
 */
export async function serializeBackupWithSizeGuardAsync(
  payload: Record<string, unknown> & { sessions?: unknown[] },
  maxBytes = MAX_AUTO_BACKUP_BYTES,
): Promise<BackupGuardResult> {
  const worker = getWorker();
  if (!worker) return serializeBackupWithSizeGuard(payload as never, maxBytes);

  return new Promise<BackupGuardResult>((resolve) => {
    const timeout = setTimeout(() => {
      // Worker 卡死（极老设备）：回退主线程，不让备份链挂起
      cleanup();
      resolve(serializeBackupWithSizeGuard(payload as never, maxBytes));
    }, 30_000);
    const onMessage = (ev: MessageEvent): void => {
      cleanup();
      const d = ev.data as Partial<BackupGuardResult> & { error?: string };
      if (d.error || typeof d.json !== 'string') {
        resolve(serializeBackupWithSizeGuard(payload as never, maxBytes));
      } else {
        resolve({ json: d.json, bytes: d.bytes ?? 0, trimmedAttachments: d.trimmedAttachments ?? 0 });
      }
    };
    const onError = (): void => {
      cleanup();
      workerBroken = true;
      resolve(serializeBackupWithSizeGuard(payload as never, maxBytes));
    };
    const cleanup = (): void => {
      clearTimeout(timeout);
      worker.removeEventListener('message', onMessage as EventListener);
      worker.removeEventListener('error', onError as EventListener);
    };
    worker.addEventListener('message', onMessage as EventListener);
    worker.addEventListener('error', onError as EventListener);
    try {
      worker.postMessage({ payload, maxBytes });
    } catch {
      cleanup();
      resolve(serializeBackupWithSizeGuard(payload as never, maxBytes));
    }
  });
}

/** 释放 Worker（应用退出 / 测试收尾） */
export function disposeBackupWorker(): void {
  cachedWorker?.terminate();
  cachedWorker = null;
}
