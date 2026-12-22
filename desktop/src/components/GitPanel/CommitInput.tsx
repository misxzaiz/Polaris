/**
 * 提交输入组件
 *
 * 输入提交消息。
 * "AI 生成提交信息"改为：选择引擎后在右侧 AI 面板新建/复用会话，
 * 把选中变更作为上下文自动发送；AI 输出可通过"采用"按钮回流到提交输入框。
 */

import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Send, Sparkles, Loader2, Bot, Zap, Check, MessageSquare } from 'lucide-react'
import { clsx } from 'clsx'
import { Button } from '@/components/Common/Button'
import { useGitStore } from '@/stores/gitStore/index'
import { useConfigStore, useViewStore } from '@/stores'
import { useToastStore } from '@/stores/toastStore'
import { useGitActiveWorkspace } from './useGitActiveWorkspace'
import { useGitRepoStatus } from './useGitRepoStatus'
import { callGitCap } from '@/services/gitCap'
import { sessionStoreManager } from '@/stores/conversationStore/sessionStoreManager'
import { openCommitMessageChat, useCommitMessageSuggestion } from '@/services/commitMessageChat'
import { normalizeEngineId, getEngineFullName } from '@/utils/engineDisplay'
import { useEngineMetadataStore } from '@/stores/engineMetadataStore'
import { logger } from '@/utils/logger'
import type { EngineId } from '@/types'
import type { GitDiffEntry } from '@/types/git'

const COMMIT_ENGINE_STORAGE_KEY = 'polaris.git.commitEngine'

/** 引擎显示图标映射（已知引擎映射到专属图标，插件引擎统一用 Bot） */
const KNOWN_ENGINE_ICONS: Record<string, typeof Bot> = {
  'claude-code': Bot,
  'simple-ai': Zap,
}

function readStoredEngine(defaultEngine: EngineId): EngineId {
  try {
    const raw = localStorage.getItem(COMMIT_ENGINE_STORAGE_KEY)
    if (raw) {
      const trimmed = raw.trim()
      if (!trimmed) return defaultEngine
      // 元数据已加载时校验引擎是否存在；未加载时信任存储值（插件引擎可能尚未注册）
      const metadatas = useEngineMetadataStore.getState().metadatas
      if (metadatas.length > 0) {
        return metadatas.some((m) => m.id === trimmed) ? (trimmed as EngineId) : defaultEngine
      }
      return trimmed as EngineId
    }
  } catch {
    // localStorage 不可用时静默回退
  }
  return defaultEngine
}

interface CommitInputProps {
  hasChanges?: boolean
  selectedFiles?: Set<string>
  /** 多仓库模式下生效的仓库路径（子仓库）；缺省时回退到当前工作区 */
  workspacePath?: string
}

