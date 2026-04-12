/**
 * Stash 列表组件
 *
 * 显示 Git stash 列表，支持保存/应用/删除操作
 */

import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { Archive, Check, RefreshCw, Loader2, Inbox, Plus, Trash2 } from 'lucide-react'
import { useGitStore } from '@/stores/gitStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useToastStore } from '@/stores/toastStore'
import { ConfirmDialog } from '@/components/Common/ConfirmDialog'
import { formatGitTimestamp } from '@/utils/gitFormat'
import type { GitStashEntry } from '@/types/git'

export function StashTab() {
  const { t } = useTranslation('git')
  const toast = useToastStore()
  const [stashes, setStashes] = useState<GitStashEntry[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [operatingIndex, setOperatingIndex] = useState<number | null>(null)

  // 创建 Stash 状态
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [stashMessage, setStashMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(false)
  const [isCreating, setIsCreating] = useState(false)

  // 删除确认状态
  const [dropDialog, setDropDialog] = useState<{ index: number; message: string } | null>(null)

  const getStashList = useGitStore((s) => s.getStashList)
  const stashSave = useGitStore((s) => s.stashSave)
  const stashPop = useGitStore((s) => s.stashPop)
  const stashDrop = useGitStore((s) => s.stashDrop)
  const refreshStatus = useGitStore((s) => s.refreshStatus)
  const status = useGitStore((s) => s.status)
  const currentWorkspace = useWorkspaceStore((s) => {
    const { workspaces, currentWorkspaceId } = s
    return workspaces.find(w => w.id === currentWorkspaceId) || null
  })

  const loadStashes = useCallback(async () => {
    if (!currentWorkspace) return

    setIsLoading(true)
    setError(null)
    try {
      const result = await getStashList(currentWorkspace.path)
      setStashes(result)
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      setError(errorMsg)
    } finally {
      setIsLoading(false)
    }
  }, [currentWorkspace, getStashList])

  useEffect(() => {
    loadStashes()
  }, [loadStashes])

  const handleApply = async (index: number) => {
    if (!currentWorkspace) return

    setOperatingIndex(index)
    setError(null)
    try {
      await stashPop(currentWorkspace.path, index)
      await loadStashes()
      await refreshStatus(currentWorkspace.path)
      toast.success(t('stash.pop'))
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      setError(errorMsg)
      toast.error(t('errors.stashPopFailed'), errorMsg)
    } finally {
      setOperatingIndex(null)
    }
  }

  // 创建 Stash
  const handleCreateStash = useCallback(async () => {
    if (!currentWorkspace) return

    setIsCreating(true)
    setError(null)
    try {
      await stashSave(currentWorkspace.path, stashMessage || undefined, includeUntracked)
      await loadStashes()
      await refreshStatus(currentWorkspace.path)
      toast.success(t('stash.save'))
      setShowCreateForm(false)
      setStashMessage('')
      setIncludeUntracked(false)
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      setError(errorMsg)
      toast.error(t('errors.stashSaveFailed'), errorMsg)
    } finally {
      setIsCreating(false)
    }
  }, [currentWorkspace, stashMessage, includeUntracked, stashSave, loadStashes, refreshStatus, toast, t])

  // 删除 Stash
  const handleDropStash = useCallback(async () => {
    if (!currentWorkspace || dropDialog === null) return

    setOperatingIndex(dropDialog.index)
    setError(null)
    try {
      await stashDrop(currentWorkspace.path, dropDialog.index)
      await loadStashes()
      toast.success(t('stash.drop', { index: dropDialog.index }))
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      setError(errorMsg)
      toast.error(t('errors.stashDropFailed'), errorMsg)
    } finally {
      setOperatingIndex(null)
      setDropDialog(null)
    }
  }, [currentWorkspace, dropDialog, stashDrop, loadStashes, toast, t])

  // 检查是否有可 stash 的变更
  const hasChanges = status && (status.staged.length > 0 || status.unstaged.length > 0 || status.untracked.length > 0)

  // 使用共享的时间格式化函数
  const formatTime = (timestamp: number) => formatGitTimestamp(timestamp, t)

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="px-4 py-2 border-b border-border-subtle flex items-center justify-between">
        <span className="text-sm font-medium text-text-primary">{t('stash.title')}</span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setShowCreateForm(true)}
            disabled={isLoading || !hasChanges}
            className="p-1 text-text-tertiary hover:text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            title={t('stash.save')}
          >
            <Plus size={14} />
          </button>
          <button
            onClick={loadStashes}
            disabled={isLoading}
            className="p-1 text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors disabled:opacity-50"
            title={t('refresh', { ns: 'common' })}
          >
            <RefreshCw size={14} className={isLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* 创建 Stash 表单 */}
      {showCreateForm && (
        <div className="px-4 py-3 border-b border-border-subtle bg-background-surface space-y-3">
          <textarea
            value={stashMessage}
            onChange={(e) => setStashMessage(e.target.value)}
            placeholder={t('stash.messagePlaceholder')}
            className="w-full px-3 py-2 text-sm bg-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary resize-none"
            rows={2}
            disabled={isCreating}
          />
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-xs text-text-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={includeUntracked}
                onChange={(e) => setIncludeUntracked(e.target.checked)}
                disabled={isCreating}
                className="w-3.5 h-3.5 rounded border-border"
              />
              {t('stash.includeUntracked')}
            </label>
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  setShowCreateForm(false)
                  setStashMessage('')
                  setIncludeUntracked(false)
                }}
                disabled={isCreating}
                className="px-3 py-1.5 text-xs text-text-secondary hover:text-text-primary hover:bg-background-hover rounded transition-colors disabled:opacity-50"
              >
                {t('cancel', { ns: 'common' })}
              </button>
              <button
                onClick={handleCreateStash}
                disabled={isCreating || !hasChanges}
                className="px-3 py-1.5 text-xs text-white bg-primary hover:bg-primary/90 rounded transition-colors disabled:opacity-50"
              >
                {isCreating ? <Loader2 size={12} className="animate-spin" /> : t('stash.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="px-4 py-2 text-xs text-danger bg-danger/10 border-b border-danger/20">
          {error}
        </div>
      )}

      <div className="flex-1 overflow-y-auto min-h-0">
        {isLoading && stashes.length === 0 ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 size={20} className="animate-spin text-text-tertiary" />
          </div>
        ) : stashes.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-text-tertiary">
            <Inbox size={24} className="mb-2 opacity-50" />
            <span className="text-sm">{t('stash.empty')}</span>
          </div>
        ) : (
          <div className="divide-y divide-border-subtle">
            {stashes.map((stash) => (
              <div
                key={stash.index}
                className="px-4 py-3 hover:bg-background-hover transition-colors"
              >
                <div className="flex items-start gap-3">
                  <div className="flex-shrink-0 w-6 h-6 rounded-full bg-warning/10 flex items-center justify-center">
                    <Archive size={12} className="text-warning" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-mono text-text-tertiary bg-background-surface px-1.5 py-0.5 rounded">
                        {`stash@{${stash.index}}`}
                      </span>
                    </div>
                    <div className="text-sm text-text-primary font-medium truncate mb-1">
                      {stash.message}
                    </div>
                    <div className="text-xs text-text-tertiary">
                      {stash.branch} · {formatTime(stash.timestamp)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleApply(stash.index)}
                      disabled={operatingIndex !== null}
                      className="p-1.5 text-text-tertiary hover:text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50"
                      title={t('stash.pop')}
                    >
                      {operatingIndex === stash.index ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Check size={14} />
                      )}
                    </button>
                    <button
                      onClick={() => setDropDialog({ index: stash.index, message: stash.message })}
                      disabled={operatingIndex !== null}
                      className="p-1.5 text-text-tertiary hover:text-danger hover:bg-danger/10 rounded transition-colors disabled:opacity-50"
                      title={t('stash.drop')}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 删除确认对话框 */}
      {dropDialog && (
        <ConfirmDialog
          title={t('stash.drop')}
          message={t('stash.dropConfirm', { index: dropDialog.index, message: dropDialog.message })}
          type="danger"
          onConfirm={handleDropStash}
          onCancel={() => setDropDialog(null)}
        />
      )}
    </div>
  )
}
