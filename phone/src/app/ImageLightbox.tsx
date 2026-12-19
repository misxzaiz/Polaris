/**
 * 统一全屏图片灯箱（服务本地画廊、StageDock 与 draw 图片卡）：
 * 支持左右切图、完整提示词回看、一键「设为形象参考图」「设为聊天壁纸」「基于此图继续画」「保存图片」「删除」。
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { app } from './controller.ts';
import { Icon } from './ui.tsx';

export interface LightboxImage {
  id?: string;
  url: string;
  title?: string;
  prompt?: string;
  model?: string;
}

export function ImageLightbox({
  images,
  initialIndex = 0,
  onClose,
  onDelete,
}: {
  images: LightboxImage[];
  initialIndex?: number;
  onClose: () => void;
  onDelete?: (img: LightboxImage) => void;
}): React.JSX.Element | null {
  const [idx, setIdx] = useState(Math.max(0, Math.min(images.length - 1, initialIndex)));
  const cur = images[idx];

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && idx > 0) setIdx((i) => i - 1);
      else if (e.key === 'ArrowRight' && idx < images.length - 1) setIdx((i) => i + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [idx, images.length, onClose]);

  if (!cur) return null;

  const setAsPersona = async (): Promise<void> => {
    await app.galleryAddPersona(cur.title?.slice(0, 16) || '参考图', cur.url);
    app.toast('已设为形象参考图（开启「带形象图参考」生效）', 'info');
  };

  const setAsWallpaper = (): void => {
    const s = app.state.settings;
    app.updateSettings({
      ui: { ...s.ui, dockPanelId: 'gallery' },
      galleryDock: { ...s.galleryDock, position: 'background', collapsed: false },
    });
    app.toast('已将画廊设为聊天背景壁纸', 'info');
  };

  const remix = (): void => {
    onClose();
    app.closePanelHub();
    const base = cur.prompt || cur.title || '这张图';
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: `请基于以下画面风格继续用 draw 创作变体：${base}` }));
  };

  const downloadImg = (): void => {
    const a = document.createElement('a');
    a.href = cur.url;
    a.download = `polaris-img-${Date.now().toString(36)}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return createPortal(
    <div className="pp-zoom-mask" onClick={onClose} role="dialog" aria-modal="true" aria-label="图片预览">
      <div className="pp-zoom-box" onClick={(e) => e.stopPropagation()}>
        <div className="pp-zoom-head">
          <span className="pp-small pp-muted">
            {images.length > 1 ? `${idx + 1} / ${images.length}` : '原图预览'}
            {cur.model ? ` · ${cur.model}` : ''}
          </span>
          <button type="button" className="pp-mini-btn" aria-label="关闭灯箱" onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="pp-zoom-stage">
          {idx > 0 && (
            <button type="button" className="pp-zoom-nav prev" aria-label="上一张" onClick={() => setIdx((i) => i - 1)}>
              ‹
            </button>
          )}
          <img src={cur.url} alt={cur.title ?? ''} />
          {idx < images.length - 1 && (
            <button type="button" className="pp-zoom-nav next" aria-label="下一张" onClick={() => setIdx((i) => i + 1)}>
              ›
            </button>
          )}
        </div>

        {(cur.prompt || cur.title) && (
          <div className="pp-zoom-prompt">{cur.prompt || cur.title}</div>
        )}

        <div className="pp-zoom-actions">
          <button type="button" className="pp-mini-btn" onClick={() => void setAsPersona()}>
            设为形象图
          </button>
          <button type="button" className="pp-mini-btn" onClick={setAsWallpaper}>
            设为壁纸
          </button>
          <button type="button" className="pp-mini-btn" onClick={remix}>
            继续创作
          </button>
          <button type="button" className="pp-mini-btn" onClick={downloadImg}>
            保存
          </button>
          {onDelete && (
            <button
              type="button"
              className="pp-mini-btn danger"
              onClick={() => {
                onDelete(cur);
                if (images.length <= 1) onClose();
                else setIdx((i) => Math.max(0, Math.min(images.length - 2, i)));
              }}
            >
              删除
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