export function CommitInput({ hasChanges: _hasChanges, selectedFiles, workspacePath: workspacePathProp }: CommitInputProps) {
  const { t } = useTranslation('git')
  const [message, setMessage] = useState('')
  const [isGenerating, setIsGenerating] = useState(false)
  const [enginePickerOpen, setEnginePickerOpen] = useState(false)
  const [amendMode, setAmendMode] = useState(false)
  const pickerRef = useRef<HTMLDivElement>(null)
  const sparkleButtonRef = useRef<HTMLButtonElement>(null)

  const { commitChanges, amendCommit, isLoading, getIndexFileDiff, getWorktreeFileDiff } = useGitStore()
  const toast = useToastStore()
  const defaultEngine = normalizeEngineId(useConfigStore((s) => s.config?.defaultEngine))

  // 引擎选项（动态从元数据读取，插件注册后自动可见）
  const metadatas = useEngineMetadataStore((s) => s.metadatas)
  const engineOptions = useMemo<Array<{ id: EngineId; label: string; Icon: typeof Bot }>>(() => {
    if (metadatas.length > 0) {
      return metadatas.map((meta) => ({
        id: meta.id as EngineId,
        label: meta.name,
        Icon: KNOWN_ENGINE_ICONS[meta.id] ?? Bot,
      }))
    }
    return [
      { id: 'claude-code', label: 'Claude', Icon: Bot },
      { id: 'simple-ai', label: 'Simple', Icon: Zap },
    ]
  }, [metadatas])

  const [selectedEngine, setSelectedEngine] = useState<EngineId>(() => readStoredEngine(defaultEngine))
  const toggleRightPanel = useViewStore((s) => s.toggleRightPanel)
  const rightPanelCollapsed = useViewStore((s) => s.rightPanelCollapsed)
  const currentWorkspace = useGitActiveWorkspace()

  // 多仓库模式下生效的仓库路径：优先使用父级传入的子仓库路径，否则回退当前工作区
  const effectiveWorkspacePath = workspacePathProp ?? currentWorkspace?.path ?? ''

  const status = useGitRepoStatus(effectiveWorkspacePath)

  // 订阅本工作区 commit-message 会话的最新助手消息（回流条）
  const suggestion = useCommitMessageSuggestion(currentWorkspace?.id)

  // 默认引擎变化时同步（用户未手动选过则跟随全局）
  useEffect(() => {
    const stored = readStoredEngine(defaultEngine)
    setSelectedEngine((prev) => (prev === stored ? prev : stored))
  }, [defaultEngine])

  // 点击外部关闭引擎选择浮层
  useEffect(() => {
    if (!enginePickerOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (
        pickerRef.current && !pickerRef.current.contains(e.target as Node) &&
        sparkleButtonRef.current && !sparkleButtonRef.current.contains(e.target as Node)
      ) {
        setEnginePickerOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [enginePickerOpen])

  const handleCommit = useCallback(async () => {
    // amend 允许空消息（--no-edit 语义，沿用原提交信息）；普通提交必须有消息
    if ((!message.trim() && !amendMode) || !effectiveWorkspacePath) return

    if (!effectiveWorkspacePath.trim()) {
      logger.error('[CommitInput] Invalid workspace path')
      return
    }

    const reservedNames = ['nul', 'con', 'prn', 'aux', 'com1', 'com2', 'com3', 'com4', 'lpt1', 'lpt2', 'lpt3']
    const pathLower = effectiveWorkspacePath.toLowerCase()
    if (reservedNames.some(name => pathLower.includes(name))) {
      logger.error('[CommitInput] Path contains Windows reserved name')
      return
    }

    try {
      const hasSelectedFiles = selectedFiles && selectedFiles.size > 0
      const filesToCommit = hasSelectedFiles ? Array.from(selectedFiles) : undefined

      if (amendMode) {
        // P1：amend —— 空消息 = --no-edit（仅合并已暂存内容，沿用原提交信息）
        await amendCommit(
          effectiveWorkspacePath,
          message.trim() ? message.trim() : undefined,
          true,
          filesToCommit,
        )
        toast.success(t('commit.amendSuccess'))
      } else {
        // 始终传递 stageAll=true，后端会根据 selectedFiles 决定暂存哪些
        await commitChanges(effectiveWorkspacePath, message, true, filesToCommit)
        toast.success(t('commit.success'))
      }
      setMessage('')
      setAmendMode(false)
    } catch (err) {
      logger.error('[CommitInput] Commit failed:', err)
      const errorMsg = err instanceof Error ? err.message : String(err)
      toast.error(errorMsg)
    }
  }, [message, effectiveWorkspacePath, selectedFiles, commitChanges, amendCommit, amendMode, toast, t])

  // 收集 diff 上下文并在右侧面板打开 commit-message 会话
  const handleGenerateWithEngine = useCallback(async (engineId: EngineId) => {
    setEnginePickerOpen(false)
    if (!currentWorkspace || !effectiveWorkspacePath || isGenerating) return

    setIsGenerating(true)
    try {
      let diffs: GitDiffEntry[] = []

      if (selectedFiles && selectedFiles.size > 0) {
        // 获取选中文件的 diff
        for (const filePath of Array.from(selectedFiles)) {
          try {
            diffs.push(await getIndexFileDiff(effectiveWorkspacePath, filePath))
          } catch {
            try {
              diffs.push(await getWorktreeFileDiff(effectiveWorkspacePath, filePath))
            } catch {
              // 忽略获取失败的文件
            }
          }
        }
      } else {
        // 无选中文件时取全部暂存变更
        diffs = await callGitCap<GitDiffEntry[]>('get_index_diff', {
          workspacePath: effectiveWorkspacePath,
        })
      }

      if (diffs.length === 0) {
        logger.warn('[CommitInput] No changes to analyze')
        return
      }

      await openCommitMessageChat({
        workspaceId: currentWorkspace.id,
        workspacePath: effectiveWorkspacePath,
        engineId,
        diffs,
      })
    } catch (err) {
      logger.error('[CommitInput] Failed to open commit message chat:', err)
    } finally {
      setIsGenerating(false)
    }
  }, [currentWorkspace, effectiveWorkspacePath, isGenerating, selectedFiles, getIndexFileDiff, getWorktreeFileDiff])

  const handlePickEngine = useCallback((engineId: EngineId) => {
    setSelectedEngine(engineId)
    try {
      localStorage.setItem(COMMIT_ENGINE_STORAGE_KEY, engineId)
    } catch {
      // localStorage 不可用时静默
    }
    void handleGenerateWithEngine(engineId)
  }, [handleGenerateWithEngine])

  const handleAdoptSuggestion = useCallback(() => {
    if (suggestion.text?.trim()) {
      setMessage(suggestion.text.trim())
    }
  }, [suggestion.text])

  const handleOpenSession = useCallback(() => {
    if (!suggestion.sessionId) return
    if (rightPanelCollapsed) toggleRightPanel()
    sessionStoreManager.getState().switchSession(suggestion.sessionId)
  }, [suggestion.sessionId, rightPanelCollapsed, toggleRightPanel])

  const hasStagedFiles = (status?.staged.length ?? 0) > 0
  const hasSelectedFiles = selectedFiles && selectedFiles.size > 0
  // amend 允许空消息（--no-edit 语义）；普通提交必须有消息
  const canCommit = (message.trim() || amendMode) && (hasStagedFiles || hasSelectedFiles)
  const canGenerate = !isGenerating && !isLoading && !!status &&
    (status.staged.length > 0 || status.unstaged.length > 0 || (selectedFiles?.size ?? 0) > 0)

  // AI 建议（含流式中）
  const showSuggestion = Boolean(suggestion.sessionId && suggestion.text)

  const getCommitHint = () => {
    if (hasSelectedFiles && selectedFiles) {
      return t('commit.selectedFiles', { count: selectedFiles.size })
    }
    if (hasStagedFiles) {
      return t('commit.stagedFiles', { count: status?.staged.length ?? 0 })
    }
    return t('commit.noFiles')
  }

  return (
    <div
      className="px-3 py-2 border-t border-border-subtle space-y-1.5"
      onKeyDown={(e) => {
        // Ctrl/Cmd+Enter 快速提交（输入框聚焦时也可用，与聊天输入框习惯一致）
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canCommit && !isLoading) {
          e.preventDefault()
          void handleCommit()
        }
      }}
    >
      {/* AI 建议回流条 */}
      {showSuggestion && (
        <div className="flex items-start gap-2 p-2 rounded-lg bg-primary/5 border border-primary/20">
          <Sparkles size={14} className="text-primary shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-primary">
                {t('commit.aiSuggestion')}
              </span>
              {suggestion.isStreaming && (
                <Loader2 size={11} className="animate-spin text-primary" />
              )}
            </div>
            <p className="text-xs text-text-secondary mt-0.5 line-clamp-2 break-all">
              {suggestion.text}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={handleAdoptSuggestion}
              disabled={suggestion.isStreaming}
              className="flex items-center gap-1 px-2 py-1 text-[11px] text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50"
              title={t('commit.adopt')}
            >
              <Check size={12} />
              {t('commit.adopt')}
            </button>
            <button
              onClick={handleOpenSession}
              className="flex items-center gap-1 px-2 py-1 text-[11px] text-text-tertiary hover:text-text-primary hover:bg-background-hover rounded transition-colors"
              title={t('commit.openSession')}
            >
              <MessageSquare size={12} />
            </button>
          </div>
        </div>
      )}

      <div className="relative">
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={t('commit.placeholder')}
          className="w-full px-3 py-1.5 pr-10 text-sm bg-background-surface border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary resize-none"
          rows={2}
          disabled={isLoading || isGenerating}
        />

        <button
          ref={sparkleButtonRef}
          onClick={() => setEnginePickerOpen((v) => !v)}
          disabled={!canGenerate}
          className="absolute right-2 top-2 p-1.5 text-text-tertiary hover:text-primary hover:bg-primary/10 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          title={t('commit.generateWithAI')}
        >
          {isGenerating ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <Sparkles size={14} />
          )}
        </button>

        {/* 引擎选择浮层 */}
        {enginePickerOpen && (
          <div
            ref={pickerRef}
            className="absolute right-0 top-full mt-1 z-popover min-w-[180px] py-1 rounded-lg shadow-lg bg-background-elevated border border-border"
          >
            <div className="px-2 pb-1.5 text-[11px] font-medium text-text-tertiary">
              {t('commit.selectEngine')}
            </div>
            {engineOptions.map(({ id, label, Icon }) => (
              <button
                key={id}
                onClick={() => handlePickEngine(id)}
                className={clsx(
                  'w-full flex items-center gap-2 px-2.5 py-1.5 text-xs transition-colors',
                  selectedEngine === id
                    ? 'text-primary bg-primary/10'
                    : 'text-text-secondary hover:text-text-primary hover:bg-background-hover'
                )}
                title={getEngineFullName(id)}
              >
                <Icon className="w-3.5 h-3.5" />
                <span className="flex-1 text-left">{label}</span>
                {selectedEngine === id && <Check size={12} />}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between min-h-7">
        <span className="text-xs text-text-tertiary">
          {getCommitHint()}
        </span>

        <div className="flex items-center gap-2">
          {/* P1：amend 开关 */}
          <label
            className="flex items-center gap-1.5 text-[11px] text-text-tertiary hover:text-text-secondary transition-colors cursor-pointer"
            title={t('commit.amendDesc')}
          >
            <input
              type="checkbox"
              checked={amendMode}
              onChange={(e) => setAmendMode(e.target.checked)}
              disabled={isLoading || isGenerating}
              className="w-3.5 h-3.5 rounded border-border text-primary focus:ring-primary/50 disabled:opacity-50"
            />
            {t('commit.amend')}
          </label>
          {amendMode && !message.trim() && (
            <span className="text-[11px] text-warning">
              {t('commit.amendEmptyMessage')}
            </span>
          )}

          <Button
            size="sm"
            variant="primary"
            onClick={handleCommit}
            disabled={!canCommit || isLoading}
            title={t('commit.ctrlEnterHint')}
          >
            <Send size={14} />
            {amendMode ? t('commit.amend') : t('commit.button')}
          </Button>
        </div>
      </div>
    </div>
  )
}
