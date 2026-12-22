import { describe, it, expect, vi } from 'vitest'
import { rewriteReactImports } from './reactImportRewrite'
import { resolveDesktopPluginPolicy, createScopedPluginHostApi } from './policy'
import { PluginContributionMap } from './contributionRegistry'
import { buildSandboxedSrcDoc } from './SandboxedPluginFrame'

describe('Wave 4 Desktop plugin modernization', () => {
  it('W4-DP1: rewrites react, react/jsx-runtime, and react-dom imports without touching string templates', () => {
    const src = [
      `import React, { useReducer } from "react";`,
      `import { createPortal } from 'react-dom';`,
      `import { createRoot } from "react-dom/client";`,
      `const tpl = 'import x from "react-dom";';`,
    ].join('\n')
    const out = rewriteReactImports(src, 'blob:react', 'blob:react-dom')
    expect(out).toContain('from "blob:react"')
    expect(out).toContain("from 'blob:react-dom'")
    expect(out).toContain('from "blob:react-dom"')
    expect(out).toContain(`const tpl = 'import x from "react-dom";'`)
  })

  it('W4-DP2: enforces manifest ∩ grants and fails closed for unapproved third-party plugins', async () => {
    const req = { capabilities: ['cap.kv', 'cap.bash'], events: ['chat-event'], commands: ['router_dispatch'] }
    const unapproved = resolveDesktopPluginPolicy('ext.untrusted', req, null, { builtin: false })
    expect(unapproved.capabilities.size).toBe(0)
    expect(unapproved.deniedCapabilities).toEqual(['cap.kv', 'cap.bash'])

    const grants = {
      version: 1,
      plugins: {
        'ext.demo': { capabilities: ['cap.kv'], events: [], commands: ['router_dispatch'] },
      },
    }
    const policy = resolveDesktopPluginPolicy('ext.demo', req, grants)
    expect(policy.capabilities.has('cap.kv')).toBe(true)
    expect(policy.capabilities.has('cap.bash')).toBe(false)
    expect(policy.deniedCapabilities).toEqual(['cap.bash'])

    const invoke = vi.fn().mockResolvedValue({ ok: true })
    const api = createScopedPluginHostApi(policy, { invoke, listen: vi.fn() })
    await api.dispatch('cap.kv', { action: 'get' })
    expect(invoke).toHaveBeenCalledTimes(1)
    await expect(api.dispatch('cap.bash', { action: 'run' })).rejects.toThrow(/not granted/)
  })

  it('W4-DP3: orders contributions by requires topology and unregisters atomically by pluginId', () => {
    const map = new PluginContributionMap<string>()
    map.register('b', 'p2', 'val-b', { order: 10, requires: ['a'] })
    map.register('a', 'p1', 'val-a', { order: 20 })
    map.register('c', 'p2', 'val-c', { order: 30 })
    expect(map.listOrdered().map((e) => e.id)).toEqual(['a', 'b', 'c'])
    expect(map.unregisterByPlugin('p2').sort()).toEqual(['b', 'c'])
    expect(map.keys()).toEqual(['a'])
  })

  it('W4-DP4: injects strict CSP and window.polaris bridge into sandboxed srcDoc', () => {
    const doc = buildSandboxedSrcDoc('<html><head><title>x</title></head><body>hi</body></html>')
    expect(doc).toContain("connect-src 'none'")
    expect(doc).toContain('window.polaris=')
  })
})
