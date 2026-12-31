/**
 * 终端面板（仅完整版安装包）：在手机上直接操作本机 shell。
 *
 * - 会话页签：用户终端（tmux 真画面）与 AI 会话（管道输出，可接管输入）并列，工具箱/发行版环境一目了然；
 * - 不引 xterm.js：tmux 会话由 capture-pane 取回排好版的行（带 ANSI 颜色），自己渲染；
 *   输入走自有的输入框（带输入法合成守卫），避开 xterm 隐藏输入框在 Android 输入法上的老问题；
 * - 首次打开时顺带触发工具箱解压（幂等）；发行版安装入口在状态条上；
 * - 状态条显示 environmentLabel（未准备/准备中/就绪/缺架构/受限/失败）；
 * - PTY 会话按容器实测行列调用 ptyResize（横竖屏/键盘/面板尺寸变化），快捷键只在 PTY 会话显示；
 * - 多视图共用同一份增量读取，本面板不可见（收起/后台）时暂停轮询，恢复时从游标追平；
 * - 管道回显在内存里有上限，超限只保留尾部；
 * - 后台作业列表 / 日志 / 停止在面板底部可见可操作。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PHONE_FULL } from '../../core/build-flags.ts';
import { environmentLabel } from '../../core/terminal-capability.ts';
import type { TermJobInfo, TermPtyFrame, TermSessionInfo, TermStatus } from '../../core/terminal.ts';
import { app } from '../controller.ts';
import { usePanelVisible } from '../usePanelVisible.ts';
import { Icon } from '../ui.tsx';
import './terminal.css';

export interface TerminalPanelInitialData {
  sessionId?: string;
  follow?: boolean;
}

/** 管道会话回显在内存里最多留多少字符（超限丢头部保尾部，原生侧另有环形缓冲） */
const ECHO_KEEP_CHARS = 200_000;
/** 后台作业日志一轮最多读多少字符 */
const JOB_LOG_CHARS = 8_000;
/** 后台作业列表最多显示多少条 */
const JOB_LIST_MAX = 20;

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

/** 管道回显超过上限时只保尾部（头部已有原生环形缓冲与工具卡摘要，界面只关心最新输出） */
function clipEcho(text: string): { text: string; clipped: boolean } {
  if (text.length <= ECHO_KEEP_CHARS) return { text, clipped: false };
  return { text: `…（前面省略 ${text.length - ECHO_KEEP_CHARS} 字符）\n${text.slice(text.length - ECHO_KEEP_CHARS)}`, clipped: true };
}

/** 实测容器里能放下多少列 × 行（按字宽 7.2px 与行高 17.4px 保守估算，tmux 对奇数列宽表现不稳） */
function measureGrid(el: HTMLElement | null): { cols: number; rows: number } {
  if (!el || typeof window === 'undefined') return { cols: 80, rows: 24 };
  const style = window.getComputedStyle(el);
  const fontPx = Number.parseFloat(style.fontSize) || 12;
  // 等宽字体字符宽约 0.6em，行高 1.45em（与 .pt-screen 定义一致），各留一点余量防换行
  const cw = Math.max(3, fontPx * 0.6 + 0.2);
  const lh = Math.max(8, fontPx * 1.45);
  const w = el.clientWidth - 20; // 扣掉左右 padding（8+10）与滚动条
  const h = el.clientHeight - 16; // 扣掉上下 padding（8+8）
  const cols = Math.max(20, Math.floor(w / cw));
  const rows = Math.max(4, Math.floor(h / lh));
  return { cols: cols - (cols % 2), rows };
}

