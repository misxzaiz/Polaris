import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockTransportInvoke = vi.fn()
vi.mock('@/services/transport', () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => mockTransportInvoke(cmd, args),
}))

import { callGitCap } from './gitCap'

describe('callGitCap (W5-D4 explicit cap.git client)', () => {
  beforeEach(() => {
    mockTransportInvoke.mockReset()
  })

  it('dispatches cap.git action through router_dispatch and unwraps result', async () => {
    mockTransportInvoke.mockResolvedValue({
      msgId: 'm1',
      ok: true,
      result: { branch: 'main' },
      error: null,
      trace: 't1',
    })
    const res = await callGitCap<{ branch: string }>('get_status', { workspacePath: '/repo' })
    expect(res).toEqual({ branch: 'main' })
    expect(mockTransportInvoke).toHaveBeenCalledWith('router_dispatch', {
      req: {
        target: 'cap.git',
        payload: { action: 'get_status', workspacePath: '/repo' },
      },
    })
  })

  it('throws parsed GitCapError when cap.git returns ok=false', async () => {
    mockTransportInvoke.mockResolvedValue({
      msgId: 'm2',
      ok: false,
      result: null,
      error: 'Not a git repository',
      errorDetail: { kind: 'not_a_repo', retryable: false },
      trace: 't2',
    })
    await expect(callGitCap('get_status', { workspacePath: '/bad' })).rejects.toThrow(/Not a git repository/)
  })
})
