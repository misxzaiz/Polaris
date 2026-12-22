/**
 * 文件树工具栏 Slot（P0-5）
 *
 * 插件可通过此注册表向文件浏览器工具栏注入自定义内容，
 * 避免硬编码 import（如 GitStatusIndicator 直接 import useGitStore）。
 * 注入内容渲染在工具栏操作按钮之后、刷新按钮之前。
 */

import type { ComponentType } from 'react'
import { PluginContributionMap } from './contributionRegistry'
import { createLogger } from '@/utils/logger'

const log = createLogger('FileExplorerToolbarSlot')

export interface FileExplorerToolbarItemProps {
  /** 工具栏容器提供的额外上下文（可扩展） */
  workspacePath?: string
}

export type FileExplorerToolbarItemComponent = ComponentType<FileExplorerToolbarItemProps>

class FileExplorerToolbarSlot {
  private items = new PluginContributionMap<FileExplorerToolbarItemComponent>()

  register(itemId: string, pluginId: string, component: FileExplorerToolbarItemComponent, order = 100): void {
    this.items.register(itemId, pluginId, component, { order })
    log.debug(`Registered file explorer toolbar item: ${itemId} (plugin: ${pluginId})`)
  }

  unregister(itemId: string): void {
    this.items.unregister(itemId)
  }

  unregisterAll(pluginId: string): void {
    this.items.unregisterByPlugin(pluginId)
  }

  listItems(): { itemId: string; component: FileExplorerToolbarItemComponent; order: number }[] {
    return this.items.listOrdered().map((e) => ({
      itemId: e.id,
      component: e.value,
      order: e.order,
    }))
  }

  hasItems(): boolean {
    return this.items.size() > 0
  }
}

export const fileExplorerToolbarSlot = new FileExplorerToolbarSlot()