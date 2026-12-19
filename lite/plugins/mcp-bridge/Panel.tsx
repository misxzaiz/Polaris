/**
 * McpPanel —— MCP 管理台（panel 槽）。
 *
 * 页签：
 *  - 服务器：server 列表（状态徽标/来源/工具数）+ 工具明细（mcp__server__tool 全名 + 门控开关）
 *    + 增删改表单（删除两段式确认，学 model-admin）；
 *  - 说明：MCP 是什么、安全提示（新增 server = 允许 AI 调用外部进程）、CLI 引擎透传说明。
 *
 * 数据面：cap.mcp.admin（list/add/remove/gate）——本插件自注册，面板只走 cap 总线。
 */
import { useCallback, useEffect, useState } from 'react';
import type { SlotHostApi } from '@sdk';

let api: SlotHostApi | null = null;
export function setMcpPanelApi(a: SlotHostApi | null): void { api = a; }

interface McpTool {
  name: string;
  server: string;
  tool: string;
  description: string;
  gated: boolean;
}
interface McpServer {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  status: string;
  tools: McpTool[];
  toolError?: string;
  source: string;
  description?: string;
  title?: string;
  transport?: 'stdio' | 'http';
  url?: string;
}

async function admin<T>(action: string, payload?: Record<string, unknown>): Promise<T> {
  if (!api) throw new Error('面板未就绪');
  const r = await api.dispatch<T>({ target: 'cap.mcp.admin', action, payload: payload ?? {} });
  if (!r.ok) {
    // bus 失败返回 {ok:false, error:{code,message}}（error 是对象）——取 message 而非整个对象，
    // 否则 new Error(对象) 的 message 变成 '[object Object]'。
    const err = (r as { error?: { message?: string } | string }).error;
    const msg = typeof err === 'string' ? err : (err?.message ?? 'cap 调用失败');
    throw new Error(msg);
  }
  return r.data as T;
}

/** 英文判定：无 CJK、含拉丁字母、长度达标（与 translate 插件同口径） */
function isEnglishDesc(text: string): boolean {
  if (!text || text.length < 12) return false;
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text)) return false;
  return /[a-zA-Z]/.test(text);
}

/** 就地翻译一条描述：百度代理优先，失败静默返回 null（面板不打断） */
async function translateDesc(text: string): Promise<string | null> {
  try {
    const res = await fetch('/api/translate/translate', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, to: 'zh' }),
    });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: string } | null;
    return j?.ok && j.result ? j.result : null;
  } catch {
    return null;
  }
}

/** 单条工具描述 + 「译」按钮（译文就地展开；不弹层不切面板） */
function TranslatableToolDesc({ text }: { text: string }) {
  const [zh, setZh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!isEnglishDesc(text)) return <span className="mcp-tool-desc">{text}</span>;
  const run = async () => {
    if (busy || zh) return;
    setBusy(true);
    const r = await translateDesc(text);
    setBusy(false);
    if (r) setZh(r);
  };
  return (
    <span className="mcp-tool-desc-wrap">
      <span className="mcp-tool-desc">{text}</span>
      <button className="mcp-tr-btn" disabled={busy} onClick={run} title="翻译为中文">{busy ? '…' : zh ? '已译' : '译'}</button>
      {zh && <span className="mcp-tool-desc zh">{zh}</span>}
    </span>
  );
}

