/**
 * chat-commands 数据源 providers：全部「自动识别」——技能/MCP/会话/文件根/提示词
 * 各自从现成端点拉清单（TTL 缓存 + 在途去重），插件自定义命令走 window 登记表。
 *
 * 通道纪律：一律同源 fetch（cookie 认证，SRV 同款）；cap.kv 只用于本插件与
 * system-prompt 的键空间读写（grants 已声明 cap.kv）。
 */
import type { SlotHostApi } from '@sdk';
import type { ArgItem, CmdEffect, CmdItem } from './core';
import { parseTemplateVars } from './core';
import { openPanelByName, switchSession } from './effects';

let apiRef: SlotHostApi | null = null;
let isMobileRef = false;

export function bindProviders(api: SlotHostApi): void {
  apiRef = api;
  isMobileRef = api.layout?.isMobile ?? false;
}

export function setMobile(v: boolean): void {
  isMobileRef = v;
}

function openPanel(title: string): void {
  openPanelByName(title, isMobileRef);
}

/* ── fetch 基建 ───────────────────────────────────────────────────────── */

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

/** TTL 缓存 + 在途去重；失败不缓存（下次重试），返回 null 时调用方自行降级。 */
function ttl<T>(fn: () => Promise<T | null>, ms: number): () => Promise<T | null> {
  let val: T | null = null;
  let at = 0;
  let inflight: Promise<T | null> | null = null;
  return () => {
    if (val !== null && Date.now() - at < ms) return Promise.resolve(val);
    if (!inflight) {
      inflight = fn()
        .then((v) => {
          if (v !== null) {
            val = v;
            at = Date.now();
          }
          return v;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  };
}

/* ── 片段与目标（cap.kv 键空间） ─────────────────────────────────────── */

const NS = 'chat-commands';
const SNIPPETS_KEY = 'snippets';

export interface Snippet {
  id: string;
  title: string;
  template: string;
  hint?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

async function kvGet<T>(key: string): Promise<T | null> {
  if (!apiRef) return null;
  const res = await apiRef.dispatch<{ value?: T | null }>({
    target: 'cap.kv',
    action: 'get',
    payload: { namespace: NS, key },
  });
  return res.ok ? (res.data?.value ?? null) : null;
}

async function kvSet(key: string, value: unknown): Promise<boolean> {
  if (!apiRef) return false;
  const res = await apiRef.dispatch({ target: 'cap.kv', action: 'set', payload: { namespace: NS, key, value } });
  return res.ok;
}

export async function loadSnippets(): Promise<Snippet[]> {
  const raw = await kvGet<{ items?: Snippet[] }>(SNIPPETS_KEY);
  return Array.isArray(raw?.items) ? raw!.items! : [];
}

export async function saveSnippets(items: Snippet[]): Promise<boolean> {
  const ok = await kvSet(SNIPPETS_KEY, { version: 1, items });
  if (ok) window.dispatchEvent(new Event('chat-commands-snippets-changed'));
  return ok;
}

/** 片段 → 命令条目（enabled 的进根列表；模板有 {{var}} 时由浮窗转表单补全） */
export function snippetToItem(s: Snippet): CmdItem | null {
  if (!s.enabled) return null;
  const vars = parseTemplateVars(s.template);
  const hint = s.hint?.trim() || (vars.length ? `模板变量：${vars.join(' / ')}` : s.template.slice(0, 60));
  return {
    id: `snippet.${s.id}`,
    title: s.title.startsWith('/') ? s.title : `/${s.title}`,
    hint,
    group: '片段',
    keywords: [s.title],
    effect: { type: 'text', text: s.template },
  };
}

/* ── 会话目标（/goal） ───────────────────────────────────────────────── */

export interface SessionGoal {
  text: string;
  status: 'active' | 'done';
  at: number;
  /** false=用户原话直存未优化（/goal 首次登记）；AI 首轮应优化后回写并置 true */
  optimized?: boolean;
}

function goalKey(sessionId: string): string {
  return `goal.${sessionId}`;
}

export async function goalGet(sessionId: string): Promise<SessionGoal | null> {
  return kvGet<SessionGoal>(goalKey(sessionId));
}

export async function goalSet(sessionId: string, text: string, optimized = false): Promise<boolean> {
  return kvSet(goalKey(sessionId), { text, status: 'active', at: Date.now(), optimized } satisfies SessionGoal);
}

export async function goalMarkDone(sessionId: string): Promise<boolean> {
  const g = await goalGet(sessionId);
  if (!g) return false;
  return kvSet(goalKey(sessionId), { ...g, status: 'done' } satisfies SessionGoal);
}

export async function goalClear(sessionId: string): Promise<boolean> {
  if (!apiRef) return false;
  const res = await apiRef.dispatch({ target: 'cap.kv', action: 'delete', payload: { namespace: NS, key: goalKey(sessionId) } });
  return res.ok;
}

/* ── 技能（skill-loader） ────────────────────────────────────────────── */

interface SkillRow {
  name: string;
  description?: string;
  whenToUse?: string;
  source?: string;
}

const fetchSkills = ttl(async () => {
  const j = await fetchJson<{ skills?: SkillRow[] }>('/api/skills/list');
  return j ? (j.skills ?? []) : null;
}, 60_000);

export async function skillItems(): Promise<CmdItem[]> {
  const skills = (await fetchSkills()) ?? [];
  return skills.map((s) => ({
    id: `skill.${s.name}`,
    title: `/${s.name}`,
    hint: s.description || s.whenToUse || '',
    group: '技能',
    keywords: [s.name],
    effect: { type: 'insert', text: `/${s.name} ` },
  }));
}

/* ── MCP（mcp-bridge：server→tool 两级参数补全） ──────────────────────── */

interface McpServer {
  name: string;
  status: string;
  enabled: boolean;
  tools?: Array<{ name: string; tool: string; description?: string; gated?: boolean }>;
}

const fetchMcp = ttl(async () => {
  const j = await fetchJson<{ servers?: McpServer[] }>('/api/mcp/servers');
  return j ? (j.servers ?? []) : null;
}, 30_000);

/** '/mcp' 参数模式：空参数列 server，`<server>/过滤` 列工具；工具选中插入使用指令。 */
export async function mcpArgs(q: string): Promise<ArgItem[]> {
  const servers = (await fetchMcp()) ?? [];
  const query = q.trim();
  if (!query) {
    const items: ArgItem[] = servers.map((s) => ({
      title: s.name,
      hint: `${s.status}${s.tools?.length ? ` · ${s.tools.length} 工具` : ''}`,
      argText: `${s.name}/`,
      descend: true,
    }));
    items.push({ title: '打开 MCP 面板', hint: 'server 管理 / 工具门控', effect: { type: 'action', run: () => openPanel('MCP') } });
    return items;
  }
  const slash = query.indexOf('/');
  const srvName = slash >= 0 ? query.slice(0, slash) : query;
  const filter = slash >= 0 ? query.slice(slash + 1).toLowerCase() : '';
  const srv = servers.find((s) => s.name === srvName);
  if (!srv) {
    return servers
      .filter((s) => s.name.toLowerCase().includes(query.toLowerCase()))
      .map((s) => ({ title: s.name, hint: s.status, argText: `${s.name}/`, descend: true }));
  }
  return (srv.tools ?? [])
    .filter((t) => !filter || t.tool.toLowerCase().includes(filter))
    .map((t) => ({
      title: t.tool,
      hint: (t.gated ? '[已停用] ' : '') + (t.description ?? ''),
      effect: { type: 'insert', text: `请使用 MCP 工具 mcp__${srv.name}__${t.tool} 处理：` },
    }));
}

/* ── 会话（chat-store 索引 + 全文搜索） ──────────────────────────────── */

interface SessionRow {
  id?: string;
  sessionId?: string;
  title?: string;
  snippet?: string;
  updatedAt?: number;
}

const fetchSessions = ttl(async () => {
  const j = await fetchJson<{ sessions?: SessionRow[] }>('/api/chat/sessions');
  return j ? (j.sessions ?? []) : null;
}, 15_000);

function sessionSwitchEffect(sid: string): CmdEffect {
  return { type: 'action', run: () => switchSession(sid) };
}

/** '/会话' 参数模式：空参=最近索引；有词=服务端全文搜索（失败回退本地过滤）。 */
export async function sessionArgs(q: string): Promise<ArgItem[]> {
  const query = q.trim();
  let rows: SessionRow[] = [];
  if (query.length >= 2) {
    const j = await fetchJson<{ hits?: SessionRow[] }>(`/api/chat/sessions?q=${encodeURIComponent(query)}`);
    rows = j?.hits ?? [];
    if (rows.length === 0) rows = (await fetchSessions()) ?? [];
  } else {
    rows = (await fetchSessions()) ?? [];
  }
  const seen = new Set<string>();
  const items: ArgItem[] = [];
  for (const s of rows.slice(0, 20)) {
    const sid = s.id ?? s.sessionId;
    if (!sid || seen.has(sid)) continue;
    seen.add(sid);
    items.push({
      title: s.title ?? sid,
      hint: s.snippet ? s.snippet.slice(0, 60) : '切换到该会话',
      effect: sessionSwitchEffect(sid),
    });
  }
  return items;
}

/* ── 文件（file-browser roots/list 钻取） ────────────────────────────── */

interface FsRoot {
  id: string;
  path: string;
  label: string;
}
interface FsEntry {
  name: string;
  isDir: boolean;
  size?: number;
}

const fetchRoots = ttl(async () => {
  const j = await fetchJson<{ roots?: FsRoot[] }>('/api/fs/roots');
  return j ? (j.roots ?? []) : null;
}, 30_000);

function sizeText(n?: number): string {
  if (n == null) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function joinPath(a: string, b: string): string {
  const sep = a.includes('\\') ? '\\' : '/';
  return a.endsWith(sep) || a.endsWith('/') ? a + b : `${a}${sep}${b}`;
}

/** '/文件' 参数模式：空参=根列表；`<根>/<路径>` = 逐级列目录；文件选中插入绝对路径。 */
export async function fileArgs(q: string): Promise<ArgItem[]> {
  const roots = (await fetchRoots()) ?? [];
  const query = q.trim();
  if (!query) {
    return roots.map((r) => ({ title: r.label, hint: r.path, argText: `${r.label}/`, descend: true }));
  }
  const slash = query.indexOf('/');
  const label = slash >= 0 ? query.slice(0, slash) : query;
  const rest = slash >= 0 ? query.slice(slash + 1) : '';
  const root = roots.find((r) => r.label === label || r.id === label);
  if (!root) {
    return roots
      .filter((r) => r.label.toLowerCase().includes(query.toLowerCase()))
      .map((r) => ({ title: r.label, hint: r.path, argText: `${r.label}/`, descend: true }));
  }
  const dir = rest.endsWith('/') || rest === '' ? rest : rest.slice(0, rest.lastIndexOf('/') + 1);
  const filterSeg = rest.slice(dir.length).toLowerCase();
  const j = await fetchJson<{ entries?: FsEntry[]; truncated?: boolean }>(
    `/api/fs/list?rootId=${encodeURIComponent(root.id)}&path=${encodeURIComponent(dir)}`,
  );
  const entries = j?.entries ?? [];
  const items: ArgItem[] = entries
    .filter((e) => !filterSeg || e.name.toLowerCase().includes(filterSeg))
    .slice(0, 40)
    .map((e) => {
      const rel = `${dir}${e.name}`;
      return e.isDir
        ? { title: `${e.name}/`, hint: '目录', argText: `${label}/${rel}/`, descend: true }
        : {
            title: e.name,
            hint: sizeText(e.size),
            effect: { type: 'insert', text: `${joinPath(root.path, rel)} ` },
          };
    });
  if (j?.truncated) items.push({ title: '…已截断', hint: '继续输入缩小范围' });
  return items;
}

/* ── 提示词（system-prompt profiles，kv 键空间直读） ──────────────────── */

interface PromptProfile {
  id: string;
  name: string;
  text: string;
  enabled?: boolean;
}

/** '/提示词' 参数模式：列出 profiles，选中把正文插入输入框（引用场景）。 */
export async function promptArgs(_q: string): Promise<ArgItem[]> {
  if (!apiRef) return [];
  const res = await apiRef.dispatch<{ value?: PromptProfile[] | null }>({
    target: 'cap.kv',
    action: 'get',
    payload: { namespace: 'system-prompt', key: 'profiles' },
  });
  const profiles = Array.isArray(res.data?.value) ? res.data!.value! : [];
  const enabled = profiles.filter((p) => p && typeof p.text === 'string' && p.enabled !== false);
  if (enabled.length === 0) {
    return [{ title: '（暂无提示词 profile）', hint: '去「提示词」面板创建', effect: { type: 'action', run: () => openPanel('提示词') } }];
  }
  return enabled.map((p) => ({
    title: p.name,
    hint: p.text.slice(0, 70),
    effect: { type: 'text', text: p.text },
  }));
}

/* ── 面板（静态清单：宿主 slotRegistry 对插件不可枚举，title 深链契约稳定） ── */

interface PanelRow {
  title: string;
  kw?: string[];
}

const PANELS: PanelRow[] = [
  { title: '能力', kw: ['caps'] },
  { title: '模型', kw: ['model', 'provider', '供应商'] },
  { title: 'Bash', kw: ['终端', 'terminal'] },
  { title: '账号', kw: ['auth', '登录'] },
  { title: '预览', kw: ['preview'] },
  { title: '文件', kw: ['files', '工作区'] },
  { title: '取证', kw: ['events'] },
  { title: '记账', kw: ['ledger'] },
  { title: '临时凭证', kw: ['token', '凭证'] },
  { title: '浏览器', kw: ['browser'] },
  { title: '插件', kw: ['plugins', 'plugin-manager'] },
  { title: '手机', kw: ['phone', 'companion'] },
  { title: '端点', kw: ['endpoints', 'gateway'] },
  { title: '模式', kw: ['standalone', '运行模式'] },
  { title: '版本', kw: ['version', 'update', '更新'] },
  { title: '空间', kw: ['personal', '个人'] },
  { title: '开场白', kw: ['suggestions', '建议'] },
  { title: '文件编辑', kw: ['editor', '编辑器'] },
  { title: 'MCP', kw: ['mcp'] },
  { title: '用量', kw: ['usage', 'token', '消耗'] },
  { title: '技能', kw: ['skills'] },
  { title: '钩子', kw: ['hooks'] },
  { title: '商城', kw: ['market', '安装'] },
  { title: '分享', kw: ['share', 'transcript'] },
  { title: 'Git', kw: ['git', '版本控制'] },
  { title: '翻译', kw: ['translate'] },
  { title: '电台', kw: ['radio', '语音'] },
  { title: '通知', kw: ['notify', 'inbox'] },
  { title: '设置', kw: ['settings'] },
  { title: '中枢', kw: ['ai-console', 'console'] },
  { title: '命令', kw: ['commands', 'snippet', '片段'] },
  { title: '台账', kw: ['token-ledger', '账本'] },
  { title: '提示词', kw: ['prompt', 'system prompt'] },
  { title: '记忆', kw: ['memory', '长期记忆'] },
  { title: '定时', kw: ['cron', '任务'] },
  { title: '收件箱', kw: ['media', '附件'] },
];

export function panelItems(): CmdItem[] {
  return PANELS.map((p) => ({
    id: `panel.${p.title}`,
    title: `面板:${p.title}`,
    hint: `打开「${p.title}」面板`,
    group: '面板',
    keywords: p.kw ?? [],
    effect: { type: 'action', run: () => openPanel(p.title) },
  }));
}

/** '/面板' 参数模式：全量面板清单（本地过滤）。 */
export async function panelArgs(q: string): Promise<ArgItem[]> {
  const query = q.trim().toLowerCase();
  return PANELS.filter((p) => !query || p.title.toLowerCase().includes(query) || (p.kw ?? []).some((k) => k.toLowerCase().includes(query))).map(
    (p) => ({
      title: p.title,
      hint: `打开「${p.title}」面板`,
      effect: { type: 'action', run: () => openPanel(p.title) },
    }),
  );
}
