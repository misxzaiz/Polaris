/**
 * 输入区（v1.1 极简 6 键工具栏）：
 * 仅保留 6 个核心按钮：
 *   1. 附件（拍照 / 相册图片 / 文件）
 *   2. 开启新会话
 *   3. 会话设置（统一上拉面板：模型/思考强度/提示词/自主权限/小说/停靠/队列）
 *   4. 上下文用量圆圈（实时 token 占比环，点击看详情与压缩）
 *   5. 语音输入
 *   6. 发送 / 停止 / 排队
 */
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { attachmentsToContent, filesToAttach, releaseAttach, type Attach } from './attachments.ts';
import { resolveActiveModel } from '../core/settings.ts';
import type { UserContent } from '../core/types.ts';
import { ContextMeter } from './ContextMeter.tsx';
import { SessionSettingsSheet } from './SessionSettingsSheet.tsx';
import { SlashMenu } from './SlashMenu.tsx';
import { VoiceHoldOverlay, type VoiceHoldZone } from './VoiceHoldOverlay.tsx';
import { useSessionSwipe } from './useSessionSwipe.ts';
import { Icon, IconButton, Sheet, Spinner } from './ui.tsx';

export interface ComposerAdapter {
  draftId: string;
  busy: boolean;
  placeholder: string;
  settingsBadge: string;
  settingsHighlight?: boolean;
  settingsLabel?: string;
  aboveBar?: ReactNode;
  onSend: (content: UserContent) => void;
  onStop: () => void;
  onOpenSettings: () => void;
  hideNewChat?: boolean;
  hideContextRing?: boolean;
  disableSwipe?: boolean;
  testId?: string;
}

function draftKey(sid: string | null): string {
  return `polaris-phone.draft.${sid ?? '__new__'}`;
}

