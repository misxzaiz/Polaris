/**
 * 全局划词翻译浮标 + 统一快捷译文浮卡（TranslateOverlay）：
 * - 监听 App 内文本选中（跳过输入框、纯数字与可选跳过代码块），在选区附近浮出极轻 32px「译」胶囊；
 * - 统一承接：App 内划词、轻浏览器网页划词、Android 跨 App「Polaris 翻译」与分享条快捷翻译；
 * - 浮卡内支持秒切目标语重译、复制、朗读、问 AI 详解与打开完整翻译面板。
 */
import { useEffect, useRef, useState } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { TRANSLATE_LANGS, langLabelOf } from '../core/translate.ts';
import { Button, Icon, IconButton, Spinner } from './ui.tsx';

interface SelectionChip {
  text: string;
  left: number;
  top: number;
}

function isEditableOrIgnored(node: Node | null, skipCode: boolean): boolean {
  let el: HTMLElement | null = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  while (el) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable) return true;
    if (el.closest('[data-testid="translate-quick-card"], [data-testid="translate-sel-chip"]')) return true;
    if (skipCode && (tag === 'CODE' || tag === 'PRE')) return true;
    el = el.parentElement;
  }
  return false;
}

export function TranslateOverlay(): React.JSX.Element | null {
  const quick = useStore(app.store, (s) => s.quickTranslate);
  const trCfg = useStore(app.store, (s) => s.settings.translate);
  const [chip, setChip] = useState<SelectionChip | null>(null);
  const [srcExpanded, setSrcExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setSrcExpanded(false);
    setCopied(false);
  }, [quick?.id]);

  // 监听 App 内划词选区
  useEffect(() => {
    if (!trCfg.selectionPopup) {
      setChip(null);
      return;
    }

    const inspectSelection = (): void => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setChip(null);
        return;
      }
      const text = sel.toString().replace(/\s+/g, ' ').trim();
      if (text.length < 2 || text.length > 2000 || /^[\d\s\p{P}\p{S}]+$/u.test(text)) {
        setChip(null);
        return;
      }
      if (isEditableOrIgnored(sel.anchorNode, trCfg.skipCode) || isEditableOrIgnored(sel.focusNode, trCfg.skipCode)) {
        setChip(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setChip(null);
        return;
      }
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const chipW = 72;
      const left = Math.max(10, Math.min(vw - chipW - 10, rect.left + rect.width / 2 - chipW / 2));
      // 优先放在选区下方错开系统自带的上方复制菜单；触底时翻转到上方
      const below = rect.bottom + 8;
      const top = below + 40 < vh - 76 ? below : Math.max(60, rect.top - 40);
      setChip({ text, left, top });
    };

    const schedule = (): void => {
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(inspectSelection, 220);
    };
    const hideSoon = (): void => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setChip(null);
    };

    document.addEventListener('selectionchange', schedule);
    document.addEventListener('pointerup', schedule, { passive: true });
    window.addEventListener('scroll', hideSoon, true);
    return () => {
      window.clearTimeout(timerRef.current);
      document.removeEventListener('selectionchange', schedule);
      document.removeEventListener('pointerup', schedule);
      window.removeEventListener('scroll', hideSoon, true);
    };
  }, [trCfg.selectionPopup, trCfg.skipCode]);

  useEffect(() => {
    if (!quick) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') app.closeQuickTranslate();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [quick]);

  const copyDst = (): void => {
    if (!quick?.dst) return;
    void navigator.clipboard?.writeText(quick.dst);
    setCopied(true);
    app.toast('译文已复制', 'info');
    window.setTimeout(() => setCopied(false), 1200);
  };

  const askAi = (): void => {
    if (!quick) return;
    const prompt = quick.dst
      ? `请结合语境解释下面这段文字的含义与细节：\n原文：${quick.text}\n译文：${quick.dst}`
      : `请翻译并解释：\n${quick.text}`;
    app.closeQuickTranslate();
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: prompt }));
  };

  return (
    <>
      {chip && !quick && (
        <button
          type="button"
          className="pp-tr-sel-chip"
          data-testid="translate-sel-chip"
          style={{ left: chip.left, top: chip.top }}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            const text = chip.text;
            setChip(null);
            try {
              window.getSelection()?.removeAllRanges();
            } catch {
              /* ignore */
            }
            app.openQuickTranslate(text, { source: 'selection' });
          }}
        >
          <Icon name="globe" size={14} />
          <span>译</span>
        </button>
      )}

      {quick && (
        <div
          className="pp-tr-mask"
          role="presentation"
          onClick={() => app.closeQuickTranslate()}
        >
          <div
            className="pp-tr-card"
            role="dialog"
            aria-modal="true"
            aria-label="快捷翻译"
            data-testid="translate-quick-card"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="pp-tr-head">
              <Icon name="globe" size={16} />
              <select
                className="pp-tr-lang-sel"
                aria-label="快捷翻译目标语种"
                data-testid="translate-quick-lang"
                value={quick.to}
                onChange={(e) => app.retranslateQuick(e.target.value)}
              >
                {TRANSLATE_LANGS.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.code === 'auto' ? '自动互译' : `译为 ${l.label}`}
                  </option>
                ))}
              </select>
              {quick.engine && (
                <span className="pp-tr-engine-tag">
                  {quick.engine === 'baidu' ? '百度' : '大模型'}
                  {quick.resolvedTo ? ` · ${langLabelOf(quick.resolvedTo)}` : ''}
                </span>
              )}
              <span className="pp-grow" />
              {quick.dst && (
                <IconButton label={copied ? '已复制' : '复制译文'} onClick={copyDst}>
                  <Icon name={copied ? 'check' : 'copy'} size={16} />
                </IconButton>
              )}
              <IconButton label="关闭翻译浮卡" onClick={() => app.closeQuickTranslate()}>
                <Icon name="x" size={17} />
              </IconButton>
            </div>

            <button
              type="button"
              className={`pp-tr-src${srcExpanded ? ' is-open' : ''}`}
              onClick={() => setSrcExpanded((v) => !v)}
              title="点击展开/收起原文"
            >
              {quick.text}
            </button>

            <div className="pp-tr-dst" data-testid="translate-quick-result">
              {quick.loading ? (
                <div className="pp-row pp-muted pp-small">
                  <Spinner size={14} />
                  <span>正在翻译…</span>
                </div>
              ) : quick.error ? (
                <div className="pp-note pp-note-error">{quick.error}</div>
              ) : (
                quick.dst
              )}
            </div>

            <div className="pp-tr-foot">
              <Button
                small
                variant="soft"
                disabled={!quick.dst}
                onClick={() => void app.speak(quick.dst).catch((e) => app.toast(app.errorText(e), 'error'))}
              >
                <Icon name="volume" size={14} /> 朗读
              </Button>
              <Button small variant="soft" onClick={askAi}>
                问 AI
              </Button>
              <span className="pp-grow" />
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => {
                  const t = quick.text;
                  app.closeQuickTranslate();
                  app.openPanelHub('translate', { text: t });
                }}
              >
                打开面板
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
