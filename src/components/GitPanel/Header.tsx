/**
 * Git 面板顶部状态栏
 *
 * 包含：分支选择器、同步状态、刷新、Push/Pull、更多菜单
 */

import { useState, useCallback, useRef, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import {
  RefreshCw,
  Upload,
  Download,
  ArrowUp,
  ArrowDown,
  AlertTriangle,
  GitBranch,
  MoreHorizontal,
  History,
  Archive,
  Tag,
  FileX,
  Loader2,
  ChevronDown,
  Check,
} from 'lucide-react'
import { invoke } from '@tauri-apps/api/core'
import { BranchSelector } from './BranchSelector'
import { Button } from '@/components/Common/Button'
import { DropdownMenu } from '@/components/Common/DropdownMenu'
import { useGitStore } from '@/stores/gitStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { cn } from '@/utils/cn'

interface HeaderProps {
  onOpenHistory: () => void
  onOpenBranchManager: () => void
  onOpenStash: () => void
  onOpenTags: () => void
  onOpenGitignore: () => void
}

type PushState =
  | { type: 'idle' }
  | { type: 'confirming_upstream'; branch: string; error?: string }
  | { type: 'confirming_force'; branch: string; error: string }
  | { type: 'pushing' }

type PullState =
  | { type: 'idle' }
  | { type: 'confirming'; message: string }
  | { type: 'pulling' }

export function Header({
  onOpenHistory,
  onOpenBranchManager,
  onOpenStash,
  onOpenTags,
  onOpenGitignore,
}: HeaderProps) {
  const { t } = useTranslation('git')

  const status = useGitStore((s) => s.status)
  const isLoading = useGitStore((s) => s.isLoading)
  const refreshStatus = useGitStore((s) => s.refreshStatus)
  const push = useGitStore((s) => s.push)
  const getRemotes = useGitStore((s) => s.getRemotes)
  const remotes = useGitStore((s) => s.remotes)

  const currentWorkspace = useWorkspaceStore((s) => {
    const { workspaces, currentWorkspaceId } = s
    return workspaces.find((w) => w.id === currentWorkspaceId) || null
  })

  const [isPushing, setIsPushing] = useState(false)
  const [isPulling, setIsPulling] = useState(false)
  const [pushState, setPushState] = useState<PushState>({ type: 'idle' })
  const [pullState, setPullState] = useState<PullState>({ type: 'idle' })
  const [error, setError] = useState<string | null>(null)
  const [selectedRemote, setSelectedRemote] = useState<string>('origin')
  const [showRemoteSelector, setShowRemoteSelector] = useState(false)

  const handleRefresh = useCallback(() => {
    if (currentWorkspace) {
      refreshStatus(currentWorkspace.path)
    }
  }, [currentWorkspace, refreshStatus])

  const handlePush = useCallback(async () => {
    if (!currentWorkspace || !status?.branch) return

    setError(null)

    try {
      await getRemotes(currentWorkspace.path)
    } catch {
      // ignore
    }

    const currentRemotes = useGitStore.getState().remotes
    if (!currentRemotes.some((r) => r.name === selectedRemote)) {
      setError(t('errors.noRemote', { name: selectedRemote }))
      return
    }

    await doPush(status.branch, false)
  }, [currentWorkspace, status?.branch, getRemotes, selectedRemote, t])

  const doPush = useCallback(
    async (branch: string, force: boolean) => {
      if (!currentWorkspace) return

      setIsPushing(true)
      setPushState({ type: 'pushing' })
      setError(null)

      try {
        const result = await push(currentWorkspace.path, branch, selectedRemote, force, false)

        if (result.success) {
          setPushState({ type: 'idle' })
        } else if (result.needsUpstream) {
          setPushState({ type: 'confirming_upstream', branch, error: result.error || '' })
        } else if (result.rejected) {
          setPushState({ type: 'confirming_force', branch, error: result.error || '' })
        } else {
          setError(`${t('errors.pushFailed')}: ${result.error}`)
          setPushState({ type: 'idle' })
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err)
        setError(`${t('errors.pushFailed')}: ${errorMsg}`)
        setPushState({ type: 'idle' })
      } finally {
        setIsPushing(false)
      }
    },
    [currentWorkspace, push, selectedRemote, t]
  )

  const handleSetUpstreamAndPush = useCallback(async () => {
    if (pushState.type !== 'confirming_upstream' || !currentWorkspace) return

    setIsPushing(true)
    try {
      const result = await push(currentWorkspace.path, pushState.branch, selectedRemote, false, true)
      if (result.success) {
        setPushState({ type: 'idle' })
      } else {
        setError(`${t('errors.pushFailed')}: ${result.error}`)
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      setError(`${t('errors.pushFailed')}: ${errorMsg}`)
    } finally {
      setIsPushing(false)
    }
  }, [pushState, currentWorkspace, push, selectedRemote, t])

  const handleForcePush = useCallback(async () => {
    if (pushState.type !== 'confirming_force') return
    await doPush(pushState.branch, true)
  }, [pushState, doPush])

  const handlePull = useCallback(async () => {
    if (!currentWorkspace) return

    setError(null)
    setIsPulling(true)
    setPullState({ type: 'pulling' })

    try {
      const result = await invoke<{ success: boolean; fastForward: boolean; message?: string }>(
        'git_pull',
        {
          workspacePath: currentWorkspace.path,
          remoteName: 'origin',
          branchName: status?.branch || null,
        }
      )

      if (!result.success && result.message) {
        if (result.message.includes('conflict')) {
          setPullState({ type: 'confirming', message: result.message })
        } else {
          setError(`${t('errors.pullFailed')}: ${result.message}`)
          setPullState({ type: 'idle' })
        }
      } else {
        await refreshStatus(currentWorkspace.path)
        setPullState({ type: 'idle' })
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)

      if (errorMsg.includes('conflict')) {
        setPullState({ type: 'confirming', message: errorMsg })
      } else {
        setError(`${t('errors.pullFailed')}: ${errorMsg}`)
        setPullState({ type: 'idle' })
      }
    } finally {
      setIsPulling(false)
    }
  }, [currentWorkspace, status?.branch, refreshStatus, t])

  // 远程选择器点击外部关闭
  const remoteSelectorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (remoteSelectorRef.current && !remoteSelectorRef.current.contains(event.target as Node)) {
        setShowRemoteSelector(false)
      }
    }
    if (showRemoteSelector) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [showRemoteSelector])

  const isOperating = isLoading || isPushing || isPulling

  const moreMenuItems = [
    {
      key: 'history',
      label: t('tabs.history'),
      icon: <History size={14} />,
      onClick: onOpenHistory,
    },
    {
      key: 'branch',
      label: t('tabs.branch'),
      icon: <GitBranch size={14} />,
      onClick: onOpenBranchManager,
    },
    {
      key: 'stash',
      label: t('tabs.stash'),
      icon: <Archive size={14} />,
      onClick: onOpenStash,
    },
    {
      key: 'tags',
      label: t('tabs.tags'),
      icon: <Tag size={14} />,
      onClick: onOpenTags,
    },
    {
      key: 'gitignore',
      label: t('tabs.gitignore'),
      icon: <FileX size={14} />,
      onClick: onOpenGitignore,
    },
  ]

  return (
    <>
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border-subtle shrink-0">
        {/* 分支选择器 */}
        <BranchSelector />

        {/* 同步状态 */}
        {status?.ahead && status.ahead > 0 && (
          <span className="flex items-center gap-0.5 text-xs text-primary" title={t('aheadRemote')}>
            <ArrowUp size={12} />
            {status.ahead}
          </span>
        )}
        {status?.behind && status.behind > 0 && (
          <span className="flex items-center gap-0.5 text-xs text-warning" title={t('behindRemote')}>
            <ArrowDown size={12} />
            {status.behind}
          </span>
        )}

        <div className="flex-1" />

        {/* 刷新 */}
        <button
          onClick={handleRefresh}
          disabled={isOperating}
          className="p-1.5 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors disabled:opacity-50"
          title={t('refreshStatus')}
        >
          <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} />
        </button>

        {/* Pull */}
        <Button
          size="sm"
          variant="secondary"
          onClick={handlePull}
          disabled={isOperating || !currentWorkspace}
          className="px-2"
          title={t('actions.pull')}
        >
          <Download size={14} />
        </Button>

        {/* 远程选择器 - 仅当有多个远程时显示 */}
        {remotes.length > 1 && (
          <div className="relative" ref={remoteSelectorRef}>
            <button
              onClick={() => setShowRemoteSelector(!showRemoteSelector)}
              className="flex items-center gap-1 px-2 py-1 text-xs text-text-secondary hover:text-text-primary hover:bg-background-hover rounded transition-colors"
              title={t('remote.selectRemote')}
            >
              {selectedRemote}
              <ChevronDown size={12} />
            </button>
            {showRemoteSelector && (
              <div className="absolute right-0 z-50 w-36 py-1 mt-1 bg-background-elevated border border-border rounded-lg shadow-lg">
                {remotes.map((remote) => (
                  <button
                    key={remote.name}
                    onClick={() => {
                      setSelectedRemote(remote.name)
                      setShowRemoteSelector(false)
                    }}
                    className={cn(
                      'flex items-center gap-2 w-full px-2 py-1.5 text-xs transition-colors',
                      remote.name === selectedRemote
                        ? 'bg-primary/10 text-primary'
                        : 'hover:bg-background-hover text-text-primary'
                    )}
                  >
                    {remote.name === selectedRemote ? (
                      <Check size={12} className="shrink-0" />
                    ) : (
                      <span className="w-3" />
                    )}
                    <span className="truncate">{remote.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Push */}
        <Button
          size="sm"
          variant="secondary"
          onClick={handlePush}
          disabled={isOperating || !currentWorkspace || !status?.branch}
          className="px-2"
          title={t('actions.push')}
        >
          {isPushing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
        </Button>

        {/* 更多菜单 */}
        <DropdownMenu
          trigger={
            <button
              className="p-1.5 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors"
              title={t('more')}
            >
              <MoreHorizontal size={14} />
            </button>
          }
          align="right"
          items={moreMenuItems}
        />
      </div>

      {/* 错误提示 */}
      {error && (
        <div className="px-3 py-2 text-xs text-danger bg-danger/10 border-b border-danger/20">
          {error}
        </div>
      )}

      {/* Push upstream 确认弹窗 */}
      {pushState.type === 'confirming_upstream' && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background-elevated rounded-xl p-6 w-full max-w-md border border-border shadow-lg">
            <div className="flex items-start gap-3 mb-4">
              <GitBranch size={20} className="text-primary shrink-0 mt-0.5" />
              <div>
                <h2 className="text-lg font-semibold text-text-primary mb-1">
                  {t('push.setUpstream')}
                </h2>
                <p className="text-sm text-text-secondary">
                  {t('push.setUpstreamDesc', { branch: pushState.branch })}
                </p>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setPushState({ type: 'idle' })}
                disabled={isPushing}
                className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary hover:bg-background-hover rounded-lg transition-colors disabled:opacity-50"
              >
                {t('cancel', { ns: 'common' })}
              </button>
              <button
                onClick={handleSetUpstreamAndPush}
                disabled={isPushing}
                className="px-4 py-2 text-sm text-white bg-primary hover:bg-primary/90 rounded-lg transition-colors disabled:opacity-50"
              >
                {isPushing ? (
                  <RefreshCw size={14} className="animate-spin" />
                ) : (
                  t('push.setUpstreamAndPush')
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Push force 确认弹窗 */}
      {pushState.type === 'confirming_force' && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background-elevated rounded-xl p-6 w-full max-w-md border border-border shadow-lg">
            <div className="flex items-start gap-3 mb-4">
              <AlertTriangle size={20} className="text-danger shrink-0 mt-0.5" />
              <div>
                <h2 className="text-lg font-semibold text-text-primary mb-1">
                  {t('push.rejected')}
                </h2>
                <p className="text-sm text-text-secondary">{t('push.forceConfirm')}</p>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setPushState({ type: 'idle' })}
                disabled={isPushing}
                className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary hover:bg-background-hover rounded-lg transition-colors disabled:opacity-50"
              >
                {t('cancel', { ns: 'common' })}
              </button>
              <button
                onClick={handleForcePush}
                disabled={isPushing}
                className="px-4 py-2 text-sm text-white bg-danger hover:bg-danger/90 rounded-lg transition-colors disabled:opacity-50"
              >
                {isPushing ? (
                  <RefreshCw size={14} className="animate-spin" />
                ) : (
                  t('push.forcePush')
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pull 冲突弹窗 */}
      {pullState.type === 'confirming' && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background-elevated rounded-xl p-6 w-full max-w-md border border-border shadow-lg">
            <div className="flex items-start gap-3 mb-4">
              <AlertTriangle size={20} className="text-warning shrink-0 mt-0.5" />
              <div>
                <h2 className="text-lg font-semibold text-text-primary mb-1">
                  {t('pull.conflict')}
                </h2>
                <p className="text-sm text-text-secondary whitespace-pre-wrap">
                  {pullState.message}
                </p>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                onClick={() => setPullState({ type: 'idle' })}
                className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary hover:bg-background-hover rounded-lg transition-colors"
              >
                {t('close', { ns: 'common' })}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
