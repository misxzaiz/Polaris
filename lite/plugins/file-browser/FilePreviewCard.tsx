/**
 * 对话内文件预览卡片（file-browser 渲染器；chat-lite artifact 块经
 * CHANNEL_ARTIFACT_RENDERERS(@sdk) 查表渲染本组件，同 html-preview PreviewCard 模式）。
 *
 * AI 经 cap.tool.fs read 读到文件后，由 agent-runner/编排侧 emit artifact.created
 * （rendererType: 'file-preview'，data: { path, rootId, text?, mime?, data?, isText?, size? }），
 * 本卡片在对话流内直接展示内容摘要；「在文件浏览器打开」经 CHANNEL_PANEL_INTENT
 * 把右栏切到文件面板，并派发 file-browser:open 让 Panel 直开该文件 tab。
 */
import { useEffect, useState } from 'react';
import { CHANNEL_PANEL_INTENT, CHANNEL_DRAWER_STATE, CHANNEL_DRAWER_EVENT } from '@sdk';

export interface FilePreviewCardProps {
  callId: string;
  title: string;
  data: {
    path?: string;
    rootId?: string;
    text?: string;
    isText?: boolean;
    mime?: string;
    data?: string;
    size?: number;
  };
}

const FILE_PANEL_TITLE = '文件';

/** 面板直达：展开右栏抽屉切到文件面板（与 chat-lite openPanelDirect 同链路），再带文件路径 */
function openInFileBrowser(path: string): void {
  const w = window as unknown as Record<string, unknown>;
  w[CHANNEL_DRAWER_STATE] = 'panel';
  window.dispatchEvent(new CustomEvent(CHANNEL_DRAWER_EVENT, { detail: 'panel' }));
  window.dispatchEvent(new CustomEvent(CHANNEL_PANEL_INTENT, { detail: { slot: 'panel', title: FILE_PANEL_TITLE } }));
  // Panel 监听：切到该文件 tab（detail.path；rootId 可选）
  window.dispatchEvent(new CustomEvent('file-browser:open', { detail: { path } }));
}

export function FilePreviewCard({ callId, title, data }: FilePreviewCardProps) {
  const [expanded, setExpanded] = useState(false);
  const path = data.path ?? title;
  const isImg = !data.isText && !!data.data;
  // 摘要：文本取前 60 行；图片直接 base64 缩略
  const lines = (data.text ?? '').split('\n');
  const clipped = lines.length > 60;
  const summary = lines.slice(0, 60).join('\n');

  useEffect(() => { /* 预留：滚动定位 */ }, []);

  return (
    <div className="fpc-card" data-testid={`fpc-${callId}`}>
      <div className="fpc-head">
        <span className="fpc-badge">FILE</span>
        <span className="fpc-title" title={path}>{path}</span>
        {data.size !== undefined && <span className="fpc-size">{data.size}B</span>}
      </div>
      {isImg ? (
        <img className="fpc-img" alt={path} src={`data:${data.mime ?? 'image/png'};base64,${data.data}`} />
      ) : (
        <pre className={`fpc-pre ${expanded ? 'fpc-pre-open' : ''}`}>{clipped && !expanded ? `${summary}\n…（共 ${lines.length} 行，展开查看）` : (data.text ?? '')}</pre>
      )}
      <div className="fpc-ops">
        {!isImg && clipped && (
          <button type="button" className="fpc-btn" onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开全文'}</button>
        )}
        <button type="button" className="fpc-btn fpc-btn-primary" onClick={() => openInFileBrowser(path)}>在文件浏览器打开</button>
      </div>
    </div>
  );
}

export default FilePreviewCard;