export function TerminalPanel({ initialData, visible = true }: { initialData?: TerminalPanelInitialData; visible?: boolean }): React.JSX.Element | null {
  const term = app.getTerminal();
  const [status, setStatus] = useState<TermStatus | null>(null);
  const [views, setViews] = useState<SessionView[]>([]);
  const [activeId, setActiveId] = useState('');
  const [input, setInput] = useState('');
  const [composing, setComposing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [follow, setFollow] = useState(initialData?.follow !== false);
  const [installing, setInstalling] = useState('');
  const [jobs, setJobs] = useState<TermJobInfo[]>([]);
  const [jobLogs, setJobLogs] = useState<Record<string, { text: string; next: number }>>({});
  const [jobsOpen, setJobsOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const gridRef = useRef<{ cols: number; rows: number } | null>(null);
  // 面板不可见（收起 / 页签不活跃 / 切后台）时暂停轮询，恢复时从游标追平
  const panelVisible = usePanelVisible(visible);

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

  // 定时刷新当前会话的画面：不可见时暂停（多视图各自的读游标都在本组件外层的 SessionView 里，
  // 由原生侧缓冲兜底），恢复可见时从游标增量追平
  useEffect(() => {
    if (!term || !activeId || !panelVisible) return;
    const view = views.find((v) => v.info.sessionId === activeId);
    if (!view) return;
    const tick = async (): Promise<void> => {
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
            prev.map((v) => (v.info.sessionId === view.info.sessionId ? { ...v, text: clipEcho(v.text + r.data).text, next: r.next } : v)),
          );
        }
      } catch {
        // 会话刚好被关掉了，下一轮对账会清掉
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), view.info.mode === 'pty' ? 700 : 900);
    return () => window.clearInterval(timer);
  }, [term, activeId, views, panelVisible]);

  // PTY 会话按容器实测行列 resize：横竖屏切换 / 弹键盘 / 面板尺寸变化都由 ResizeObserver 捕获
  useEffect(() => {
    const active = views.find((v) => v.info.sessionId === activeId);
    if (!term || !activeId || !active || active.info.mode !== 'pty') return;
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer = 0;
    const apply = (): void => {
      const grid = measureGrid(el);
      const last = gridRef.current;
      if (last && last.cols === grid.cols && last.rows === grid.rows) return;
      gridRef.current = grid;
      void term.ptyResize(activeId, grid.cols, grid.rows).catch(() => undefined);
    };
    apply();
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(apply, 120);
    });
    ro.observe(el);
    return () => {
      window.clearTimeout(timer);
      ro.disconnect();
    };
  }, [term, activeId, views]);

  // 跟随滚动
  useEffect(() => {
    if (!follow || !panelVisible) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [views, follow, panelVisible]);

  // 后台作业列表：面板可见时轮询（有运行中的作业才高频），不可见暂停
  useEffect(() => {
    if (!term || !panelVisible) return;
    let stop = false;
    const tick = async (): Promise<void> => {
      try {
        const st = await term.status();
        if (stop || !alive.current) return;
        setJobs((prev) => {
          const next = st.jobs.slice(0, JOB_LIST_MAX);
          return next.length === prev.length && next.every((j, i) => j.jobId === prev[i]?.jobId && j.status === prev[i]?.status)
            ? prev
            : next;
        });
      } catch {
        // 状态拿不到就保持原样
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2500);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [term, panelVisible]);

  // 后台作业日志：只对已展开的作业做增量读取
  useEffect(() => {
    if (!term || !jobsOpen || !panelVisible) return;
    let stop = false;
    const tick = async (): Promise<void> => {
      const targets = jobs.filter((j) => j.status === 'running').slice(0, 4);
      for (const j of targets) {
        try {
          const since = jobLogs[j.jobId]?.next ?? 0;
          const r = await term.jobOutput(j.jobId, since, 0, JOB_LOG_CHARS);
          if (stop || !alive.current) return;
          if (r.data) {
            setJobLogs((prev) => ({ ...prev, [j.jobId]: { text: (prev[j.jobId]?.text ?? '') + r.data, next: r.next } }));
          }
        } catch {
          // 作业没了就跳过
        }
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [term, jobs, jobsOpen, panelVisible, jobLogs]);

  const newSession = useCallback(
    async (distro = '') => {
      if (!term || busy) return;
      setBusy(true);
      try {
        const grid = measureGrid(scrollRef.current);
        const s = await term.openSession({ kind: 'user', mode: 'pty', distro: distro || undefined, cols: grid.cols, rows: grid.rows });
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

  // 命令发送：只有原生成功回执后才清空输入；忙碌 / 断连 / 失败都保留，让用户能改完再发
  const sendInput = useCallback(
    async (raw: string): Promise<boolean> => {
      if (!term || !activeId) return false;
      const view = views.find((v) => v.info.sessionId === activeId);
      if (!view || !view.info.alive) return false;
      if (view.info.mode === 'pipe' && view.info.busy) return false;
      try {
        if (view.info.mode === 'pty') await term.ptyWrite(activeId, raw);
        else await term.writeSession(activeId, raw);
        setFollow(true);
        return true;
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
        return false;
      }
    },
    [term, activeId, views],
  );

  const onKey = useCallback(
    async (key: string) => {
      if (!term || !activeId) return;
      const view = views.find((v) => v.info.sessionId === activeId);
      if (!view) return;
      if (view.info.mode !== 'pty') return; // 快捷键只在 PTY 会话显示，管道会话不响应
      try {
        await term.ptyKey(activeId, key);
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

  const stopJob = useCallback(
    async (jobId: string) => {
      if (!term) return;
      try {
        await term.stopJob(jobId);
        const st = await term.status(true);
        if (alive.current) {
          setStatus(st);
          setJobs(st.jobs.slice(0, JOB_LIST_MAX));
        }
      } catch (e) {
        app.toast(e instanceof Error ? e.message : String(e), 'error');
      }
    },
    [term],
  );

  if (!PHONE_FULL || !term) return null;

  const active = views.find((v) => v.info.sessionId === activeId) ?? null;
  const degraded = status?.backend === 'degraded';
  const runningJobs = jobs.filter((j) => j.status === 'running');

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
        <span className="pt-flex" />
        <button
          type="button"
          className="pt-tab pt-tab-jobs"
          data-testid="pt-jobs-toggle"
          onClick={() => setJobsOpen((v) => !v)}
        >
          后台作业{runningJobs.length ? `（${runningJobs.length}）` : ''}
        </button>
      </div>

      {degraded && (
        <div className="pp-note pp-note-error">
          当前只有系统自带的 sh：安装包没有当前 CPU 架构的工具箱，或系统不允许运行内置程序。基础命令可用，git/curl 等不可用，也不能安装发行版。
        </div>
      )}

      <div className="pt-status">
        {/* 环境状态：区分未准备 / 准备中 / 就绪 / 缺架构 / 受限 / 失败（environmentLabel 与 AI 侧同一口径） */}
        <span className={`pt-env-label${degraded || status?.bootstrap === 'failed' || status?.bootstrap === 'missing' ? ' is-warn' : ''}`}>
          {status ? environmentLabel(status) : '…'}
        </span>
        <span className="pt-cwd">{active ? active.info.cwd || '~' : '—'}</span>
        <span className="pt-flex" />
        {status?.distro.catalog.map((d) => (
          <button
            key={d.id}
            type="button"
            className="pt-env-btn"
            disabled={installing === d.id || (!d.installed && degraded)}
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

      {active?.info.mode === 'pty' && (
        <div className="pt-keys">
          {QUICK_KEYS.map((k) => (
            <button key={k.label} type="button" className="pt-key" onClick={() => void onKey(k.key!)}>
              {k.label}
            </button>
          ))}
        </div>
      )}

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
              const draft = input;
              void sendInput(draft).then((ok) => {
                if (ok) setInput('');
              });
            }
          }}
        />
        <button
          type="button"
          className="pt-send"
          disabled={!active || !active.info.alive || !input.trim()}
          onClick={() => {
            if (input.trim()) {
              const draft = input;
              void sendInput(draft).then((ok) => {
                if (ok) setInput('');
              });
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

      {jobsOpen && (
        <div className="pt-jobs" data-testid="pt-jobs-panel">
          <div className="pt-row pt-jobs-head">
            <span className="pt-jobs-title">后台作业（{jobs.length}）</span>
            <span className="pt-jobs-sub">bash(background=true) 起的任务在这里停止或看日志</span>
          </div>
          {jobs.length === 0 ? (
            <div className="pp-muted pp-small">当前没有后台作业。</div>
          ) : (
            jobs.map((j) => (
              <div key={j.jobId} className="pt-job-row" data-job-id={j.jobId} data-job-status={j.status}>
                <div className="pt-row">
                  <span className={`pt-job-dot${j.status === 'running' ? ' is-run' : ''}`} />
                  <span className="pt-job-cmd pp-ellipsis">{j.command.split('\n')[0] || j.command}</span>
                  <span className="pt-job-meta">
                    {j.status}
                    {j.exitCode !== null ? ` · 退出码 ${j.exitCode}` : ''}
                    {j.distro ? ` · ${j.distro}` : ''}
                  </span>
                  {j.status === 'running' && (
                    <button type="button" className="pp-mini-btn danger" onClick={() => void stopJob(j.jobId)}>
                      停止
                    </button>
                  )}
                </div>
                {jobLogs[j.jobId]?.text ? (
                  <pre className="pt-job-log">{clipEcho(jobLogs[j.jobId].text).text}</pre>
                ) : (
                  <div className="pp-muted pp-small" style={{ paddingLeft: 14 }}>
                    {j.status === 'running' ? '（暂无输出）' : ''}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
