import { memo, useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ChevronDown, Folder, Loader2, Copy, FolderOpen, Download, Info } from 'lucide-react';
import { clsx } from 'clsx';
import { FileIcon } from './FileIcon';
import { ContextMenu, isHtmlFile, type ContextMenuItem } from './ContextMenu';
import { FileDetailsModal } from './FileDetailsModal';
import { useFileExplorerStore, useFileEditorStore, useToastStore } from '@/stores';
import { openInDefaultApp } from '@/services/tauri';
import { isTauri } from '@/utils/platform';
import { InputDialog } from '../Common/InputDialog';
import { ConfirmDialog } from '../Common/ConfirmDialog';
import { IconFile, IconFolder, IconEdit, IconTrash, IconExternalLink, IconOpen } from '../Common/Icons';
import type { FileInfo } from '@/types';
import { formatFileSize } from '@/types/attachment';
import { getParentPath, joinPath, normalizePath, isValidFileName } from '@/utils/path';

interface FileTreeNodeProps {
  file: FileInfo;
  level: number;
  isExpanded: boolean;
  isSelected: boolean;
  expandedFolders: Set<string>;
  loadingFolders: Set<string>;
}

export const FileTreeNode = memo<FileTreeNodeProps>(({
  file,
  level,
  isExpanded,
  isSelected,
  expandedFolders,
  loadingFolders,
}) => {
  const { t } = useTranslation('fileExplorer');
  const {
    load_folder_content,
    get_cached_folder_content,
    toggle_folder,
    select_file,
    create_file,
    create_directory,
    delete_file,
    rename_file,
    copy_file,
    cut_file,
    paste_file,
    save_dropped_file,
    clipboard,
    selected_file: storeSelectedFile,
    highlighted_path,
  } = useFileExplorerStore();
  const openFile = useFileEditorStore((s) => s.openFile);
  // 使用稳定函数引用而非订阅整 toastStore，避免每次弹窗通知导致整棵文件树重渲染
  const toast = useMemo(() => ({
    success: (title: string, message?: string) => useToastStore.getState().success(title, message),
    error: (title: string, message?: string) => useToastStore.getState().error(title, message),
    info: (title: string, message?: string) => useToastStore.getState().info(title, message),
    warning: (title: string, message?: string) => useToastStore.getState().warning(title, message),
  }), []);

  const nodeRef = useRef<HTMLDivElement>(null);

  const [contextMenu, setContextMenu] = useState<{
    visible: boolean;
    x: number;
    y: number;
  }>({ visible: false, x: 0, y: 0 });

  const [inputDialog, setInputDialog] = useState<{
    visible: boolean;
    title: string;
    message: string;
    defaultValue: string;
    action: 'create-file' | 'create-folder' | 'rename';
  }>({ visible: false, title: '', message: '', defaultValue: '', action: 'create-file' });

  const [confirmDialog, setConfirmDialog] = useState<{
    visible: boolean;
    message: string;
  }>({ visible: false, message: '' });

  const [detailsVisible, setDetailsVisible] = useState(false);

  useEffect(() => {
    if (file.is_dir && isExpanded) {
      const cached = get_cached_folder_content(file.path);

      // 只有当缓存不存在且 children 尚未加载时才触发加载
      // 注意：file.children 可能是 null/undefined（未加载）或数组（已加载）
      // 空数组 [] 表示已加载且为空，不应再次触发加载
      if (!cached && file.children == null) {
        load_folder_content(file.path);
      }
    }
  }, [file.is_dir, file.path, isExpanded, file.children, load_folder_content, get_cached_folder_content]);

  // Reveal in Explorer: scroll into view when highlighted
  const isHighlighted = highlighted_path != null && normalizePath(file.path) === highlighted_path;

  useEffect(() => {
    if (isHighlighted && nodeRef.current) {
      nodeRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [isHighlighted]);

  const handleClick = async (e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();

    if (file.is_dir) {
      toggle_folder(file.path);

      if (!isExpanded) {
        const cached = get_cached_folder_content(file.path);

        // 只有当缓存不存在且 children 尚未加载时才触发加载
        if (!cached && file.children == null) {
          await load_folder_content(file.path);
        }
      }
    } else {
      select_file(file);
      // 直接调用 store 的 openFile
      await openFile(file.path, file.name);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleClick(e);
    }
  };

  const isLoading = file.is_dir && loadingFolders.has(normalizePath(file.path));
  const isCutSource = clipboard?.operation === 'cut' && normalizePath(clipboard.sourcePath) === normalizePath(file.path);

  // 秒级时间戳字符串 → 本地化日期时间（非法值回退原始字符串）
  const formatTimestamp = useCallback((seconds: string | undefined): string => {
    if (seconds == null || seconds === '') return '';
    const ms = Number(seconds) * 1000;
    if (Number.isNaN(ms)) return seconds;
    return new Date(ms).toLocaleString();
  }, []);

  // children 状态:
  // - null/undefined: 尚未加载
  // - []: 空数组，确实为空
  // - [items]: 有内容
  const hasChildren = file.children != null && file.children.length > 0;
  const isChildrenLoaded = file.children != null;

  const closeContextMenu = useCallback(() => {
    setContextMenu({ visible: false, x: 0, y: 0 });
  }, []);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    select_file(file);

    setContextMenu({
      visible: true,
      x: e.clientX,
      y: e.clientY,
    });
  }, [file, select_file]);

  const handleNodeDragOver = useCallback((e: React.DragEvent) => {
    if (!file.is_dir || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  }, [file.is_dir]);

  const handleNodeDrop = useCallback(async (e: React.DragEvent) => {
    if (!file.is_dir) return;
    e.preventDefault();
    e.stopPropagation();

    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;

    for (const droppedFile of files) {
      await save_dropped_file(file.path, droppedFile);
    }
    toast.success(t('toast.dropped'), files.length === 1 ? files[0].name : String(files.length));
  }, [file.is_dir, file.path, save_dropped_file, t, toast]);

  const getMenuItems = useCallback((): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [
      {
        id: 'open',
        label: file.is_dir ? t('contextMenu.openFolder') : t('contextMenu.openFile'),
        icon: <IconOpen size={14} />,
        action: async () => {
          if (file.is_dir) {
            toggle_folder(file.path);
          } else {
            await openFile(file.path, file.name);
          }
        },
      },
    ];

    if (file.is_dir) {
      items.push({
        id: 'create-file',
        label: t('contextMenu.newFile'),
        icon: <IconFile size={14} />,
        action: () => {
          setInputDialog({
            visible: true,
            title: t('contextMenu.newFile'),
            message: t('contextMenu.inputFileName'),
            defaultValue: '',
            action: 'create-file',
          });
        },
      });

      items.push({
        id: 'create-folder',
        label: t('contextMenu.newFolder'),
        icon: <IconFolder size={14} />,
        action: () => {
          setInputDialog({
            visible: true,
            title: t('contextMenu.newFolder'),
            message: t('contextMenu.inputFolderName'),
            defaultValue: '',
            action: 'create-folder',
          });
        },
      });
    }

    items.push({ id: 'separator-1', label: '-', icon: undefined, action: () => {} });

    // 属性（展示入口：类型/大小/修改/创建时间/路径，经 cap.fs getFileInfo）
    items.push({
      id: 'properties',
      label: t('contextMenu.properties'),
      icon: <Info size={14} />,
      action: () => {
        setDetailsVisible(true);
      },
    });

    // 复制文件路径
    items.push({
      id: 'copy-path',
      label: t('contextMenu.copyPath'),
      icon: <Copy size={14} />,
      action: async () => {
        await navigator.clipboard.writeText(file.path);
      },
    });

    // 在外部文件管理器打开（仅桌面端）
    if (isTauri()) {
      items.push({
        id: 'open-in-explorer',
        label: file.is_dir ? t('contextMenu.openInExplorer') : t('contextMenu.openFolderInExplorer'),
        icon: <FolderOpen size={14} />,
        action: async () => {
          try {
            const { openPath } = await import('@tauri-apps/plugin-opener');
            const targetPath = file.is_dir ? file.path : getParentPath(file.path);
            if (targetPath) await openPath(targetPath);
          } catch {
            // no-op
          }
        },
      });
      items.push({ id: 'separator-2', label: '-', icon: undefined, action: () => {} });
    }

    // 复制文件
    items.push({
      id: 'copy',
      label: t('contextMenu.copy'),
      icon: <Copy size={14} />,
      action: () => {
        copy_file(file);
        toast.success(t('toast.copied'), file.name);
      },
    });

    // 剪切文件
    items.push({
      id: 'cut',
      label: t('contextMenu.cut'),
      icon: <IconEdit size={14} />,
      action: () => {
        cut_file(file);
        toast.success(t('toast.cut'), file.name);
      },
    });

    // 粘贴（仅目录显示）
    if (file.is_dir && clipboard) {
      items.push({
        id: 'paste',
        label: t('contextMenu.paste'),
        icon: <IconFolder size={14} />,
        action: async () => {
          await paste_file(file.path);
          toast.success(t('toast.pasted'), clipboard.sourceFile.name);
        },
      });
    }

    items.push({ id: 'separator-rename', label: '-', icon: undefined, action: () => {} });

    items.push({
      id: 'rename',
      label: t('contextMenu.rename'),
      icon: <IconEdit size={14} />,
      action: () => {
        setInputDialog({
          visible: true,
          title: t('contextMenu.rename'),
          message: t('contextMenu.inputNewName'),
          defaultValue: file.name,
          action: 'rename',
        });
      },
    });

    items.push({
      id: 'delete',
      label: t('contextMenu.delete'),
      icon: <IconTrash size={14} />,
      action: () => {
        const itemType = file.is_dir ? t('contextMenu.newFolder') : t('contextMenu.newFile');
        setConfirmDialog({
          visible: true,
          message: t('confirmDeleteMessage', { type: itemType.toLowerCase(), name: file.name }),
        });
      },
    });

    items.push({ id: 'separator-3', label: '-', icon: undefined, action: () => {} });

    // 下载（Tauri: 选择路径后保存; Web: 浏览器默认下载）
    if (!file.is_dir) {
      items.push({
        id: 'download',
        label: t('contextMenu.downloadFile'),
        icon: <Download size={14} />,
        action: async () => {
          if (isTauri()) {
            // Tauri: 弹出保存对话框让用户选择路径
            const { save } = await import('@tauri-apps/plugin-dialog');
            const destination = await save({
              defaultPath: file.name,
            });
            if (!destination) return;

            const { copyPath } = await import('@/services/tauri/fileService');
            await copyPath(file.path, destination);
          } else {
            // Web: 浏览器默认下载行为（复用 fileService）
            const { downloadFile } = await import('@/services/tauri/fileService');
            await downloadFile(file.path, file.name);
          }
        },
      });
    }

    if (isHtmlFile(file)) {
      items.push({ id: 'separator-4', label: '-', icon: undefined, action: () => {} });
      items.push({
        id: 'open-in-browser',
        label: t('contextMenu.openInBrowser'),
        icon: <IconExternalLink size={14} />,
        action: async () => {
          await openInDefaultApp(file.path);
        },
      });
    }

    return items;
  }, [file, toggle_folder, openFile, t, copy_file, cut_file, paste_file, clipboard, toast]);

  const handleInputDialogConfirm = async (value: string) => {
    if (!value) return;

    if (inputDialog.action === 'create-file') {
      if (isValidFileName(value)) {
        const fullPath = joinPath(file.path, value);
        await create_file(fullPath, '');
        setInputDialog({ ...inputDialog, visible: false });
      }
    } else if (inputDialog.action === 'create-folder') {
      if (isValidFileName(value)) {
        const fullPath = joinPath(file.path, value);
        await create_directory(fullPath);
        setInputDialog({ ...inputDialog, visible: false });
      }
    } else if (inputDialog.action === 'rename') {
      if (value && value !== file.name && isValidFileName(value)) {
        await rename_file(file.path, value);
        setInputDialog({ ...inputDialog, visible: false });
      }
    }
  };

  const handleConfirmDialogConfirm = async () => {
    await delete_file(file.path);
    setConfirmDialog({ ...confirmDialog, visible: false });
  };

  const validateInput = (value: string) => {
    if (!value || value.trim().length === 0) {
      return t('contextMenu.nameEmpty');
    }
    if (!isValidFileName(value)) {
      return t('contextMenu.nameInvalid');
    }
    if (inputDialog.action === 'rename' && value === file.name) {
      return t('contextMenu.nameSame');
    }
    return null;
  };

  return (
    <div ref={nodeRef}>
      <div
        className={clsx(
          'flex items-center px-2 py-1.5 cursor-pointer rounded transition-colors',
          'hover:bg-background-hover',
          isSelected && 'bg-primary/20 border-l-2 border-primary',
          isCutSource && 'opacity-50',
          isHighlighted && 'animate-pulse bg-primary/30 ring-1 ring-primary/50 rounded'
        )}
        style={{ paddingLeft: `${level * 16 + 8}px` }}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
        onDragOver={handleNodeDragOver}
        onDrop={handleNodeDrop}
        role="button"
        tabIndex={0}
        aria-label={file.is_dir ? t('ariaLabel.folder', { name: file.name }) : t('ariaLabel.file', { name: file.name })}
      >
        {file.is_dir && (
          <span className="mr-1 flex-shrink-0">
            {isLoading ? (
              <Loader2 className="w-3.5 h-3.5 text-text-muted animate-spin" />
            ) : isExpanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-text-muted" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-text-muted" />
            )}
          </span>
        )}

        {!file.is_dir && <span className="mr-1 w-3.5 flex-shrink-0" />}

        {file.is_dir ? (
          <Folder className={clsx(
            'mr-2 w-4 h-4 flex-shrink-0',
            isExpanded ? 'text-primary' : 'text-text-muted'
          )} />
        ) : (
          <FileIcon
            file={file}
            className="mr-2 w-4 h-4 flex-shrink-0"
          />
        )}

        <span
          className="text-sm text-text-primary truncate flex-1 min-w-0"
          title={file.name}
        >
          {file.name}
        </span>

        {/* 行尾信息：文件显示大小；悬浮提示显示修改时间 */}
        {!file.is_dir && file.size != null && (
          <span
            className="ml-2 text-xs text-text-muted flex-shrink-0 tabular-nums"
            title={file.modified ? `${t('row.modified')}: ${formatTimestamp(file.modified)}` : undefined}
          >
            {formatFileSize(file.size)}
          </span>
        )}
        {file.is_dir && (
          <span
            className="ml-2 text-xs text-text-tertiary flex-shrink-0 tabular-nums"
            title={file.modified ? `${t('row.modified')}: ${formatTimestamp(file.modified)}` : undefined}
          >
            {file.child_count != null ? `${file.child_count} ${t('row.items')}` : ''}
          </span>
        )}
      </div>
      
      {file.is_dir && isExpanded && hasChildren && (
        <div className="animate-panel-in">
          {file.children?.map(child => (
            <FileTreeNode
              key={child.path}
              file={child}
              level={level + 1}
              isExpanded={expandedFolders.has(normalizePath(child.path))}
              isSelected={storeSelectedFile?.path === child.path}
              expandedFolders={expandedFolders}
              loadingFolders={loadingFolders}
            />
          ))}
        </div>
      )}

      {/* 正在加载时显示加载状态 */}
      {file.is_dir && isExpanded && isLoading && (
        <div
          style={{ paddingLeft: `${(level + 1) * 16 + 8}px` }}
          className="text-xs text-text-tertiary py-1 animate-pulse"
        >
          {t('loading')}
        </div>
      )}

      {/* 已加载且确实为空时显示空文件夹提示 */}
      {file.is_dir && isExpanded && !isLoading && isChildrenLoaded && !hasChildren && (
        <div
          style={{ paddingLeft: `${(level + 1) * 16 + 8}px` }}
          className="text-xs text-text-tertiary py-1 italic"
        >
          {t('empty.folder')}
        </div>
      )}

      {/* 右键菜单 */}
      <ContextMenu
        visible={contextMenu.visible}
        x={contextMenu.x}
        y={contextMenu.y}
        items={getMenuItems()}
        onClose={closeContextMenu}
      />

      {/* 输入对话框 */}
      {inputDialog.visible && (
        <InputDialog
          title={inputDialog.title}
          message={inputDialog.message}
          defaultValue={inputDialog.defaultValue}
          onConfirm={handleInputDialogConfirm}
          onCancel={() => setInputDialog({ ...inputDialog, visible: false })}
          validate={validateInput}
        />
      )}

      {/* 确认对话框 */}
      {confirmDialog.visible && (
        <ConfirmDialog
          message={confirmDialog.message}
          onConfirm={handleConfirmDialogConfirm}
          onCancel={() => setConfirmDialog({ ...confirmDialog, visible: false })}
          type="danger"
        />
      )}

      {/* 属性弹窗 */}
      {detailsVisible && (
        <FileDetailsModal
          file={file}
          onClose={() => setDetailsVisible(false)}
        />
      )}
    </div>
  );
});

FileTreeNode.displayName = 'FileTreeNode';
