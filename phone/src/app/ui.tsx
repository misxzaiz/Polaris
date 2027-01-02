/** 界面基础件：图标与几个通用控件。 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useEffect, type ReactElement } from 'react';
import { app } from './controller.ts';
import { useOverlay } from './useOverlay.ts';

export type IconName =
  | 'menu' | 'plus' | 'send' | 'stop' | 'settings' | 'copy' | 'check' | 'x' | 'chevron' | 'down'
  | 'trash' | 'edit' | 'mic' | 'clip' | 'image' | 'refresh' | 'more' | 'monitor' | 'link' | 'search'
  | 'alert' | 'download' | 'upload' | 'spark' | 'eye' | 'eyeOff' | 'message' | 'clipboard' | 'bell'
  | 'pin' | 'volume' | 'globe' | 'clock' | 'phone' | 'cpu' | 'back' | 'folder' | 'file' | 'camera'
  | 'apps' | 'map' | 'code' | 'maximize' | 'minimize' | 'newChat' | 'sliders' | 'play' | 'toTop'
  | 'grid' | 'star';

const P: Record<IconName, ReactElement> = {
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  plus: <path d="M12 5v14M5 12h14" />,
  send: <path d="M12 19V5M5 12l7-7 7 7" />,
  stop: <path d="M7 7h10v10H7z" fill="currentColor" />,
  settings: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 6h16M4 12h16M4 18h16" />
      <circle cx="8" cy="6" r="2" fill="var(--bg-surface)" />
      <circle cx="16" cy="12" r="2" fill="var(--bg-surface)" />
      <circle cx="10" cy="18" r="2" fill="var(--bg-surface)" />
    </>
  ),
  copy: <path d="M9 9h10v12H9zM5 15V3h10" />,
  check: <path d="M5 12l5 5L20 7" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  down: <path d="M6 9l6 6 6-6" />,
  toTop: <path d="M5 5h14M12 19V9M7.5 13.5L12 9l4.5 4.5" />,
  grid: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
    </>
  ),
  trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />,
  edit: <path d="M4 20h4L20 8l-4-4L4 16v4z" />,
  mic: <path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3" />,
  clip: <path d="M21 12l-8.5 8.5a5 5 0 0 1-7-7L14 5a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 8" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.6" />
      <path d="M21 16l-5-5-9 9" />
    </>
  ),
  camera: (
    <>
      <path d="M3 9a1 1 0 0 1 1-1h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
      <circle cx="12" cy="13.5" r="3.4" />
    </>
  ),
  refresh: <path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" />,
  more: (
    <>
      <circle cx="12" cy="5" r="1.3" fill="currentColor" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" />
      <circle cx="12" cy="19" r="1.3" fill="currentColor" />
    </>
  ),
  monitor: <path d="M3 5h18v12H3zM8 21h8M12 17v4" />,
  link: (
    <>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20 20l-4.3-4.3" />
    </>
  ),
  alert: <path d="M12 3l10 18H2zM12 10v4M12 17v.5" />,
  download: <path d="M12 3v12M7 10l5 5 5-5M4 21h16" />,
  upload: <path d="M12 15V3M7 8l5-5 5 5M4 21h16" />,
  spark: <path d="M12 2l2.5 6.5L21 11l-6.5 2.5L12 20l-2.5-6.5L3 11l6.5-2.5z" fill="currentColor" stroke="none" />,
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: <path d="M3 3l18 18M10.6 5.2A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7c1.6 0 3-.4 4.3-1" />,
  message: <path d="M4 5h16v11H8l-4 4z" />,
  clipboard: <path d="M9 4h6v3H9zM8 5H6v16h12V5h-2M9 12h6M9 16h6" />,
  bell: <path d="M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 21a2 2 0 0 0 4 0" />,
  pin: <path d="M12 21s7-6.3 7-12a7 7 0 1 0-14 0c0 5.7 7 12 7 12zM12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6" />,
  volume: <path d="M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" />,
  globe: <path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />,
  clock: <path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2" />,
  phone: <path d="M7 2h10v20H7zM11 18h2" />,
  cpu: <path d="M8 8h8v8H8zM4 10h4M4 14h4M16 10h4M16 14h4M10 4v4M14 4v4M10 16v4M14 16v4" />,
  back: <path d="M15 5l-7 7 7 7" />,
  folder: <path d="M3 6h6l2 2h10v12H3z" />,
  file: <path d="M6 3h8l4 4v14H6zM14 3v4h4" />,
  apps: (
    <>
      <rect x="4" y="4" width="6" height="6" rx="1.4" />
      <rect x="14" y="4" width="6" height="6" rx="1.4" />
      <rect x="4" y="14" width="6" height="6" rx="1.4" />
      <rect x="14" y="14" width="6" height="6" rx="1.4" />
    </>
  ),
  map: <path d="M9 4L3 7v13l6-3 6 3 6-3V4l-6 3-6-3zM9 4v13M15 7v13" />,
  code: <path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />,
  maximize: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  minimize: <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />,
  newChat: <path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M18 3v6M15 6h6" />,
  play: <path d="M7 5l12 7-12 7z" fill="currentColor" stroke="none" />,
  star: <path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.8L12 16.8l-5.3 2.8 1.1-5.8-4.3-4.1 5.9-.8z" />,
};

export function Icon({ name, size = 20, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {P[name]}
    </svg>
  );
}

export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="pp-spinner" style={{ width: size, height: size }} aria-label="进行中" />;
}

export function Pill({ tone = 'neutral', children }: { tone?: 'neutral' | 'ok' | 'warn' | 'bad' | 'accent'; children: ReactNode }) {
  return <span className={`pp-pill pp-pill-${tone}`}>{children}</span>;
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'soft'; small?: boolean };
export function Button({ variant = 'soft', small, className, ...rest }: BtnProps) {
  return <button type="button" className={`pp-btn pp-btn-${variant}${small ? ' pp-btn-sm' : ''} ${className ?? ''}`} {...rest} />;
}

export function IconButton({ className, label, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button type="button" className={`pp-iconbtn ${className ?? ''}`} aria-label={label} title={label} {...rest} />
  );
}

export function Toggle({ on, onChange, disabled, label }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={`pp-toggle${on ? ' is-on' : ''}`}
      onClick={() => onChange(!on)}
    >
      <span className="pp-toggle-knob" />
    </button>
  );
}

export function Field({ label, hint, children }: { label?: string; hint?: string; children: ReactNode }) {
  return (
    <label className="pp-field">
      {label && <span className="pp-field-label">{label}</span>}
      {children}
      {hint && <span className="pp-field-hint">{hint}</span>}
    </label>
  );
}

/** 底部弹出的面板（手机上比居中对话框更好用）。
 *  2C：经 useOverlay 统一登记——Esc/遮罩点击仅栈顶消费，关闭还原焦点，多 Sheet 叠开不误关下层。 */
export function Sheet({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const overlay = useOverlay(true, onClose, 'sheet');
  useEffect(() => {
    app.clearToast();
  }, []);
  return (
    <div className="pp-sheet-backdrop" onClick={() => overlay.requestClose()} role="presentation">
      <div className="pp-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="pp-sheet-handle" aria-hidden="true" />
        <div className="pp-sheet-head">
          <span className="pp-sheet-title">{title}</span>
          <IconButton label="关闭" onClick={onClose}>
            <Icon name="x" />
          </IconButton>
        </div>
        <div className="pp-sheet-body">{children}</div>
        {footer && <div className="pp-sheet-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function relativeTime(at: number, now = Date.now()): string {
  const diff = now - at;
  const m = Math.round(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} 天前`;
  const date = new Date(at);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}
