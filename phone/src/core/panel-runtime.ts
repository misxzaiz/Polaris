/**
 * 双向面板运行时注册表（Polaris Phone v2.0）：
 * - 统一登记所有内建面板（map / gallery / apps）与热部署插件面板（plugin:<id> / app:<id>）；
 * - 面板声明自身实时状态快照（getState）与可供 AI 调用的结构化动作（actions + invoke）；
 * - AI 通过 panel_list / panel_state / panel_act 读取任何运行中面板并直接操控其界面与数据；
 * - 附带轻量跨面板事件总线（on / emit），支持面板之间与宿主实时联动。
 */

export interface PanelActionSpec {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface PanelRegistration {
  id: string;
  title: string;
  kind: 'builtin' | 'plugin' | 'app';
  getState: () => Record<string, unknown>;
  actions: PanelActionSpec[];
  invoke: (action: string, params: Record<string, unknown>) => Promise<unknown>;
}

export interface PanelSummary {
  id: string;
  title: string;
  kind: 'builtin' | 'plugin' | 'app';
  mounted: boolean;
  actions: PanelActionSpec[];
}

type EventListener = (payload: unknown) => void;

export class PanelRuntime {
  private panels = new Map<string, PanelRegistration>();
  private stateCache = new Map<string, Record<string, unknown>>();
  private listeners = new Map<string, Set<EventListener>>();
  private readyWaiters = new Map<string, Array<(reg: PanelRegistration) => void>>();

  register(reg: PanelRegistration): () => void {
    this.panels.set(reg.id, reg);
    const waiters = this.readyWaiters.get(reg.id);
    if (waiters?.length) {
      this.readyWaiters.delete(reg.id);
      for (const fn of waiters) fn(reg);
    }
    this.emit('panel:registered', { id: reg.id, title: reg.title, actions: reg.actions });
    return () => {
      if (this.panels.get(reg.id) === reg) {
        this.panels.delete(reg.id);
        this.emit('panel:unregistered', { id: reg.id });
      }
    };
  }

  unregister(panelId: string): void {
    if (this.panels.delete(panelId)) {
      this.emit('panel:unregistered', { id: panelId });
    }
  }

  updateSnapshot(panelId: string, snapshot: Record<string, unknown>): void {
    this.stateCache.set(panelId, { ...snapshot });
  }

  list(): PanelSummary[] {
    return [...this.panels.values()].map((p) => ({
      id: p.id,
      title: p.title,
      kind: p.kind,
      mounted: true,
      actions: p.actions,
    }));
  }

  get(panelId: string): PanelRegistration | null {
    return this.panels.get(panelId) ?? null;
  }

  getState(panelId: string): Record<string, unknown> | null {
    const reg = this.panels.get(panelId);
    const cached = this.stateCache.get(panelId) ?? null;
    if (reg) {
      try {
        const live = reg.getState();
        return cached ? { ...live, ...cached } : live;
      } catch {
        return cached;
      }
    }
    return cached;
  }

  /** 等待指定面板挂载完成（AI 操控尚未打开的面板时，先拉起面板再等待就绪） */
  waitFor(panelId: string, timeoutMs = 4000): Promise<PanelRegistration | null> {
    const existing = this.panels.get(panelId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const arr = this.readyWaiters.get(panelId);
        if (arr) {
          const next = arr.filter((fn) => fn !== onReady);
          if (next.length) this.readyWaiters.set(panelId, next);
          else this.readyWaiters.delete(panelId);
        }
        resolve(null);
      }, timeoutMs);
      const onReady = (reg: PanelRegistration): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reg);
      };
      const arr = this.readyWaiters.get(panelId) ?? [];
      arr.push(onReady);
      this.readyWaiters.set(panelId, arr);
    });
  }

  async act(panelId: string, action: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const reg = this.panels.get(panelId);
    if (!reg) throw new Error(`面板「${panelId}」未运行或未注册动作`);
    return await reg.invoke(action, params);
  }

  on(event: string, fn: EventListener): () => void {
    const set = this.listeners.get(event) ?? new Set<EventListener>();
    set.add(fn);
    this.listeners.set(event, set);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(event);
    };
  }

  emit(event: string, payload?: unknown): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch {
        /* 单个监听异常不影响广播 */
      }
    }
  }
}

export const panelRuntime = new PanelRuntime();
