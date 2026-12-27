/**
 * 终端面板（仅完整版安装包）：在手机上直接操作本机 shell。
 *
 * - 会话页签：用户终端（tmux 真画面）与 AI 会话（管道输出，可接管输入）并列，工具箱/发行版环境一目了然；
 * - 不引 xterm.js：tmux 会话由 capture-pane 取回排好版的行（带 ANSI 颜色），自己渲染；
 *   输入走自有的输入框（带输入法合成守卫），避开 xterm 隐藏输入框在 Android 输入法上的老问题；
 * - 首次打开时顺带触发工具箱解压（幂等）；发行版安装入口在状态条上。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PHONE_FULL } from '../../core/build-flags.ts';
import type { TermPtyFrame, TermSessionInfo, TermStatus } from '../../core/terminal.ts';
import { app } from '../controller.ts';
import { Icon } from '../ui.tsx';

export interface TerminalPanelInitialData {
  sessionId?: string;
  follow?: boolean;
}

interface SessionView {
  info: TermSessionInfo;
  /** pipe 会话：已收到的输出与下一次的读取起点 */
  text: string;
  next: number;
  /** pty 会话：最近一帧与渲染版本 */
  frame: TermPtyFrame | null;
  rev: number;
}

/** tmux capture-pane 的颜色转义按 SGR 码映射成主题色，渲染成 span */
function AnsiScreen({ text, cursorX, cursorY }: { text: string; cursorX: number; cursorY: number }): React.JSX.Element {
  const lines = useMemo(() => {
    const rows = text.replace(/\n$/, '').split('\n');
    return rows.map((line, y) => {
      const cells = parseSgrLine(line);
      return (
        <div key={y} className="pt-line">
          {cells.map((c, i) => (
            <span key={i} className={c.cls ? `pt-${c.cls}` : undefined}>
              {c.text}
            </span>
          ))}
          {y === cursorY && cursorX >= 0 ? <span className="pt-cursor" /> : null}
        </div>
      );
    });
  }, [text, cursorX, cursorY]);
  return <div className="pt-screen">{lines}</div>;
}

/** 一行按 SGR 转义切段（只处理常用的颜色/加粗/下划线，别的当普通文本） */
function parseSgrLine(line: string): Array<{ text: string; cls: string }> {
  const out: Array<{ text: string; cls: string }> = [];
  const re = /\x1b\[([0-9;]*)m/g;
  let last = 0;
  let cls = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m.index > last) out.push({ text: line.slice(last, m.index), cls });
    const codes = m[1].split(';').filter(Boolean).map(Number);
    if (!codes.length || codes.includes(0)) cls = '';
    else {
      const parts = new Set(cls ? cls.split(' ') : []);
      for (const c of codes) {
        if (c === 1) parts.add('b');
        else if (c === 4) parts.add('u');
        else if (c === 7) parts.add('rev');
        else if (c >= 30 && c <= 37) {
          for (const p of parts) if (p.startsWith('c')) parts.delete(p);
          parts.add(`c${c - 30}`);
        } else if (c === 39) {
          for (const p of parts) if (p.startsWith('c')) parts.delete(p);
        }
      }
      cls = [...parts].join(' ');
    }
    last = re.lastIndex;
  }
  if (last < line.length) out.push({ text: line.slice(last), cls });
  if (!out.length) out.push({ text: '', cls: '' });
  return out;
}

const QUICK_KEYS: Array<{ label: string; key?: string; send?: string }> = [
  { label: 'Esc', key: 'Escape' },
  { label: 'Tab', key: 'Tab' },
  { label: 'Ctrl-C', key: 'C-c' },
  { label: 'Ctrl-D', key: 'C-d' },
  { label: 'Ctrl-L', key: 'C-l' },
  { label: 'Ctrl-U', key: 'C-u' },
  { label: 'Ctrl-Z', key: 'C-z' },
  { label: '↑', key: 'Up' },
  { label: '↓', key: 'Down' },
];

