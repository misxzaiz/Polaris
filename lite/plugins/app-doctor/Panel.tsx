/**
 * app-doctor 面板：日志流 + 统计 + 手动自检。
 * 手机端优先（窄屏单列、触控热区足够），样式走内联关键 CSS（面板体积小，不单开 css 文件）。
 */
import { useEffect, useMemo, useState } from 'react';
import { snapshotBuffer } from './collector';

interface LogEntry {
  at: number;
  level: string;
  kind: string;
  msg: string;
  deviceId?: string;
  page?: string;
  via?: string;
  data?: Record<string, unknown>;
  error?: { message: string; stack: string };
}

const LEVEL_COLOR: Record<string, string> = {
  debug: '#7A8694', info: '#9FB8C9', warn: '#D9A441', error: '#E06C5E', fatal: '#E06C5E',
};

const S = {
  wrap: { display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 12px 20px', fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12 } as React.CSSProperties,
  row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } as React.CSSProperties,
  btn: { border: '1px solid rgba(255,255,255,.16)', background: 'rgba(255,255,255,.04)', color: 'inherit', borderRadius: 6, padding: '6px 12px', fontSize: 12, cursor: 'pointer' } as React.CSSProperties,
  stat: { display: 'flex', gap: 10, flexWrap: 'wrap', color: '#8A94A3' } as React.CSSProperties,
  list: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '52vh', overflow: 'auto' } as React.CSSProperties,
  item: { border: '1px solid rgba(255,255,255,.08)', borderRadius: 6, padding: '6px 8px', lineHeight: 1.5, wordBreak: 'break-all' } as React.CSSProperties,
  input: { flex: 1, minWidth: 120, border: '1px solid rgba(255,255,255,.14)', background: 'rgba(255,255,255,.04)', color: 'inherit', borderRadius: 6, padding: '6px 10px', fontSize: 12 } as React.CSSProperties,
};

