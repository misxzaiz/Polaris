/**
 * chat-commands 浮窗控制器：命令面板的状态机（cmd / arg / form 三模式）。
 *
 * DOM 侧（index.ts 的 document 捕获监听）只做「事件→方法」转发；本类持有全部状态
 * 并通过订阅通知 React 组件（SlashPalette）重渲。插入执行走 effects.spliceTextarea，
 * 与 chat-lite 的受控组件/草稿持久化天然兼容。
 */
import type { ArgItem, CmdEffect, CmdItem, SlashToken } from './core';
import { expandTemplate, findSlashToken, groupRank, loadMru, parseGoalCommand, parseTemplateVars, pushMru, rankItems } from './core';
import { CHANNEL_CHAT_COMMANDS, type ChatCommandContribution } from '@sdk';
import {
  goalClear,
  goalGet,
  goalMarkDone,
  goalSet,
  panelArgs,
  mcpArgs,
  sessionArgs,
  fileArgs,
  promptArgs,
  snippetToItem,
  loadSnippets,
  skillItems,
} from './providers';
import { activeSessionId, spliceTextarea } from './effects';

export interface PaletteState {
  open: boolean;
  mode: 'cmd' | 'arg' | 'form';
  ta: HTMLTextAreaElement | null;
  token: SlashToken | null;
  /** 当前模式下的可选项（cmd：已排序命令；arg：参数条目） */
  items: Array<ArgItem | (CmdItem & { score: number })>;
  selected: number;
  loading: boolean;
  argCmd: CmdItem | null;
  argStart: number;
  argQuery: string;
  formVars: string[];
  formValues: Record<string, string>;
  pendingTemplate: string | null;
  toast: { msg: string; at: number } | null;
  /** 供面板读取的动态命令数（登记变更时 +1 触发刷新） */
  contribVersion: number;
}

const INITIAL: PaletteState = {
  open: false,
  mode: 'cmd',
  ta: null,
  token: null,
  items: [],
  selected: 0,
  loading: false,
  argCmd: null,
  argStart: 0,
  argQuery: '',
  formVars: [],
  formValues: {},
  pendingTemplate: null,
  toast: null,
  contribVersion: 0,
};

/* ── 内建命令 ─────────────────────────────────────────────────────────── */

function builtinItems(ctrl: CommandController): CmdItem[] {
  return [
    {
      id: 'cmd.goal',
      title: '/goal',
      hint: '登记本轮会话目标：/goal <目标>，AI 立即开始实施',
      group: '命令',
      keywords: ['goal', '目标'],
      effect: { type: 'insert', text: '/goal ' },
    },
    {
      id: 'cmd.goal-status',
      title: '目标状态',
      hint: '查看当前会话目标',
      group: '命令',
      keywords: ['/goal-status', 'goal状态', '查看目标', '目标查看'],
      effect: { type: 'action', run: () => void ctrl.showGoalStatus() },
    },
    {
      id: 'cmd.goal-done',
      title: '目标完成',
      hint: '把当前会话目标标记为已完成',
      group: '命令',
      keywords: ['/goal-done', 'goal完成'],
      effect: { type: 'action', run: () => void ctrl.markGoalDone() },
    },
    {
      id: 'cmd.goal-abandon',
      title: '目标放弃',
      hint: '清掉当前会话目标',
      group: '命令',
      keywords: ['/goal-abandon', '/goal-clear', 'goal放弃'],
      effect: { type: 'action', run: () => void ctrl.clearGoal() },
    },
  ];
}

function argStubItems(): CmdItem[] {
  return [
    {
      id: 'cmd.panel',
      title: '/面板',
      hint: '按名字打开任意管理面板',
      group: '面板',
      keywords: ['panel', '面板'],
      argToken: '/面板 ',
      argPlaceholder: '输入面板名过滤…',
      args: (q) => panelArgs(q),
      effect: { type: 'insert', text: '/面板 ' },
    },
    {
      id: 'cmd.session',
      title: '/会话',
      hint: '搜索并切换到历史会话',
      group: '会话',
      keywords: ['session', '切换会话'],
      argToken: '/会话 ',
      argPlaceholder: '搜索会话标题/内容…',
      args: (q) => sessionArgs(q),
      effect: { type: 'insert', text: '/会话 ' },
    },
    {
      id: 'cmd.file',
      title: '/文件',
      hint: '浏览工作区并把文件绝对路径带入输入框',
      group: '文件',
      keywords: ['file', '文件', '路径'],
      argToken: '/文件 ',
      argPlaceholder: '选根目录，再逐级下钻…',
      args: (q) => fileArgs(q),
      effect: { type: 'insert', text: '/文件 ' },
    },
    {
      id: 'cmd.mcp',
      title: '/mcp',
      hint: '列 MCP server 与工具，选中插入调用指令',
      group: 'MCP',
      keywords: ['mcp', '工具'],
      argToken: '/mcp ',
      argPlaceholder: 'server/工具过滤…',
      args: (q) => mcpArgs(q),
      effect: { type: 'insert', text: '/mcp ' },
    },
    {
      id: 'cmd.prompt',
      title: '/提示词',
      hint: '引用提示词 profile 正文到输入框',
      group: '提示词',
      keywords: ['prompt', '提示词', 'profile'],
      argToken: '/提示词 ',
      argPlaceholder: '选择要引用的 profile…',
      args: (q) => promptArgs(q),
      effect: { type: 'insert', text: '/提示词 ' },
    },
  ];
}