export function McpPanel() {
  const [tab, setTab] = useState<'servers' | 'about'>('servers');
  const [servers, setServers] = useState<McpServer[]>([]);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [armDelete, setArmDelete] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; command: string; args: string; description: string; transport: 'stdio' | 'http'; url: string; headers: string }>({ name: '', command: '', args: '', description: '', transport: 'stdio', url: '', headers: '' });
  const [probe, setProbe] = useState<{ ok: boolean; title?: string; tools?: number; error?: string } | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const d = await admin<{ servers?: McpServer[] }>('list');
      setServers(d.servers ?? []);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // AI 在聊天里（mcp_server_add/remove）或本面板在别的动作后增删了 server →
  // tool-registered 事件驱动刷新：面板开着时状态徽标/工具清单即时可见，不用手动刷。
  useEffect(() => {
    const off = api?.listen('tool-registered', () => { void refresh(); });
    return () => off?.();
  }, [refresh]);

  /** 解析 args：JSON 数组或每行一个 */
  const parseArgs = (raw: string): string[] => {
    const s = (raw ?? '').trim();
    if (s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
      } catch { /* 非 JSON：按行解析兜底 */ }
    }
    return s.split('\n').map((x) => x.trim()).filter(Boolean);
  };

  /** 试启动握手（不落盘）：先验证配置能起、MCP initialize 能过，通过才解锁保存 */
  const probeServer = async () => {
    if (form.transport === 'http') {
      if (!form.url.trim()) { setProbe({ ok: false, error: 'http 型需填写 url' }); return; }
    } else if (!form.command.trim() || !form.args.trim()) {
      setProbe({ ok: false, error: 'command 和 args 必填' }); return;
    }
    setBusy(true); setProbe(null);
    try {
      const payload: Record<string, unknown> = { transport: form.transport, description: form.description.trim() };
      if (form.transport === 'http') {
        payload.url = form.url.trim();
        if (form.headers.trim()) {
          try { payload.headers = JSON.parse(form.headers.trim()); } catch { setProbe({ ok: false, error: 'headers 需为 JSON 对象' }); setBusy(false); return; }
        }
      } else {
        payload.command = form.command.trim();
        payload.args = parseArgs(form.args);
      }
      const r = await admin<{ ok: boolean; title?: string; tools?: number; error?: string }>('probe', payload);
      setProbe(r);
    } catch (e) {
      setProbe({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const addServer = async () => {
    if (!form.name.trim()) return;
    if (form.transport === 'http' && !form.url.trim()) return;
    if (form.transport !== 'http' && !form.command.trim()) return;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = { name: form.name.trim(), transport: form.transport, description: form.description.trim(), enabled: true };
      if (form.transport === 'http') {
        payload.url = form.url.trim();
        if (form.headers.trim()) {
          try { payload.headers = JSON.parse(form.headers.trim()); } catch { setError('headers 需为 JSON 对象'); setBusy(false); return; }
        }
      } else {
        payload.command = form.command.trim();
        payload.args = parseArgs(form.args);
      }
      if (!form.description.trim()) { setError('请填写用途说明——面板上要靠它认清这个 server 是干啥的'); return; }
      await admin('add', payload);
      setForm({ name: '', command: '', args: '', description: '', transport: 'stdio', url: '', headers: '' });
      setProbe(null);
      setShowForm(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const removeServer = async (name: string) => {
    setBusy(true);
    try {
      await admin('remove', { name });
      setArmDelete(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleGate = async (tool: string, currentGated: boolean) => {
    setBusy(true);
    try {
      await admin('gate', { tool, enabled: currentGated }); // 当前被关→enabled=true 放开
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mcp-panel">
      <div className="mcp-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'servers'} className={tab === 'servers' ? 'mcp-tab active' : 'mcp-tab'} onClick={() => setTab('servers')}>服务器</button>
        <button role="tab" aria-selected={tab === 'about'} className={tab === 'about' ? 'mcp-tab active' : 'mcp-tab'} onClick={() => setTab('about')}>说明</button>
        <button
          type="button"
          className="mcp-btn"
          style={{ flex: 'none', padding: '5px 10px' }}
          disabled={busy}
          title="重新拉取所有 server 状态与工具清单（连接状态、工具有没有生效，一看便知）"
          onClick={() => { void refresh(); }}
        >
          ↻ 刷新
        </button>
      </div>

      {error && <div className="mcp-error">{error}</div>}

      {tab === 'servers' && (
        <div className="mcp-servers">
          {servers.length === 0 && !showForm && (
            <div className="mcp-empty">
              尚未配置任何 MCP server。可在下方新增，或用 zcode-compat 面板从 Claude/ZCode 配置导入。
            </div>
          )}
          {servers.map((s) => (
            <div key={s.name} className="mcp-server">
              <div className="mcp-server-head" onClick={() => setExpanded(expanded === s.name ? null : s.name)}>
                <span className={`mcp-dot ${s.status}`}>{s.status === 'connected' ? '[ok]' : s.status === 'error' ? '[err]' : s.status === 'disabled' ? '[off]' : '[--]'}</span>
                <span className="mcp-server-name">{s.name}</span>
                {s.title ? <span className="mcp-title-tag">{s.title}</span> : null}
                <span className="mcp-badge">{s.source}</span>
                <span className={`mcp-badge mcp-transport-badge ${s.transport === 'http' ? 'http' : ''}`}>{s.transport === 'http' ? 'http' : 'stdio'}</span>
                <span className="mcp-count">{s.tools.length} 工具</span>
              </div>
              {s.description ? <div className="mcp-server-desc">{s.description}</div> : null}
              <div className="mcp-server-cmd">{s.transport === 'http' ? s.url : `${s.command} ${s.args.join(' ')}`}</div>
              {s.toolError && <div className="mcp-server-err">{s.toolError}</div>}
              {expanded === s.name && (
                <div className="mcp-tools">
                  {s.tools.length === 0 && <div className="mcp-tool-none">（无工具或未连接）</div>}
                  {s.tools.map((t) => (
                    <div key={t.name} className="mcp-tool">
                      <code className="mcp-tool-name">{t.name}</code>
                      <TranslatableToolDesc text={t.description} />
                      <button
                        className={t.gated ? 'mcp-gate off' : 'mcp-gate'}
                        disabled={busy}
                        onClick={() => toggleGate(t.name, t.gated)}
                        title={t.gated ? '已关闭，点击启用' : '已启用，点击关闭'}
                      >
                        {t.gated ? '已关' : '启用'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="mcp-server-actions">
                {armDelete === s.name ? (
                  <>
                    <span className="mcp-arm-text">确认删除？</span>
                    <button className="mcp-btn danger" disabled={busy} onClick={() => removeServer(s.name)}>确认</button>
                    <button className="mcp-btn" onClick={() => setArmDelete(null)}>取消</button>
                  </>
                ) : (
                  <button className="mcp-btn danger-soft" onClick={() => setArmDelete(s.name)}>删除</button>
                )}
              </div>
            </div>
          ))}
          {showForm ? (
            <div className="mcp-form">
              <input className="mcp-input" placeholder="用途说明（必填）：这个 server 是干啥的，如 GitHub API 读写仓库" value={form.description} onChange={(e) => { setForm({ ...form, description: e.target.value }); }} />
              <input className="mcp-input" placeholder="名称（字母数字_-）" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              <div className="mcp-transport-row">
                <label className="mcp-transport-label">传输</label>
                <select
                  className="mcp-input mcp-transport-select"
                  value={form.transport}
                  onChange={(e) => { setForm({ ...form, transport: e.target.value as 'stdio' | 'http' }); setProbe(null); }}
                >
                  <option value="stdio">stdio（子进程）</option>
                  <option value="http">http（远程 endpoint）</option>
                </select>
              </div>
              {form.transport === 'http' ? (
                <>
                  <input className="mcp-input" placeholder="url（MCP endpoint，如 http://127.0.0.1:3000/mcp）" value={form.url} onChange={(e) => { setForm({ ...form, url: e.target.value }); setProbe(null); }} />
                  <textarea className="mcp-input" placeholder={'headers（可选，JSON 对象，如 {"Authorization":"Bearer xxx"}）'} value={form.headers} onChange={(e) => { setForm({ ...form, headers: e.target.value }); setProbe(null); }} rows={2} />
                </>
              ) : (
                <>
                  <input className="mcp-input" placeholder="command（如 node；Windows 下 npx 需写 npx.cmd 并带包名）" value={form.command} onChange={(e) => { setForm({ ...form, command: e.target.value }); setProbe(null); }} />
                  <textarea className="mcp-input" placeholder={'args 每行一个，或直接粘贴 JSON 数组\n如 ["D:/path/server.cjs", "stdio"]（路径须已存在）'} value={form.args} onChange={(e) => { setForm({ ...form, args: e.target.value }); setProbe(null); }} rows={3} />
                </>
              )}
              <div className="mcp-form-actions">
                <button className="mcp-btn" disabled={busy || (form.transport === 'http' ? !form.url.trim() : !form.command.trim() || !form.args.trim())} onClick={probeServer}>① 试启动握手</button>
                <button className="mcp-btn primary" disabled={busy || !form.name.trim() || (form.transport === 'http' ? !form.url.trim() || !probe?.ok : !form.command.trim() || !probe?.ok)} onClick={addServer}>② 保存</button>
                <button className="mcp-btn" onClick={() => { setShowForm(false); setProbe(null); }}>取消</button>
              </div>
              {probe && (
                <div className={probe.ok ? 'mcp-probe ok' : 'mcp-probe err'}>
                  {probe.ok ? '握手成功：' + (probe.title || '(无标题)') + ' · ' + (probe.tools ?? 0) + ' 个工具已就绪' : '握手失败：' + (probe.error || '未知错误')}
                </div>
              )}
            </div>
          ) : (
            <button className="mcp-btn primary wide" onClick={() => setShowForm(true)}>+ 新增 server</button>
          )}
        </div>
      )}

      {tab === 'about' && (
        <div className="mcp-about">
          <p><b>MCP（Model Context Protocol）</b>：把外部工具服务器接入 AI 会话的标准协议。这里配置的每个 server 的工具会以 <code>mcp__服务器名__工具名</code> 出现在 AI 的工具列表中。</p>
          <p className="mcp-warn">[!] 新增 server = 允许 AI 调用其进程。只添加可信来源；来自仓库的 .mcp.json 首次导入时务必核对命令内容。</p>
          <p>stdio server 由宿主按需拉起（15s 启动超时，崩溃自动回收）；http server 走 JSON-RPC over HTTP（fetch 直连 endpoint，支持 SSE 响应）。http 型不会同步透传给 CodeBuddy CLI 引擎（CLI 只支持 stdio），但 polaris-lite 会话内工具 <code>mcp__&lt;server&gt;__&lt;tool&gt;</code> 可用。</p>
          <p>配置落盘：<code>&lt;dataDir&gt;/mcp-servers.json</code>；门控与调用均记录审计日志。</p>
        </div>
      )}
    </div>
  );
}
