/**
 * file-browser 插件：文件浏览器（原型）。
 *
 * 三角色（设计见 docs/file-browser-analysis.md）：
 * 1. 人用浏览器：panel 视图（盘符条/根选择/目录网格/只读预览）；
 * 2. 工作区状态持有者：activeRoot/linkedRoots 偏好（cap.config ns=file-browser），
 *    变更广播 workspace-changed（agent-loop/agent-bash 监听联动）；
 * 3. AI 通道：cap.tool.fs（roots/list/read 只读），照 describe 协议进 agent-loop。
 *
 * 安全约定：服务端 roots 白名单 + realpath 防逃逸（fs-api.mjs）；本插件只做展示与
 * 选择，不做任何写操作（写走 bash 工具的审批链）。只依赖 /api/fs/* 与 @sdk。
 */
import type { CapabilityHandler, LitePlugin, SlotHostApi } from '@sdk';
import { CHANNEL_ARTIFACT_RENDERERS, CHANNEL_ARTIFACT_TOOL_NAMES } from '@sdk';
import { FileBrowserPanel } from './Panel';
import { FilePreviewCard } from './FilePreviewCard';
import './fs.css';

export interface FsRoot {
  id: string;
  path: string;
  label: string;
  builtin?: boolean;
  missing?: boolean;
}

let hostApi: SlotHostApi | null = null;

/** ---- 工作区偏好（唯一权威；经 cap.config 持久化） ---- */
const NS = 'file-browser';
let activeRootId: string | null = null;
const linkedRootIds = new Set<string>();

function loadPrefs(): void {
  if (!hostApi) return;
  void hostApi
    .dispatch<{ value?: { activeRootId?: string; linkedRootIds?: string[] } }>({
      target: 'cap.config', action: 'get', payload: { namespace: NS, key: 'prefs' },
    })
    .then((res) => {
      const v = res.ok ? res.data?.value : undefined;
      if (v?.activeRootId) activeRootId = v.activeRootId;
      if (Array.isArray(v?.linkedRootIds)) v.linkedRootIds.forEach((id) => linkedRootIds.add(id));
      if (activeRootId) emitWorkspaceChanged();
    });
}

function savePrefs(): void {
  if (!hostApi) return;
  void hostApi.dispatch({
    target: 'cap.config', action: 'set',
    payload: {
      namespace: NS, key: 'prefs',
      value: { activeRootId: activeRootId, linkedRootIds: [...linkedRootIds] },
    },
  });
}

function emitWorkspaceChanged(): void {
  const payload = { activeRootId, linkedRootIds: [...linkedRootIds] };
  console.log('[file-browser] emit workspace-changed:', JSON.stringify(payload));
  hostApi?.emit('workspace-changed', payload);
  // 同步 DOM 自定义事件：本插件 Panel 订阅（同插件内自发自收，跨组件状态同步）
  window.dispatchEvent(new CustomEvent('workspace-changed', { detail: payload }));
}

/** 供面板调用：设置当前工作区（联动广播） */
export function setActiveRoot(id: string): void {
  activeRootId = id;
  savePrefs();
  emitWorkspaceChanged();
}

/** 供面板调用：切换关联（只读上下文）根 */
export function toggleLinkedRoot(id: string): void {
  if (linkedRootIds.has(id)) linkedRootIds.delete(id);
  else linkedRootIds.add(id);
  savePrefs();
  emitWorkspaceChanged();
}

/** 工作区语义查询（agent-loop/其他插件经 cap.tool.fs/roots 获取） */
export function workspaceState(): { activeRootId: string | null; linkedRootIds: string[] } {
  return { activeRootId, linkedRootIds: [...linkedRootIds] };
}

/** ---- AI 工具能力：cap.tool.fs（describe 协议 + list/read/roots 执行） ---- */
async function fsFetch(path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  const resp = await fetch(`/api/fs/${path}`, { credentials: 'include', ...init });
  let json: any = null;
  try { json = await resp.json(); } catch { /* 非 JSON */ }
  return { status: resp.status, json };
}