/** 插件自定义命令（window 登记表）→ 命令条目。 */
export function contributionItems(): CmdItem[] {
  const w = window as unknown as Record<string, unknown>;
  const reg = w[CHANNEL_CHAT_COMMANDS] as Map<string, ChatCommandContribution> | undefined;
  if (!reg || typeof reg.forEach !== 'function') return [];
  const out: CmdItem[] = [];
  reg.forEach((c) => {
    if (!c || typeof c.id !== 'string' || typeof c.title !== 'string') return;
    const group = typeof c.group === 'string' && c.group ? c.group : '插件';
    if (c.kind === 'insert') {
      out.push({
        id: c.id,
        title: c.title,
        hint: c.hint ?? '带入命令到输入框',
        group,
        keywords: c.keywords,
        effect: { type: 'insert', text: `${c.token ?? c.title} ` },
      });
    } else if (c.kind === 'text') {
      out.push({
        id: c.id,
        title: c.title,
        hint: c.hint ?? '展开文本模板',
        group,
        keywords: c.keywords,
        effect: { type: 'text', text: c.template ?? '' },
      });
    } else if (c.kind === 'action' && typeof c.run === 'function') {
      out.push({
        id: c.id,
        title: c.title,
        hint: c.hint ?? '执行插件动作',
        group,
        keywords: c.keywords,
        effect: { type: 'action', run: () => c.run!('') },
      });
    }
  });
  return out;
}

/* ── 控制器 ───────────────────────────────────────────────────────────── */

type Listener = () => void;

export class CommandController {
  state: PaletteState = INITIAL;
  private listeners = new Set<Listener>();
  private rootItems: CmdItem[] | null = null;
  private rootAt = 0;
  private argSeq = 0;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private mru: string[] =
    typeof window !== 'undefined' && window.localStorage ? loadMru(window.localStorage) : [];

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  private patch(p: Partial<PaletteState>): void {
    this.state = { ...this.state, ...p };
    this.notify();
  }

  /* ── 数据装配 ── */

  /** 登记变更 / 片段变更后调用：作废根清单缓存。 */
  invalidateRoot(): void {
    this.rootItems = null;
    this.patch({ contribVersion: this.state.contribVersion + 1 });
    if (this.state.open && this.state.mode === 'cmd') void this.ensureRoot();
  }

  private async ensureRoot(): Promise<void> {
    if (this.rootItems && Date.now() - this.rootAt < 5000) {
      this.applyRoot(this.rootItems);
      return;
    }
    this.patch({ loading: true });
    let skills: CmdItem[] = [];
    let snippets: CmdItem[] = [];
    try {
      skills = await skillItems();
    } catch {
      skills = [];
    }
    try {
      snippets = (await loadSnippets()).map((s) => snippetToItem(s)).filter((x): x is CmdItem => x !== null);
    } catch {
      snippets = [];
    }
    const all = [...builtinItems(this), ...argStubItems(), ...contributionItems(), ...skills, ...snippets];
    this.rootItems = all;
    this.rootAt = Date.now();
    this.patch({ loading: false });
    this.applyRoot(all);
  }

  private applyRoot(all: CmdItem[]): void {
    const token = this.state.token;
    const ranked = rankItems(all, token?.body ?? '', this.mru);
    // 空查询：按组分组展示（稳定排序保住组内得分序）；
    // 搜索态：纯得分平铺——精确匹配必须压过其它组里的模糊匹配（否则查「会话」
    // 会被命令组里 hint 含「会话」的 30 分项顶掉）。
    const searching = (token?.body ?? '').trim().length > 0;
    const sorted = searching ? ranked : [...ranked].sort((a, b) => groupRank(a.group) - groupRank(b.group));
    this.patch({ items: sorted, selected: 0 });
  }

  /* ── DOM 事件入口 ── */

