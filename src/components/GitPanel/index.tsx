/**
 * Git 面板主组件（重构版）
 *
 * 新布局：
 * - Header: 分支选择器 + 同步状态 + Push/Pull + 更多菜单
 * - CommitArea: 提交信息输入 + 提交按钮
 * - FileList: 扁平化文件列表
 */

import { useEffect, useState, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { GitPullRequest, X, GitCommit, FolderGit2, Loader2, ChevronLeft, ChevronRight } from 'lucide-react'
import { useGitStore } from '@/stores/gitStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useToastStore } from '@/stores/toastStore'
import { Header } from './Header'
import { CommitArea } from './CommitArea'
import { FileChangesList } from './FileChangesList'
import { HistoryTab } from './HistoryTab'
import { BranchTab } from './BranchTab'
import { StashTab } from './StashTab'
import { TagsTab } from './TagsTab'
import { BlameView } from './BlameView'
import { GitignoreTab } from './GitignoreTab'
import { DiffViewer } from '@/components/Diff/DiffViewer'
import { Button } from '@/components/Common/Button'
import { logger } from '@/utils/logger'
import type { GitFileChange, GitDiffEntry } from '@/types'

type MoreViewType = 'none' | 'history' | 'branch' | 'stash' | 'tags' | 'gitignore'

interface GitPanelProps {
  className?: string
  onOpenDiffInTab?: (diff: GitDiffEntry) => void
}

export function GitPanel({ className = '', onOpenDiffInTab }: GitPanelProps) {
  const { t } = useTranslation('git')
  const {
    status,
    error,
    refreshStatus,
    getWorktreeFileDiff,
    getIndexFileDiff,
    initRepository,
  } = useGitStore()

  const currentWorkspace = useWorkspaceStore((s) => {
    const { workspaces, currentWorkspaceId, viewingWorkspaceId } = s
    const targetId = viewingWorkspaceId || currentWorkspaceId
    return workspaces.find((w) => w.id === targetId) || null
  })
  const toast = useToastStore()

  // 视图状态
  const [moreView, setMoreView] = useState<MoreViewType>('none')
  const [selectedDiff, setSelectedDiff] = useState<GitDiffEntry | null>(null)
  const [isDiffLoading, setIsDiffLoading] = useState(false)
  const [showBlame, setShowBlame] = useState(false)
  const [blameFilePath, setBlameFilePath] = useState<string | null>(null)
  const [targetCommitSha, setTargetCommitSha] = useState<string | null>(null)

  // 初始化仓库状态
  const [isInitializing, setIsInitializing] = useState(false)
  const [showInitPrompt, setShowInitPrompt] = useState(false)
  const [initBranchName, setInitBranchName] = useState('main')

  // 文件选择状态
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())

  // 刷新状态
  useEffect(() => {
    if (currentWorkspace) {
      refreshStatus(currentWorkspace.path)
    }
  }, [currentWorkspace?.path, refreshStatus])

  // 点击文件查看 diff
  const handleFileClick = useCallback(
    async (file: GitFileChange, type: 'staged' | 'unstaged') => {
      if (!currentWorkspace) return

      logger.debug('[GitPanel] handleFileClick:', { filePath: file.path, type })

      setIsDiffLoading(true)
      try {
        const diff =
          type === 'staged'
            ? await getIndexFileDiff(currentWorkspace.path, file.path)
            : await getWorktreeFileDiff(currentWorkspace.path, file.path)

        if (onOpenDiffInTab) {
          onOpenDiffInTab(diff)
        } else {
          setSelectedDiff(diff)
        }
      } catch (err) {
        logger.error('[GitPanel] 获取文件 diff 失败:', err)
        toast.error(t('errors.getDiffFailed'), err instanceof Error ? err.message : String(err))
      } finally {
        setIsDiffLoading(false)
      }
    },
    [currentWorkspace, getIndexFileDiff, getWorktreeFileDiff, onOpenDiffInTab, toast, t]
  )

  // 点击未跟踪文件
  const handleUntrackedFileClick = useCallback(
    async (filePath: string) => {
      if (!currentWorkspace) return

      setIsDiffLoading(true)
      try {
        const diff = await getWorktreeFileDiff(currentWorkspace.path, filePath)

        if (onOpenDiffInTab) {
          onOpenDiffInTab(diff)
        } else {
          setSelectedDiff(diff)
        }
      } catch (err) {
        logger.error('[GitPanel] 获取未跟踪文件 diff 失败:', err)
        toast.error(t('errors.getDiffFailed'), err instanceof Error ? err.message : String(err))
      } finally {
        setIsDiffLoading(false)
      }
    },
    [currentWorkspace, getWorktreeFileDiff, onOpenDiffInTab, toast, t]
  )

  // 关闭 diff
  const handleCloseDiff = useCallback(() => {
    setSelectedDiff(null)
  }, [])

  // 全选/取消全选
  const toggleSelectAll = useCallback(() => {
    if (!status) return

    const allPaths = [
      ...status.staged.map((f) => f.path),
      ...status.unstaged.map((f) => f.path),
      ...status.untracked,
    ]

    setSelectedFiles((prev) => {
      if (prev.size === allPaths.length && allPaths.length > 0) {
        return new Set()
      } else {
        return new Set(allPaths)
      }
    })
  }, [status])

  // 同步 selectedFiles 与实际文件列表（清理已不存在的路径）
  useEffect(() => {
    if (!status) return

    const validPaths = new Set([
      ...status.staged.map((f) => f.path),
      ...status.unstaged.map((f) => f.path),
      ...status.untracked,
    ])

    setSelectedFiles((prev) => {
      const invalidPaths = [...prev].filter((p) => !validPaths.has(p))
      if (invalidPaths.length === 0) return prev

      const next = new Set(prev)
      invalidPaths.forEach((p) => next.delete(p))
      return next
    })
  }, [status])

  // 初始化仓库
  const handleInitRepository = useCallback(async () => {
    if (!currentWorkspace) return

    setIsInitializing(true)
    try {
      await initRepository(currentWorkspace.path, initBranchName)
      setShowInitPrompt(false)
      setInitBranchName('main')
      toast.success(t('init.success'))
    } catch (err) {
      logger.error('[GitPanel] 初始化仓库失败:', err)
      toast.error(t('errors.initFailed'), err instanceof Error ? err.message : String(err))
    } finally {
      setIsInitializing(false)
    }
  }, [currentWorkspace, initBranchName, initRepository, toast, t])

  // 打开 Blame
  const handleOpenBlame = useCallback((filePath: string) => {
    setBlameFilePath(filePath)
    setShowBlame(true)
  }, [])

  // 打开更多视图
  const handleOpenHistory = useCallback(() => setMoreView('history'), [])
  const handleOpenBranchManager = useCallback(() => setMoreView('branch'), [])
  const handleOpenStash = useCallback(() => setMoreView('stash'), [])
  const handleOpenTags = useCallback(() => setMoreView('tags'), [])
  const handleOpenGitignore = useCallback(() => setMoreView('gitignore'), [])
  const handleCloseMoreView = useCallback(() => setMoreView('none'), [])

  // 提交成功后清空选中状态
  const handleCommitSuccess = useCallback(() => {
    setSelectedFiles(new Set())
  }, [])

  // 所有变更文件列表（用于文件导航）
  const allChangedFiles = useMemo(() => {
    if (!status) return []
    return [
      ...status.staged.map((f) => ({ path: f.path, status: f.status, type: 'staged' as const })),
      ...status.unstaged.map((f) => ({ path: f.path, status: f.status, type: 'unstaged' as const })),
      ...status.untracked.map((path) => ({ path, status: 'Untracked' as const, type: 'untracked' as const })),
    ]
  }, [status])

  // 当前文件在列表中的索引
  const currentFileIndex = useMemo(() => {
    if (!selectedDiff) return -1
    return allChangedFiles.findIndex((f) => f.path === selectedDiff.file_path)
  }, [allChangedFiles, selectedDiff])

  // 切换到上一个文件
  const handlePrevFile = useCallback(async () => {
    if (currentFileIndex <= 0 || !currentWorkspace) return
    const prevFile = allChangedFiles[currentFileIndex - 1]
    setIsDiffLoading(true)
    try {
      if (prevFile.type === 'untracked') {
        const diff = await getWorktreeFileDiff(currentWorkspace.path, prevFile.path)
        setSelectedDiff(diff)
      } else {
        const diff =
          prevFile.type === 'staged'
            ? await getIndexFileDiff(currentWorkspace.path, prevFile.path)
            : await getWorktreeFileDiff(currentWorkspace.path, prevFile.path)
        setSelectedDiff(diff)
      }
    } catch (err) {
      logger.error('[GitPanel] 切换到上一个文件失败:', err)
    } finally {
      setIsDiffLoading(false)
    }
  }, [currentFileIndex, allChangedFiles, currentWorkspace, getWorktreeFileDiff, getIndexFileDiff])

  // 切换到下一个文件
  const handleNextFile = useCallback(async () => {
    if (currentFileIndex < 0 || currentFileIndex >= allChangedFiles.length - 1 || !currentWorkspace) return
    const nextFile = allChangedFiles[currentFileIndex + 1]
    setIsDiffLoading(true)
    try {
      if (nextFile.type === 'untracked') {
        const diff = await getWorktreeFileDiff(currentWorkspace.path, nextFile.path)
        setSelectedDiff(diff)
      } else {
        const diff =
          nextFile.type === 'staged'
            ? await getIndexFileDiff(currentWorkspace.path, nextFile.path)
            : await getWorktreeFileDiff(currentWorkspace.path, nextFile.path)
        setSelectedDiff(diff)
      }
    } catch (err) {
      logger.error('[GitPanel] 切换到下一个文件失败:', err)
    } finally {
      setIsDiffLoading(false)
    }
  }, [currentFileIndex, allChangedFiles, currentWorkspace, getWorktreeFileDiff, getIndexFileDiff])

  const useInternalDiff = !onOpenDiffInTab

  // 非 Git 仓库视图
  if (!status) {
    return (
      <div className={`h-full flex flex-col ${className}`}>
        <div className="flex items-center justify-between px-3 py-2 border-b border-border-subtle shrink-0">
          <div className="flex items-center gap-2">
            <GitPullRequest size={16} className="text-primary" />
            <span className="text-sm font-medium text-text-primary">Git</span>
          </div>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center py-12 px-4 gap-4">
          <FolderGit2 size={48} className="text-text-tertiary opacity-50" />
          <div className="text-text-tertiary text-sm text-center">{t('notGitRepo')}</div>
          {error && (
            <div className="text-xs text-danger bg-danger/10 border border-danger/20 rounded-lg p-3 text-center max-w-full break-all">
              {error}
            </div>
          )}
          {currentWorkspace && (
            <>
              <div className="text-xs text-text-tertiary break-all text-center max-w-full">
                {t('workspacePath')}: {currentWorkspace.path}
              </div>

              {!showInitPrompt ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setShowInitPrompt(true)}
                  className="mt-2"
                >
                  {t('init.button')}
                </Button>
              ) : (
                <div className="w-full max-w-[280px] bg-background-surface border border-border rounded-lg p-3 mt-2">
                  <div className="text-xs text-text-secondary mb-2">{t('init.title')}</div>
                  <div className="flex items-center gap-2 mb-3">
                    <input
                      type="text"
                      value={initBranchName}
                      onChange={(e) => setInitBranchName(e.target.value)}
                      placeholder="main"
                      className="flex-1 px-2 py-1 text-sm bg-background border border-border rounded focus:outline-none focus:ring-1 focus:ring-primary"
                    />
                  </div>
                  <div className="text-xs text-text-tertiary mb-3">{t('init.branchHint')}</div>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setShowInitPrompt(false)
                        setInitBranchName('main')
                      }}
                      disabled={isInitializing}
                    >
                      {t('init.cancel')}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleInitRepository}
                      disabled={isInitializing || !initBranchName.trim()}
                    >
                      {isInitializing ? <Loader2 size={14} className="animate-spin" /> : t('init.confirm')}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={`h-full flex flex-col ${className}`}>
      {/* Header */}
      <Header
        onOpenHistory={handleOpenHistory}
        onOpenBranchManager={handleOpenBranchManager}
        onOpenStash={handleOpenStash}
        onOpenTags={handleOpenTags}
        onOpenGitignore={handleOpenGitignore}
      />

      {/* Diff 查看器（覆盖模式） */}
      {useInternalDiff && selectedDiff && (
        <div className="flex-1 overflow-hidden flex flex-col min-h-0">
          <div className="px-3 py-2 text-xs font-medium text-text-secondary bg-background-surface border-b border-border-subtle flex items-center justify-between shrink-0 gap-2">
            {/* 文件导航 */}
            <div className="flex items-center gap-1 min-w-0">
              <button
                onClick={handlePrevFile}
                disabled={currentFileIndex <= 0 || isDiffLoading}
                className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0"
                title={t('diff.prevFile')}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="text-text-tertiary shrink-0">
                {currentFileIndex + 1}/{allChangedFiles.length}
              </span>
              <button
                onClick={handleNextFile}
                disabled={currentFileIndex >= allChangedFiles.length - 1 || isDiffLoading}
                className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed shrink-0"
                title={t('diff.nextFile')}
              >
                <ChevronRight size={14} />
              </button>
            </div>
            {/* 文件名 */}
            <span className="truncate flex-1 min-w-0 text-center">{selectedDiff.file_path}</span>
            {/* 操作按钮 */}
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={() => handleOpenBlame(selectedDiff.file_path)}
                className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors"
                title={t('blame.button')}
              >
                <GitCommit size={14} />
              </button>
              <button
                onClick={handleCloseDiff}
                className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors"
                title={t('closeDiff')}
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="flex-1">
            {isDiffLoading ? (
              <div className="flex items-center justify-center h-full text-text-tertiary text-sm">
                <Loader2 size={20} className="animate-spin" />
              </div>
            ) : (
              <DiffViewer
                oldContent={selectedDiff.old_content}
                newContent={selectedDiff.new_content}
                changeType={selectedDiff.change_type}
                statusHint={selectedDiff.status_hint}
                contentOmitted={selectedDiff.content_omitted ?? false}
              />
            )}
          </div>
        </div>
      )}

      {/* 更多视图（覆盖模式） */}
      {moreView !== 'none' && !selectedDiff && (
        <div className="flex-1 overflow-hidden flex flex-col min-h-0">
          {/* 返回按钮 */}
          <div className="px-3 py-2 border-b border-border-subtle flex items-center gap-2 shrink-0">
            <button
              onClick={handleCloseMoreView}
              className="text-xs text-text-secondary hover:text-text-primary"
            >
              ← {t('back', { ns: 'common' })}
            </button>
            <span className="text-sm font-medium text-text-primary">
              {moreView === 'history' && t('tabs.history')}
              {moreView === 'branch' && t('tabs.branch')}
              {moreView === 'stash' && t('tabs.stash')}
              {moreView === 'tags' && t('tabs.tags')}
              {moreView === 'gitignore' && t('tabs.gitignore')}
            </span>
          </div>

          <div className="flex-1 overflow-hidden">
            {moreView === 'history' && (
              <HistoryTab
                targetCommitSha={targetCommitSha}
                onCommitSelected={() => setTargetCommitSha(null)}
              />
            )}
            {moreView === 'branch' && <BranchTab />}
            {moreView === 'stash' && <StashTab />}
            {moreView === 'tags' && <TagsTab />}
            {moreView === 'gitignore' && <GitignoreTab />}
          </div>
        </div>
      )}

      {/* 主视图 */}
      {moreView === 'none' && !selectedDiff && (
        <>
          {/* 提交区域 */}
          <CommitArea selectedFiles={selectedFiles} onCommitSuccess={handleCommitSuccess} />

          {/* 文件列表 */}
          <FileChangesList
            staged={status.staged}
            unstaged={status.unstaged}
            untracked={status.untracked}
            workspacePath={currentWorkspace?.path || ''}
            onFileClick={handleFileClick}
            onUntrackedFileClick={handleUntrackedFileClick}
            onBlame={handleOpenBlame}
            selectedFiles={selectedFiles}
            onSelectAll={toggleSelectAll}
          />

          {/* 错误提示 */}
          {error && (
            <div className="px-3 py-2 mx-3 mb-2 text-xs text-danger bg-danger/10 border border-danger/20 rounded-lg shrink-0">
              {error}
            </div>
          )}
        </>
      )}

      {/* Blame 视图 */}
      {showBlame && blameFilePath && (
        <BlameView
          filePath={blameFilePath}
          onClose={() => {
            setShowBlame(false)
            setBlameFilePath(null)
          }}
          onCommitClick={(commitSha) => {
            setShowBlame(false)
            setBlameFilePath(null)
            setTargetCommitSha(commitSha)
            setMoreView('history')
          }}
        />
      )}
    </div>
  )
}
