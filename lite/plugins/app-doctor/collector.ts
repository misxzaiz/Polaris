/**
 * app-doctor 插件 · 网页层采集器。
 *
 * 只做三件事，全部 fail-open（采集系统自身故障绝不影响主应用）：
 * 1. 环形缓冲：内存里存最近 N 条日志（JS 错误/未处理拒绝/SSE 断连/页面生命周期/性能采样）；
 * 2. 全局钩子：window.onerror、unhandledrejection、visibilitychange、fetch 异常打点；
 * 3. 批量上报：缓冲满或定时器到点 → POST /api/app-doctor/report（批量，失败静默重试）。
 *
 * 原生层（安卓壳）如已挂日志环，可通过 window.__appDoctorPush(kind, level, msg, data)
 * 由原生桥把条目塞进同一缓冲——原生不直接发 HTTP，网络与重试都归网页层。
 */
import { markDirty } from './ringStore';

const MAX_BUFFER = 300;
const FLUSH_INTERVAL_MS = 4_000;
const FLUSH_BATCH = 64;

let installed = false;
let flushTimer: ReturnType<typeof setInterval> | null = null;

/** 环形缓冲（简单数组 + 指针；量小不值得上专门结构） */
const buffer: Array<Record<string, unknown>> = [];
let dropped = 0;

function push(entry: Record<string, unknown>): void {
  if (buffer.length >= MAX_BUFFER) {
    buffer.shift();
    dropped++;
  }
  buffer.push({ at: Date.now(), ...entry });
  markDirty();
}

/** 原生桥塞日志的统一入口（挂到 window 上，壳侧注入用）。
 *  二期起原生经两条路推条目：①dispatch('log.push') → evaluateJavascript 调本函数；
 *  ②WebChromeClient.onConsoleMessage → PolarisNative.forwardConsole → 同函数。
 *  kind 白名单在服务端 sanitizeEntry 兜底清洗，这里不重复校验。 */
function nativePush(kind: string, level: string, msg: string, _data?: unknown): void {
  push({ kind, level, msg, via: 'native' });
}

function toErrorInfo(e: unknown): { message: string; stack: string } {
  if (e instanceof Error) return { message: e.message, stack: e.stack ?? '' };
  return { message: String(e), stack: '' };
}

async function flush(): Promise<void> {
  if (!buffer.length) return;
  const batch = buffer.splice(0, FLUSH_BATCH);
  const payload: Record<string, unknown> = { entries: batch };
  try {
    const did = localStorage.getItem('plite.phone.deviceId');
    if (did) payload.deviceId = did;
  } catch { /* 忽略 */ }
  try {
    const r = await fetch('/api/app-doctor/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    if (!r.ok && r.status !== 429) {
      // 失败塞回队头（避免丢关键错误；429 说明服务端在限流，丢弃即可）
      buffer.unshift(...batch);
    }
  } catch {
    buffer.unshift(...batch);
  }
  if (dropped) {
    buffer.push({ at: Date.now(), kind: 'custom', level: 'debug', msg: `app-doctor 缓冲曾溢出，丢弃 ${dropped} 条` });
    dropped = 0;
  }
}

