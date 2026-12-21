/**
 * AttachMenu：附件上拉抽屉（P1 入口改造，2026-11-29；v2 2026-11-29 傍晚）。
 *  按钮点击展开四入口：拍照 / 相册图片 / 文件 / 浏览电脑。
 * portal 到 body、absolute 贴输入条上方（宿主 .shell-input overflow:hidden 会裁内联面板——
 * 与 ContextMeter/工作目录浮层同一条教训）。不引 fixed（插件 CSS 门禁禁 fixed）。
 *
 * 拍照（2026-11-29 v3，批次 C）：App（Capacitor 原生）走 @capacitor/camera 的系统相机
 *  Intent——原生层不吃 WebView 安全上下文限制，HTTP+IP 照常能拍（plans/long-memory-v2-plan.md §9.3）；
 *  浏览器侧维持 getUserMedia 视频截帧 + 非安全上下文置灰兜底。@capacitor/* 动态 import，
 *  纯浏览器场景不加载原生插件代码。
 * 浏览电脑：走 file-browser 服务端现成的 /api/fs/tree 会话漫游 API（默认开启），
 *  从盘符逐层浏览任意目录——不要求先登记工作区根。点文件即插入路径
 *  （AI 拿路径走 files/look 工具链，与本收件箱方案同一条路）；手输路径保留为兜底。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CameraIcon, ImageIcon, PaperclipIcon, FolderIcon } from './icons';
import { SRV } from './serverApi';

export interface AttachMenuPos { left: number; bottom: number; width: number; }

interface FsNode {
  name: string;
  isDir: boolean;
  path: string;
  isRoot?: boolean;
  isDrive?: boolean;
  missing?: boolean;
  hasChildren?: boolean;
}

interface Props {
  pos: AttachMenuPos;
  disabled?: boolean;
  onPickImages: () => void;
  onPickFiles: () => void;
  onShot: (file: File) => void;
  onInsertPath: (path: string) => void;
  onClose: () => void;
}

export function AttachMenu({ pos, disabled, onPickImages, onPickFiles, onShot, onInsertPath, onClose }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'menu' | 'camera' | 'browse'>('menu');
  const [camErr, setCamErr] = useState('');
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const [pathText, setPathText] = useState('');

  // 摄像头可用性：App（Capacitor 原生）走系统相机 Intent 不受限；浏览器非安全上下文
  // （HTTP+IP）getUserMedia 直接被拒，入口置灰。@capacitor/core 动态引入（浏览器零加载）
  const [nativeCam, setNativeCam] = useState(false);
  useEffect(() => {
    void (async () => {
      try {
        const { Capacitor } = await import('@capacitor/core');
        setNativeCam(Capacitor.isNativePlatform());
      } catch { setNativeCam(false); }
    })();
  }, []);
  const camBlocked = !nativeCam && (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || (typeof window !== 'undefined' && window.isSecureContext === false));

  // App 原生拍照：系统相机 Intent → DataUrl → File → onShot（与浏览器截图同一收件箱管道）
  const nativeShot = async (): Promise<void> => {
    setCamErr('');
    try {
      const { Camera, CameraResultType, CameraSource } = await import('@capacitor/camera');
      const photo = await Camera.getPhoto({
        resultType: CameraResultType.DataUrl,
        source: CameraSource.Camera,
        quality: 85,
        width: 1600,
        correctOrientation: true,
        saveToGallery: false,
      });
      if (!photo.dataUrl) return;
      const blob = await (await fetch(photo.dataUrl)).blob();
      const ext = photo.format === 'png' ? 'png' : 'jpg';
      onShot(new File([blob], `拍照_${Date.now()}.${ext}`, { type: blob.type || 'image/jpeg' }));
      onClose();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (!/cancel|no image/i.test(msg)) setCamErr(`相机调用失败：${msg}`);
    }
  };

  const openCamera = (): void => {
    if (nativeCam) { void nativeShot(); return; }
    setMode('camera');
  };

  // 浏览电脑：目录栈（空=顶层盘符/根列表），nodes=当前层，loading/err
  const [dirStack, setDirStack] = useState<string[]>([]);
  const [nodes, setNodes] = useState<FsNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [browseErr, setBrowseErr] = useState('');

  // 相机模式：申请摄像头，组件卸载/退出时停流
  useEffect(() => {
    if (mode !== 'camera') return;
    let alive = true;
    navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then((st) => {
        if (!alive) { st.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = st;
        if (videoRef.current) { videoRef.current.srcObject = st; void videoRef.current.play(); }
      })
      .catch(() => setCamErr('无法访问摄像头（需要 HTTPS 或 localhost，且须授权）'));
    return () => {
      alive = false;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [mode]);

  // 点外关闭（对齐工作目录浮层：无遮罩，不挡消息流滚动）
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [onClose]);

  // Esc 关闭；子模式下 Esc 先回菜单不直接关
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (mode === 'menu') onClose();
      else setMode('menu');
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [mode, onClose]);

  const stopCam = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; };

  const shot = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    canvas.getContext('2d')?.drawImage(v, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const ext = blob.type === 'image/jpeg' ? 'jpg' : 'png';
      onShot(new File([blob], `拍照_${Date.now()}.${ext}`, { type: blob.type }));
      stopCam();
      onClose();
    }, 'image/jpeg', 0.9);
  };

  // ---- 浏览电脑：/api/fs/tree 会话漫游（file-browser 服务端现成 API）----
  const fetchLayer = useCallback(async (dir: string | null) => {
    setLoading(true);
    setBrowseErr('');
    try {
      const url = dir ? `${SRV.fs}/tree?dir=${encodeURIComponent(dir)}` : `${SRV.fs}/tree`;
      const resp = await fetch(url, { credentials: 'include' });
      if (!resp.ok) {
        const j = (await resp.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error || `HTTP ${resp.status}`);
      }
      const j = (await resp.json()) as { nodes?: FsNode[] };
      setNodes(Array.isArray(j.nodes) ? j.nodes : []);
    } catch (e) {
      setBrowseErr(String((e as Error)?.message ?? e));
      setNodes([]);
    } finally {
      setLoading(false);
    }
  }, []);

  // 进入浏览模式时拉顶层（盘符 + 已登记根）
  useEffect(() => {
    if (mode === 'browse') void fetchLayer(null);
  }, [mode, fetchLayer]);

  const openDir = (dir: string) => {
    setDirStack((s) => [...s, dir]);
    void fetchLayer(dir);
  };
  const goBack = () => {
    setDirStack((s) => {
      const next = s.slice(0, -1);
      void fetchLayer(next.length ? next[next.length - 1] : null);
      return next;
    });
  };
  const currentDir = dirStack.length ? dirStack[dirStack.length - 1] : null;

  return createPortal(
    <div
      ref={rootRef}
      className="chat-ws-pop chat-attach-menu"
      role="dialog"
      aria-label="添加附件"
      style={{ left: pos.left, bottom: pos.bottom, width: pos.width }}
    >
      {mode === 'menu' && (
        <div className="chat-attach-menu-list">
          {camErr && <div className="chat-attach-camera-err">{camErr}</div>}
          <button
            className="chat-attach-menu-item"
            onClick={openCamera}
            disabled={disabled || camBlocked}
            title={camBlocked ? '当前访问方式（HTTP+IP）下浏览器禁用摄像头；App 内或 HTTPS 访问即可拍照' : ''}
          >
            <CameraIcon />拍照{camBlocked ? '（需 HTTPS/localhost）' : ''}
          </button>
          <button className="chat-attach-menu-item" onClick={() => { onPickImages(); onClose(); }}>
            <ImageIcon />相册图片
          </button>
          <button className="chat-attach-menu-item" onClick={() => { onPickFiles(); onClose(); }}>
            <PaperclipIcon />选择文件
          </button>
          <button className="chat-attach-menu-item" onClick={() => { setMode('browse'); setTimeout(() => pathInputRef.current?.focus(), 0); }}>
            <FolderIcon />浏览电脑（选文件/夹）
          </button>
        </div>
      )}
      {mode === 'camera' && (
        <div className="chat-attach-camera">
          {camErr ? <div className="chat-attach-camera-err">{camErr}</div> : <video ref={videoRef} playsInline muted className="chat-attach-camera-video" />}
          <div className="chat-attach-camera-bar">
            <button className="chat-attach-menu-item" onClick={() => { stopCam(); setMode('menu'); }}>返回</button>
            <button className="chat-attach-shot" onClick={shot} disabled={!!camErr}>拍摄</button>
          </div>
        </div>
      )}
      {mode === 'browse' && (
        <div className="chat-attach-browse">
          <div className="chat-attach-browse-head">
            <button className="chat-attach-menu-item" onClick={goBack} disabled={dirStack.length === 0 || loading}>上一级</button>
            <span className="chat-attach-browse-cwd" title={currentDir ?? ''}>{currentDir ?? '此电脑（盘符与已登记根）'}</span>
            <button className="chat-attach-menu-item" onClick={() => setMode('menu')}>返回</button>
          </div>
          <div className="chat-attach-browse-list" role="listbox" aria-label="文件列表">
            {loading && <div className="chat-attach-browse-tip">加载中…</div>}
            {!loading && browseErr && <div className="chat-attach-browse-tip">无法读取：{browseErr}</div>}
            {!loading && !browseErr && nodes.length === 0 && <div className="chat-attach-browse-tip">空目录</div>}
            {nodes.map((n) => (
              <button
                key={n.path}
                className="chat-attach-browse-item"
                title={n.path}
                onClick={() => (n.isDir ? openDir(n.path) : (onInsertPath(n.path), onClose()))}
              >
                {n.isDir ? <FolderIcon /> : <PaperclipIcon />}
                <span className="chat-attach-browse-name">{n.name}</span>
                {n.isDir && <span className="chat-attach-browse-hint">目录</span>}
              </button>
            ))}
          </div>
          <div className="chat-attach-browse-foot">
            <input
              ref={pathInputRef}
              className="chat-attach-path-input"
              value={pathText}
              placeholder="也可手输路径（兜底）"
              onChange={(e) => setPathText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && pathText.trim()) { onInsertPath(pathText.trim()); onClose(); }
              }}
            />
            <button className="chat-attach-shot" disabled={!pathText.trim()} onClick={() => { onInsertPath(pathText.trim()); onClose(); }}>插入</button>
          </div>
        </div>
      )}
    </div>,
    document.getElementById('plite-overlay-root') ?? document.body,
  );
}
