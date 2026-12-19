/**
 * 临时文件 & 附件收件箱可视化面板：
 * - 查看所有上传附件、AI 生图、浏览器截屏与 AI 临时生成的 `temp:...` 文件；
 * - 图片支持一键「AI 识图(look)」现场调用独立视觉模型输出 OCR/画面描述；
 * - 文本支持在线预览/编辑保存、一键复制 `temp:` 路径或发给 AI 继续处理、清理过期文件。
 */
import { useEffect, useRef, useState } from 'react';
import { formatBytes, type TempFileMeta } from '../../core/temp-files.ts';
import { describeActiveVisionModel } from '../../core/vision.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { fileToAttach } from '../attachments.ts';
import { Button, Icon, IconButton, relativeTime } from '../ui.tsx';

export function TempFilesPanel(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const [items, setItems] = useState<TempFileMeta[]>([]);
  const [kind, setKind] = useState<'image' | 'text' | 'other' | ''>('');
  const [q, setQ] = useState('');
  const [preview, setPreview] = useState<{ meta: TempFileMeta; text?: string; dataUrl?: string } | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [lookResult, setLookResult] = useState<{ model: string; text: string } | null>(null);
  const [looking, setLooking] = useState(false);
  const fileInRef = useRef<HTMLInputElement>(null);

  const reload = async (): Promise<void> => {
    const list = await app.listTempFiles({ q, kind });
    setItems(list);
  };

  useEffect(() => {
    void reload();
  }, [q, kind]);

  useEffect(() => {
    const onChanged = (): void => { void reload(); };
    window.addEventListener('polaris:temp-files-changed', onChanged);
    return () => window.removeEventListener('polaris:temp-files-changed', onChanged);
  }, [q, kind]);

  const openItem = async (m: TempFileMeta): Promise<void> => {
    setLookResult(null);
    setEditing(false);
    const res = await app.readTempFileItem(m.path);
    if (!res) {
      app.toast('文件已不存在', 'error');
      void reload();
      return;
    }
    if (res.meta.kind === 'image' && res.content.data) {
      setPreview({ meta: res.meta, dataUrl: `data:${res.meta.mime || 'image/jpeg'};base64,${res.content.data}` });
    } else {
      setPreview({ meta: res.meta, text: res.content.text ?? '（二进制文件，暂不支持文本预览）' });
      setEditDraft(res.content.text ?? '');
    }
  };

  const runLookNow = async (path: string): Promise<void> => {
    setLooking(true);
    setLookResult(null);
    try {
      const r = await app.lookImage(path);
      setLookResult({ model: r.model, text: r.text });
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setLooking(false);
    }
  };

  const onUploadFiles = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!files.length) return;
    let okCount = 0;
    for (const f of files) {
      const r = await fileToAttach(f, settings.attachments);
      if (!r.attach) {
        app.toast(r.reason || `跳过 ${f.name}`, 'error');
        continue;
      }
      if (r.attach.kind === 'image') {
        await app.writeTempFileItem({
          name: r.attach.part.name || f.name,
          mime: r.attach.part.mime,
          data: r.attach.part.data,
          source: 'upload',
        });
      } else {
        await app.writeTempFileItem({
          name: r.attach.part.name,
          mime: r.attach.part.mime,
          text: r.attach.part.text,
          data: r.attach.part.data,
          source: 'upload',
        });
      }
      okCount += 1;
    }
    if (okCount > 0) {
      app.toast(`已存入 ${okCount} 个临时文件`, 'info');
      void reload();
    }
  };

  const visionDesc = describeActiveVisionModel(settings);

  if (preview) {
    return (
      <div className="pp-stack" data-testid="temp-file-preview">
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => setPreview(null)}>
            <Icon name="back" size={14} /> 返回列表
          </Button>
          <span className="pp-grow pp-small pp-ellipsis"><strong>{preview.meta.name}</strong></span>
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => void navigator.clipboard?.writeText(preview.meta.path).then(() => app.toast('已复制路径', 'info'))}
          >
            复制路径
          </button>
          <button
            type="button"
            className="pp-mini-btn"
            onClick={async () => {
              const res = await app.readTempFileItem(preview.meta.path);
              if (!res) return;
              const ok = await app.saveBinaryFile(
                preview.meta.name,
                preview.meta.mime,
                res.content.data ? { base64: res.content.data } : { text: res.content.text ?? '' },
              );
              if (ok) app.toast(`已保存 ${preview.meta.name}`, 'info');
            }}
          >
            保存文件
          </button>
          <button
            type="button"
            className="pp-mini-btn on"
            onClick={() => {
              app.closePanelHub();
              window.dispatchEvent(
                new CustomEvent('polaris:ask', {
                  detail: preview.meta.kind === 'image'
                    ? `请用 look 工具识别这张图片：${preview.meta.path}`
                    : `请用 push_media 或 temp_files 查看并处理文件：${preview.meta.path}`,
                }),
              );
            }}
          >
            发给 AI
          </button>
        </div>

        <div className="pp-muted pp-mono pp-small">{preview.meta.path} · {formatBytes(preview.meta.size)}</div>

        {preview.dataUrl ? (
          <div className="pp-card pp-stack">
            <img src={preview.dataUrl} alt={preview.meta.name} style={{ width: '100%', maxHeight: 300, objectFit: 'contain', borderRadius: 10, background: '#000' }} />
            <div className="pp-row pp-wrap-row">
              <Button small variant="primary" disabled={looking} onClick={() => void runLookNow(preview.meta.path)}>
                {looking ? '正在识图…' : 'AI 识图 (look)'}
              </Button>
              <span className="pp-muted pp-small">识图模型：{visionDesc}</span>
            </div>
            {lookResult && (
              <div className="pp-card pp-stack" style={{ background: 'var(--surface-2)' }}>
                <div className="pp-small"><strong>识别结果（{lookResult.model}）</strong></div>
                <div className="pp-small" style={{ whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>{lookResult.text}</div>
              </div>
            )}
          </div>
        ) : editing ? (
          <div className="pp-stack">
            <textarea
              className="pp-input pp-input-block pp-mono"
              rows={12}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
            />
            <div className="pp-row">
              <Button
                small
                variant="primary"
                onClick={async () => {
                  await app.writeTempFileItem({
                    path: preview.meta.path,
                    name: preview.meta.name,
                    mime: preview.meta.mime,
                    text: editDraft,
                    source: preview.meta.source,
                  });
                  setPreview({ ...preview, text: editDraft });
                  setEditing(false);
                  app.toast('已保存修改', 'info');
                  void reload();
                }}
              >
                保存
              </Button>
              <Button small variant="soft" onClick={() => setEditing(false)}>取消</Button>
            </div>
          </div>
        ) : (
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <span className="pp-small pp-muted pp-grow">文本内容预览</span>
              {preview.meta.kind === 'text' && (
                <button type="button" className="pp-mini-btn" onClick={() => setEditing(true)}>编辑</button>
              )}
            </div>
            <pre className="pp-pre" style={{ maxHeight: 320 }}>{preview.text}</pre>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pp-stack" data-testid="temp-files-panel">
      <div className="pp-card pp-row pp-wrap-row">
        <div className="pp-grow">
          <div className="pp-small"><strong>识图模型 (look)：</strong>{visionDesc}</div>
          <div className="pp-muted pp-small">上传的附件、生图与 AI 临时产物均保存在 temp: 路径供 AI 读写与识图</div>
        </div>
        <button
          type="button"
          className="pp-mini-btn"
          onClick={() => {
            app.closePanelHub();
            app.openSettings('models');
          }}
        >
          配识图模型
        </button>
      </div>

      <div className="pp-row">
        <input className="pp-input pp-grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索文件名或 temp: 路径…" />
        <Button small variant="primary" onClick={() => fileInRef.current?.click()}>
          上传
        </Button>
        <input ref={fileInRef} type="file" multiple hidden onChange={(e) => void onUploadFiles(e)} />
      </div>

      <div className="pp-row pp-wrap-row">
        {([
          ['', '全部'],
          ['image', '图片'],
          ['text', '文本'],
          ['other', '其他'],
        ] as Array<['' | 'image' | 'text' | 'other', string]>).map(([k, lbl]) => (
          <button key={k || 'all'} type="button" className={`pp-mini-btn${kind === k ? ' on' : ''}`} onClick={() => setKind(k)}>
            {lbl}
          </button>
        ))}
        <span className="pp-grow" />
        {items.length > 0 && (
          <button
            type="button"
            className="pp-mini-btn danger"
            onClick={async () => {
              const n = await app.purgeTempFiles(0);
              app.toast(`已清空 ${n} 个临时文件`, 'info');
              void reload();
            }}
          >
            清空全部
          </button>
        )}
      </div>

      {items.length === 0 ? (
        <div className="pp-card pp-muted pp-small">
          暂无临时文件。对话中上传图片/文档附件、生成图片或点上方「上传」都会出现在这里。
        </div>
      ) : (
        <div className="pp-stack">
          {items.map((f) => (
            <div key={f.path} className="pp-card pp-row">
              <button type="button" className="pp-app-main pp-grow" onClick={() => void openItem(f)}>
                <div className="pp-small pp-ellipsis">
                  <strong>{f.kind === 'image' ? '🖼️ ' : f.kind === 'text' ? '📄 ' : '📦 '}{f.name}</strong>
                </div>
                <div className="pp-muted pp-small pp-ellipsis">
                  {f.path} · {formatBytes(f.size)} · {relativeTime(f.at)}
                </div>
              </button>
              <IconButton
                label="删除文件"
                onClick={async () => {
                  await app.removeTempFileItem(f.path);
                  void reload();
                }}
              >
                <Icon name="trash" size={16} />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
