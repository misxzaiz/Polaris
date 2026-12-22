import type { PluginPanelComponent, PluginPanelLoader } from './types'
import { PluginContributionMap } from './contributionRegistry'
import { createLogger } from '@/utils/logger'

const log = createLogger('PluginPanelRegistry')

class PluginPanelRegistry {
  private panels = new PluginContributionMap<PluginPanelLoader>()
  private cache = new Map<string, PluginPanelComponent>()

  register(panelType: string, pluginId: string, loader: PluginPanelLoader): void {
    const prev = this.panels.get(panelType)
    if (prev && prev.pluginId !== pluginId) {
      log.warn(`Panel type "${panelType}" already registered by ${prev.pluginId}, overriding with ${pluginId}`)
    }
    this.panels.register(panelType, pluginId, loader)
    this.cache.delete(panelType)
    log.debug(`Registered panel: ${panelType} (plugin: ${pluginId})`)
  }

  unregister(panelType: string): void {
    this.panels.unregister(panelType)
    this.cache.delete(panelType)
  }

  unregisterAll(pluginId: string): void {
    for (const panelType of this.panels.unregisterByPlugin(pluginId)) {
      this.cache.delete(panelType)
    }
  }

  has(panelType: string): boolean {
    return this.panels.has(panelType)
  }

  getPluginId(panelType: string): string | undefined {
    return this.panels.get(panelType)?.pluginId
  }

  listPanelTypes(): string[] {
    return this.panels.keys()
  }

  async load(panelType: string): Promise<PluginPanelComponent> {
    const cached = this.cache.get(panelType)
    if (cached) return cached

    const entry = this.panels.get(panelType)
    if (!entry) {
      throw new Error(`No panel registered for type: ${panelType}`)
    }

    const mod = await entry.value()
    const component = mod.default
    if (!component) {
      throw new Error(`Panel module for "${panelType}" does not export a default component`)
    }

    this.cache.set(panelType, component)
    return component
  }

  resolveEntryPath(panelType: string): string | null {
    const entry = this.panels.get(panelType)
    return entry?.value ? panelType : null
  }
}

export const pluginPanelRegistry = new PluginPanelRegistry()
