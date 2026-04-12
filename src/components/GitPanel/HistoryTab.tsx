/**
 * 提交历史组件
 *
 * 显示 Git 提交历史列表，支持滚动加载更多
 * 初始加载20条，滚动到底部时自动加载更多
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { GitCommit, User, Clock, RefreshCw, Loader2, ChevronDown, Cherry, Undo2, AlertTriangle, Copy } from 'lucide-react'
import { useGitStore } from '@/stores/gitStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useToastStore } from '@/stores/toastStore'
import type { GitCommit as GitCommitType, GitCherryPickResult, GitRevertResult, GitCommitFile } from '@/types/git'

const PAGE_SIZE = 20

interface HistoryTabProps {
  targetCommitSha?: string | null
  onCommitSelected?: () => void
}

export function HistoryTab({ targetCommitSha, onCommitSelected }: HistoryTabProps) {
  const { t } = useTranslation('git')
  const [commits, setCommits] = useState<GitCommitType[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedCommit, setSelectedCommit] = useState<GitCommitType | null>(null)
  const [hasMore, setHasMore] = useState(true)
  const [totalCount, setTotalCount] = useState(0)

  // Cherry-pick / Revert 状态
  const [showCherryPickDialog, setShowCherryPickDialog] = useState(false)
  const [showRevertDialog, setShowRevertDialog] = useState(false)
  const [commitToProcess, setCommitToProcess] = useState<GitCommitType | null>(null)
  const [isProcessing, setIsProcessing] = useState(false)
  const [conflictResult, setConflictResult] = useState<GitCherryPickResult | GitRevertResult | null>(null)
  const [processingType, setProcessingType] = useState<'cherry-pick' | 'revert' | null>(null)

  // 提交详情状态
  const [commitFiles, setCommitFiles] = useState<GitCommitFile[]>([])
  const [isLoadingFiles, setIsLoadingFiles] = useState(false)

  const scrollContainerRef = useRef<HTMLDivElement>(null)

  const getLog = useGitStore((s) => s.getLog)
  const getCommitChanges = useGitStore((s) => s.getCommitChanges)
  const cherryPick = useGitStore((s) => s.cherryPick)
  const cherryPickAbort = useGitStore((s) => s.cherryPickAbort)
  const cherryPickContinue = useGitStore((s) => s.cherryPickContinue)
  const revert = useGitStore((s) => s.revert)
  const revertAbort = useGitStore((s) => s.revertAbort)
  const revertContinue = useGitStore((s) => s.revertContinue)
  const status = useGitStore((s) => s.status)
  const toast = useToastStore()
  const currentWorkspace = useWorkspaceStore((s) => {
    const { workspaces, currentWorkspaceId } = s
    return workspaces.find(w => w.id === currentWorkspaceId) || null
  })

  // 加载提交历史（初始）
  const loadCommits = useCallback(async () => {
    if (!currentWorkspace) {
      setError(t('errors.noWorkspace'))
      return
    }

    setIsLoading(true)
    setError(null)
    setHasMore(true)

    try {
      console.log('[HistoryTab] Loading commits from:', currentWorkspace.path)
      const result = await getLog(currentWorkspace.path, PAGE_SIZE, 0)
      console.log('[HistoryTab] Loaded commits:', result.length)

      if (result.length === 0) {
        setCommits([])
        setHasMore(false)
        setTotalCount(0)
      } else {
        setCommits(result)
        // 如果返回数量小于请求数量，说明没有更多了
        setHasMore(result.length === PAGE_SIZE)
        setTotalCount(result.length)
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      setError(errorMsg)
      console.error('[HistoryTab] Failed to load commits:', errorMsg)
    } finally {
      setIsLoading(false)
    }
  }, [currentWorkspace, getLog, t])

  // 加载更多提交
  const loadMoreCommits = useCallback(async () => {
    if (!currentWorkspace || isLoadingMore || !hasMore) return

    setIsLoadingMore(true)

    try {
      const skip = commits.length
      const result = await getLog(currentWorkspace.path, PAGE_SIZE, skip)

      if (result.length === 0) {
        setHasMore(false)
      } else {
        setCommits(prev => [...prev, ...result])
        setTotalCount(prev => prev + result.length)
        // 如果返回数量小于请求数量，说明没有更多了
        setHasMore(result.length === PAGE_SIZE)
      }
    } catch (err) {
      console.error('[HistoryTab] Failed to load more commits:', err)
    } finally {
      setIsLoadingMore(false)
    }
  }, [currentWorkspace, commits.length, isLoadingMore, hasMore, getLog])

  // 滚动加载更多
  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container || isLoadingMore || !hasMore) return

    const { scrollTop, scrollHeight, clientHeight } = container
    // 距离底部100px时加载更多
    if (scrollHeight - scrollTop - clientHeight < 100) {
      loadMoreCommits()
    }
  }, [isLoadingMore, hasMore, loadMoreCommits])

  // 初始加载
  useEffect(() => {
    loadCommits()
  }, [loadCommits])

  // 处理从 Blame 跳转
  useEffect(() => {
    if (targetCommitSha && commits.length > 0) {
      const targetCommit = commits.find(c => c.sha === targetCommitSha || c.sha.startsWith(targetCommitSha))
      if (targetCommit) {
        setSelectedCommit(targetCommit)
        onCommitSelected?.()
      }
    }
  }, [targetCommitSha, commits, onCommitSelected])

  // 加载选中提交的变更文件列表
  useEffect(() => {
    if (!selectedCommit || !currentWorkspace) {
      setCommitFiles([])
      return
    }

    const loadCommitFiles = async () => {
      setIsLoadingFiles(true)
      try {
        const files = await getCommitChanges(currentWorkspace.path, selectedCommit.sha)
        setCommitFiles(files)
      } catch (err) {
        console.error('[HistoryTab] Failed to load commit files:', err)
        setCommitFiles([])
      } finally {
        setIsLoadingFiles(false)
      }
    }

    loadCommitFiles()
  }, [selectedCommit, currentWorkspace, getCommitChanges])

  // 格式化时间
  const formatTime = (timestamp: number) => {
    const date = new Date(timestamp * 1000)
    const now = new Date()
    const diffMs = now.getTime() - date.getTime()
    const diffMins = Math.floor(diffMs / 60000)
    const diffHours = Math.floor(diffMs / 3600000)
    const diffDays = Math.floor(diffMs / 86400000)

    if (diffMins < 1) return t('history.justNow')
    if (diffMins < 60) return t('history.minutesAgo', { count: diffMins })
    if (diffHours < 24) return t('history.hoursAgo', { count: diffHours })
    if (diffDays < 7) return t('history.daysAgo', { count: diffDays })
    return date.toLocaleDateString()
  }

  // 手动刷新
  const handleRefresh = useCallback(() => {
    loadCommits()
  }, [loadCommits])

  // 打开 Cherry-pick 对话框
  const openCherryPickDialog = useCallback((commit: GitCommitType, e?: React.MouseEvent) => {
    e?.stopPropagation()
    setCommitToProcess(commit)
    setShowCherryPickDialog(true)
  }, [])

  // 打开 Revert 对话框
  const openRevertDialog = useCallback((commit: GitCommitType, e?: React.MouseEvent) => {
    e?.stopPropagation()
    setCommitToProcess(commit)
    setShowRevertDialog(true)
  }, [])

  // 执行 Cherry-pick
  const handleCherryPick = useCallback(async () => {
    if (!currentWorkspace || !commitToProcess) return

    setIsProcessing(true)
    setProcessingType('cherry-pick')
    try {
      const result = await cherryPick(currentWorkspace.path, commitToProcess.sha)
      if (result.success) {
        toast.success(t('cherryPick.success'))
        setShowCherryPickDialog(false)
        setCommitToProcess(null)
        await loadCommits()
      } else if (result.hasConflicts) {
        setConflictResult(result)
        toast.warning(t('cherryPick.conflicts'))
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      toast.error(t('cherryPick.failed', { error: errorMsg }))
    } finally {
      setIsProcessing(false)
    }
  }, [currentWorkspace, commitToProcess, cherryPick, toast, t, loadCommits])

  // 执行 Revert
  const handleRevert = useCallback(async () => {
    if (!currentWorkspace || !commitToProcess) return

    setIsProcessing(true)
    setProcessingType('revert')
    try {
      const result = await revert(currentWorkspace.path, commitToProcess.sha)
      if (result.success) {
        toast.success(t('revert.success'))
        setShowRevertDialog(false)
        setCommitToProcess(null)
        await loadCommits()
      } else if (result.hasConflicts) {
        setConflictResult(result)
        toast.warning(t('revert.conflicts'))
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      toast.error(t('revert.failed', { error: errorMsg }))
    } finally {
      setIsProcessing(false)
    }
  }, [currentWorkspace, commitToProcess, revert, toast, t, loadCommits])

  // 中止操作
  const handleAbort = useCallback(async () => {
    if (!currentWorkspace || !processingType) return

    setIsProcessing(true)
    try {
      if (processingType === 'cherry-pick') {
        await cherryPickAbort(currentWorkspace.path)
        toast.info(t('cherryPick.aborted'))
      } else {
        await revertAbort(currentWorkspace.path)
        toast.info(t('revert.aborted'))
      }
      setConflictResult(null)
      setProcessingType(null)
      setShowCherryPickDialog(false)
      setShowRevertDialog(false)
      setCommitToProcess(null)
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      const key = processingType === 'cherry-pick' ? 'cherryPick.abortFailed' : 'revert.abortFailed'
      toast.error(t(key, { error: errorMsg }))
    } finally {
      setIsProcessing(false)
    }
  }, [currentWorkspace, processingType, cherryPickAbort, revertAbort, toast, t])

  // 继续操作
  const handleContinue = useCallback(async () => {
    if (!currentWorkspace || !processingType) return

    setIsProcessing(true)
    try {
      if (processingType === 'cherry-pick') {
        const result = await cherryPickContinue(currentWorkspace.path)
        if (result.success) {
          toast.success(t('cherryPick.success'))
          setConflictResult(null)
          setProcessingType(null)
          setShowCherryPickDialog(false)
          setCommitToProcess(null)
          await loadCommits()
        } else if (result.hasConflicts) {
          setConflictResult(result)
          toast.error(t('cherryPick.stillConflicts'))
        }
      } else {
        const result = await revertContinue(currentWorkspace.path)
        if (result.success) {
          toast.success(t('revert.success'))
          setConflictResult(null)
          setProcessingType(null)
          setShowRevertDialog(false)
          setCommitToProcess(null)
          await loadCommits()
        } else if (result.hasConflicts) {
          setConflictResult(result)
          toast.error(t('revert.stillConflicts'))
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      const key = processingType === 'cherry-pick' ? 'cherryPick.continueFailed' : 'revert.continueFailed'
      toast.error(t(key, { error: errorMsg }))
    } finally {
      setIsProcessing(false)
    }
  }, [currentWorkspace, processingType, cherryPickContinue, revertContinue, toast, t, loadCommits])

  // 复制 SHA
  const handleCopySha = useCallback((commit: GitCommitType, e?: React.MouseEvent) => {
    e?.stopPropagation()
    navigator.clipboard.writeText(commit.sha)
    toast.success(t('remote.copied', { ns: 'git' }))
  }, [toast, t])

  return (
    <div className="flex flex-col min-h-0">
      {/* 标题栏 */}
      <div className="px-4 py-2 border-b border-border-subtle flex items-center justify-between">
        <span className="text-sm font-medium text-text-primary">
          {t('history.title')}
          {totalCount > 0 && (
            <span className="ml-2 text-xs text-text-tertiary">({totalCount}+)</span>
          )}
        </span>
        <button
          onClick={handleRefresh}
          disabled={isLoading}
          className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors disabled:opacity-50"
          title={t('refresh', { ns: 'common' })}
        >
          <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* 错误提示 */}
      {error && (
        <div className="px-4 py-2 text-xs text-danger bg-danger/10 border-b border-danger/20">
          {error}
        </div>
      )}

      {/* 提交列表 */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto min-h-0"
      >
        {isLoading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 size={20} className="animate-spin text-text-tertiary" />
          </div>
        ) : commits.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-text-tertiary">
            <GitCommit size={24} className="mb-2 opacity-50" />
            <span className="text-sm">{t('history.noCommits')}</span>
          </div>
        ) : (
          <>
            {commits.map((commit) => (
              <div
                key={commit.sha}
                onClick={() => setSelectedCommit(commit)}
                className={`group px-4 py-3 cursor-pointer hover:bg-background-hover transition-colors border-b border-border-subtle ${
                  selectedCommit?.sha === commit.sha ? 'bg-primary/5' : ''
                }`}
              >
                <div className="flex items-start gap-3">
                  <div className="flex-shrink-0 w-6 h-6 rounded-full bg-primary/10 flex items-center justify-center">
                    <GitCommit size={12} className="text-primary" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-mono text-text-tertiary bg-background-surface px-1.5 py-0.5 rounded">
                        {commit.shortSha}
                      </span>
                    </div>
                    <div className="text-sm text-text-primary font-medium truncate mb-1">
                      {commit.message.split('\n')[0]}
                    </div>
                    <div className="flex items-center gap-3 text-xs text-text-tertiary">
                      <span className="flex items-center gap-1">
                        <User size={10} />
                        {commit.author}
                      </span>
                      <span className="flex items-center gap-1">
                        <Clock size={10} />
                        {formatTime(commit.timestamp)}
                      </span>
                    </div>
                  </div>
                  {/* Hover 操作按钮 */}
                  <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                    <button
                      onClick={(e) => openCherryPickDialog(commit, e)}
                      disabled={isProcessing}
                      className="p-1 text-text-tertiary hover:text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50"
                      title={t('cherryPick.button')}
                    >
                      <Cherry size={14} />
                    </button>
                    <button
                      onClick={(e) => openRevertDialog(commit, e)}
                      disabled={isProcessing}
                      className="p-1 text-text-tertiary hover:text-warning hover:bg-warning/10 rounded transition-colors disabled:opacity-50"
                      title={t('revert.button')}
                    >
                      <Undo2 size={14} />
                    </button>
                    <button
                      onClick={(e) => handleCopySha(commit, e)}
                      className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors"
                      title={t('remote.copyUrl')}
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                </div>
              </div>
            ))}

            {/* 加载更多提示 */}
            {isLoadingMore && (
              <div className="flex items-center justify-center py-3 text-text-tertiary">
                <Loader2 size={14} className="animate-spin mr-2" />
                <span className="text-xs">加载更多...</span>
              </div>
            )}

            {hasMore && !isLoadingMore && (
              <div className="flex items-center justify-center py-3 text-text-tertiary">
                <ChevronDown className="w-4 h-4 animate-bounce mr-2" />
                <span className="text-xs">向下滚动加载更多</span>
              </div>
            )}

            {!hasMore && commits.length > 0 && (
              <div className="flex items-center justify-center py-3 text-text-tertiary">
                <span className="text-xs">已加载全部 {commits.length} 条提交</span>
              </div>
            )}
          </>
        )}
      </div>

      {/* 选中提交的详情 */}
      {selectedCommit && !showCherryPickDialog && !showRevertDialog && !conflictResult && (
        <div className="border-t border-border-subtle bg-background-surface max-h-80 overflow-hidden flex flex-col">
          {/* 标题栏 */}
          <div className="px-4 py-3 border-b border-border-subtle flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2">
              <span className="text-xs font-mono text-text-tertiary bg-background px-1.5 py-0.5 rounded">
                {selectedCommit.shortSha}
              </span>
              <span className="text-sm font-medium text-text-primary truncate max-w-[200px]">
                {selectedCommit.message.split('\n')[0]}
              </span>
            </div>
            <button
              onClick={() => setSelectedCommit(null)}
              className="text-xs text-text-tertiary hover:text-text-primary"
            >
              {t('close', { ns: 'common' })}
            </button>
          </div>

          {/* 提交信息 */}
          <div className="px-4 py-2 border-b border-border-subtle shrink-0">
            <div className="flex items-center gap-3 text-xs text-text-tertiary">
              <span className="flex items-center gap-1">
                <User size={10} />
                {selectedCommit.author}
              </span>
              <span className="flex items-center gap-1">
                <Clock size={10} />
                {formatTime(selectedCommit.timestamp)}
              </span>
            </div>
            {selectedCommit.message.split('\n').length > 1 && (
              <div className="mt-2 text-xs text-text-secondary whitespace-pre-wrap">
                {selectedCommit.message.split('\n').slice(1).join('\n').trim()}
              </div>
            )}
          </div>

          {/* 变更文件列表 */}
          <div className="flex-1 overflow-y-auto min-h-0">
            <div className="px-4 py-2 text-xs font-medium text-text-tertiary sticky top-0 bg-background-surface">
              {t('history.changedFiles', { count: commitFiles.length })}
              {commitFiles.length > 0 && (
                <span className="ml-2">
                  (+{commitFiles.reduce((sum, f) => sum + f.additions, 0)} -{commitFiles.reduce((sum, f) => sum + f.deletions, 0)})
                </span>
              )}
            </div>

            {isLoadingFiles ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 size={16} className="animate-spin text-text-tertiary" />
              </div>
            ) : commitFiles.length === 0 ? (
              <div className="px-4 py-3 text-xs text-text-tertiary text-center">
                {t('history.noChanges')}
              </div>
            ) : (
              <div className="divide-y divide-border-subtle">
                {commitFiles.map((file, idx) => (
                  <div
                    key={idx}
                    className="px-4 py-2 flex items-center gap-2 hover:bg-background-hover transition-colors"
                  >
                    <span className={`w-4 h-4 flex items-center justify-center text-xs font-medium rounded ${
                      file.status === 'added' ? 'text-success bg-success/10' :
                      file.status === 'deleted' ? 'text-danger bg-danger/10' :
                      file.status === 'renamed' ? 'text-warning bg-warning/10' :
                      'text-primary bg-primary/10'
                    }`}>
                      {file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : file.status === 'renamed' ? 'R' : 'M'}
                    </span>
                    <span className="flex-1 text-xs font-mono text-text-primary truncate">
                      {file.path}
                    </span>
                    <span className="text-xs text-success">
                      {file.additions > 0 ? `+${file.additions}` : ''}
                    </span>
                    <span className="text-xs text-danger">
                      {file.deletions > 0 ? `-${file.deletions}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Cherry-pick 确认对话框 */}
      {showCherryPickDialog && commitToProcess && !conflictResult && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background-elevated rounded-xl p-6 w-full max-w-md border border-border shadow-lg">
            <div className="flex items-start gap-3 mb-4">
              <Cherry size={20} className="text-primary shrink-0 mt-0.5" />
              <div>
                <h2 className="text-lg font-semibold text-text-primary mb-1">
                  {t('cherryPick.title')}
                </h2>
                <p className="text-sm text-text-secondary">
                  {t('cherryPick.confirm')}
                </p>
              </div>
            </div>

            <div className="mb-4 p-3 bg-background rounded-lg border border-border-subtle">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-xs font-mono text-text-tertiary bg-background-surface px-1.5 py-0.5 rounded">
                  {commitToProcess.shortSha}
                </span>
                <span className="text-xs text-text-tertiary">
                  {commitToProcess.author} · {formatTime(commitToProcess.timestamp)}
                </span>
              </div>
              <div className="text-sm text-text-primary">
                {commitToProcess.message.split('\n')[0]}
              </div>
              {status?.branch && (
                <div className="mt-2 text-xs text-text-secondary">
                  🔀 {t('history.currentBranch', { branch: status.branch })}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setShowCherryPickDialog(false)
                  setCommitToProcess(null)
                }}
                disabled={isProcessing}
                className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary hover:bg-background-hover rounded-lg transition-colors disabled:opacity-50"
              >
                {t('cancel', { ns: 'common' })}
              </button>
              <button
                onClick={handleCherryPick}
                disabled={isProcessing}
                className="px-4 py-2 text-sm text-white bg-primary hover:bg-primary/90 rounded-lg transition-colors disabled:opacity-50"
              >
                {isProcessing ? <Loader2 size={14} className="animate-spin" /> : t('cherryPick.button')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Revert 确认对话框 */}
      {showRevertDialog && commitToProcess && !conflictResult && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background-elevated rounded-xl p-6 w-full max-w-md border border-border shadow-lg">
            <div className="flex items-start gap-3 mb-4">
              <Undo2 size={20} className="text-warning shrink-0 mt-0.5" />
              <div>
                <h2 className="text-lg font-semibold text-text-primary mb-1">
                  {t('revert.title')}
                </h2>
                <p className="text-sm text-text-secondary">
                  {t('revert.confirm')}
                </p>
              </div>
            </div>

            <div className="mb-4 p-3 bg-background rounded-lg border border-border-subtle">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-xs font-mono text-text-tertiary bg-background-surface px-1.5 py-0.5 rounded">
                  {commitToProcess.shortSha}
                </span>
                <span className="text-xs text-text-tertiary">
                  {commitToProcess.author} · {formatTime(commitToProcess.timestamp)}
                </span>
              </div>
              <div className="text-sm text-text-primary">
                {commitToProcess.message.split('\n')[0]}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setShowRevertDialog(false)
                  setCommitToProcess(null)
                }}
                disabled={isProcessing}
                className="px-4 py-2 text-sm text-text-secondary hover:text-text-primary hover:bg-background-hover rounded-lg transition-colors disabled:opacity-50"
              >
                {t('cancel', { ns: 'common' })}
              </button>
              <button
                onClick={handleRevert}
                disabled={isProcessing}
                className="px-4 py-2 text-sm text-white bg-warning hover:bg-warning/90 rounded-lg transition-colors disabled:opacity-50"
              >
                {isProcessing ? <Loader2 size={14} className="animate-spin" /> : t('revert.button')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 冲突对话框 */}
      {conflictResult && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background-elevated rounded-xl p-6 w-full max-w-md border border-border shadow-lg">
            <div className="flex items-start gap-3 mb-4">
              <AlertTriangle size={20} className="text-warning shrink-0 mt-0.5" />
              <div>
                <h2 className="text-lg font-semibold text-text-primary mb-1">
                  {processingType === 'cherry-pick' ? t('cherryPick.conflictTitle') : t('revert.conflictTitle')}
                </h2>
                <p className="text-sm text-text-secondary">
                  {processingType === 'cherry-pick' ? t('cherryPick.conflictDesc') : t('revert.conflictDesc')}
                </p>
              </div>
            </div>

            <div className="mb-4 max-h-40 overflow-y-auto">
              {conflictResult.conflicts.map((file, idx) => (
                <div key={idx} className="px-3 py-2 text-xs font-mono text-text-primary bg-background rounded border border-border-subtle mb-1">
                  📄 {file}
                </div>
              ))}
            </div>

            <div className="mb-4 p-3 bg-info/10 border border-info/20 rounded-lg text-xs text-info">
              💡 在编辑器中解决冲突后，点击"继续"完成操作
            </div>

            <div className="flex justify-end gap-2">
              <button
                onClick={handleAbort}
                disabled={isProcessing}
                className="px-4 py-2 text-sm text-danger hover:bg-danger/10 rounded-lg transition-colors disabled:opacity-50"
              >
                {processingType === 'cherry-pick' ? t('cherryPick.abort') : t('revert.abort')}
              </button>
              <button
                onClick={handleContinue}
                disabled={isProcessing}
                className="px-4 py-2 text-sm text-white bg-primary hover:bg-primary/90 rounded-lg transition-colors disabled:opacity-50"
              >
                {isProcessing ? <Loader2 size={14} className="animate-spin" /> : t('cherryPick.continue')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