export function installAppDoctor(): void {
  if (installed) return;
  installed = true;

  // 1. JS 运行时错误
  window.addEventListener('error', (ev) => {
    push({
      kind: 'js.error',
      level: 'error',
      msg: ev.message || 'script error',
      page: location.pathname,
      data: { source: ev.filename, line: ev.lineno, col: ev.colno },
      error: ev.error ? toErrorInfo(ev.error) : undefined,
    });
  });

  // 2. 未处理的 Promise 拒绝（大量「看着没事其实炸了」的场景在这）
  window.addEventListener('unhandledrejection', (ev) => {
    const info = toErrorInfo(ev.reason);
    push({ kind: 'js.unhandledrejection', level: 'error', msg: info.message || 'unhandled rejection', page: location.pathname, error: info });
  });

  // 3. 页面生命周期：后台被冻结/回前台——SSE 断连排查的关键时间线证据
  document.addEventListener('visibilitychange', () => {
    push({ kind: 'lifecycle', level: 'info', msg: `visibility=${document.visibilityState}`, page: location.pathname });
  });

  // 4. SSE 断连感知：monkey-patch EventSource 的 error/close 事件（只加日志不改行为）
  try {
    const NativeES = window.EventSource;
    if (NativeES) {
      const Patched = function (url: string | URL, cfg?: EventSourceInit) {
        const es = new NativeES(url, cfg);
        es.addEventListener('error', () => {
          push({ kind: 'net.sse', level: 'warn', msg: `sse error: ${String(url).slice(0, 120)}`, page: location.pathname });
        });
        es.addEventListener('open', () => {
          push({ kind: 'net.sse', level: 'debug', msg: `sse open: ${String(url).slice(0, 120)}`, page: location.pathname });
        });
        return es;
      };
      Patched.prototype = NativeES.prototype;
      (window as unknown as { EventSource: unknown }).EventSource = Patched;
    }
  } catch { /* 不影响主应用 */ }

  // 5. 性能采样：首屏指标（LCP）+ 每分钟一次的内存/长任务粗采样
  try {
    const po = new PerformanceObserver((list) => {
      for (const item of list.getEntries()) {
        if (item.entryType === 'largest-contentful-paint') {
          push({ kind: 'perf.sample', level: 'info', msg: 'LCP', data: { ms: Math.round(item.startTime) } });
        }
      }
    });
    po.observe({ type: 'largest-contentful-paint', buffered: true } as PerformanceObserverInit);
  } catch { /* 老内核没有 LCP，忽略 */ }
  window.setInterval(() => {
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    push({
      kind: 'perf.sample', level: 'debug', msg: 'heap',
      data: { used: mem?.usedJSHeapSize ?? -1, conn: (navigator as unknown as { connection?: { effectiveType?: string } }).connection?.effectiveType ?? '' },
    });
  }, 60_000);

  // 5b. 网络变化观测（2026-12-08）：弱网/切换是否与反代上游失败、SSE 断连同时发生？
  //     现有 heap 采样的 effectiveType 60s 才一次且颗粒粗（4g 覆盖强弱差异），
  //     这里监听 connection 变化事件（类型/上下行/rtt/省流模式）逐次留痕。
  try {
    const conn = (navigator as unknown as { connection?: EventTarget & Record<string, unknown> }).connection;
    if (conn && typeof conn.addEventListener === 'function') {
      const snap = () => ({
        type: conn.effectiveType, down: conn.downlink, rtt: conn.rtt,
        save: conn.saveData, kind: conn.type,
      });
      conn.addEventListener('change', () => {
        push({ kind: 'net.change', level: 'info', msg: 'connection change', data: snap() });
      });
      // 首条基线：知道切换前处于什么网络
      push({ kind: 'net.change', level: 'debug', msg: 'connection baseline', data: snap() });
    }
  } catch { /* 不影响主应用 */ }

  // 5c. 原生反代错误留痕对齐：上游失败/pipe 异常已经带 kind=net.upstream/net.proxy，
  //     这里无需重复监听 lifecycle（第 3 节已有 visibilitychange）。

  // 6. 原生桥入口（安卓壳 eval 注入调用）
  (window as unknown as Record<string, unknown>).__appDoctorPush = nativePush;

  // 7. 定时批量上报
  flushTimer = setInterval(() => { void flush(); }, FLUSH_INTERVAL_MS);
  window.addEventListener('beforeunload', () => {
    if (flushTimer) clearInterval(flushTimer);
    void flush(); // keepalive fetch 允许页面卸载后完成
  });
}

/** 给面板/AI 手动记录一条（如自检结论） */
export function doctorLog(kind: string, level: string, msg: string, data?: unknown): void {
  push({ kind, level, msg, data, via: 'manual' });
}

/** 导出当前缓冲快照（面板展示用，不触发上报） */
export function snapshotBuffer(): Array<Record<string, unknown>> {
  return [...buffer].reverse();
}
