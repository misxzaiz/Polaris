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
  const activeTurn = useStore(app.store, (s) => (s.sessionId ? s.turns[s.sessionId] ?? null : null));
  const incoming = useStore(app.store, (s) => s.incoming);
  const settings = useStore(app.store, (s) => s.settings);
  const sessions = useStore(app.store, (s) => s.sessions);
  const speechPartial = useStore(app.store, (s) => s.speechPartial);

  const effectiveDraftId = adapter ? adapter.draftId : sessionId;
  const effectiveBusy = adapter ? adapter.busy : Boolean(activeTurn);

  const [text, setText] = useState('');
  const [attaches, setAttaches] = useState<Attach[]>([]);
  const [listening, setListening] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSecs, setRecordSecs] = useState(0);
  const [voiceHelp, setVoiceHelp] = useState<string | null>(null);
  const [busyFiles, setBusyFiles] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const settingsOpen = useStore(app.store, (s) => s.sessionSettingsOpen);
  const [expandOpen, setExpandOpen] = useState(false);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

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
    void app.send(attachmentsToContent(t, attaches));
    updateText('');
    setAttaches([]);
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
    if (!recording) {
      setRecordSecs(0);
      return undefined;
    }
    const t0 = Date.now();
    const iv = window.setInterval(() => setRecordSecs(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => window.clearInterval(iv);
  }, [recording]);

  const stopAndTranscribe = async (): Promise<void> => {
    setRecording(false);
    setListening(true);
    try {
      const heard = await app.stopVoiceRecordAndTranscribe();
      if (heard) updateText(text && !/\s$/.test(text) ? `${text} ${heard}` : `${text}${heard}`);
    } catch (e) {
      app.toast(`语音识别失败：${app.errorText(e)}`, 'error');
    } finally {
      setListening(false);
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
      if (heard) updateText(text && !/\s$/.test(text) ? `${text} ${heard}` : `${text}${heard}`);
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
  const activeSwipe = adapter?.disableSwipe ? null : swipe;
  const activeSwipeHandlers = adapter?.disableSwipe ? {} : swipeHandlers;

  return (
    <div className="pp-composer-wrap" {...activeSwipeHandlers}>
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
      {recording && (
        <div className="pp-rec-bar" role="status">
          <span className="pp-rec-dot" aria-hidden="true" />
          <span className="pp-grow">正在录音 · {recordSecs} 秒</span>
          <button type="button" className="pp-mini-btn" onClick={() => void cancelRecord()}>
            取消
          </button>
          <button type="button" className="pp-mini-btn on" onClick={() => void stopAndTranscribe()}>
            完成转写
          </button>
        </div>
      )}
      {listening && !recording && (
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
                app.openSettings('general');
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
              className={recording ? 'pp-mic-live' : undefined}
              onClick={() => void listen()}
              disabled={effectiveBusy || listening}
            >
              {listening ? <Spinner size={18} /> : recording ? <Icon name="stop" size={18} /> : <Icon name="mic" size={19} />}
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
        <SessionSettingsSheet
          onClose={() => app.closeSessionSettings()}
          onInsertPhrase={(p) => updateText(text.trim() ? `${text}\n${p}` : p)}
          onOpenExpand={() => setExpandOpen(true)}
        />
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