function fmtTime(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function AppDoctorPanel() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [stats, setStats] = useState<{ total: number; last24h: number; byLevel: Record<string, number> } | null>(null);
  const [level, setLevel] = useState('');
  const [selfTest, setSelfTest] = useState<string[]>([]);
  const [live, setLive] = useState(true);

  const load = async () => {
    try {
      const qs = level === 'net' ? '?kindPrefix=net.&limit=200'
        : level ? `?level=${encodeURIComponent(level)}&limit=200` : '?limit=200';
      const r = await fetch(`/api/app-doctor/logs${qs}`);
      const j = await r.json();
      if (j.ok) setLogs(j.logs as LogEntry[]);
      const s = await fetch('/api/app-doctor/stats');
      const sj = await s.json();
      if (sj.ok) setStats(sj.stats);
    } catch { /* 面板拉取失败不弹错，静默 */ }
  };

  useEffect(() => { void load(); }, [level]);
  // 活日志：3s 轮询（量小，代价可忽略）
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { void load(); }, 3000);
    return () => clearInterval(t);
  }, [live, level]);

  const runSelfTest = async () => {
    const lines: string[] = [];
    const add = (name: string, ok: boolean, extra = '') => lines.push(`${ok ? '[PASS]' : '[FAIL]'} ${name}${extra ? ' — ' + extra : ''}`);
    add('上报端点', await (async () => {
      try {
        const r = await fetch('/api/app-doctor/report', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entries: [{ kind: 'custom', level: 'info', msg: 'self-test ping' }] }),
        });
        return r.ok;
      } catch { return false; }
    })());
    add('日志查询', await (async () => {
      try { const r = await fetch('/api/app-doctor/logs?limit=1'); return r.ok; } catch { return false; }
    })());
    add('统计端点', await (async () => {
      try { const r = await fetch('/api/app-doctor/stats'); return r.ok; } catch { return false; }
    })());
    const hasHook = typeof (window as unknown as Record<string, unknown>).__appDoctorPush === 'function';
    add('window.__appDoctorPush（原生入口）', hasHook);
    const nav = navigator as unknown as { onLine?: boolean; connection?: { effectiveType?: string } };
    add('网络状态', !!nav.onLine, nav.connection?.effectiveType ?? '');
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    add('JS 堆内存', !!mem, mem ? `${Math.round((mem.usedJSHeapSize ?? 0) / 1048576)}MB` : '本环境无 memory API');
    setSelfTest(lines);
    try {
      await fetch('/api/app-doctor/report', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: [{ kind: 'custom', level: 'info', msg: 'self-test done', data: { lines } }] }),
      });
    } catch { /* ignore */ }
  };

  const clearLogs = async () => {
    try { await fetch('/api/app-doctor/clear', { method: 'POST' }); } catch { /* ignore */ }
    void load();
  };

  const buf = useMemo(() => snapshotBuffer() as unknown as LogEntry[], [logs]);

  return (
    <div style={S.wrap}>
      <div style={S.row}>
        <strong style={{ fontSize: 13 }}>App 医生 · 运行日志</strong>
        <span style={{ color: '#8A94A3' }}>{stats ? `共 ${stats.total} 条 / 24h ${stats.last24h} 条` : '…'}</span>
        <span style={{ flex: 1 }} />
        <label style={{ fontSize: 11, color: '#8A94A3', display: 'flex', gap: 4, alignItems: 'center' }}>
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />实时
        </label>
        <button style={S.btn} onClick={() => void load()}>刷新</button>
        <button style={S.btn} onClick={() => void runSelfTest()}>自检</button>
        <button style={S.btn} onClick={() => void clearLogs()}>清空</button>
      </div>

      <div style={S.row}>
        {['', 'error', 'warn', 'info'].map((lv) => (
          <button
            key={lv || 'all'}
            style={{ ...S.btn, borderColor: level === lv ? '#D9A441' : 'rgba(255,255,255,.16)', color: level === lv ? '#D9A441' : 'inherit' }}
            onClick={() => setLevel(lv)}
          >
            {lv || '全部'}{stats?.byLevel?.[lv] ? ` ${stats.byLevel[lv]}` : ''}
          </button>
        ))}
        <button
          style={{ ...S.btn, borderColor: level === 'net' ? '#D9A441' : 'rgba(255,255,255,.16)', color: level === 'net' ? '#D9A441' : 'inherit' }}
          onClick={() => setLevel('net')}
        >
          网络
        </button>
      </div>

      {selfTest.length > 0 && (
        <div style={{ ...S.item, background: 'rgba(217,164,65,.07)', borderColor: 'rgba(217,164,65,.35)' }}>
          {selfTest.map((l, i) => <div key={i}>{l}</div>)}
        </div>
      )}

      <div style={S.list}>
        {buf.slice(0, 30).map((e, i) => (
          <div key={`b${i}`} style={{ ...S.item, opacity: 0.75, borderStyle: 'dashed' }}>
            <span style={{ color: '#8A94A3' }}>{fmtTime(e.at ?? 0)}</span>{' '}
            <span style={{ color: LEVEL_COLOR[e.level] ?? '#9FB8C9' }}>[缓冲·未上报] {e.kind}</span>{' '}
            {String(e.msg ?? '').slice(0, 200)}
          </div>
        ))}
        {logs.map((e, i) => (
          <div key={`l${i}`} style={S.item}>
            <span style={{ color: '#8A94A3' }}>{fmtTime(e.at)}</span>{' '}
            <span style={{ color: LEVEL_COLOR[e.level] ?? '#9FB8C9' }}>[{e.kind}{e.via === 'native' ? '·原生' : ''}]</span>{' '}
            {e.msg}
            {e.error?.stack ? <pre style={{ margin: '4px 0 0', fontSize: 11, color: '#8A94A3', whiteSpace: 'pre-wrap' }}>{e.error.stack.slice(0, 500)}</pre> : null}
            {e.data ? <pre style={{ margin: '4px 0 0', fontSize: 11, color: '#7A8694', whiteSpace: 'pre-wrap' }}>{JSON.stringify(e.data).slice(0, 300)}</pre> : null}
          </div>
        ))}
        {!logs.length && !buf.length && <div style={{ color: '#8A94A3' }}>暂无日志。出问题时这里会出现时间线证据。</div>}
      </div>
    </div>
  );
}
