/**
 * 提交区域组件
 *
 * 包含提交信息输入和提交按钮
 * 支持两种模式：暂存选中并提交 / 暂存全部并提交
 */

import { useState, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { Send, Sparkles, Loader2 } from 'lucide-react'
import { Button } from '@/components/Common/Button'
import { useGitStore } from '@/stores/gitStore'
import { useWorkspaceStore } from '@/stores'
import { useToastStore } from '@/stores/toastStore'
import { generateCommitMessage } from '@/services/commitMessageGenerator'
import { logger } from '@/utils/logger'
import type { GitDiffEntry } from '@/types/git'

interface CommitAreaProps {
  selectedFiles?: Set<string>
  onCommitSuccess?: () => void
}

export function CommitArea({ selectedFiles, onCommitSuccess }: CommitAreaProps) {
  const { t } = useTranslation('git')
  const toast = useToastStore()
  const [message, setMessage] = useState('')
  const [isGenerating, setIsGenerating] = useState(false)
  const [isCommitting, setIsCommitting] = useState(false)

  const commitChanges = useGitStore((s) => s.commitChanges)
  const isLoading = useGitStore((s) => s.isLoading)
  const status = useGitStore((s) => s.status)
  const getIndexFileDiff = useGitStore((s) => s.getIndexFileDiff)
  const getWorktreeFileDiff = useGitStore((s) => s.getWorktreeFileDiff)
  const stageFile = useGitStore((s) => s.stageFile)
  const refreshStatus = useGitStore((s) => s.refreshStatus)

  const currentWorkspace = useWorkspaceStore((s) => {
    const { workspaces, currentWorkspaceId } = s
    return workspaces.find((w) => w.id === currentWorkspaceId) || null
  })

  const doCommit = useCallback(
    async (stageMode: 'selected' | 'all') => {
      if (!message.trim() || !currentWorkspace) return

      if (!currentWorkspace.path || currentWorkspace.path.trim() === '') {
        logger.error('[CommitArea] Invalid workspace path')
        return
      }

      setIsCommitting(true)
      try {
        let filesToCommit: string[] | undefined

        if (stageMode === 'selected' && selectedFiles && selectedFiles.size > 0) {
          // 暂存选中的文件
          const paths = Array.from(selectedFiles)
          for (const filePath of paths) {
            await stageFile(currentWorkspace.path, filePath)
          }
          filesToCommit = paths
        } else if (stageMode === 'all') {
          // 暂存所有文件
          const allFiles = [
            ...(status?.unstaged.map((f) => f.path) || []),
            ...(status?.untracked || []),
          ]
          for (const filePath of allFiles) {
            await stageFile(currentWorkspace.path, filePath)
          }
        }

        await commitChanges(currentWorkspace.path, message, true, filesToCommit)
        setMessage('')
        await refreshStatus(currentWorkspace.path)
        onCommitSuccess?.()
        toast.success(t('commit.success'))
      } catch (err) {
        logger.error('[CommitArea] Commit failed:', err)
        toast.error(t('errors.commitFailed'), err instanceof Error ? err.message : String(err))
      } finally {
        setIsCommitting(false)
      }
    },
    [message, currentWorkspace, selectedFiles, status, stageFile, commitChanges, refreshStatus, onCommitSuccess, toast, t]
  )

  const handleCommitSelected = useCallback(() => {
    doCommit('selected')
  }, [doCommit])

  const handleCommitAll = useCallback(() => {
    doCommit('all')
  }, [doCommit])

  const handleGenerateMessage = useCallback(async () => {
    if (!currentWorkspace || isGenerating) return

    setIsGenerating(true)
    try {
      let diffsToAnalyze: GitDiffEntry[] | undefined

      if (selectedFiles && selectedFiles.size > 0) {
        diffsToAnalyze = []
        for (const filePath of Array.from(selectedFiles)) {
          try {
            const diff = await getIndexFileDiff(currentWorkspace.path, filePath)
            diffsToAnalyze.push(diff)
          } catch {
            try {
              const diff = await getWorktreeFileDiff(currentWorkspace.path, filePath)
              diffsToAnalyze.push(diff)
            } catch {
              // 忽略获取失败的文件
            }
          }
        }
      }

      const generatedMessage = await generateCommitMessage({
        workspacePath: currentWorkspace.path,
        stagedDiffs: diffsToAnalyze,
      })
      setMessage(generatedMessage)
    } catch (err) {
      logger.error('[CommitArea] Failed to generate commit message:', err)
      const totalChanges =
        (status?.staged.length || 0) +
        (status?.unstaged.length || 0) +
        (status?.untracked.length || 0)
      if (totalChanges > 0) {
        setMessage(`chore: update ${totalChanges} files`)
      }
    } finally {
      setIsGenerating(false)
    }
  }, [
    currentWorkspace,
    isGenerating,
    selectedFiles,
    status,
    getIndexFileDiff,
    getWorktreeFileDiff,
  ])

  const isOperating = isLoading || isGenerating || isCommitting

  const hasStagedFiles = (status?.staged.length ?? 0) > 0
  const hasSelectedFiles = selectedFiles && selectedFiles.size > 0
  const hasUnstagedFiles =
    (status?.unstaged.length ?? 0) > 0 || (status?.untracked.length ?? 0) > 0
  const hasAnyChanges = hasStagedFiles || hasUnstagedFiles

  const canCommitSelected = message.trim() && hasSelectedFiles
  const canCommitAll = message.trim() && hasAnyChanges

  return (
    <div className="px-3 py-2 border-b border-border-subtle space-y-2 shrink-0">
      {/* 输入框 */}
      <div className="relative">
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={t('commit.placeholder')}
          className="w-full px-3 py-2 pr-10 text-sm bg-background-surface border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary resize-none"
          rows={2}
          disabled={isLoading || isGenerating}
        />

        {/* AI 生成按钮 */}
        <button
          onClick={handleGenerateMessage}
          disabled={isGenerating || isLoading || isCommitting || !status || (status.staged.length === 0 && status.unstaged.length === 0 && selectedFiles?.size === 0)}
          className="absolute right-2 top-2 p-1.5 text-text-tertiary hover:text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          title={t('commit.generateWithAI')}
        >
          {isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
        </button>
      </div>

      {/* 提交按钮 */}
      <div className="flex items-center gap-2">
        {/* 暂存选中并提交 */}
        <Button
          size="sm"
          variant="secondary"
          onClick={handleCommitSelected}
          disabled={!canCommitSelected || isOperating}
          className="flex-1"
        >
          <Send size={14} />
          {hasSelectedFiles
            ? t('commit.selectedFiles', { count: selectedFiles!.size })
            : t('commit.noSelection')}
        </Button>

        {/* 暂存全部并提交 */}
        <Button
          size="sm"
          variant="primary"
          onClick={handleCommitAll}
          disabled={!canCommitAll || isOperating}
          className="flex-1"
        >
          {isCommitting ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
          {t('commit.stageAllAndCommit')}
        </Button>
      </div>

      {/* 状态提示 */}
      {!hasAnyChanges && (
        <div className="text-xs text-text-tertiary text-center">{t('status.noChanges')}</div>
      )}
    </div>
  )
}
