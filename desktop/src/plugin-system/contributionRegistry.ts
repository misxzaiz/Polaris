/**
 * 统一插件 UI 贡献注册表底座（W4-DP3）：
 * 借鉴 Lite slotRegistry 的统一 `Slot / View / Container / Extension` 治理思想，
 * 消灭 5 套分裂注册表里重复的 `Map<id, { pluginId, ... }>` + `unregisterAll(pluginId)` 样板，
 * 并支持按 `requires` 拓扑排序与增量 diff 替换（避免刷新时全量清空闪烁）。
 */

export interface ContributionEntry<T> {
  id: string
  pluginId: string
  order: number
  requires?: string[]
  value: T
}

export class PluginContributionMap<T> {
  private entries = new Map<string, ContributionEntry<T>>()

  register(id: string, pluginId: string, value: T, opts: { order?: number; requires?: string[] } = {}): void {
    this.entries.set(id, {
      id,
      pluginId,
      value,
      order: opts.order ?? 100,
      requires: opts.requires,
    })
  }

  unregister(id: string): boolean {
    return this.entries.delete(id)
  }

  unregisterByPlugin(pluginId: string): string[] {
    const removed: string[] = []
    for (const [id, entry] of this.entries) {
      if (entry.pluginId === pluginId) {
        this.entries.delete(id)
        removed.push(id)
      }
    }
    return removed
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  get(id: string): ContributionEntry<T> | undefined {
    return this.entries.get(id)
  }

  keys(): string[] {
    return Array.from(this.entries.keys())
  }

  size(): number {
    return this.entries.size
  }

  /** 按 requires 拓扑排序 + order 稳定输出（环依赖自动退化为 order 序不抛错） */
  listOrdered(): ContributionEntry<T>[] {
    const all = Array.from(this.entries.values()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    const byId = new Map(all.map((e) => [e.id, e]))
    const visited = new Set<string>()
    const visiting = new Set<string>()
    const out: ContributionEntry<T>[] = []

    const visit = (entry: ContributionEntry<T>) => {
      if (visited.has(entry.id) || visiting.has(entry.id)) return
      visiting.add(entry.id)
      for (const dep of entry.requires ?? []) {
        const target = byId.get(dep)
        if (target) visit(target)
      }
      visiting.delete(entry.id)
      visited.add(entry.id)
      out.push(entry)
    }
    for (const item of all) visit(item)
    return out
  }
}
