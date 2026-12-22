/**
 * commitSlice 单元测试
 *
 * 测试 Git 提交和暂存操作功能
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { create } from 'zustand'

// Mock 统一 transport（slice 经 @/services/transport 调用后端，非 @tauri-apps/api/core）
const mockInvoke = vi.fn()
vi.mock('@/services/transport', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))
vi.mock('@/services/gitCap', () => ({
  callGitCap: (action: string, args?: unknown) => mockInvoke(action.startsWith('git_') ? action : `git_${action}`, args),
}))


// Import after mocking
import { createCommitSlice } from './commitSlice'
import { createStatusSlice } from './statusSlice'
import type { GitState, CommitState, CommitActions, StatusState, StatusActions } from './types'
import type {
  GitCommit,
  GitCommitDetails,
  GitFileHistoryEntry,
  GitRepositoryStatus,
  BatchStageResult,
} from '@/types/git'

// 创建测试用的最小状态
type TestState = CommitState &
  CommitActions &
  StatusState &
  StatusActions &
  Pick<GitState, 'branches' | 'remotes' | 'tags' | 'currentPR' | 'stashList'>

// 创建测试用的 store
function createTestStore() {
  return create<TestState>((...args) => ({
    // Commit 状态
    commits: [],
    commitDetails: {},

    // 状态数据
    status: null,
    diffs: [],
    worktreeDiffs: [],
    indexDiffs: [],
    isLoading: false,
    error: null,
    selectedFilePath: null,
    selectedDiff: null,
    _refreshPromises: new Map(),
    _refreshTimeouts: new Map(),

    // 其他 slice 需要的状态
    branches: [],
    remotes: [],
    tags: [],
    currentPR: [],
    stashList: [],

    // 应用 slice
    ...createStatusSlice(...args),
    ...createCommitSlice(...args),
  }))
}

// 创建模拟的提交数据
function createMockCommit(sha: string, message: string): GitCommit {
  return {
    sha,
    message,
    author: 'Test Author',
    email: 'test@example.com',
    date: new Date().toISOString(),
  }
}

describe('commitSlice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('初始状态', () => {
    it('应正确初始化提交列表为空数组', () => {
      const store = createTestStore()
      expect(store.getState().commits).toEqual([])
    })
  })

  describe('commitChanges', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 1,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应成功提交所有暂存的变更', async () => {
      mockInvoke
        .mockResolvedValueOnce('abc123') // git_commit_changes
        .mockResolvedValueOnce(mockStatus) // refreshStatus

      const store = createTestStore()
      const result = await store.getState().commitChanges('/workspace', 'Initial commit')

      expect(mockInvoke).toHaveBeenCalledWith('git_commit_changes', {
        workspacePath: '/workspace',
        message: 'Initial commit',
        stageAll: true,
        selectedFiles: null,
      })
      expect(result).toBe('abc123')
      expect(store.getState().isLoading).toBe(false)
    })

    it('应支持仅提交选中的文件', async () => {
      mockInvoke
        .mockResolvedValueOnce('def456')
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      await store.getState().commitChanges(
        '/workspace',
        'Update specific files',
        false,
        ['src/file1.ts', 'src/file2.ts']
      )

      expect(mockInvoke).toHaveBeenCalledWith('git_commit_changes', {
        workspacePath: '/workspace',
        message: 'Update specific files',
        stageAll: false,
        selectedFiles: ['src/file1.ts', 'src/file2.ts'],
      })
    })

    it('提交后应清理选中状态', async () => {
      mockInvoke
        .mockResolvedValueOnce('abc123')
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      store.setState({
        selectedFilePath: 'file.ts',
        selectedDiff: { path: 'file.ts', status: 'modified', hunks: [] },
      })

      await store.getState().commitChanges('/workspace', 'Test commit')

      expect(store.getState().selectedFilePath).toBeNull()
      expect(store.getState().selectedDiff).toBeNull()
    })

    it('应正确处理提交错误', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('Nothing to commit'))

      const store = createTestStore()
      await expect(
        store.getState().commitChanges('/workspace', 'Empty commit')
      ).rejects.toThrow('Nothing to commit')

      expect(store.getState().error).toBe('Nothing to commit')
    })
  })

  describe('stageFile', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [{ path: 'file.ts', status: 'modified' }],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应成功暂存文件', async () => {
      mockInvoke
        .mockResolvedValueOnce(undefined) // git_stage_file
        .mockResolvedValueOnce(mockStatus) // refreshStatus

      const store = createTestStore()
      await store.getState().stageFile('/workspace', 'src/file.ts')

      expect(mockInvoke).toHaveBeenCalledWith('git_stage_file', {
        workspacePath: '/workspace',
        filePath: 'src/file.ts',
      })
      expect(store.getState().isLoading).toBe(false)
    })

    it('应正确处理暂存错误', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('File not found'))

      const store = createTestStore()
      await expect(
        store.getState().stageFile('/workspace', 'missing.ts')
      ).rejects.toThrow('File not found')

      expect(store.getState().error).toBe('File not found')
    })
  })

  describe('unstageFile', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [{ path: 'file.ts', status: 'modified' }],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应成功取消暂存文件', async () => {
      mockInvoke
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      await store.getState().unstageFile('/workspace', 'src/file.ts')

      expect(mockInvoke).toHaveBeenCalledWith('git_unstage_file', {
        workspacePath: '/workspace',
        filePath: 'src/file.ts',
      })
    })
  })

  describe('discardChanges', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应成功丢弃变更', async () => {
      mockInvoke
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      await store.getState().discardChanges('/workspace', 'src/file.ts')

      expect(mockInvoke).toHaveBeenCalledWith('git_discard_changes', {
        workspacePath: '/workspace',
        filePath: 'src/file.ts',
      })
    })

    it('应正确处理丢弃变更错误', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('File has merge conflicts'))

      const store = createTestStore()
      await expect(
        store.getState().discardChanges('/workspace', 'conflicted.ts')
      ).rejects.toThrow('File has merge conflicts')
    })
  })

  describe('batchStage', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [
        { path: 'file1.ts', status: 'modified' },
        { path: 'file2.ts', status: 'added' },
      ],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应成功批量暂存文件', async () => {
      const mockResult: BatchStageResult = {
        success: true,
        stagedCount: 2,
        failedCount: 0,
        errors: [],
      }
      mockInvoke
        .mockResolvedValueOnce(mockResult)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      const result = await store.getState().batchStage('/workspace', ['file1.ts', 'file2.ts'])

      expect(mockInvoke).toHaveBeenCalledWith('git_batch_stage', {
        workspacePath: '/workspace',
        filePaths: ['file1.ts', 'file2.ts'],
      })
      expect(result.stagedCount).toBe(2)
    })

    it('应处理部分失败的情况', async () => {
      const mockResult: BatchStageResult = {
        success: false,
        stagedCount: 1,
        failedCount: 1,
        errors: [{ file: 'missing.ts', error: 'File not found' }],
      }
      mockInvoke
        .mockResolvedValueOnce(mockResult)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      const result = await store.getState().batchStage('/workspace', ['file1.ts', 'missing.ts'])

      expect(result.failedCount).toBe(1)
      expect(result.errors).toHaveLength(1)
    })
  })

  describe('batchUnstage', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [
        { path: 'file1.ts', status: 'modified' },
        { path: 'file2.ts', status: 'added' },
      ],
      unstaged: [],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应单次调用批量取消暂存并刷新 status', async () => {
      const mockResult = {
        ok: ['file1.ts', 'file2.ts'],
        failed: [],
        total: 2,
      }
      mockInvoke
        .mockResolvedValueOnce(mockResult)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      const result = await store.getState().batchUnstage('/workspace', ['file1.ts', 'file2.ts'])

      expect(mockInvoke).toHaveBeenCalledWith('git_batch_unstage', {
        workspacePath: '/workspace',
        filePaths: ['file1.ts', 'file2.ts'],
      })
      expect(result.ok).toHaveLength(2)
      expect(result.failed).toHaveLength(0)
      expect(mockInvoke).toHaveBeenCalledTimes(2) // batch_unstage + refreshStatus，无逐文件调用
    })

    it('应处理部分失败的情况', async () => {
      const mockResult = {
        ok: ['file1.ts'],
        failed: [{ path: 'missing.ts', error: 'File not found' }],
        total: 2,
      }
      mockInvoke
        .mockResolvedValueOnce(mockResult)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      const result = await store.getState().batchUnstage('/workspace', ['file1.ts', 'missing.ts'])

      expect(result.ok).toHaveLength(1)
      expect(result.failed).toHaveLength(1)
      expect(result.failed[0].path).toBe('missing.ts')
    })
  })

  describe('batchDiscard', () => {
    const mockStatus: GitRepositoryStatus = {
      branch: 'main',
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        { path: 'file1.ts', status: 'modified' },
        { path: 'file2.ts', status: 'modified' },
      ],
      untracked: [],
      conflicts: [],
      stashes: 0,
      isRebasing: false,
      isMerging: false,
      isCherryPicking: false,
      isReverting: false,
    }

    it('应单次调用批量丢弃并刷新 status', async () => {
      const mockResult = {
        ok: ['file1.ts'],
        failed: [],
        total: 1,
      }
      mockInvoke
        .mockResolvedValueOnce(mockResult)
        .mockResolvedValueOnce(mockStatus)

      const store = createTestStore()
      const result = await store.getState().batchDiscard('/workspace', ['file1.ts'])

      expect(mockInvoke).toHaveBeenCalledWith('git_batch_discard', {
        workspacePath: '/workspace',
        filePaths: ['file1.ts'],
      })
      expect(result.ok).toContain('file1.ts')
      expect(mockInvoke).toHaveBeenCalledTimes(2) // batch_discard + refreshStatus
    })
  })

  describe('getLog', () => {
    it('应成功获取提交历史', async () => {
      const mockCommits: GitCommit[] = [
        createMockCommit('abc123', 'Third commit'),
        createMockCommit('def456', 'Second commit'),
        createMockCommit('ghi789', 'Initial commit'),
      ]
      mockInvoke.mockResolvedValueOnce(mockCommits)

      const store = createTestStore()
      const result = await store.getState().getLog('/workspace')

      expect(mockInvoke).toHaveBeenCalledWith('git_get_log', {
        workspacePath: '/workspace',
        limit: 50,
        skip: 0,
        branch: null,
      })
      expect(result).toEqual(mockCommits)
      expect(store.getState().commits).toEqual(mockCommits)
    })

    it('应支持分页参数', async () => {
      const mockCommits: GitCommit[] = [
        createMockCommit('jkl012', 'Fourth commit'),
      ]
      mockInvoke.mockResolvedValueOnce(mockCommits)

      const store = createTestStore()
      await store.getState().getLog('/workspace', 10, 30)

      expect(mockInvoke).toHaveBeenCalledWith('git_get_log', {
        workspacePath: '/workspace',
        limit: 10,
        skip: 30,
        branch: null,
      })
    })

    it('应支持按分支筛选', async () => {
      const mockCommits: GitCommit[] = [
        createMockCommit('abc123', 'Feature commit'),
      ]
      mockInvoke.mockResolvedValueOnce(mockCommits)

      const store = createTestStore()
      await store.getState().getLog('/workspace', 50, 0, 'feature')

      expect(mockInvoke).toHaveBeenCalledWith('git_get_log', {
        workspacePath: '/workspace',
        limit: 50,
        skip: 0,
        branch: 'feature',
      })
    })

    it('应正确处理获取历史错误', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('Invalid branch name'))

      const store = createTestStore()
      const result = await store.getState().getLog('/workspace', 50, 0, 'nonexistent')

      expect(result).toEqual([])
      expect(store.getState().error).toBe('Invalid branch name')
    })
  })

  describe('getCommitDetails', () => {
    it('应成功获取并缓存提交详情', async () => {
      const mockDetails: GitCommitDetails = {
        commit: {
          sha: 'abcdef1234567890',
          shortSha: 'abcdef12',
          message: 'Update file',
          author: 'Test Author',
          authorEmail: 'test@example.com',
          timestamp: 1710000000,
          parents: ['parent123'],
        },
        files: [
          {
            file_path: 'src/file.ts',
            change_type: 'modified',
            old_content: 'old',
            new_content: 'new',
            additions: 1,
            deletions: 1,
            is_binary: false,
          },
        ],
        totalAdditions: 1,
        totalDeletions: 1,
      }
      mockInvoke.mockResolvedValueOnce(mockDetails)

      const store = createTestStore()
      const result = await store.getState().getCommitDetails('/workspace', 'abcdef12')

      expect(mockInvoke).toHaveBeenCalledWith('git_get_commit_details', {
        workspacePath: '/workspace',
        commitSha: 'abcdef12',
      })
      expect(result).toEqual(mockDetails)
      expect(store.getState().commitDetails.abcdef1234567890).toEqual(mockDetails)
      expect(store.getState().commitDetails.abcdef12).toEqual(mockDetails)
    })

    it('应正确处理提交详情错误', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('Commit not found'))

      const store = createTestStore()
      await expect(
        store.getState().getCommitDetails('/workspace', 'missing')
      ).rejects.toThrow('Commit not found')

      expect(store.getState().error).toBe('Commit not found')
    })
  })

  describe('getFileHistory', () => {
    it('应成功获取单文件提交历史', async () => {
      const mockEntries: GitFileHistoryEntry[] = [
        {
          commit: {
            sha: 'abcdef1234567890',
            shortSha: 'abcdef12',
            message: 'Update file',
            author: 'Test Author',
            authorEmail: 'test@example.com',
            timestamp: 1710000000,
            parents: ['parent123'],
          },
          file: {
            file_path: 'src/file.ts',
            change_type: 'modified',
            old_content: 'old',
            new_content: 'new',
            additions: 1,
            deletions: 1,
            is_binary: false,
          },
        },
      ]
      mockInvoke.mockResolvedValueOnce(mockEntries)

      const store = createTestStore()
      const result = await store.getState().getFileHistory('/workspace', 'src/file.ts', 25, 50, 'feature')

      expect(mockInvoke).toHaveBeenCalledWith('git_get_file_history', {
        workspacePath: '/workspace',
        filePath: 'src/file.ts',
        limit: 25,
        skip: 50,
        branch: 'feature',
      })
      expect(result).toEqual(mockEntries)
    })

    it('应正确处理单文件历史错误', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('File history failed'))

      const store = createTestStore()
      const result = await store.getState().getFileHistory('/workspace', 'src/file.ts')

      expect(mockInvoke).toHaveBeenCalledWith('git_get_file_history', {
        workspacePath: '/workspace',
        filePath: 'src/file.ts',
        limit: 50,
        skip: 0,
        branch: null,
      })
      expect(result).toEqual([])
      expect(store.getState().error).toBe('File history failed')
    })
  })
})