export function Composer({ adapter }: { adapter?: ComposerAdapter } = {}) {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  // 根因修复：Composer 只需知道当前会话是否在流式，改订阅布尔值免疫逐 token 重渲染
  const activeTurn = useStore(app.store, (s) => (s.sessionId ? Object.prototype.hasOwnProperty.call(s.turnActivity, s.sessionId) : false));
  const incoming = useStore(app.store, (s) => s.incoming);
  const settings = useStore(app.store, (s) => s.settings);
  const sessions = useStore(app.store, (s) => s.sessions);
  const speechPartial = useStore(app.store, (s) => s.speechPartial);
  const voiceCommittedText = useStore(app.store, (s) => s.voiceCommittedText);
  const voiceTailText = useStore(app.store, (s) => s.voiceTailText);
  const voicePreviewStatus = useStore(app.store, (s) => s.voicePreviewStatus);
  const voicePreviewNote = useStore(app.store, (s) => s.voicePreviewNote);

  const effectiveDraftId = adapter ? adapter.draftId : sessionId;
  const effectiveBusy = adapter ? adapter.busy : Boolean(activeTurn);

  const [text, setText] = useState('');
  const [attaches, setAttaches] = useState<Attach[]>([]);
  const [listening, setListening] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSecs, setRecordSecs] = useState(0);
  const [holdActive, setHoldActive] = useState(false);
  const [holdFinishing, setHoldFinishing] = useState(false);
  const [holdZone, setHoldZone] = useState<VoiceHoldZone>('fill');
  const [voiceHelp, setVoiceHelp] = useState<string | null>(null);
  const [busyFiles, setBusyFiles] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [phrasesOpen, setPhrasesOpen] = useState(false);
  const settingsOpen = useStore(app.store, (s) => s.sessionSettingsOpen);
  const [expandOpen, setExpandOpen] = useState(false);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const attachesRef = useRef(attaches);
  attachesRef.current = attaches;

  // 长按语音手势状态引用（区分 <180ms 轻点 与 >=180ms 长按说话 + 上拉取消/右滑直发）
  const holdRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startedAt: number;
    timer: number | undefined;
    entered: boolean;
    mode: 'api' | 'system' | null;
    zone: VoiceHoldZone;
    released: boolean;
    systemResult: Promise<string> | null;
  } | null>(null);

  // per-session / per-room 草稿恢复
  useEffect(() => {
    try {
      setText(sessionStorage.getItem(draftKey(effectiveDraftId)) ?? '');
    } catch {
      setText('');
    }
  }, [effectiveDraftId]);

  const updateText = (val: string): void => {
    setText(val);
    try {
      if (val) sessionStorage.setItem(draftKey(effectiveDraftId), val);
      else sessionStorage.removeItem(draftKey(effectiveDraftId));
    } catch {
      /* 静默 */
    }
  };

  // 分享进来的内容：仅主对话模式领取
  useEffect(() => {
    if (adapter || !incoming) return;
    const merged = text.trim() ? `${text}\n${incoming.text}` : incoming.text;
    updateText(merged);
    setAttaches((a) => [...a, ...incoming.attaches]);
    app.ackIncoming();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming, adapter]);

  // 内嵌卡片 / 插件 iframe 桥 / 群友头像 @点名 的追问事件：回填输入框
  useEffect(() => {
    const onAsk = (e: Event): void => {
      const detail = (e as CustomEvent<string>).detail;
      if (typeof detail === 'string' && detail) {
        setText((t) => {
          const next = t.trim() ? `${t}\n${detail}` : detail;
          try {
            sessionStorage.setItem(draftKey(effectiveDraftId), next);
          } catch {
            /* 静默 */
          }
          return next;
        });
      }
    };
    window.addEventListener('polaris:ask', onAsk);
    return () => window.removeEventListener('polaris:ask', onAsk);
  }, [effectiveDraftId]);

  // 「填入输入框（可编辑）」与「追加到输入框」通道：供建议、引用、群聊 @点名、快捷短语共用
  useEffect(() => {
    const onFill = (e: Event): void => {
      const detail = (e as CustomEvent<string>).detail;
      if (typeof detail !== 'string' || !detail) return;
      setText(detail);
      try {
        sessionStorage.setItem(draftKey(effectiveDraftId), detail);
      } catch {
        /* 静默 */
      }
      window.requestAnimationFrame(() => {
        const el = areaRef.current;
        if (!el) return;
        el.focus();
        const len = el.value.length;
        try {
          el.setSelectionRange(len, len);
        } catch {
          /* 忽略 */
        }
      });
    };
    const onAppend = (e: Event): void => {
      const detail = (e as CustomEvent<string>).detail;
      if (typeof detail !== 'string' || !detail) return;
      setText((prev) => {
        const next = `${prev}${prev && !/\s$/.test(prev) ? ' ' : ''}${detail}`;
        try {
          sessionStorage.setItem(draftKey(effectiveDraftId), next);
        } catch {
          /* 静默 */
        }
        return next;
      });
      window.requestAnimationFrame(() => areaRef.current?.focus());
    };
    const onOpenExpand = (): void => setExpandOpen(true);
    window.addEventListener('polaris:compose-fill', onFill);
    window.addEventListener('polaris:compose-append', onAppend);
    window.addEventListener('polaris:compose-expand', onOpenExpand);
    return () => {
      window.removeEventListener('polaris:compose-fill', onFill);
      window.removeEventListener('polaris:compose-append', onAppend);
      window.removeEventListener('polaris:compose-expand', onOpenExpand);
    };
  }, [effectiveDraftId]);

  // 文本框高度自适应（走 settings.ui 配置，不再写死）
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const minH = settings.ui.composerMinPx;
    const maxH = settings.ui.composerMaxPx;
    el.style.height = `${Math.max(minH, Math.min(el.scrollHeight, maxH))}px`;
  }, [text, settings.ui.composerMinPx, settings.ui.composerMaxPx]);

  const addFiles = async (list: FileList | File[]): Promise<void> => {
    setBusyFiles(true);
    setMenuOpen(false);
    try {
      const { attaches: got, errors } = await filesToAttach([...list], settings.attachments);
      setAttaches((a) => [...a, ...got]);
      if (errors.length) app.toast(errors.join('；'), 'error');
    } finally {
      setBusyFiles(false);
    }
  };

  const onPick = (e: ChangeEvent<HTMLInputElement>): void => {
    if (e.target.files?.length) void addFiles(e.target.files);
    e.target.value = '';
  };

  const takePhoto = async (): Promise<void> => {
    setMenuOpen(false);
    setBusyFiles(true);
    try {
      const shot = await app.takePhoto();
      setAttaches((a) => [...a, shot]);
    } catch (e) {
      const msg = app.errorText(e);
      app.toast(/取消|没有拍照/.test(msg) ? msg : `拍照失败：${msg}`, 'error');
    } finally {
      setBusyFiles(false);
    }
  };

  const submit = (): void => {
    const t = text.trim();
    if (!t && !attaches.length) return;
    if (adapter) {
      if (adapter.busy) return;
      adapter.onSend(attachmentsToContent(t, attaches));
      updateText('');
      setAttaches([]);
      return;
    }
    if (activeTurn) {
      if (t) {
        app.enqueueText(t, sessionId);
        updateText('');
      }
      return;
    }
    const snapshotText = text;
    const snapshotAttaches = attaches;
    const payload = attachmentsToContent(t, attaches);
    updateText('');
    setAttaches([]);
    void app.send(payload).then((ok) => {
      if (!ok && !textRef.current && attachesRef.current.length === 0) {
        updateText(snapshotText);
        setAttaches(snapshotAttaches);
      }
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      if (e.ctrlKey || e.metaKey || (settings.enterToSend && !e.shiftKey)) {
        e.preventDefault();
        submit();
      }
    }
  };

  useEffect(() => {
    if (!recording && !holdActive) {
      setRecordSecs(0);
      return undefined;
    }
    const t0 = Date.now();
    const iv = window.setInterval(() => setRecordSecs(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => window.clearInterval(iv);
  }, [recording, holdActive]);

  const applyVoiceText = (heard: string, autoSend = false): void => {
    const clean = heard.trim();
    if (!clean) return;
    const prev = textRef.current;
    const merged = prev && !/\s$/.test(prev) ? `${prev} ${clean}` : `${prev}${clean}`;
    if (autoSend) {
      if (adapter) {
        if (adapter.busy) {
          updateText(merged);
          return;
        }
        adapter.onSend(attachmentsToContent(merged, attachesRef.current));
        updateText('');
        setAttaches([]);
        return;
      }
      if (activeTurn) {
        app.enqueueText(merged, sessionId);
        updateText('');
        return;
      }
      const snapshotAttaches = attachesRef.current;
      const payload = attachmentsToContent(merged, snapshotAttaches);
      updateText('');
      setAttaches([]);
      void app.send(payload).then((ok) => {
        if (!ok && !textRef.current && attachesRef.current.length === 0) {
          updateText(merged);
          setAttaches(snapshotAttaches);
        }
      });
      return;
    }
    updateText(merged);
  };

  const stopAndTranscribe = async (autoSend = false, keepOverlay = false): Promise<void> => {
    setRecording(false);
    setListening(true);
    if (keepOverlay) setHoldFinishing(true);
    try {
      const heard = await app.stopVoiceRecordAndTranscribe();
      if (heard) applyVoiceText(heard, autoSend);
    } catch (e) {
      app.toast(`语音识别失败：${app.errorText(e)}`, 'error');
    } finally {
      setListening(false);
      if (keepOverlay) {
        setHoldFinishing(false);
        setHoldActive(false);
        setHoldZone('fill');
      }
    }
  };

  const cancelRecord = async (): Promise<void> => {
    setRecording(false);
    await app.cancelVoiceRecord();
  };

  const listen = async (): Promise<void> => {
    setVoiceHelp(null);
    if (recording) {
      await stopAndTranscribe();
      return;
    }
    if (listening) {
      await app.stopSystemListen();
      return;
    }
    if (app.usesApiStt()) {
      try {
        await app.startVoiceRecord();
        setRecording(true);
      } catch (e) {
        const msg = app.errorText(e);
        if (/尚未填写 STT|接口地址/.test(msg)) setVoiceHelp(msg);
        else app.toast(`无法录音：${msg}`, 'error');
      }
      return;
    }
    setListening(true);
    try {
      const heard = await app.listen();
      if (heard) applyVoiceText(heard, false);
    } catch (e) {
      const msg = app.errorText(e);
      if (/小米系统语音引擎|mibrain|引擎报错|没有.*语音识别|不支持|错误码/i.test(msg)) {
        setVoiceHelp(msg);
      } else {
        app.toast(`语音输入不可用：${msg}`, 'error');
      }
    } finally {
      setListening(false);
    }
  };

  const abortHoldGesture = (): void => {
    const h = holdRef.current;
    if (!h) return;
    window.clearTimeout(h.timer);
    h.released = true;
    holdRef.current = null;
    setHoldActive(false);
    setHoldZone('fill');
    if (h.entered) {
      if (h.mode === 'api') void cancelRecord();
      else if (h.mode === 'system') void app.cancelSystemListen();
    }
  };

  const updateHoldPosition = (clientX: number, clientY: number): void => {
    const h = holdRef.current;
    if (!h || !h.entered || h.released) return;
    const dy = clientY - h.startY;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390;
    const splitX = vw * 0.55;
    // 左上取消 / 右上发送（55% 屏宽分界 + ±10px 横向迟滞防抖 & 8px 纵向防回弹）
    let nextZone: VoiceHoldZone = h.zone;
    if (h.zone === 'fill') {
      if (dy <= -54) {
        nextZone = clientX < splitX ? 'cancel' : 'send';
      }
    } else if (dy > -46) {
      nextZone = 'fill';
    } else if (h.zone === 'cancel' && clientX >= splitX + 10) {
      nextZone = 'send';
    } else if (h.zone === 'send' && clientX < splitX - 10) {
      nextZone = 'cancel';
    }
    if (nextZone !== h.zone) {
      h.zone = nextZone;
      setHoldZone(nextZone);
      app.hapticTap(12);
    }
  };

  const finishHoldGesture = (): void => {
    const h = holdRef.current;
    if (!h || h.released) return;
    window.clearTimeout(h.timer);
    h.released = true;
    holdRef.current = null;

    // < 140ms 短按：走原有点击录长段模式
    if (!h.entered) {
      void listen();
      return;
    }

    const elapsed = Date.now() - h.startedAt;
    const finalZone = h.zone;

    if (finalZone === 'cancel') {
      setHoldActive(false);
      setHoldFinishing(false);
      setHoldZone('fill');
      if (h.mode === 'api') void cancelRecord();
      else if (h.mode === 'system') void app.cancelSystemListen();
      app.toast('已取消语音录入', 'info');
      return;
    }

    if (elapsed < 420) {
      setHoldActive(false);
      setHoldFinishing(false);
      setHoldZone('fill');
      if (h.mode === 'api') void cancelRecord();
      else if (h.mode === 'system') void app.cancelSystemListen();
      app.toast('说话时间太短', 'info');
      return;
    }

    const autoSend = finalZone === 'send';
    if (h.mode === 'api') {
      // 保留浮层进入精校过渡态，消除松手闪断
      void stopAndTranscribe(autoSend, true);
    } else if (h.mode === 'system') {
      setHoldFinishing(true);
      void app.stopSystemListen();
      void h.systemResult
        ?.then((heard) => {
          if (heard) applyVoiceText(heard, autoSend);
        })
        .finally(() => {
          setHoldFinishing(false);
          setHoldActive(false);
          setHoldZone('fill');
        });
    } else {
      setHoldActive(false);
      setHoldZone('fill');
    }
  };

  const holdHandlersRef = useRef({ updateHoldPosition, finishHoldGesture, abortHoldGesture });
  holdHandlersRef.current = { updateHoldPosition, finishHoldGesture, abortHoldGesture };

  // 全局 window 级指针追踪：手指上拉离按钮很远或 WebView 丢 pointerCapture 时也 100% 稳定触发取消/松手
  useEffect(() => {
    const onWinMove = (ev: PointerEvent): void => {
      if (!holdRef.current || holdRef.current.pointerId !== ev.pointerId) return;
      holdHandlersRef.current.updateHoldPosition(ev.clientX, ev.clientY);
    };
    const onWinUp = (ev: PointerEvent): void => {
      if (!holdRef.current || holdRef.current.pointerId !== ev.pointerId) return;
      holdHandlersRef.current.finishHoldGesture();
    };
    const onWinCancel = (ev: PointerEvent): void => {
      if (!holdRef.current || holdRef.current.pointerId !== ev.pointerId) return;
      holdHandlersRef.current.abortHoldGesture();
    };
    const onVis = (): void => {
      if (document.hidden && holdRef.current?.entered) holdHandlersRef.current.abortHoldGesture();
    };
    window.addEventListener('pointermove', onWinMove, { passive: true });
    window.addEventListener('pointerup', onWinUp);
    window.addEventListener('pointercancel', onWinCancel);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('pointermove', onWinMove);
      window.removeEventListener('pointerup', onWinUp);
      window.removeEventListener('pointercancel', onWinCancel);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  const onMicPointerDown = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (effectiveBusy || listening || recording) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setVoiceHelp(null);
    const state = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startedAt: Date.now(),
      timer: undefined as number | undefined,
      entered: false,
      mode: null as 'api' | 'system' | null,
      zone: 'fill' as VoiceHoldZone,
      released: false,
      systemResult: null as Promise<string> | null,
    };
    holdRef.current = state;

    state.timer = window.setTimeout(() => {
      if (!holdRef.current || holdRef.current !== state || state.released) return;
      state.entered = true;
      setHoldActive(true);
      setHoldZone('fill');
      app.hapticTap(16);

      if (app.usesApiStt()) {
        state.mode = 'api';
        void app
          .startVoiceRecord({ livePreview: true })
          .then(() => {
            if (state.released) {
              void app.cancelVoiceRecord();
              return;
            }
            setRecording(true);
          })
          .catch((err) => {
            setHoldActive(false);
            setRecording(false);
            holdRef.current = null;
            const msg = app.errorText(err);
            if (/尚未填写 STT|接口地址/.test(msg)) setVoiceHelp(msg);
            else app.toast(`无法录音：${msg}`, 'error');
          });
      } else {
        state.mode = 'system';
        setListening(true);
        state.systemResult = app
          .listen()
          .then((heard) => heard)
          .catch((err) => {
            if (holdRef.current === state) {
              setHoldActive(false);
              setHoldZone('fill');
              holdRef.current = null;
            }
            const msg = app.errorText(err);
            if (!state.released && !/取消|CANCEL/i.test(msg)) {
              if (/小米系统语音引擎|mibrain|引擎报错|没有.*语音识别|不支持|错误码/i.test(msg)) setVoiceHelp(msg);
              else app.toast(`语音输入不可用：${msg}`, 'error');
            }
            return '';
          })
          .finally(() => {
            setListening(false);
          });
      }
    }, 140);
  };

  const onMicPointerMove = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (!holdRef.current || !holdRef.current.entered) return;
    e.stopPropagation();
    updateHoldPosition(e.clientX, e.clientY);
  };

  const onMicPointerUp = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (!holdRef.current) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    finishHoldGesture();
  };

  const removeAttach = (i: number): void => {
    setAttaches((a) => {
      releaseAttach(a[i]);
      return a.filter((_, idx) => idx !== i);
    });
  };

  const curMeta = sessions.find((s) => s.id === sessionId);
  const resolved = resolveActiveModel(settings, curMeta?.modelRef, curMeta?.providerId);
  const settingsBadge = adapter
    ? adapter.settingsBadge
    : (resolved ? (resolved.model.label || resolved.model.id).slice(0, 10) : '未选模型');
  const canSend = !!(text.trim() || attaches.length);
  const slashActive = text.startsWith('/') && !text.includes('\n');
  const { swipe, swipeHandlers } = useSessionSwipe();
  const swipeBlocked = Boolean(adapter?.disableSwipe || holdActive || recording || listening);
  const activeSwipe = swipeBlocked ? null : swipe;
  const activeSwipeHandlers = swipeBlocked ? {} : swipeHandlers;

  return (
    <div className="pp-composer-wrap" {...activeSwipeHandlers}>
      {holdActive && (
        <VoiceHoldOverlay
          zone={holdZone}
          seconds={recordSecs}
          committedText={voiceCommittedText}
          tailText={voiceTailText}
          partialText={speechPartial}
          livePreviewEnabled={settings.stt.livePreview}
          previewStatus={voicePreviewStatus}
          previewNote={voicePreviewNote}
          finishing={holdFinishing}
        />
      )}
      {activeSwipe && (
        <div className={`pp-swipe-pill${activeSwipe.ready ? ' is-ready' : ''}`}>
          <span>{activeSwipe.dir === 'prev' ? '← 上一条' : '下一条 →'}</span>
          <strong>{activeSwipe.targetTitle}</strong>
        </div>
      )}
      {adapter?.aboveBar}
      {slashActive && (
        <SlashMenu
          query={text}
          onClear={() => updateText('')}
          onFill={(val) => {
            updateText(val);
            areaRef.current?.focus();
          }}
        />
      )}
      {recording && !holdActive && (
        <div className="pp-rec-bar" role="status">
          <span className="pp-rec-dot" aria-hidden="true" />
          <span className="pp-grow pp-ellipsis">
            {speechPartial ? `${speechPartial}（${recordSecs}s）` : `正在录音 · ${recordSecs} 秒`}
          </span>
          <button type="button" className="pp-mini-btn" onClick={() => void cancelRecord()}>
            取消
          </button>
          <button type="button" className="pp-mini-btn on" onClick={() => void stopAndTranscribe()}>
            完成转写
          </button>
        </div>
      )}
      {listening && !recording && !holdActive && (
        <div className="pp-rec-bar" role="status">
          <span className="pp-rec-dot" aria-hidden="true" />
          <span className="pp-grow pp-ellipsis">{speechPartial ? `听写中：${speechPartial}` : '正在聆听，请说话…'}</span>
          {app.supports('speech.cancel') && (
            <button type="button" className="pp-mini-btn" onClick={() => void app.cancelSystemListen()}>
              取消
            </button>
          )}
          {app.supports('speech.stop') && (
            <button type="button" className="pp-mini-btn on" onClick={() => void app.stopSystemListen()}>
              说完了
            </button>
          )}
        </div>
      )}
      {voiceHelp && (
        <div className="pp-card pp-stack" role="alert" style={{ margin: '0 8px 6px', padding: '10px 12px', gap: 8 }}>
          <div className="pp-row" style={{ alignItems: 'flex-start' }}>
            <div className="pp-small pp-grow" style={{ lineHeight: 1.45 }}>{voiceHelp}</div>
            <button type="button" className="pp-mini-btn" aria-label="关闭语音提示" onClick={() => setVoiceHelp(null)}>
              ×
            </button>
          </div>
          <div className="pp-dock-pos-row">
            <button
              type="button"
              className="pp-mini-btn on"
              onClick={() => {
                setVoiceHelp(null);
                app.openSettings('services');
              }}
            >
              配免费 STT（推荐）
            </button>
            {app.supports('speech.open_engine_settings') && (
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => void app.openSpeechEngineSettings('engine_app')}
              >
                授权系统语音引擎
              </button>
            )}
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => {
                setVoiceHelp(null);
                areaRef.current?.focus();
              }}
            >
              用输入法语音
            </button>
          </div>
        </div>
      )}
      {attaches.length > 0 && (
        <div className="pp-attaches">
          {attaches.map((a, i) => (
            <div key={i} className={`pp-attach${a.kind === 'image' ? ' is-image' : ''}`}>
              {a.kind === 'image' ? <img src={a.url} alt="" /> : <Icon name="file" size={18} />}
              <span className="pp-attach-name">{a.part.name}</span>
              <button type="button" className="pp-attach-x" aria-label="移除" onClick={() => removeAttach(i)}>
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {menuOpen && (
        <div className="pp-menu pp-menu-float" role="menu">
          {app.supports('photo.take') && (
            <button type="button" role="menuitem" onClick={() => void takePhoto()}>
              <Icon name="camera" size={18} />
              拍照
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => imageInput.current?.click()}>
            <Icon name="image" size={18} />
            相册图片
          </button>
          <button type="button" role="menuitem" onClick={() => fileInput.current?.click()}>
            <Icon name="file" size={18} />
            文件
          </button>
          <div className="pp-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              setPhrasesOpen(true);
            }}
          >
            <Icon name="message" size={18} />
            快捷短语
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              setExpandOpen(true);
            }}
          >
            <Icon name="maximize" size={18} />
            全屏编写
          </button>
        </div>
      )}
      <input ref={imageInput} type="file" accept="image/*" multiple hidden onChange={onPick} />
      <input ref={fileInput} type="file" multiple hidden onChange={onPick} />

      <div
        className={`pp-composer pp-composer-tall${effectiveBusy ? ' is-busy' : ''}${activeSwipe ? ' is-swiping' : ''}`}
        data-testid={adapter?.testId}
        style={activeSwipe ? ({ '--swipe-p': activeSwipe.progress } as React.CSSProperties) : undefined}
      >
        <div className="pp-composer-top">
          <textarea
            ref={areaRef}
            className="pp-input"
            rows={2}
            value={text}
            placeholder={
              adapter
                ? adapter.placeholder
                : activeTurn
                  ? '当前会话回复中，输入可排入待发队列…'
                  : '发消息，或让 AI 帮你做点事'
            }
            enterKeyHint={settings.enterToSend ? 'send' : 'enter'}
            onChange={(e) => updateText(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>

        {/* 严格精简 6 键工具栏（聊天室模式自动收口为 4 键，360dp 永不挤压） */}
        <div className="pp-composer-toolbar pp-toolbar-six" data-testid="composer-toolbar">
          <div className="pp-toolbar-left">
            <IconButton label="添加附件" onClick={() => setMenuOpen((v) => !v)} disabled={effectiveBusy}>
              <Icon name="clip" size={19} />
            </IconButton>

            {!adapter?.hideNewChat && (
              <IconButton label="开启新会话" onClick={() => { setMenuOpen(false); app.newSession(); }}>
                <Icon name="newChat" size={19} />
              </IconButton>
            )}

            <button
              type="button"
              className={`pp-settings-chip${adapter ? (adapter.settingsHighlight ? ' is-deep' : '') : (settings.autonomyMode === 'yolo' ? ' is-yolo' : '')}`}
              aria-label={adapter?.settingsLabel || '会话设置'}
              data-testid={adapter ? 'chatroom-composer-settings' : undefined}
              title={`${adapter?.settingsLabel || '会话设置'}（${settingsBadge}）`}
              onClick={() => {
                setMenuOpen(false);
                if (adapter) adapter.onOpenSettings();
                else app.openSessionSettings();
              }}
            >
              <Icon name="sliders" size={15} />
              <span className="pp-settings-chip-text">{settingsBadge}</span>
            </button>
          </div>

          <div className="pp-toolbar-right">
            {!adapter?.hideContextRing && settings.ui.chrome.showContextRing && <ContextMeter />}

            <IconButton
              label={recording ? '结束录音并转写' : '语音输入'}
              className={`pp-mic-btn${recording || holdActive ? ' pp-mic-live' : ''}`}
              data-testid="composer-mic-btn"
              title="长按说话（左上取消 / 右上发送 / 原地填入），轻点切换连续录音"
              onTouchStart={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
              onPointerDown={onMicPointerDown}
              onPointerMove={onMicPointerMove}
              onPointerUp={onMicPointerUp}
              onPointerCancel={abortHoldGesture}
              onContextMenu={(e) => e.preventDefault()}
              onClick={() => {
                if (recording || listening) void listen();
              }}
              disabled={effectiveBusy || (listening && !holdActive)}
            >
              {listening && !holdActive ? <Spinner size={18} /> : recording || holdActive ? <Icon name="stop" size={18} /> : <Icon name="mic" size={19} />}
            </IconButton>

            {effectiveBusy && (!canSend || Boolean(adapter)) ? (
              <IconButton
                label="停止"
                className="pp-send"
                onClick={() => (adapter ? adapter.onStop() : app.stop(sessionId))}
              >
                <Icon name="stop" size={18} />
              </IconButton>
            ) : (
              <IconButton
                label={!adapter && activeTurn ? '排队发送' : '发送'}
                className={`pp-send${canSend ? ' is-on' : ''}`}
                data-testid={adapter ? 'chatroom-send-btn' : undefined}
                onClick={submit}
                disabled={!canSend}
              >
                <Icon name="send" size={19} />
              </IconButton>
            )}
          </div>
        </div>
        {busyFiles && <span className="pp-sr">正在处理附件</span>}
      </div>

      {!adapter && settingsOpen && (
        <SessionSettingsSheet onClose={() => app.closeSessionSettings()} draftText={text} />
      )}

      {phrasesOpen && (
        <Sheet
          title="快捷短语"
          onClose={() => setPhrasesOpen(false)}
          footer={
            <button
              type="button"
              className="pp-btn pp-btn-soft"
              onClick={() => {
                setPhrasesOpen(false);
                app.openSettings('prompts');
              }}
            >
              管理短语
            </button>
          }
        >
          {settings.quickPhrases.length === 0 ? (
            <div className="pp-card pp-muted pp-small">还没有快捷短语，点下方「管理短语」添加。</div>
          ) : (
            <div className="pp-tags-wrap">
              {settings.quickPhrases.map((p, i) => (
                <button
                  key={`${p}-${i}`}
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    updateText(text.trim() ? `${text}\n${p}` : p);
                    setPhrasesOpen(false);
                    window.requestAnimationFrame(() => areaRef.current?.focus());
                  }}
                >
                  {p}
                </button>
              ))}
            </div>
          )}
        </Sheet>
      )}

      {expandOpen && (
        <Sheet
          title={`全屏编辑（${text.length} 字）`}
          onClose={() => setExpandOpen(false)}
          footer={
            <>
              <button type="button" className="pp-btn pp-btn-soft" onClick={() => setExpandOpen(false)}>
                收起
              </button>
              <button
                type="button"
                className="pp-btn pp-btn-primary"
                disabled={!canSend}
                onClick={() => {
                  setExpandOpen(false);
                  submit();
                }}
              >
                {activeTurn ? '排队发送' : '发送'}
              </button>
            </>
          }
        >
          <textarea
            className="pp-expand-area"
            value={text}
            autoFocus
            placeholder="编写长消息、故事大纲或提示词…"
            onChange={(e) => updateText(e.target.value)}
          />
        </Sheet>
      )}
    </div>
  );
}