  /** 输入框 input/keyup/click 后重算（target 必须是对话 textarea） */
  onTextareaActivity(ta: HTMLTextAreaElement): void {
    if (this.state.mode === 'form') return;
    const text = ta.value;
    const caret = ta.selectionStart ?? text.length;
    if (this.state.mode === 'arg' && this.state.argCmd && this.state.token) {
      const tok = this.state.token;
      const prefix = text.slice(tok.start, this.state.argStart);
      if (prefix !== (this.state.argCmd.argToken ?? '')) {
        this.close();
        return;
      }
      const q = text.slice(this.state.argStart, caret);
      if (q !== this.state.argQuery) {
        this.patch({ argQuery: q });
        void this.loadArgItems(q);
      }
      return;
    }
    const token = findSlashToken(text, caret);
    if (!token) {
      if (this.state.open) this.close();
      return;
    }
    if (!this.state.open || this.state.mode !== 'cmd' || !this.state.token || this.state.token.raw !== token.raw || this.state.ta !== ta) {
      this.patch({ open: true, mode: 'cmd', ta, token, argCmd: null, selected: 0 });
    } else {
      this.patch({ ta, token });
    }
    void this.ensureRoot();
  }

  /** 键盘拦截：弹窗开着才消费。返回 true 表示已消费（调用方 stopPropagation）。 */
  onKey(e: KeyboardEvent): boolean {
    if (!this.state.open) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    if (this.state.mode === 'form') {
      if (e.key === 'Escape') {
        this.cancelForm();
        return true;
      }
      return false; // Enter/方向键归表单组件
    }
    if (e.key === 'Escape') {
      this.close();
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const n = this.state.items.length;
      if (n > 0) this.patch({ selected: (this.state.selected + dir + n) % n });
      return true;
    }
    if (e.key === 'Enter') {
      this.selectCurrent();
      return true;
    }
    return false;
  }

  /** 点外判定：弹窗内/输入框内不关。 */
  onOutside(target: Node): boolean {
    if (!this.state.open) return false;
    const el = target as Element;
    if (el.closest?.('.ccmd-pop')) return false;
    if (el.closest?.('textarea.chat-textarea')) return false;
    this.close();
    return true;
  }

  /* ── 选择 ── */

  selectIndex(i: number): void {
    const item = this.state.items[i];
    if (!item) return;
    this.patch({ selected: i });
    // 按模式路由：参数态条目是 ArgItem（也可能带 effect），根态条目是 CmdItem——
    // 不能用 'effect' in item 区分（两者都有 effect 字段）。
    if (this.state.mode === "arg") this.selectArg(item as ArgItem);
    else this.applyCmd(item as CmdItem & { score: number });
  }

  selectCurrent(): void {
    this.selectIndex(this.state.selected);
  }

  private applyCmd(item: CmdItem & { score: number }): void {
    const ta = this.state.ta;
    const tok = this.state.token;
    if (!ta || !tok) return;
    const caret = ta.selectionStart ?? ta.value.length;
    this.mru = pushMru(item.id, window.localStorage);
    if (item.args && item.argToken) {
      // 参数模式：替换 token 为命令前缀，浮窗保持在参数态
      this.patch({ mode: 'arg', argCmd: item, argStart: tok.start + item.argToken.length, argQuery: '', items: [], selected: 0 });
      spliceTextarea(ta, tok.start, caret, item.argToken);
      void this.loadArgItems('');
      return;
    }
    const eff = item.effect;
    if (eff.type === 'action') {
      this.close();
      try {
        eff.run();
      } catch {
        this.toast('命令执行失败');
      }
      return;
    }
    if (eff.type === 'text') {
      const vars = parseTemplateVars(eff.text);
      if (vars.length > 0) {
        this.patch({ mode: 'form', formVars: vars, formValues: {}, pendingTemplate: eff.text });
        return;
      }
      spliceTextarea(ta, tok.start, caret, expandTemplate(eff.text, {}));
      this.close();
      return;
    }
    spliceTextarea(ta, tok.start, caret, eff.text);
    this.close();
  }

  private async loadArgItems(q: string): Promise<void> {
    const cmd = this.state.argCmd;
    if (!cmd?.args) return;
    const seq = ++this.argSeq;
    this.patch({ loading: true });
    let items: ArgItem[] = [];
    try {
      items = await cmd.args(q);
    } catch {
      items = [];
    }
    if (seq !== this.argSeq || this.state.mode !== 'arg') return;
    this.patch({ items, selected: 0, loading: false });
  }