function createFsHandler(): CapabilityHandler {
  return async (req) => {
    const payload = (req.payload ?? {}) as { rootId?: string; path?: string; head?: number; tail?: number; label?: string };
    switch (req.action) {
      case 'describe':
        return {
          descriptor: {
            cap: 'cap.tool.fs',
            name: 'files',
            description:
              '浏览与读取工作区文件（只读）。动作：roots=列出工作区根与当前工作区；' +
              'list=列目录（rootId+相对路径；rootId 缺省=内置 workspace）；' +
              'read=读文本文件（rootId+path，可带 head/tail 行数取片段；rootId 缺省=内置 workspace）。' +
              '重要：path 必须是「相对所选工作区根的相对路径」（如 README.md、src/index.ts），' +
              '不要传绝对路径（D:/... 会得到 FS_NOT_FOUND）；磁盘上的项目目录对应 roots 里的同名根' +
              '（先 roots 列出，再用该根 id + 相对路径读取）。写入请用 bash 工具。',
            parameters: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['roots', 'list', 'read'], description: '要执行的动作' },
                rootId: { type: 'string', description: '工作区根 id（roots 返回；list/read 必填，缺省=内置 workspace）' },
                path: { type: 'string', description: '相对工作区根的路径（list/read）' },
                head: { type: 'number', description: 'read：只取前 N 行' },
                tail: { type: 'number', description: 'read：只取后 N 行' },
              },
              required: ['action'],
            },
            danger: 'read',
          },
        };
      case 'roots': {
        const [rootsR, ws] = await Promise.all([fsFetch('roots'), Promise.resolve(workspaceState())]);
        const roots = (rootsR.json?.roots ?? []) as FsRoot[];
        return {
          roots: roots.map((r) => ({
            id: r.id, label: r.label, path: r.path, builtin: !!r.builtin,
            active: r.id === ws.activeRootId, linked: ws.linkedRootIds.includes(r.id),
          })),
          note: 'active=files 工具当前浏览根；linked=只读关联目录；bash 的 cwd 固定为内置 workspace，不受 active/linked 影响',
        };
      }
      case 'list': {
        if (!payload.rootId) return { ok: false, error: 'rootId required' };
        const q = new URLSearchParams({ rootId: payload.rootId, path: payload.path ?? '' });
        const r = await fsFetch(`list?${q}`);
        if (r.status !== 200) return { ok: false, error: r.json?.error ?? `HTTP ${r.status}` };
        return { ok: true, entries: r.json.entries, truncated: r.json.truncated };
      }
      case 'read': {
        if (!payload.rootId) return { ok: false, error: 'rootId required' };
        const q = new URLSearchParams({ rootId: payload.rootId, path: payload.path ?? '' });
        if (payload.head) q.set('head', String(payload.head));
        if (payload.tail) q.set('tail', String(payload.tail));
        const r = await fsFetch(`read?${q}`);
        if (r.status !== 200) return { ok: false, error: r.json?.error ?? `HTTP ${r.status}` };
        if (r.json.tooLarge) return { ok: false, error: r.json.hint ?? '文件过大', tooLarge: true, size: r.json.size };
        if (!r.json.isText) return { ok: false, error: '二进制文件不支持文本读取' };
        return { ok: true, text: r.json.text, size: r.json.size, truncated: r.json.truncated };
      }
      case 'renameRoot': {
        // 重命名工作区根显示名（服务端 label；广播 workspace-renamed 供侧栏/胶囊即时改字）
        const id = String(payload.rootId ?? '');
        const label = String(payload.label ?? '').trim();
        if (!id || !label) return { ok: false, error: 'rootId/label required' };
        const r = await fetch('/api/fs/roots/rename', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
          body: JSON.stringify({ id, label }),
        });
        if (r.status !== 200) return { ok: false, error: 'rename failed' };
        hostApi?.emit('workspace-renamed', { rootId: id, label });
        return { ok: true };
      }
      default:
        return { ok: false, error: `unknown action: ${req.action}` };
    }
  };
}

export const fileBrowserPlugin: LitePlugin = {
  manifest: {
    id: 'file-browser',
    name: '文件',
    version: '0.1.0',
    capabilities: ['cap.config'],
    provides: ['cap.tool.fs'],
    events: ['tool-registered', 'workspace-changed', 'workspace-renamed', 'artifact.created'],
    contributes: {
      slots: [{ slot: 'panel', component: 'FileBrowserPanel', order: 6, title: '文件' }],
    },
  },
  setup(api: SlotHostApi) {
    hostApi = api;
    api.registerCapability.register('cap.tool.fs', createFsHandler());
    api.emit('tool-registered', { cap: 'cap.tool.fs', name: 'files' });
    // artifact 渲染器登记（chat-lite BlockGroup 查表渲染）：AI 读文件后发
    // artifact.created {rendererType:'file-preview'} → 对话流内嵌文件预览卡
    const w = window as unknown as Record<string, unknown>;
    const registry = (w[CHANNEL_ARTIFACT_RENDERERS] ?? {}) as Record<string, unknown>;
    registry['file-preview'] = FilePreviewCard;
    w[CHANNEL_ARTIFACT_RENDERERS] = registry;
    const names = (w[CHANNEL_ARTIFACT_TOOL_NAMES] instanceof Set ? w[CHANNEL_ARTIFACT_TOOL_NAMES] : new Set()) as Set<string>;
    names.add('files');
    w[CHANNEL_ARTIFACT_TOOL_NAMES] = names;
    loadPrefs();
  },
};

export { FileBrowserPanel, FilePreviewCard };

export default fileBrowserPlugin;
