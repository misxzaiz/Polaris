/**
 * Desktop 前端插件授权策略（manifest ∩ grants，W4-DP2）：
 * - 借鉴 Lite policy.ts 的「声明只是申请，有效权限 = manifest ∩ grants」模型；
 * - 遵守 Desktop 第三方红线：内置插件走默认基线，未授权第三方插件默认 **fail-closed**，
 *   需用户显式批准后写入持久化授权表。
 */

export interface PluginPermissionRequest {
  capabilities?: string[]
  events?: string[]
  commands?: string[]
}

export interface PluginGrantRecord {
  capabilities?: string[]
  events?: string[]
  commands?: string[]
  approvedAt?: number
}

export interface GrantsTable {
  version: number
  plugins: Record<string, PluginGrantRecord>
}

export interface EffectivePluginPolicy {
  pluginId: string
  trusted: boolean
  capabilities: ReadonlySet<string>
  events: ReadonlySet<string>
  commands: ReadonlySet<string>
  deniedCapabilities: string[]
  deniedEvents: string[]
  deniedCommands: string[]
}

const DEFAULT_BUILTIN_COMMANDS = [
  'plugin_get_config',
  'plugin_set_config',
  'message_read',
  'router_dispatch',
  'router_dispatch_stream',
  'health_check',
]

function intersect(requested: string[] | undefined, granted: string[] | undefined): {
  allowed: Set<string>
  denied: string[]
} {
  const req = Array.isArray(requested) ? requested : []
  const allowSet = new Set(Array.isArray(granted) ? granted : [])
  const hasWildcard = allowSet.has('*')
  const allowed = new Set<string>()
  const denied: string[] = []
  for (const item of req) {
    if (hasWildcard || allowSet.has(item)) allowed.add(item)
    else denied.push(item)
  }
  return { allowed, denied }
}

/** 计算有效前端权限（manifest ∩ grants；第三方缺席默认 fail-closed） */
export function resolveDesktopPluginPolicy(
  pluginId: string,
  manifestReq: PluginPermissionRequest,
  grants: GrantsTable | null | undefined,
  opts: { builtin?: boolean } = {},
): EffectivePluginPolicy {
  const grant = grants?.plugins?.[pluginId]
  if (opts.builtin && !grant) {
    return {
      pluginId,
      trusted: true,
      capabilities: new Set(manifestReq.capabilities ?? ['*']),
      events: new Set(manifestReq.events ?? ['*']),
      commands: new Set(manifestReq.commands ?? DEFAULT_BUILTIN_COMMANDS),
      deniedCapabilities: [],
      deniedEvents: [],
      deniedCommands: [],
    }
  }
  // 第三方未批准记录：fail-closed（全部拒绝）
  if (!grant) {
    return {
      pluginId,
      trusted: false,
      capabilities: new Set(),
      events: new Set(),
      commands: new Set(),
      deniedCapabilities: [...(manifestReq.capabilities ?? [])],
      deniedEvents: [...(manifestReq.events ?? [])],
      deniedCommands: [...(manifestReq.commands ?? [])],
    }
  }

  const caps = intersect(manifestReq.capabilities, grant.capabilities)
  const evs = intersect(manifestReq.events, grant.events)
  const cmds = intersect(manifestReq.commands, grant.commands)
  return {
    pluginId,
    trusted: false,
    capabilities: caps.allowed,
    events: evs.allowed,
    commands: cmds.allowed,
    deniedCapabilities: caps.denied,
    deniedEvents: evs.denied,
    deniedCommands: cmds.denied,
  }
}

/** 为单个插件构造绑定 `pluginId` 的受控 HostApi（未授权动作直接拒绝） */
export function createScopedPluginHostApi(
  policy: EffectivePluginPolicy,
  bridges: {
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
    listen: (event: string, handler: (payload: unknown) => void) => Promise<() => void>
  },
) {
  const hasCap = (cap: string) => policy.capabilities.has('*') || policy.capabilities.has(cap)
  const hasCmd = (cmd: string) => policy.commands.has('*') || policy.commands.has(cmd)
  const hasEv = (ev: string) => policy.events.has('*') || policy.events.has(ev)

  return {
    pluginId: policy.pluginId,
    policy,
    async dispatch(target: string, payload: Record<string, unknown> = {}): Promise<unknown> {
      if (!hasCap(target)) {
        throw new Error(`Plugin "${policy.pluginId}" is not granted capability "${target}"`)
      }
      return bridges.invoke('router_dispatch', { req: { target, payload } })
    },
    async invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
      if (!hasCmd(cmd)) {
        throw new Error(`Plugin "${policy.pluginId}" is not granted command "${cmd}"`)
      }
      return bridges.invoke(cmd, args)
    },
    async listen(event: string, handler: (payload: unknown) => void): Promise<() => void> {
      if (!hasEv(event)) {
        throw new Error(`Plugin "${policy.pluginId}" is not granted event "${event}"`)
      }
      return bridges.listen(event, handler)
    },
  }
}
