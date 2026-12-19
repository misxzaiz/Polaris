/**
 * 文件浏览器面板 v3：多 tab 编辑器 + 分级树（懒加载）+ 三模式预览 + 手动刷新。
 *
 * 结构（原型 previewId a8178166 交互定稿）：
 * - 编辑器为主体：tabs[]（每 tab 独立 mode/dirty），预览/源码/编辑 seg 切换；
 * - 分级树：/api/fs/tree 单层懒加载 + 前端 expanded Set，点文件夹展开/收起不跳走；
 * - 入口两 tab：工作区（登记根）/ 磁盘漫游（盘符，会话只读）；
 * - 手机端「文件 / 管理」下拉面板；宽屏 ≥768px 侧栏常驻（fs.css media query）；
 * - md 预览=前端转义渲染（先 esc 再解析，防 XSS）；html 预览=GET /api/fs/preview-raw
 *   （服务端 CSP sandbox 头）+ iframe sandbox 属性双保险，**绝不 innerHTML 进宿主 DOM**；
 * - 手动刷新：重拉内容 + mtime 对比提示；编辑态 dirty 先确认（明确不做自动刷新）；
 * - 保存走 /api/files-write/exec（围栏+审计），切模式/关 tab/刷新前 dirty 确认；
 * - 对话卡片联动：监听 file-browser:open（FilePreviewCard 派发）直开该文件 tab。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { setActiveRoot, workspaceState } from './index';

interface FsNode {
  name: string;
  isDir: boolean;
  path: string;
  isRoot?: boolean;
  isDrive?: boolean;
  rootId?: string;
  builtin?: boolean;
  missing?: boolean;
  hasChildren?: boolean;
  size?: number;
}
interface FsRoot { id: string; path: string; label: string; builtin?: boolean; missing?: boolean }
interface Tab {
  path: string;          // 显示用（相对根路径或文件名）
  abs: string;           // 绝对路径（read/preview-raw/write 用）
  rootId?: string;       // 登记根内用 rootId+rel；漫游用绝对路径
  rel?: string;
  mode: 'render' | 'src' | 'edit';
  saved: string;         // 最近一次保存/载入的内容
  content: string;       // 当前编辑内容
  dirty: boolean;
  size?: number;
  mtime?: number;
}

async function fsGet<T>(path: string): Promise<{ status: number; data: T | null; error?: string }> {
  const resp = await fetch(`/api/fs/${path}`, { credentials: 'include' });
  let json: any = null;
  try { json = await resp.json(); } catch { /* */ }
  return { status: resp.status, data: json as T, error: json?.error };
}

function fmtSize(n?: number): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp']);
const RENDERABLE = new Set(['.md', '.markdown', '.html', '.htm']);
const extOf = (p: string) => { const m = p.toLowerCase().match(/(\.[a-z0-9]+)$/); return m ? m[1] : ''; };
const isImgFile = (p: string) => BINARY_EXT.has(extOf(p));
const isHtmlFile = (p: string) => ['.html', '.htm'].includes(extOf(p));
const isMdFile = (p: string) => ['.md', '.markdown'].includes(extOf(p));
const modesFor = (p: string): Tab['mode'][] => isImgFile(p) ? ['render'] : RENDERABLE.has(extOf(p)) ? ['render', 'src', 'edit'] : ['src', 'edit'];

/** SVG 细线图标（架构门禁：UI 源码不使用 emoji/彩色符号，统一走本组件） */
function SvgIcon({ d, fill = false, size = 15 }: { d: string; fill?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'}
      stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden
      style={{ verticalAlign: '-2px', flexShrink: 0 }}>
      <path d={d} />
    </svg>
  );
}

