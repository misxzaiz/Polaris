/**
 * 文件变更列表组件（重构版）
 *
 * 扁平化显示所有文件变更，用 checkbox 表示暂存状态
 * 点击 checkbox 切换暂存/取消暂存
 */

import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { File, Plus, Minus, GitCommit, RotateCcw } from 'lucide-react'
import { useGitStore } from '@/stores/gitStore'
import { useToastStore } from '@/stores/toastStore'
import { ConfirmDialog } from '@/components/Common/ConfirmDialog'
import type { GitFileChange } from '@/types'

interface FlatFileItem {
  path: string
  status: GitFileChange['status']
  isStaged: boolean
  additions?: number
  deletions?: number
}

interface FileChangesListProps {
  staged: GitFileChange[]
  unstaged: GitFileChange[]
  untracked: string[]
  workspacePath: string
  onFileClick?: (file: GitFileChange, type: 'staged' | 'unstaged') => void
  onUntrackedFileClick?: (path: string) => void
  onBlame?: (filePath: string) => void
  selectedFiles?: Set<string>
  onSelectAll?: () => void
  isSelectionDisabled?: boolean
}

export function FileChangesList({
  staged,
  unstaged,
  untracked,
  workspacePath,
  onFileClick,
  onUntrackedFileClick,
  onBlame,
  selectedFiles = new Set(),
  onSelectAll,
  isSelectionDisabled = false,
}: FileChangesListProps) {
  const { t } = useTranslation('git')
  const toast = useToastStore()
  const { stageFile, unstageFile, discardChanges } = useGitStore()

  // 丢弃确认对话框状态
  const [discardDialog, setDiscardDialog] = useState<{
    visible: boolean
    filePath: string
  }>({ visible: false, filePath: '' })

  // 扁平化文件列表：已暂存的在前，未暂存的在后
  const allFiles = useMemo<FlatFileItem[]>(() => {
    const files: FlatFileItem[] = []

    // 已暂存的文件
    for (const file of staged) {
      files.push({
        path: file.path,
        status: file.status,
        isStaged: true,
        additions: file.additions,
        deletions: file.deletions,
      })
    }

    // 未暂存的文件
    for (const file of unstaged) {
      files.push({
        path: file.path,
        status: file.status,
        isStaged: false,
        additions: file.additions,
        deletions: file.deletions,
      })
    }

    // 未跟踪的文件
    for (const path of untracked) {
      files.push({
        path,
        status: 'untracked',
        isStaged: false,
      })
    }

    return files
  }, [staged, unstaged, untracked])

  const totalChanges = allFiles.length
  const stagedCount = staged.length
  const isAllSelected = totalChanges > 0 && selectedFiles.size === totalChanges
  const isPartialSelected = selectedFiles.size > 0 && !isAllSelected

  // 切换暂存状态
  const handleToggleStaged = useCallback(
    (file: FlatFileItem, e: React.MouseEvent<HTMLInputElement>) => {
      e.stopPropagation()
      if (file.isStaged) {
        unstageFile(workspacePath, file.path)
      } else {
        stageFile(workspacePath, file.path)
      }
    },
    [workspacePath, stageFile, unstageFile]
  )

  // 取消暂存
  const handleUnstage = useCallback(
    (path: string, e: React.MouseEvent) => {
      e.stopPropagation()
      unstageFile(workspacePath, path)
    },
    [workspacePath, unstageFile]
  )

  // 丢弃变更 - 显示确认对话框
  const handleDiscard = useCallback(
    (path: string, e: React.MouseEvent) => {
      e.stopPropagation()
      setDiscardDialog({ visible: true, filePath: path })
    },
    []
  )

  // 确认丢弃
  const handleConfirmDiscard = useCallback(async () => {
    const { filePath } = discardDialog
    if (!filePath) return

    try {
      await discardChanges(workspacePath, filePath)
      toast.success(t('discard'))
    } catch (err) {
      toast.error(t('errors.discardFailed'), err instanceof Error ? err.message : String(err))
    } finally {
      setDiscardDialog({ visible: false, filePath: '' })
    }
  }, [workspacePath, discardDialog.filePath, discardChanges, toast, t])

  // 取消丢弃
  const handleCancelDiscard = useCallback(() => {
    setDiscardDialog({ visible: false, filePath: '' })
  }, [])

  // 打开 Blame
  const handleBlame = useCallback(
    (path: string, e: React.MouseEvent) => {
      e.stopPropagation()
      onBlame?.(path)
    },
    [onBlame]
  )

  // 点击文件行
  const handleFileClick = useCallback(
    (file: FlatFileItem) => {
      if (file.status === 'untracked') {
        onUntrackedFileClick?.(file.path)
      } else {
        onFileClick?.(
          {
            path: file.path,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
          },
          file.isStaged ? 'staged' : 'unstaged'
        )
      }
    },
    [onFileClick, onUntrackedFileClick]
  )

  // 状态图标
  const getStatusIcon = (status: GitFileChange['status']) => {
    switch (status) {
      case 'added':
      case 'untracked':
        return <Plus size={12} className="text-success" />
      case 'deleted':
        return <Minus size={12} className="text-danger" />
      case 'modified':
        return <File size={12} className="text-warning" />
      case 'renamed':
        return <File size={12} className="text-info" />
      default:
        return <File size={12} className="text-text-tertiary" />
    }
  }

  // 状态文字
  const getStatusText = (status: GitFileChange['status']) => {
    switch (status) {
      case 'added':
        return 'A'
      case 'deleted':
        return 'D'
      case 'modified':
        return 'M'
      case 'renamed':
        return 'R'
      case 'untracked':
        return '?'
      default:
        return ' '
    }
  }

  if (totalChanges === 0) {
    return (
      <div className="flex-1 flex items-center justify-center py-12 text-text-tertiary text-sm">
        {t('status.noChanges')}
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto min-h-0">
      {/* 顶部统计和全选 */}
      <div className="px-3 py-2 border-b border-border-subtle flex items-center gap-2 sticky top-0 bg-background z-10">
        <input
          type="checkbox"
          checked={isAllSelected}
          ref={(input) => {
            if (input) {
              input.indeterminate = isPartialSelected
            }
          }}
          onChange={onSelectAll}
          disabled={isSelectionDisabled}
          className="w-4 h-4 rounded border-border cursor-pointer"
        />
        <span className="text-xs text-text-secondary flex-1">
          {stagedCount > 0 && (
            <span className="text-primary mr-2">
              {t('status.staged')} ({stagedCount})
            </span>
          )}
          {selectedFiles.size > 0
            ? t('selectedFiles', { count: selectedFiles.size })
            : t('selectAll')}
        </span>
      </div>

      {/* 文件列表 */}
      {allFiles.map((file) => (
        <div
          key={file.path}
          className={`flex items-center gap-2 px-3 py-1.5 hover:bg-background-hover group cursor-pointer ${
            file.isStaged ? 'bg-primary/5' : ''
          }`}
          onClick={() => handleFileClick(file)}
        >
          {/* Checkbox - 点击切换暂存状态 */}
          <input
            type="checkbox"
            checked={file.isStaged}
            onClick={(e) => handleToggleStaged(file, e)}
            onChange={() => {}}
            disabled={isSelectionDisabled}
            className="w-4 h-4 rounded border-border cursor-pointer"
            title={file.isStaged ? t('unstage') : t('stage')}
          />

          {/* 状态图标 */}
          {getStatusIcon(file.status)}

          {/* 状态文字 */}
          <span
            className={`text-xs font-mono w-4 text-center ${
              file.status === 'added' || file.status === 'untracked'
                ? 'text-success'
                : file.status === 'deleted'
                  ? 'text-danger'
                  : file.status === 'modified'
                    ? 'text-warning'
                    : 'text-info'
            }`}
          >
            {getStatusText(file.status)}
          </span>

          {/* 文件路径 */}
          <span className="flex-1 text-sm text-text-primary truncate">{file.path}</span>

          {/* 变更统计 */}
          {file.additions !== undefined && file.deletions !== undefined && (
            <span className="text-xs text-text-tertiary shrink-0">
              <span className="text-success">+{file.additions}</span>
              <span className="text-danger ml-1">-{file.deletions}</span>
            </span>
          )}

          {/* 操作按钮 */}
          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
            {/* Blame - 非未跟踪文件显示 */}
            {onBlame && file.status !== 'untracked' && (
              <button
                onClick={(e) => handleBlame(file.path, e)}
                className="p-1 text-text-tertiary hover:text-primary hover:bg-background-surface rounded transition-colors"
                title={t('blame.button')}
              >
                <GitCommit size={12} />
              </button>
            )}

            {/* 取消暂存 / 暂存 */}
            {file.isStaged ? (
              <button
                onClick={(e) => handleUnstage(file.path, e)}
                className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-surface rounded transition-colors"
                title={t('unstage')}
              >
                <Minus size={12} />
              </button>
            ) : (
              file.status !== 'untracked' && (
                <button
                  onClick={(e) => handleDiscard(file.path, e)}
                  className="p-1 text-text-tertiary hover:text-danger hover:bg-danger/10 rounded transition-colors"
                  title={t('discard')}
                >
                  <RotateCcw size={12} />
                </button>
              )
            )}
          </div>
        </div>
      ))}

      {/* 丢弃确认对话框 */}
      {discardDialog.visible && (
        <ConfirmDialog
          title={t('confirmDiscardTitle')}
          message={t('confirmDiscard', { count: 1 })}
          type="danger"
          onConfirm={handleConfirmDiscard}
          onCancel={handleCancelDiscard}
        />
      )}
    </div>
  )
}
