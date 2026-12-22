/**
 * 显式 `cap.git` 能力分发客户端（W5-D4）：
 * 生产代码全部显式经 `callGitCap(action, args)` 调用 `router_dispatch(cap.git)`，
 * 彻底移除 `services/transport/index.ts` 中的 `cmd.startsWith('git_')` 隐式魔法拦截器。
 */
import { invoke } from '@/services/transport'
import { parseReplyError, type ReplyErrorDetail } from '@/services/transport/replyError'

interface CapDispatchResponse {
  msgId: string
  ok: boolean
  result: unknown
  error: string | null
  errorDetail?: ReplyErrorDetail | null
  trace: string
}

export async function callGitCap<T>(
  action: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const cleanAction = action.startsWith('git_') ? action.slice(4) : action
  const res = await invoke<CapDispatchResponse>('router_dispatch', {
    req: {
      target: 'cap.git',
      payload: { action: cleanAction, ...(args ?? {}) },
    },
  })
  if (!res || typeof res !== 'object') {
    throw new Error(`cap.git ${cleanAction}:empty response`)
  }
  if (!res.ok) {
    throw parseReplyError(res.error || `cap.git ${cleanAction} failed`, res.errorDetail)
  }
  return res.result as T
}