/** 精简 md 渲染（先转义再解析；标题/粗斜体/行内码/代码块/引用/表格/列表） */
function mdRender(src: string): string {
  let h = escHtml(src);
  h = h.replace(/```[\s\S]*?```/g, (m) => `<pre><code>${m.replace(/```\w*\n?/g, '')}</code></pre>`);
  h = h.replace(/^###### (.*)$/gm, '<h3>$1</h3>').replace(/^##### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^#### (.*)$/gm, '<h3>$1</h3>').replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>').replace(/^# (.*)$/gm, '<h1>$1</h1>');
  h = h.replace(/^&gt; (.*)$/gm, '<blockquote>$1</blockquote>');
  h = h.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  h = h.replace(/^\|(.+)\|$/gm, (_m, row: string) => {
    if (/^[\s|:-]+$/.test(row)) return '';
    return `<tr>${row.split('|').map((c) => `<td>${c.trim()}</td>`).join('')}</tr>`;
  });
  h = h.replace(/(<tr>[\s\S]*?<\/tr>)(?![\s\S]*?<tr>)/, (m) => `<table>${m}</table>`);
  h = h.replace(/^\d+\. (.*)$/gm, '<li>$1</li>').replace(/^[-*] (.*)$/gm, '<li>• $1</li>');
  return h;
}

export function FileBrowserPanel() {
  const [roots, setRoots] = useState<FsRoot[]>([]);
  const [sessionRoam, setSessionRoam] = useState(true);
  const [srcTab, setSrcTab] = useState<'ws' | 'disk'>('ws');
  // 分级树：懒加载子层缓存 path→nodes；expanded 控制展开/收起
  const treeCache = useRef(new Map<string, FsNode[]>());
  const [, setTreeVersion] = useState(0); // 拉到子层后触发树重渲染（state 本体不直读）
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [treeLoading, setTreeLoading] = useState<string | null>(null);
  const [treeErr, setTreeErr] = useState('');
  // 顶层骨架（roots + 盘符）
  const [topNodes, setTopNodes] = useState<FsNode[]>([]);
  // 多 tab 编辑器
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  const [confirmDlg, setConfirmDlg] = useState<{ title: string; text: string; fn: () => void } | null>(null);
  // 手机端下拉面板
  const [drop, setDrop] = useState<'none' | 'file' | 'mgmt'>('none');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((t: string) => {
    setToast(t);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2200);
  }, []);
  const askConfirm = useCallback((title: string, text: string, fn: () => void) => setConfirmDlg({ title, text, fn }), []);

  // ---- 顶层骨架 + 根列表 ----
  const refreshRoots = useCallback(async () => {
    const r = await fsGet<{ roots: FsRoot[]; sessionRoam?: boolean }>('roots');
    if (r.data?.roots) setRoots(r.data.roots);
    if (r.data?.sessionRoam !== undefined) setSessionRoam(r.data.sessionRoam);
  }, []);

  const loadTop = useCallback(async () => {
    const r = await fsGet<{ nodes: FsNode[]; sessionRoam?: boolean }>('tree');
    if (r.status !== 200) { setErr(r.error ?? '浏览失败'); return; }
    setTopNodes(r.data?.nodes ?? []);
    if (r.data?.sessionRoam !== undefined) setSessionRoam(r.data.sessionRoam);
  }, []);

  useEffect(() => {
    void refreshRoots();
    void loadTop();
  }, [refreshRoots, loadTop]);

  // ---- 树懒加载：点文件夹展开/收起，不跳走 ----
  const toggleDir = useCallback(async (node: FsNode) => {
    setTreeErr('');
    if (expanded.has(node.path)) {
      const next = new Set(expanded); next.delete(node.path); setExpanded(next);
      return;
    }
    const next = new Set(expanded); next.add(node.path); setExpanded(next);
    if (treeCache.current.has(node.path)) { setTreeVersion((v) => v + 1); return; }
    setTreeLoading(node.path);
    const q = new URLSearchParams(node.isRoot && node.rootId ? { rootId: node.rootId, path: '' } : { dir: node.path });
    const r = await fsGet<{ nodes: FsNode[] }>(`tree?${q}`);
    setTreeLoading(null);
    if (r.status !== 200) { setTreeErr(r.error ?? '展开失败'); return; }
    treeCache.current.set(node.path, r.data?.nodes ?? []);
    setTreeVersion((v) => v + 1);
  }, [expanded]);

  // ---- 文件读取（read；图片走 base64）----
  const readFile = useCallback(async (tab: Tab): Promise<Partial<Tab>> => {
    if (isImgFile(tab.abs)) {
      const q = tab.rootId
        ? new URLSearchParams({ rootId: tab.rootId, path: tab.rel ?? '' })
        : new URLSearchParams({ path: tab.abs });
      const r = await fsGet<{ isText: boolean; data?: string; mime?: string; size?: number; mtime?: number; tooLarge?: boolean; hint?: string }>(`read?${q}`);
      if (r.status !== 200) throw new Error(r.error ?? '读取失败');
      if (r.data?.tooLarge) throw new Error(r.data.hint ?? '文件过大');
      return { saved: '', content: '', dirty: false, size: r.data?.size, mtime: r.data?.mtime, mode: 'render' };
    }
    const q = tab.rootId
      ? new URLSearchParams({ rootId: tab.rootId, path: tab.rel ?? '' })
      : new URLSearchParams({ path: tab.abs });
    const r = await fsGet<{ isText: boolean; text?: string; data?: string; mime?: string; size?: number; mtime?: number; tooLarge?: boolean; hint?: string }>(`read?${q}`);
    if (r.status !== 200) throw new Error(r.error ?? '读取失败');
    if (r.data?.tooLarge) throw new Error(r.data.hint ?? '文件过大');
    if (r.data?.isText === false) throw new Error('二进制文件不支持文本读取');
    return { saved: r.data?.text ?? '', content: r.data?.text ?? '', dirty: false, size: r.data?.size, mtime: r.data?.mtime };
  }, []);

  // ---- 打开文件 = 开 tab（已开则激活）----
  const openTab = useCallback(async (node: FsNode, rootId?: string, rel?: string) => {
    setErr('');
    const abs = node.path;
    const existing = tabs.findIndex((t) => t.abs === abs);
    if (existing >= 0) { setActive(existing); setDrop('none'); return; }
    const tab: Tab = {
      path: rel ?? node.name, abs, rootId: node.rootId ?? rootId, rel: rel ?? (node.rootId || rootId ? node.name : undefined),
      mode: modesFor(abs)[0], saved: '', content: '', dirty: false, size: node.size,
    };
    setTabs((prev) => { prev.push(tab); return prev; });
    setActive(tabs.length);
    setDrop('none');
    try {
      const patch = await readFile(tab);
      setTabs((prev) => prev.map((t) => (t.abs === abs ? { ...t, ...patch } : t)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setTabs((prev) => prev.filter((t) => t.abs !== abs));
      setActive((a) => Math.min(a, tabs.length - 1));
    }
  }, [tabs, readFile]);

  // ---- 对话卡片联动：file-browser:open → 直开该文件 ----
  useEffect(() => {
    const onOpen = async (ev: Event) => {
      const p = (ev as CustomEvent).detail as { path?: string } | undefined;
      if (!p?.path) return;
      // 已开：激活；未开：尽力按路径开（read 走 L0 漫游绝对路径）
      const found = tabs.findIndex((t) => t.abs === p.path || t.path === p.path);
      if (found >= 0) { setActive(found); return; }
      await openTab({ name: p.path.split(/[\\/]/).pop() ?? p.path, path: p.path, isDir: false } as FsNode);
    };
    window.addEventListener('file-browser:open', onOpen);
    return () => window.removeEventListener('file-browser:open', onOpen);
  }, [tabs, openTab]);

  // ---- 状态持久化：重开面板恢复上次现场（tabs/激活项/入口/工作区/树展开）----
  // 只存轻量定位信息（path/mode/abs/rel/rootId/name），内容重进时按 path 重拉。
  // 先恢复（挂载即读），后写入（依赖变化才写）——两个 effect 顺序保证恢复态不被初始空态覆盖。
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    let raw: string | null = null;
    try { raw = localStorage.getItem('fb3.state'); } catch { /* ignore */ }
    if (!raw) return;
    try {
      const s = JSON.parse(raw) as { tabs?: Array<Pick<Tab, 'path' | 'abs' | 'rel' | 'rootId' | 'mode'> & { name?: string }>; active?: number; srcTab?: 'ws' | 'disk'; activeRoot?: string; expanded?: string[] };
      if (s.srcTab) setSrcTab(s.srcTab);
      if (s.activeRoot) setActiveRoot(s.activeRoot);
      if (s.expanded?.length) setExpanded(new Set(s.expanded));
      if (s.tabs?.length) {
        // 内容延后由 readFile 按 abs 补齐；先占位渲染 tabs（saved 为空串，read 后刷新）
        setTabs(s.tabs.map((t) => ({ ...t, content: '', saved: '', dirty: false })));
        setActive(typeof s.active === 'number' ? Math.min(s.active, s.tabs.length - 1) : 0);
        // 逐个补拉内容（readFile 走 L0 漫游/根内 read，都能按 abs 取）
        void (async () => {
          for (const t of s.tabs!) {
            try {
              const patch = await readFile({ ...t, saved: '', content: '', dirty: false } as Tab);
              setTabs((prev) => prev.map((x) => (x.abs === t.abs ? { ...x, ...patch } : x)));
            } catch { /* 单个失败不阻断 */ }
          }
        })();
      }
    } catch { /* 坏数据忽略 */ }
    // 仅挂载时恢复一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!restoredRef.current) return; // 恢复完成前不写，防止空态覆盖
    try {
      const slim = tabs.map((t) => ({ path: t.path, abs: t.abs, rel: t.rel, rootId: t.rootId, name: t.path.split(/[\\/]/).pop() ?? t.path, mode: t.mode }));
      localStorage.setItem('fb3.state', JSON.stringify({ tabs: slim, active, srcTab, activeRoot: workspaceState().activeRootId ?? undefined, expanded: [...expanded].slice(0, 200) }));
    } catch { /* 配额满/隐私模式静默 */ }
  }, [tabs, active, srcTab, expanded]);

  // ---- 关 tab（dirty 先确认）----
  const closeTab = useCallback((i: number) => {
    const t = tabs[i];
    if (!t) return;
    const doClose = () => {
      setTabs((prev) => prev.filter((_, x) => x !== i));
      setActive((a) => (a === i ? Math.max(0, Math.min(i, tabs.length - 2)) : a > i ? a - 1 : a));
    };
    if (t.dirty) askConfirm('放弃修改？', `「${t.path}」的修改尚未保存，关闭后将丢失。确定关闭？`, doClose);
    else doClose();
  }, [tabs, askConfirm]);

  // ---- 模式切换（编辑态 dirty 先确认）----
  const switchMode = useCallback((m: Tab['mode']) => {
    const t = tabs[active];
    if (!t) return;
    const apply = () => setTabs((prev) => prev.map((x, i) => (i === active ? { ...x, mode: m, ...(m !== 'edit' ? { content: x.saved, dirty: false } : {}) } : x)));
    if (t.mode === 'edit' && t.dirty) askConfirm('放弃修改？', '切换模式将丢失未保存的修改，确定？', apply);
    else apply();
  }, [tabs, active, askConfirm]);

  // ---- 手动刷新（编辑态 dirty 先确认；mtime 提示）----
  const refreshTab = useCallback(async () => {
    const t = tabs[active];
    if (!t) return;
    const go = async () => {
      setBusy(true);
      try {
        const prevMtime = t.mtime;
        const patch = await readFile(t);
        setTabs((prev) => prev.map((x, i) => (i === active ? { ...x, ...patch } : x)));
        showToast(prevMtime !== undefined && patch.mtime !== prevMtime ? '已刷新：文件已更新' : '已刷新：内容未变化');
      } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
      setBusy(false);
    };
    if (t.mode === 'edit' && t.dirty) askConfirm('刷新将覆盖修改', `「${t.path}」有未保存的修改，刷新后将丢失。确定刷新？`, () => void go());
    else void go();
  }, [tabs, active, readFile, askConfirm, showToast]);

  // ---- 保存（files-write 通道：围栏+审计）----
  const saveTab = useCallback(async () => {
    const t = tabs[active];
    if (!t) return;
    setBusy(true);
    try {
      const r = await fetch('/api/files-write/exec', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ action: 'write', path: t.abs, content: t.content, sessionId: 'file-browser-panel' }),
      });
      const j = await r.json().catch(() => null);
      if (r.status !== 200 || !j?.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      setTabs((prev) => prev.map((x, i) => (i === active ? { ...x, saved: x.content, dirty: false } : x)));
      showToast(`已保存：${t.path}`);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  }, [tabs, active, showToast]);

  const discardEdit = useCallback(() => {
    const t = tabs[active];
    if (!t) return;
    askConfirm('放弃修改', `确定放弃「${t.path}」的所有未保存修改？`, () => {
      setTabs((prev) => prev.map((x, i) => (i === active ? { ...x, content: x.saved, dirty: false, mode: x.mode === 'edit' && modesFor(x.abs)[0] === 'src' ? 'src' : x.mode } : x)));
      showToast('已放弃修改');
    });
  }, [tabs, active, askConfirm, showToast]);

  // ---- 工作区管理动作 ----
  const registerRoot = useCallback(async (dir: string) => {
    setBusy(true);
    const r = await fetch('/api/fs/roots/from-path', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({ path: dir }),
    });
    setBusy(false);
    if (r.status !== 200 && r.status !== 409) { setErr((await r.json().catch(() => null))?.error ?? '登记失败'); return; }
    await refreshRoots();
    await loadTop();
    showToast('已登记为工作区根');
  }, [refreshRoots, loadTop, showToast]);

  const removeRoot = useCallback(async (root: FsRoot) => {
    if (root.builtin) { showToast('内建 workspace 根不可移除'); return; }
    askConfirm('移除工作区', `移除「${root.label}」的根登记？（磁盘文件不动）`, async () => {
      await fetch('/api/fs/roots/remove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ id: root.id }),
      });
      await refreshRoots();
      await loadTop();
      showToast('已移除根登记');
    });
  }, [askConfirm, refreshRoots, loadTop, showToast]);

  const renameRoot = useCallback(async (root: FsRoot) => {
    const label = window.prompt('新的工作区名称', root.label);
    if (!label?.trim() || label.trim() === root.label) return;
    await fetch('/api/fs/roots/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({ id: root.id, label: label.trim() }),
    });
    await refreshRoots();
    await loadTop();
    showToast('已重命名');
  }, [refreshRoots, loadTop, showToast]);

  const makeWorkspace = useCallback(async (node: FsNode) => {
    if (!node.isRoot) await registerRoot(node.path);
    const rr = await fsGet<{ roots: FsRoot[] }>('roots');
    const match = (rr.data?.roots ?? []).find((r) => r.path === node.path);
    if (match) {
      setActiveRoot(match.id);
      showToast(`当前工作区：${match.label}`);
      await refreshRoots();
    }
  }, [registerRoot, refreshRoots, showToast]);

  // ---- 树渲染（递归；缓存子层；展开态收起）----
  const renderTreeNode = (node: FsNode, depth: number): JSX.Element => {
    const open = expanded.has(node.path);
    const kids = open ? treeCache.current.get(node.path) : undefined;
    const isWsRoot = node.isRoot;
    const isActiveFile = !node.isDir && tabs.some((t) => t.abs === node.path);
    return (
      <div key={node.path}>
        <div
          className={`fbt-node ${isWsRoot ? 'fbt-root' : ''} ${isActiveFile ? 'fbt-active' : ''}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          role="button"
          tabIndex={0}
          onClick={() => (node.isDir ? void toggleDir(node) : void openTab(node))}
          onKeyDown={(e) => { if (e.key === 'Enter') (node.isDir ? void toggleDir(node) : void openTab(node)); }}
        >
          <span className="fbt-caret">{node.isDir ? (node.hasChildren === false ? '' : open ? '▾' : '▸') : ''}</span>
          <span className="fbt-ic" aria-hidden>{node.isDrive ? <SvgIcon d="M3 4h7l2 2h9v14H3z" /> : node.isDir ? <SvgIcon d="M3 4h7l2 2h9v14H3z" fill /> : isImgFile(node.path) ? <SvgIcon d="M3 5h18v14H3zm3 9l4-4 3 3 2-2 5 5" /> : isHtmlFile(node.path) ? <SvgIcon d="M12 3a9 9 0 100 18 9 9 0 000-18zM4 12h16M12 3c-3 3-3 15 0 18 3-3 3-15 0-18z" /> : isMdFile(node.path) ? <SvgIcon d="M5 4h14v16H5zm3 4h8M8 12h8M8 16h5" /> : <SvgIcon d="M6 3h9l4 4v14H6zm9 0v4h4" />}</span>
          <span className="fbt-name" title={node.path}>{node.name}</span>
          {node.missing && <span className="fbt-missing">缺失</span>}
          {!node.isDir && node.size !== undefined && <span className="fbt-size">{fmtSize(node.size)}</span>}
        </div>
        {node.isDir && open && (
          <div className="fbt-kids">
            {treeLoading === node.path && <div className="fbt-loading" style={{ paddingLeft: 6 + (depth + 1) * 14 }}>载入中…</div>}
            {treeErr && <div className="fbt-err">{treeErr}</div>}
            {kids?.map((k) => renderTreeNode(k, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const wsRoots: FsNode[] = roots.map((r) => ({
    name: r.label, isDir: true, path: r.path, isRoot: true, rootId: r.id, builtin: r.builtin, missing: r.missing, hasChildren: !r.missing,
  }));
  const driveNodes = topNodes.filter((n) => n.isDrive);
  const treeTop: FsNode[] = srcTab === 'ws' ? wsRoots : driveNodes;

  const cur = tabs[active];
  const curModes = cur ? modesFor(cur.abs) : [];

  // ---- 编辑框 onChange ----
  const onEditChange = (v: string) => {
    setTabs((prev) => prev.map((x, i) => (i === active ? { ...x, content: v, dirty: v !== x.saved } : x)));
  };

  return (
    <div className="cap-panel file-browser" data-testid="file-browser">
      <div className="fb3-layout fb3-full">
        {/* ===== 侧栏（宽屏常驻）===== */}
        <aside className="fb3-side">
          <div className="fb3-tabs2">
            <button className={srcTab === 'ws' ? 'on' : ''} onClick={() => setSrcTab('ws')}><SvgIcon d="M4 11l8-7 8 7v9H4z" /> 工作区</button>
            <button className={srcTab === 'disk' ? 'on' : ''} onClick={() => setSrcTab('disk')}><SvgIcon d="M4 6h16v12H4zM8 6v12" /> 磁盘</button>
          </div>
          <div className="fb3-tree" data-testid="fb-tree">
            {treeTop.map((n) => renderTreeNode(n, 0))}
            {srcTab === 'disk' && !sessionRoam && <div className="fbt-err">会话漫游已禁用（PLITE_FS_SESSION=0）</div>}
          </div>
          <div className="fb3-sideops">
            <button onClick={() => { const p = window.prompt('要登记为工作区根的目录绝对路径'); if (p?.trim()) void registerRoot(p.trim()); }}>＋ 登记工作区</button>
            <button className="fb3-ghost" onClick={() => { treeCache.current.clear(); void loadTop(); void refreshRoots(); }}>刷新树</button>
          </div>
        </aside>

        {/* ===== 编辑器主体 ===== */}
        <div className="fb3-main">
          <div className="fb3-topbar">
            <button className="fb3-filebtn" onClick={() => setDrop(drop === 'file' ? 'none' : 'file')}><SvgIcon d="M3 4h7l2 2h9v14H3z" fill /> 文件</button>
            <button className="fb3-filebtn" onClick={() => setDrop(drop === 'mgmt' ? 'none' : 'mgmt')} aria-label="文件管理"><SvgIcon d="M4 7h16M4 12h16M4 17h16" /></button>
            <div className="fb3-tabs" data-testid="fb-tabs">
              {tabs.map((t, i) => (
                <div key={t.abs} className={`fb3-tab ${i === active ? 'on' : ''}`} onClick={() => setActive(i)}>
                  <span className="fb3-tab-name" title={t.abs}>{t.path}</span>
                  {t.dirty && <span className="fb3-dot" aria-hidden /> }
                  <button className="fb3-tab-x" onClick={(e) => { e.stopPropagation(); closeTab(i); }}>×</button>
                </div>
              ))}
            </div>
          </div>

          {cur ? (
            <>
              <div className="fb3-modebar">
                <div className="fb3-seg">
                  {curModes.includes('render') && <button className={cur.mode === 'render' ? 'on' : ''} onClick={() => switchMode('render')}>预览</button>}
                  {curModes.includes('src') && <button className={cur.mode === 'src' ? 'on' : ''} onClick={() => switchMode('src')}>源码</button>}
                  {curModes.includes('edit') && <button className={cur.mode === 'edit' ? 'on' : ''} onClick={() => switchMode('edit')}>编辑</button>}
                </div>
                <span className="fb3-sp" />
                <button className="fb3-icon" title="手动刷新" disabled={busy} onClick={() => void refreshTab()}><SvgIcon d="M21 12a9 9 0 11-3-6.7M21 3v6h-6" /></button>
                <button className="fb3-icon" title="关闭" onClick={() => closeTab(active)}><SvgIcon d="M6 6l12 12M18 6L6 18" /></button>
              </div>
              {err && <div className="fb3-err">{err}</div>}
              <div className="fb3-content" data-testid="fb-content">
                {cur.mode === 'render' && isImgFile(cur.abs) && <ImgPreview tab={cur} />}
                {cur.mode === 'render' && !isImgFile(cur.abs) && <RenderPreview tab={cur} />}
                {cur.mode === 'src' && <pre className="fb3-src">{cur.saved}</pre>}
                {cur.mode === 'edit' && (
                  <div className="fb3-editwrap">
                    <textarea className="fb3-ta" spellCheck={false} value={cur.content} onChange={(e) => onEditChange(e.target.value)} />
                    <div className="fb3-editfoot">
                      <span className="fb3-dirty" style={{ visibility: cur.dirty ? 'visible' : 'hidden' }}><span className="fb3-dot" aria-hidden /> 未保存的更改</span>
                      <button className="fb3-danger" onClick={discardEdit}>放弃</button>
                      <button className="fb3-primary" disabled={busy || !cur.dirty} onClick={() => void saveTab()}>保存</button>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="fb3-notab">
              <div className="fb3-notab-big"><SvgIcon d="M3 5h8l2 2h8v12H3z" size={34} /></div>
              <div>尚无打开的文件</div>
              <div className="fb3-notab-hint">手机：点「文件」在分级树中选文件<br />宽屏：左侧树中点文件</div>
            </div>
          )}
        </div>

        {/* ===== 手机端下拉：文件树 ===== */}
        {drop === 'file' && (
          <div className="fb3-drop" onClick={() => setDrop('none')}>
            <div className="fb3-droppanel" onClick={(e) => e.stopPropagation()}>
              <div className="fb3-dropph"><b>选择文件</b><button className="fb3-ghost" onClick={() => setDrop('none')}>收起</button></div>
              <div className="fb3-tabs2">
                <button className={srcTab === 'ws' ? 'on' : ''} onClick={() => setSrcTab('ws')}><SvgIcon d="M4 11l8-7 8 7v9H4z" /> 工作区</button>
                <button className={srcTab === 'disk' ? 'on' : ''} onClick={() => setSrcTab('disk')}><SvgIcon d="M4 6h16v12H4zM8 6v12" /> 磁盘</button>
              </div>
              <div className="fb3-tree">
                {treeTop.map((n) => renderTreeNode(n, 0))}
              </div>
            </div>
          </div>
        )}
        {/* ===== 手机端下拉：文件管理 ===== */}
        {drop === 'mgmt' && (
          <div className="fb3-drop" onClick={() => setDrop('none')}>
            <div className="fb3-droppanel" onClick={(e) => e.stopPropagation()}>
              <div className="fb3-dropph"><b>文件管理</b><button className="fb3-ghost" onClick={() => setDrop('none')}>收起</button></div>
              <div className="fb3-mgmt">
                {roots.map((r) => (
                  <div key={r.id} className="fb3-mgmt-node">
                    <span className="fbt-ic" aria-hidden>{r.builtin ? <SvgIcon d="M4 11l8-7 8 7v9H4z" /> : <SvgIcon d="M3 4h7l2 2h9v14H3z" fill />}</span>
                    <span className="fbt-name">{r.label}</span>
                    <span className="fbt-size">{r.path}</span>
                    <span className="fb3-mgmt-ops">
                      {!r.builtin && <button onClick={() => void renameRoot({ id: r.id, label: r.label, path: r.path })}>重命名</button>}
                      {!r.builtin && <button onClick={() => void removeRoot({ id: r.id, label: r.label, path: r.path, builtin: r.builtin })}>移除</button>}
                      <button onClick={() => void makeWorkspace({ name: r.label, path: r.path, isDir: true, isRoot: true, rootId: r.id })}>设为当前</button>
                    </span>
                  </div>
                ))}
                <div className="fb3-mgmt-node" onClick={() => { const p = window.prompt('要登记为工作区根的目录绝对路径'); if (p?.trim()) void registerRoot(p.trim()); }}>
                  <span className="fbt-ic" aria-hidden><SvgIcon d="M12 5v14M5 12h14" /></span><span className="fbt-name">登记新工作区</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 确认弹窗 */}
      {confirmDlg && (
        <div className="fb3-mask" onClick={() => setConfirmDlg(null)}>
          <div className="fb3-dlg" onClick={(e) => e.stopPropagation()}>
            <h4>{confirmDlg.title}</h4>
            <p>{confirmDlg.text}</p>
            <div className="fb3-dlgrow">
              <button onClick={() => setConfirmDlg(null)}>取消</button>
              <button className="fb3-primary" onClick={() => { const fn = confirmDlg.fn; setConfirmDlg(null); fn(); }}>确定</button>
            </div>
          </div>
        </div>
      )}
      {toast && <div className="fb3-toast">{toast}</div>}
    </div>
  );
}

/** 渲染预览：md=前端转义渲染；html=preview-raw + iframe sandbox 双保险 */
function RenderPreview({ tab }: { tab: Tab }) {
  const [html, setHtml] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const isMd = isMdFile(tab.abs);
  useEffect(() => {
    let alive = true;
    if (isMd) { setHtml(mdRender(tab.saved)); return () => { alive = false; }; }
    // html：走服务端 preview-raw（CSP sandbox 头）+ iframe sandbox 属性（opaque origin）
    const q = tab.rootId ? new URLSearchParams({ rootId: tab.rootId, path: tab.rel ?? '' }) : new URLSearchParams({ path: tab.abs });
    setHtml(null); setErr('');
    fetch(`/api/fs/preview-raw?${q}`, { credentials: 'include' })
      .then(async (r) => {
        if (!r.ok) { const j = await r.json().catch(() => null); throw new Error(j?.error ?? `HTTP ${r.status}`); }
        return r.text();
      })
      .then((t) => { if (alive) setHtml(t); })
      .catch((e) => { if (alive) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [tab.abs, tab.saved, tab.rootId, tab.rel, isMd]);

  // html：blob URL 进 iframe（sandbox 无 allow-same-origin → opaque origin，cookie 不可读）
  // 修复：html 到达后再建 blob URL（不能用惰性 useState 初始化——闭包捕获首次渲染的 null）
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  useEffect(() => {
    if (isMd || html === null) { setBlobUrl(null); return; }
    const u = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    setBlobUrl(u);
    return () => { URL.revokeObjectURL(u); };
  }, [isMd, html]);

  if (err) return <div className="fb3-err">{err}</div>;
  if (isMd) {
    return html === null ? <div className="fb3-loading-full">载入中…</div> : <div className="fb3-render"><div className="fb3-md" dangerouslySetInnerHTML={{ __html: html }} /></div>;
  }
  if (html === null) return <div className="fb3-loading-full">载入中…</div>;
  return <div className="fb3-render"><iframe className="fb3-frame" sandbox="allow-scripts allow-forms allow-pointer-lock" src={blobUrl ?? undefined} title={tab.path} /></div>;
}

/** 图片预览：走 /api/fs/read base64 */
function ImgPreview({ tab }: { tab: Tab }) {
  const [src, setSrc] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    const q = tab.rootId ? new URLSearchParams({ rootId: tab.rootId, path: tab.rel ?? '' }) : new URLSearchParams({ path: tab.abs });
    setSrc(''); setErr('');
    fsGet<{ data?: string; mime?: string }>(`read?${q}`).then((r) => {
      if (!alive) return;
      if (r.status !== 200 || !r.data?.data) { setErr(r.error ?? '图片读取失败'); return; }
      setSrc(`data:${r.data.mime ?? 'image/png'};base64,${r.data.data}`);
    });
    return () => { alive = false; };
  }, [tab.abs, tab.rootId, tab.rel]);
  if (err) return <div className="fb3-err">{err}</div>;
  return src ? <img className="fb3-img" alt={tab.path} src={src} /> : <div className="fb3-loading-full">载入中…</div>;
}

export default FileBrowserPanel;