  private selectArg(item: ArgItem): void {
    const ta = this.state.ta;
    const tok = this.state.token;
    if (!ta || !tok) return;
    const caret = ta.selectionStart ?? ta.value.length;
    if (item.descend && item.argText != null) {
      spliceTextarea(ta, this.state.argStart, caret, item.argText);
      this.patch({ selected: 0 });
      return; // input 事件驱动下一层加载
    }
    if (item.effect) {
      const eff: CmdEffect = item.effect;
      if (eff.type === 'action') {
        // 参数态动作：执行后把已插入的命令 token 从输入框里清掉（避免残留「/面板 命令」）
        spliceTextarea(ta, tok.start, caret, "");
        this.close();
        try {
          eff.run();
        } catch {
          this.toast("命令执行失败");
        }
        return;
      }
      if (eff.type === 'text') {
        const vars = parseTemplateVars(eff.text);
        if (vars.length > 0) {
          this.patch({ mode: 'form', formVars: vars, formValues: {}, pendingTemplate: eff.text });
          return;
        }
        // 自动变量（{{date}} 等）同样展开——提示词 profile 引用不残留模板标记
        spliceTextarea(ta, tok.start, caret, expandTemplate(eff.text, {}));
        this.close();
        return;
      }
      spliceTextarea(ta, tok.start, caret, eff.text);
      this.close();
      return;
    }
    if (item.argText != null) {
      spliceTextarea(ta, this.state.argStart, caret, item.argText);
    }
    this.close();
  }

  /* ── 表单 ── */

  setFormValue(name: string, v: string): void {
    this.patch({ formValues: { ...this.state.formValues, [name]: v } });
  }

  confirmForm(): void {
    const ta = this.state.ta;
    const tok = this.state.token;
    const tpl = this.state.pendingTemplate;
    if (!ta || !tok || tpl == null) return;
    const caret = ta.selectionStart ?? ta.value.length;
    const text = expandTemplate(tpl, this.state.formValues);
    spliceTextarea(ta, tok.start, caret, text);
    this.close();
  }

  cancelForm(): void {
    this.patch({ mode: 'cmd', formVars: [], formValues: {}, pendingTemplate: null });
  }

  /* ── 关闭 / 提示 ── */

  close(): void {
    if (!this.state.open && !this.state.toast) return;
    this.patch({
      open: false,
      mode: 'cmd',
      ta: null,
      token: null,
      items: [],
      selected: 0,
      loading: false,
      argCmd: null,
      argStart: 0,
      argQuery: '',
      formVars: [],
      formValues: {},
      pendingTemplate: null,
    });
  }

  toast(msg: string): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.patch({ toast: { msg, at: Date.now() } });
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null;
      this.patch({ toast: null });
    }, 2600);
  }

  /* ── 目标动作（命令条目 + 发送旁听共用） ── */

  private withSession(): string | null {
    return activeSessionId();
  }

  async showGoalStatus(): Promise<void> {
    const sid = this.withSession();
    if (!sid) {
      this.toast('当前没有活跃会话');
      return;
    }
    const g = await goalGet(sid).catch(() => null);
    this.toast(g ? `目标（${g.status === 'done' ? '已完成' : '进行中'}）：${g.text}` : '当前会话没有登记目标');
  }

  async markGoalDone(): Promise<void> {
    const sid = this.withSession();
    if (!sid) return;
    const ok = await goalMarkDone(sid).catch(() => false);
    this.toast(ok ? '目标已标记完成' : '当前会话没有目标');
  }

  async clearGoal(): Promise<void> {
    const sid = this.withSession();
    if (!sid) return;
    const ok = await goalClear(sid).catch(() => false);
    this.toast(ok ? '目标已清除' : '当前会话没有目标');
  }

  /** 发送旁听（user.prompt）：解析 /goal 命令族并落 kv；返回提示文案（非 goal 命令返回 null）。
   *  语义吸取 goal-keeper 教训：只做显式登记/查看/收尾，零自动监督。 */
  async handleGoalPrompt(sessionId: string, text: string): Promise<string | null> {
    const p = parseGoalCommand(text);
    switch (p.kind) {
      case 'done': {
        const ok = await goalMarkDone(sessionId).catch(() => false);
        return ok ? '目标已标记完成' : '当前会话没有目标';
      }
      case 'abandon': {
        const ok = await goalClear(sessionId).catch(() => false);
        return ok ? '目标已放弃' : '当前会话没有目标';
      }
      case 'set': {
        const ok = await goalSet(sessionId, p.text!.trim()).catch(() => false);
        return ok ? '目标已登记，AI 将立即实施' : '目标登记失败（kv 不可用）';
      }
      case 'status': {
        const g = await goalGet(sessionId).catch(() => null);
        return g ? `目标（${g.status === 'done' ? '已完成' : '进行中'}）：${g.text}` : '当前会话没有登记目标';
      }
      default:
        return null;
    }
  }
}

/** 全局单例（index.ts 与面板共用） */
export const commandController = new CommandController();