export function TerminalPanel({ initialData }: { initialData?: TerminalPanelInitialData }): React.JSX.Element | null {
  const term = app.getTerminal();
  const [status, setStatus] = useState<TermStatus | null>(null);
  const [views, setViews] = useState<SessionView[]>([]);
  const [activeId, setActiveId] = useState('');
  const [input, setInput] = useState('');
  const [composing, setComposing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [follow, setFollow] = useState(initialData?.follow !== false);
  const [installing, setInstalling] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);

  useEffect(() => () => {
    alive.current = false;
  }, []);

  // 首次进入：触发工具箱解压（幂等）并拿一份状态
  useEffect(() => {
    if (!term) return;
    void term
      .ensureReady()
      .then((st) => {
        if (alive.current) setStatus(st);
      })
      .catch((e: unknown) => {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
      });
    const off = term.onChange(() => {
      void term.status(true).then((st) => {
        if (alive.current) setStatus(st);
      }).catch(() => undefined);
    });
    return off;
  }, [term]);

  // 会话列表对账：原生侧的会话为唯一事实，本面板只保存各自的读起点
  useEffect(() => {
    if (!term || !status) return;
    void (async () => {
      const list = status.sessions;
      setViews((prev) => {
        const byId = new Map(prev.map((v) => [v.info.sessionId, v]));
        return list.map((info) => {
          const old = byId.get(info.sessionId);
          return old ? { ...old, info } : { info, text: '', next: 0, frame: null, rev: 0 };
        });
      });
      setActiveId((cur) => {
        if (cur && list.some((s) => s.sessionId === cur)) return cur;
        if (initialData?.sessionId && list.some((s) => s.sessionId === initialData.sessionId)) return initialData.sessionId;
        return list[0]?.sessionId ?? '';
      });
    })();
  }, [term, status, initialData?.sessionId]);

  // 定时刷新当前会话的画面
  useEffect(() => {
    if (!term || !activeId) return;
    const view = views.find((v) => v.info.sessionId === activeId);
    if (!view) return;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          if (view.info.mode === 'pty') {
            const frame = await term.ptyRead(view.info.sessionId, view.rev);
            if (!alive.current) return;
            if (!frame.unchanged) {
              setViews((prev) =>
                prev.map((v) => (v.info.sessionId === view.info.sessionId ? { ...v, frame, rev: frame.rev } : v)),
              );
            } else if (!frame.alive) {
              setViews((prev) =>
                prev.map((v) => (v.info.sessionId === view.info.sessionId ? { ...v, info: { ...v.info, alive: false } } : v)),
              );
            }
          } else {
            const r = await term.readSession(view.info.sessionId, view.next, 4000);
            if (!alive.current || !r.data) return;
            setViews((prev) =>
              prev.map((v) => (v.info.sessionId === view.info.sessionId ? { ...v, text: v.text + r.data, next: r.next } : v)),
            );
          }
        } catch {
          // 会话刚好被关掉了，下一轮对账会清掉
        }
      })();
    }, view.info.mode === 'pty' ? 700 : 900);
    return () => window.clearInterval(timer);
  }, [term, activeId, views]);

  // 跟随滚动
  useEffect(() => {
    if (!follow) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [views, follow]);

  const newSession = useCallback(
    async (distro = '') => {
      if (!term || busy) return;
      setBusy(true);
      try {
        const s = await term.openSession({ kind: 'user', mode: 'pty', distro: distro || undefined, cols: estimateCols() });
        const st = await term.status(true);
        if (alive.current) {
          setStatus(st);
          setActiveId(s.sessionId);
        }
        setFollow(true);
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
      } finally {
        setBusy(false);
      }
    },
    [term, busy],
  );

  const closeActive = useCallback(async () => {
    if (!term || !activeId) return;
    try {
      await term.closeSession(activeId);
      const st = await term.status(true);
      if (alive.current) setStatus(st);
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, [term, activeId]);

  const sendInput = useCallback(
    async (raw: string) => {
      if (!term || !activeId || busy) return;
      const view = views.find((v) => v.info.sessionId === activeId);
      if (!view || !view.info.alive) return;
      setBusy(true);
      try {
        if (view.info.mode === 'pty') await term.ptyWrite(activeId, raw);
        else await term.writeSession(activeId, raw);
        setFollow(true);
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
      } finally {
        setBusy(false);
      }
    },
    [term, activeId, views, busy],
  );

  const onKey = useCallback(
    async (key: string) => {
      if (!term || !activeId) return;
      const view = views.find((v) => v.info.sessionId === activeId);
      if (!view) return;
      try {
        if (view.info.mode === 'pty') await term.ptyKey(activeId, key);
        else app.toast('这个会话不支持功能键，请直接输入命令', 'error');
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
      }
    },
    [term, activeId, views],
  );

  const installDistro = useCallback(
    async (id: string) => {
      if (!term || installing) return;
      setInstalling(id);
      try {
        await term.envInstall(id);
        // 进度靠轮询，装完或出错都刷新状态
        const deadline = Date.now() + 10 * 60_000;
        for (;;) {
          const p = await term.envProgress();
          if (!p.installing || p.installing.stage === 'ready' || p.installing.stage === 'error') {
            if (p.lastError) app.toast(`安装失败：${p.lastError}`, 'error');
            else app.toast('安装完成');
            if (alive.current) setStatus(await term.status(true));
            break;
          }
          if (Date.now() > deadline) {
            app.toast('安装时间较长，稍后回来查看', 'error');
            break;
          }
          await new Promise((r) => window.setTimeout(r, 1500));
        }
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
      } finally {
        setInstalling('');
      }
    },
    [term, installing],
  );

  if (!PHONE_FULL || !term) return null;

  const active = views.find((v) => v.info.sessionId === activeId) ?? null;
  const degraded = status?.backend === 'degraded';

  return (
    <div className="pt-root">
      <div className="pt-tabs">
        {views.map((v) => (
          <button
            key={v.info.sessionId}
            type="button"
            className={`pt-tab${v.info.sessionId === activeId ? ' is-active' : ''}${v.info.alive ? '' : ' is-dead'}`}
            onClick={() => setActiveId(v.info.sessionId)}
          >
            <span className="pt-tab-dot" data-kind={v.info.kind} />
            {v.info.kind === 'ai' ? 'AI' : '用户'}·{v.info.distro || '工具箱'}
            {!v.info.alive ? '（已退出）' : v.info.busy ? ' ●' : ''}
          </button>
        ))}
        <button type="button" className="pt-tab pt-tab-new" disabled={busy} onClick={() => void newSession()}>
          <Icon name="plus" size={14} /> 新终端
        </button>
      </div>

      {degraded && (
        <div className="pp-note pp-note-error">
          当前只有系统自带的 sh：安装包没有当前 CPU 架构的工具箱，或系统不允许运行内置程序。基础命令可用，git/curl 等不可用，也不能安装发行版。
        </div>
      )}

      <div className="pt-status">
        <span className="pt-cwd">{active ? active.info.cwd || '~' : '—'}</span>
        <span className="pt-flex" />
        {status?.distro.catalog.map((d) => (
          <button
            key={d.id}
            type="button"
            className="pt-env-btn"
            disabled={!d.installed || installing === d.id}
            title={d.installed ? `在 ${d.title} 里新开会话` : `安装 ${d.title}（${d.approx}）`}
            onClick={() => (d.installed ? void newSession(d.id) : void installDistro(d.id))}
          >
            {d.installed ? `+ ${d.title}` : installing === d.id ? '安装中…' : `装 ${d.title}`}
          </button>
        ))}
      </div>

      <div className="pt-scroll" ref={scrollRef}>
        {active ? (
          active.info.mode === 'pty' ? (
            <AnsiScreen text={active.frame?.text ?? ''} cursorX={active.frame?.cursorX ?? -1} cursorY={active.frame?.cursorY ?? -1} />
          ) : (
            <pre className="pt-output">{active.text || '（还没有输出）'}</pre>
          )
        ) : (
          <div className="pp-muted">还没有会话。点「新终端」开一个。</div>
        )}
      </div>

      <div className="pt-keys">
        {QUICK_KEYS.map((k) => (
          <button key={k.label} type="button" className="pt-key" onClick={() => void onKey(k.key!)}>
            {k.label}
          </button>
        ))}
      </div>

      <div className="pt-inputbar">
        <input
          ref={inputRef}
          className="pt-input"
          value={input}
          placeholder={active?.info.mode === 'pty' ? '输入命令，回车执行' : active?.info.busy ? 'AI 命令执行中…' : '接管这个 AI 会话（回车发送）'}
          disabled={!active || !active.info.alive || (active.info.mode === 'pipe' && active.info.busy)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || composing) return;
            if (e.key === 'Enter' && input.trim()) {
              e.preventDefault();
              void sendInput(input);
              setInput('');
            }
          }}
        />
        <button
          type="button"
          className="pt-send"
          disabled={!active || !active.info.alive || !input.trim()}
          onClick={() => {
            if (input.trim()) {
              void sendInput(input);
              setInput('');
            }
          }}
        >
          发送
        </button>
      </div>

      <div className="pt-footer">
        {active && active.info.mode === 'pipe' ? (
          <span>AI 管道会话：输出与工具卡同源；输入会直接进入这个会话</span>
        ) : (
          <span>tmux 终端会话{active?.info.distro ? `（${active.info.distro}）` : ''}</span>
        )}
        {active && (
          <button type="button" className="pp-mini-btn" onClick={() => void closeActive()}>
            关闭会话
          </button>
        )}
      </div>
    </div>
  );
}

function estimateCols(): number {
  if (typeof window === 'undefined') return 80;
  // 面板里一屏大约 42 列：取整到 2 的倍数，tmux 对奇数列宽表现不稳
  return Math.max(40, Math.min(120, 2 * Math.round((window.innerWidth - 32) / 16 / 2) * 2));
}
