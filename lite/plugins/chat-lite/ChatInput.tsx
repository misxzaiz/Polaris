/**
 * ChatInput：输入区（Polaris 对话布局第三段）升级版。
 * 第 1 期能力（参照 Polaris chat-desk 输入区行为规格）：
 * - 自适应增高（min 42 / max 200px）
 * - IME isComposing 防护（Enter 发送 + ↑↓ 历史召回两处；组词回车不再误发）
 * - ESC 三级语义：关建议（未来）→ 清空 → 中断流式
 * - 200k 字符上限拦截
 * - 发送按钮三形态：流式+空输入→停止独占；流式+有草稿→停止与发送并排（发送=入队）；空闲→发送
 * - isInterrupting 反馈（按停止后禁用转圈至流结束，5s 兜底）
 * - per-session 草稿：300ms 防抖持久化 + 会话切换取消（防串会话）+ sessionStorage 落盘
 * - ↑↓ prompt 历史召回（localStorage，空输入/浏览态才接管方向键，不污染草稿）
 */
import { useState, useLayoutEffect, useRef, useEffect, useCallback } from 'react';
import { SRV } from './serverApi';
import { createPortal } from 'react-dom';
import { sendUserMessage, interruptChat, enqueuePending, clearPending, sendPendingNow, editPending, removePendingItem, onCompose } from './index';
import { useSessionStore } from './store';
import {
  type Attachment, validateFile, validateBatch, fileToAttachment, acceptAttr, isImageMime, makeThumb,
} from './attachments';
import { createAttachmentDraftStore } from './draft-attachments';
import { findMentionAtCaret, applyMentionAtRange, type MentionRange } from './mention-utils';
import { AttachmentStrip } from './AttachmentStrip';
import { AttachMenu } from './AttachMenu';
import { useSessionSwipe } from './useSessionSwipe';
import { SwipeIndicator } from './SwipeIndicator';
import { PaperclipIcon, SendIcon, StopIcon, QueueIcon, PlusIcon } from './icons';
import { SessionSettingsPanel } from './SessionSettingsPanel';
import { WorkspacePickerBody } from './WorkspacePickerBody';
import { useTrustMode, useEnginesList, useSessionSettingsCore } from './settingsModel';
import { ContextMeter } from './ContextMeter';
import './chat-input.css';

const MAX_CHARS = 200_000;
// 增高的 min/max 不再在 JS 里硬编码：直接读 textarea 的计算样式（CSS 里用 dvh 做视口自适应，
// 浏览器会把它解析成当前 px）。这样旧内核兜底与 CSS 天然同口径，消除「JS 42/200 vs CSS 46/120」的错位。

/** prompt 历史（localStorage）：append 去重只比最后一条；up 聚最旧；down 翻尽退出浏览态 */
const HISTORY_KEY = 'chat-lite.prompt-history';
const HISTORY_LIMIT = 30;

function loadHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const list = raw ? (JSON.parse(raw) as string[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function appendHistory(text: string): void {
  const list = loadHistory();
  if (list[list.length - 1] === text) return; // 去重只比最后一条
  list.push(text);
  while (list.length > HISTORY_LIMIT) list.shift();
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch { /* 存储失败静默 */ }
}

/** per-session 草稿存储（sessionStorage；防抖写入，切会话取消在途写入） */
function draftKey(sessionId: string): string {
  return `chat-lite.draft.${sessionId}`;
}

function loadDraft(sessionId: string): string {
  try {
    return sessionStorage.getItem(draftKey(sessionId)) ?? '';
  } catch {
    return '';
  }
}

function saveDraft(sessionId: string, text: string): void {
  try {
    if (text) sessionStorage.setItem(draftKey(sessionId), text);
    else sessionStorage.removeItem(draftKey(sessionId));
  } catch { /* 静默 */ }
}

/** per-session 附件草稿桶（内存隔离，防切会话串台及异步读图写错目标会话） */
const attachmentDrafts = createAttachmentDraftStore<Attachment>();

/** 统一浮层挂载点：优先宿主 #plite-overlay-root（fixed 包含块），缺失时回退 body */
function getOverlayRoot(): HTMLElement {
  return document.getElementById('plite-overlay-root') ?? document.body;
}

export function ChatInput() {
  // 信任模式徽标（完全信任 = yolo）：数据层在 settingsModel（右栏「设置」面板同源）
  const { trustMode, trustTitle, trustLabel, toggleTrust, refreshTrust } = useTrustMode();

  const [text, setText] = useState('');
  const [tooLong, setTooLong] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null); // null=非浏览态
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachErr, setAttachErr] = useState('');
  /** 助手面板（工作目录 / 信任模式 / 队列）：默认收起，操作行调谐图标点击内联展开 */
  const [assistantOpen, setAssistantOpen] = useState(false);
  /** 工作目录选择浮层位置（portal 到 body：宿主输入槽 overflow:hidden 会裁掉内联面板） */
  const [pickerPos, setPickerPos] = useState<{ left: number; width: number; bottom: number; maxHeight: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  /** 会话设置面板浮层根（面板是 portal 浮层；工作目录浮层锚定它、点外协作判定它） */
  const panelPopRef = useRef<HTMLDivElement>(null);
  /** 会话设置面板内浮层（模型选择）的 Esc 消费柄：Esc 链里先于「关面板」调用 */
  const panelEscRef = useRef<() => boolean>(() => false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 附件菜单（P1 入口改造）： 点击展开上拉抽屉——拍照/相册/文件/指定位置 */
  const [attachMenuPos, setAttachMenuPos] = useState<{ left: number; bottom: number; width: number } | null>(null);
  /** 图片专用选择器（相册入口）：与通用 fileRef 分开，accept 只放图片 */
  const imageFileRef = useRef<HTMLInputElement>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interruptTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const streaming = useSessionStore((s) =>
    s.sessions.find((x) => x.id === s.activeId)?.messages.some((m) => m.streaming),
  );

  // ---- 会话设置核心数据（settingsModel 单一出处）：activeId/标题/模型引用/新会话默认/
  //      工作区绑定与显示名/待发队列。右栏「设置」面板消费同一出处，防两份实现漂移。 ----
  const {
    activeId, sessionTitle,
    sessionEngineId, sessionProviderId, sessionModelId, sessionOption, setSessionModelRef,
    defaultsActive, hasAnyDefault, toggleSessionDefaults,
    sessionWorkspaceId, wsLabel, wsMissing, sessionLinkedIds,
    setSessionWorkspace, setSessionLinkedWorkspaces, createSession,
    queueItems, queueLen,
  } = useSessionSettingsCore();
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;

  // ---- @ 联想（house 聊天室成员；W0-L2 根因修复）：
  //  1. 按当前 activeId 查询 /api/house/state?sid=...，仅在已绑定启用 house 聊天室的会话开启；
  //  2. 基于光标位探测（findMentionAtCaret），防邮箱/包名误触发；
  //  3. 通过 #plite-overlay-root Portal 渲染，彻底避免被 .shell-input overflow:hidden 裁切。 ----
  const [mentionEnabled, setMentionEnabled] = useState(false);
  const [mentionMembers, setMentionMembers] = useState<{ id: string; name: string; persona: string; active?: boolean }[]>([]);
  const [mentionSel, setMentionSel] = useState(0);
  const [mentionRange, setMentionRange] = useState<MentionRange | null>(null);
  const [mentionPos, setMentionPos] = useState<{ left: number; width: number; bottom: number } | null>(null);
  const mentionFiltered = !mentionEnabled || mentionRange === null
    ? []
    : mentionMembers.filter((m) => m.name.toLowerCase().includes(mentionRange.query.toLowerCase())).slice(0, 6);
  const mentionOpen = mentionEnabled && mentionRange !== null && mentionFiltered.length > 0;

  useEffect(() => {
    if (!activeId) {
      setMentionEnabled(false);
      setMentionRange(null);
      return;
    }
    let cancelled = false;
    const load = (): void => {
      fetch(`${SRV.house}/state?sid=${encodeURIComponent(activeId)}`, { credentials: 'include' })
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { binding?: { enabled?: boolean } | null; characters?: { id: string; name: string; persona?: string; active?: boolean }[] } | null) => {
          if (cancelled) return;
          const enabled = Boolean(j?.binding?.enabled);
          setMentionEnabled(enabled);
          if (!enabled) setMentionRange(null);
          if (Array.isArray(j?.characters)) {
            setMentionMembers(j!.characters!.map((c) => ({ id: c.id, name: c.name, persona: c.persona ?? '', active: c.active !== false })));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setMentionEnabled(false);
            setMentionRange(null);
          }
        });
    };
    load();
    const iv = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [activeId]);

  const computeMentionPos = useCallback(() => {
    const el = barRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: Math.max(8, r.left),
      width: Math.min(r.width, 400),
      bottom: Math.max(8, window.innerHeight - r.top + 8),
    };
  }, []);

  useEffect(() => {
    if (!mentionOpen) {
      setMentionPos(null);
      return;
    }
    const update = () => setMentionPos(computeMentionPos());
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [mentionOpen, computeMentionPos]);

  const detectMention = (val: string, caret: number): void => {
    if (!mentionEnabled) {
      setMentionRange(null);
      return;
    }
    const found = findMentionAtCaret(val, caret);
    setMentionRange(found);
    if (found) setMentionSel(0);
  };
  const applyMention = (m: { name: string }): void => {
    if (!mentionRange) return;
    const ta = taRef.current;
    const next = applyMentionAtRange(text, mentionRange, m.name);
    setText(next.text);
    setTooLong(next.text.length > MAX_CHARS);
    persistDraft(next.text);
    setMentionRange(null);
    requestAnimationFrame(() => {
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(next.caret, next.caret);
    });
  };
  /** 引擎目录：只来自 cap.ai.engine（插件声明）。面板打开时刷新一次，新增引擎无需改这里。 */
  const engines = useEnginesList(assistantOpen);

  const canSend = (text.trim().length > 0 || attachments.length > 0) && !tooLong;

  // 隐形滑切：输入条内非 textarea 区域横向滑动切上一个/下一个会话（零常驻 UI）
  const { swipeProps, feedback } = useSessionSwipe();

  /** 浮层定位：锚定输入条（与面板/模型浮层同位槽——覆盖在面板上层）。
      此前锚面板顶边之上，面板已占大半视口时剩余空间不足，浮层被 180px 下限顶出视口顶
      （2026-11-22 用户实测「越界导致看不到」）。输入条顶以上永远是消息区全空间，不会越界。 */
  const computePickerPos = useCallback(() => {
    const el = barRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const gap = 8;
    return {
      left: Math.max(8, r.left),
      width: Math.min(r.width, 400),
      bottom: Math.max(gap, window.innerHeight - r.top + gap),
      maxHeight: Math.max(180, Math.min(400, r.top - gap * 2)),
    };
  }, []);

  const openPicker = useCallback(() => {
    // 工作目录浮层（portal）挂在会话设置面板之上，两者不互斥：面板保持展开，
    // 浮层关闭（完成 / 点外面 / Esc）即回到面板继续调其余设置
    setPickerPos(computePickerPos());
  }, [computePickerPos]);

  /** 附件菜单定位：贴输入条上方、左对齐（与工作目录浮层同槽位逻辑，宽度小一号） */
  const computeAttachMenuPos = useCallback(() => {
    const el = barRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: Math.max(8, r.left),
      bottom: Math.max(8, window.innerHeight - r.top + 8),
      width: Math.min(280, r.width),
    };
  }, []);

  const closePicker = useCallback(() => setPickerPos(null), []);
  const pickerOpen = pickerPos !== null;

  // 视口变化（软键盘/旋转/窗口缩放）与页面滚动时重新定位
  useEffect(() => {
    if (!pickerOpen) return;
    const update = () => {
      const next = computePickerPos();
      if (next) setPickerPos(next);
    };
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [pickerOpen, computePickerPos]);

  // 点空白关闭（不设遮罩：遮罩会挡住消息流滚动）；会话设置面板内的点击不算外
  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || panelPopRef.current?.contains(t) || barRef.current?.contains(t)) return;
      setPickerPos(null);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [pickerOpen]);

  /** 附件统一入口：校验（单件 + 整批）→ 转 Attachment（按发起时 targetSid 隔离防异步串台） */
  const addFiles = useCallback(async (files: File[]) => {
    const targetSid = activeIdRef.current;
    setAttachErr('');
    if (files.length === 0) return;
    for (const f of files) {
      const err = validateFile(f);
      if (err) {
        if (activeIdRef.current === targetSid) setAttachErr(err);
        return;
      }
    }
    const batchErr = validateBatch(attachmentDrafts.get(targetSid), files);
    if (batchErr) {
      if (activeIdRef.current === targetSid) setAttachErr(batchErr);
      return;
    }
    const next: Attachment[] = [];
    for (const f of files) {
      const result = await fileToAttachment(f);
      if ('error' in result) {
        if (activeIdRef.current === targetSid) setAttachErr(result.error);
        return;
      }
      next.push(result);
    }
    // 回显缩略图（图片类）：与原图解析并行度无关、失败静默降级为胶囊
    await Promise.all(next.map(async (a) => {
      if (isImageMime(a.mime) && a.content) a.thumb = (await makeThumb(a.content)) ?? undefined;
    }));
    const updated = attachmentDrafts.append(targetSid, next);
    if (activeIdRef.current === targetSid) {
      setAttachments(updated);
    }
  }, []);

  const removeAttachment = useCallback((id: string) => {
    const updated = attachmentDrafts.remove(activeIdRef.current, id);
    setAttachments(updated);
  }, []);

  // 附件三通道之一：粘贴（图片/文件）
  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      const f = item.getAsFile();
      if (f && (isImageMime(f.type) || f.type.startsWith('text/') || f.name.match(/\.(txt|md|json|csv|ts|js|py|log)$/i))) {
        files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  }, [addFiles]);

  // 附件三通道之二：拖拽
  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
  }, []);

  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    if (files.length > 0) void addFiles(files);
  }, [addFiles]);

  // 拍照（AttachMenu 相机模式）：截帧 File 走统一校验管道
  const handleShotFile = useCallback((f: File) => { void addFiles([f]); }, [addFiles]);

  // 指定位置：路径作为文本插入草稿（AI 拿路径用 files/look 工具自行读取）
  const insertPath = useCallback((path: string) => {
    setText((cur) => (cur.trim() ? `${cur}
${path}` : path));
  }, []);

  const handleImagePicker = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    if (files.length > 0) void addFiles(files);
    e.target.value = '';
  }, [addFiles]);

  // 附件三通道之三：选择器
  const handleFilePicker = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])];
    if (files.length > 0) void addFiles(files);
    e.target.value = ''; // 允许重选同一文件
  }, [addFiles]);

  /** 防抖持久化草稿（300ms）；切会话时由 effect 取消在途定时器防串会话 */
  const persistDraft = useCallback((val: string) => {
    if (!activeId) return;
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => saveDraft(activeId, val), 300);
  }, [activeId]);

  /** 草稿写通（单写者纪律）：任何显式写入/清空都先取消在途防抖再落盘。
   *  没有这一步，「发送时清空草稿」会被 300ms 前排下的防抖写回已发送文本，
   *  重载/切回会话时输入框被回填（2026-11-22 实测缺陷根因）。 */
  const writeDraftNow = useCallback((val: string) => {
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    if (activeId) saveDraft(activeId, val);
  }, [activeId]);

  // 会话切换：取消在途防抖写入（防 A 会话草稿写进 B），并同步载入新会话的文本/附件草稿与校验状态
  useEffect(() => {
    if (draftTimer.current) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
    }
    const nextText = activeId ? loadDraft(activeId) : '';
    setText(nextText);
    setTooLong(nextText.length > MAX_CHARS);
    setAttachments(attachmentDrafts.get(activeId));
    setAttachErr('');
    setMentionRange(null);
    setHistoryIndex(null);
    return () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
    };
  }, [activeId]);

  // 空态建议「填入输入框」：写入草稿并聚焦到行尾（用户可改两个字再发）
  useEffect(() => onCompose((suggested) => {
    setText(suggested);
    setHistoryIndex(null);
    writeDraftNow(suggested);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(suggested.length, suggested.length);
    });
  }), [activeId, writeDraftNow]);

  // 自适应增高：现代内核走 CSS field-sizing:content（见 chat-input.css）；
  // 旧内核 JS 兜底——高度上/下限读计算样式（CSS 用 dvh，浏览器解析成 px），
  // 与 CSS 天然同口径。scrollHeight 不含边框，需补 border 口径。
  useLayoutEffect(() => {
    if (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing: content')) return;
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const cs = getComputedStyle(ta);
    const min = parseFloat(cs.minHeight) || 42;
    const max = parseFloat(cs.maxHeight) || 200;
    const border = ta.offsetHeight - ta.clientHeight;
    const next = Math.min(Math.max(ta.scrollHeight + border, min), max);
    ta.style.height = `${next}px`;
  }, [text]);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    const caret = e.target.selectionStart ?? val.length;
    setTooLong(val.length > MAX_CHARS);
    setText(val);
    detectMention(val, caret);
    setHistoryIndex(null); // 手动输入退出历史浏览态
    persistDraft(val);
  };

  const doSend = () => {
    const t = text.trim();
    const hasContent = t.length > 0 || attachments.length > 0;
    if (!hasContent || tooLong) return;
    const carryAttachments = attachments;
    if (streaming) {
      // 流式中有草稿 → 入队（附件随队列项完整保留，不再压成文本）
      enqueuePending(t, carryAttachments);
      setText('');
      setTooLong(false);
      attachmentDrafts.clear(activeId);
      setAttachments([]);
      setAttachErr('');
      setHistoryIndex(null);
      writeDraftNow('');
      return;
    }
    if (t) appendHistory(t);
    setText('');
    setTooLong(false);
    attachmentDrafts.clear(activeId);
    setAttachments([]);
    setAttachErr('');
    setHistoryIndex(null);
    writeDraftNow('');
    void sendUserMessage(t, carryAttachments);
    void refreshTrust(); // 会话内配置可能被审批卡/面板改动：发送时同步徽标
  };

  const doInterrupt = () => {
    if (interrupting) return;
    setInterrupting(true);
    interruptChat();
    // 5s 兜底：引擎 done 事件未到也解除（正常路径由 streaming 变 false 即解除）
    if (interruptTimer.current) clearTimeout(interruptTimer.current);
    interruptTimer.current = setTimeout(() => setInterrupting(false), 5000);
  };

  /** 新增对话：当前会话已是空壳（0 条消息）时不再新建，只聚焦（防连点产生空壳会话） */
  const startNewSession = useCallback(() => {
    const st = useSessionStore.getState();
    const cur = st.sessions.find((s) => s.id === st.activeId);
    if (cur && cur.messages.length === 0) {
      taRef.current?.focus();
      return;
    }
    st.createSession();
    // createSession 后 activeId 已指向新会话；草稿清空由既有 activeId effect 完成
    setText('');
    setHistoryIndex(null);
    requestAnimationFrame(() => taRef.current?.focus());
  }, []);

  /** 相邻会话切换（Alt+←/→ 与切换行共用）：到头即停 */
  const gotoNeighbor = useCallback((dir: 'prev' | 'next') => {
    const st = useSessionStore.getState();
    const idx = st.sessions.findIndex((s) => s.id === st.activeId);
    if (idx < 0) return;
    // sessions[0] 最新：next = 下标-1（更新），prev = 下标+1（更旧）
    const target = st.sessions[dir === 'next' ? idx - 1 : idx + 1];
    if (!target) return;
    st.setActive(target.id);
    requestAnimationFrame(() => taRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!streaming && interrupting) {
      if (interruptTimer.current) clearTimeout(interruptTimer.current);
      setInterrupting(false);
    }
  }, [streaming, interrupting]);

  useEffect(() => () => {
    if (interruptTimer.current) clearTimeout(interruptTimer.current);
  }, []);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent;
    // @ 联想浮层开着时：↑↓选/Enter补全/Esc关——优先于历史召回与发送
    if (mentionOpen) {
      if (native.isComposing) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); setMentionSel((s) => (s + 1) % mentionFiltered.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setMentionSel((s) => (s - 1 + mentionFiltered.length) % mentionFiltered.length); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); applyMention(mentionFiltered[mentionSel] ?? mentionFiltered[0]); return; }
      if (e.key === 'Escape') { e.preventDefault(); setMentionRange(null); return; }
    }
    // Alt+←/→ 相邻会话切换；Alt+N 新增对话。IME 组词中不接管（候选键可能是 Alt 组合）
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (native.isComposing) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        gotoNeighbor('prev');
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        gotoNeighbor('next');
        return;
      }
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        startNewSession();
        return;
      }
    }
    // ↑↓ 历史召回：空输入或浏览态才接管，不抢多行光标移动；IME 组词中不接管
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (native.isComposing) return;
      const browsing = historyIndex !== null;
      const empty = text.length === 0;
      if (!browsing && !empty) return; // 有内容且非浏览态：方向键归光标
      const list = loadHistory();
      if (list.length === 0) return;
      e.preventDefault();
      if (e.key === 'ArrowUp') {
        const cur = browsing ? (historyIndex ?? 0) : list.length; // 首按从最新（栈顶）出发
        const next = Math.max(0, cur - 1);
        setHistoryIndex(next);
        setText(list[next]); // 召回值不写草稿（浏览不污染草稿）
      } else {
        if (!browsing) return;
        const next = (historyIndex ?? 0) + 1;
        if (next >= list.length) {
          setHistoryIndex(null);
          setText('');
        } else {
          setHistoryIndex(next);
          setText(list[next]);
        }
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      if (native.isComposing) return; // IME 组词中的 Enter 是选候选词，不是发送
      e.preventDefault();
      doSend();
      return;
    }
    if (e.key === 'Escape') {
      if (native.isComposing) return; // IME 组词中的 Esc 是取消候选，不清空
      if (pickerOpen) {
        setPickerPos(null); // Esc 先关工作目录浮层
        return;
      }
      if (panelEscRef.current()) return; // 再收会话设置面板内的模型选择浮层
      if (assistantOpen) {
        setAssistantOpen(false);
        return;
      }
      if (historyIndex !== null) {
        setHistoryIndex(null);
        setText('');
        return;
      }
      if (text.length > 0) {
        setText('');
        writeDraftNow('');
        return;
      }
      if (streaming) {
        e.preventDefault();
        doInterrupt();
      }
    }
  };


  const placeholder = streaming
    ? '回复生成中，可继续输入并排入队列…'
    : '向 Polaris 提问，或记录一个想法…';

  return (
    <div
      ref={barRef}
      className={`chat-input-bar ${assistantOpen ? 'assistant-open' : ''}`}
      data-testid="chat-input"
      onPaste={handlePaste}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      {...swipeProps}
    >
        {/* 左右边缘小悬浮箭头：多会话时可点切/手势反馈（零高度占位） */}
        <SwipeIndicator swipe={feedback} />
        {attachErr && <div className="chat-input-warn">{attachErr}</div>}
        <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />
        <textarea
          ref={taRef}
          className="chat-textarea"
          placeholder={placeholder}
          value={text}
          rows={1}
          enterKeyHint="send"
          onChange={onChange}
          onKeyDown={onKeyDown}
        />
        <input
          ref={fileRef}
          type="file"
          multiple
          accept={acceptAttr()}
          style={{ display: 'none' }}
          onChange={handleFilePicker}
        />
        <input
          ref={imageFileRef}
          type="file"
          multiple
          accept="image/*"
          style={{ display: 'none' }}
          onChange={handleImagePicker}
        />
        {/* 会话设置面板（浮层形态，方案提交 2/4）：portal 到 body、锚在输入条上方，用消息区
            空间完整展示——内联抽屉会被 .shell-input 42dvh 上限 + overflow:hidden 裁剪
            （2026-11-22 冒烟实测盖住发送按钮/压成内滚小窗）。内容在 SessionSettingsPanel：
            模型 / 执行（工作目录+模式）/ 待发队列 / 分享；关闭通道=完成/点外/Esc。 */}
        {assistantOpen && (
          <SessionSettingsPanel
            sessionTitle={sessionTitle}
            engineId={sessionEngineId}
            engines={engines}
            onSetSessionEngine={(eid) => setSessionModelRef(activeId ?? createSession(), { engineId: eid })}
            option={sessionOption}
            onSetSessionOption={(opt) => setSessionModelRef(activeId ?? createSession(), { option: opt })}
            providerId={sessionProviderId}
            modelId={sessionModelId}
            onSetSessionModel={(pid, mid) => setSessionModelRef(activeId ?? createSession(), { providerId: pid, modelId: mid })}
            defaultsActive={defaultsActive}
            hasAnyDefault={hasAnyDefault}
            hasSession={!!activeId}
            onToggleDefaults={toggleSessionDefaults}
            workspaceId={sessionWorkspaceId}
            wsLabel={wsLabel}
            wsMissing={wsMissing}
            linkedCount={sessionLinkedIds.length}
            onOpenWorkspacePicker={openPicker}
            trustMode={trustMode}
            trustTitle={trustTitle}
            trustLabel={trustLabel}
            onToggleTrust={() => void toggleTrust()}
            barePrompt={activeId ? (useSessionStore.getState().sessions.find((x) => x.id === activeId)?.barePrompt ?? false) : false}
            onToggleBarePrompt={() => {
              const sid = activeId ?? createSession();
              const cur = useSessionStore.getState().sessions.find((x) => x.id === sid)?.barePrompt ?? false;
              useSessionStore.getState().setSessionMeta(sid, { barePrompt: !cur });
            }}
            queueLen={queueLen}
            queueItems={queueItems}
            onClearPending={clearPending}
            onSendPendingNow={sendPendingNow}
            onEditPending={editPending}
            onRemovePendingItem={removePendingItem}
            barRef={barRef}
            popRef={panelPopRef}
            wsPopRef={popRef}
            onDone={() => setAssistantOpen(false)}
            escRef={panelEscRef}
          />
        )}
        <div className="chat-input-btns">
          {/* 会话设置（原「调谐」+「工作目录」合并）：sliders 图标 + 常显工作区名。
              低频配置全收进上拉面板（模型/工作目录/执行模式/队列/分享），按钮条保持精简；
              工作区失效态仍以红字常显在按钮上，不展开也能看见。 */}
          <button
            className={`chat-send session-settings ${assistantOpen ? 'on' : ''} ${trustMode ? 'trusted' : ''}`}
            onClick={() => { setPickerPos(null); setAssistantOpen((v) => !v); }}
            title="会话设置：模型 · 工作目录 · 执行模式 · 队列 · 分享"
            aria-label="会话设置"
            aria-expanded={assistantOpen}
          >
            <svg viewBox="0 0 24 24" fill="none" width="16" height="16" aria-hidden="true">
              <path d="M4 7h9M17 7h3M4 17h3M11 17h9" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
              <circle cx="15" cy="7" r="2.2" stroke="currentColor" strokeWidth="1.7" />
              <circle cx="9" cy="17" r="2.2" stroke="currentColor" strokeWidth="1.7" />
            </svg>
            <span className={`chat-session-ws ${wsMissing ? 'invalid' : ''}`}>
              {sessionWorkspaceId ? (wsMissing ? '已失效' : (wsLabel ?? '…')) : '默认目录'}
            </span>
            {sessionLinkedIds.length > 0 && <span className="chat-ws-btn-aux">+{sessionLinkedIds.length}</span>}
            {trustMode === true && <span className="chat-session-badge" title="信任模式已开启" aria-hidden="true" />}
            {/* 待发队列徽标上移到会话设置按钮（原调谐 badge 位）：不展开面板也能看见 */}
            {queueLen > 0 && <span className="chat-queue-badge">{queueLen}</span>}
          </button>
          {/* 附件留在按钮条（v2 结论：高频即时操作，与面板里的低频配置分开）；
              流式期间同样允许添加附件以便随待发消息入队（W0-L1）。 */}
          <button
            className="chat-send attach"
            onClick={() => setAttachMenuPos(computeAttachMenuPos())}
            title="添加附件"
            aria-label="添加附件"
          >
            <PaperclipIcon />
          </button>
          <span className="chat-input-hint">Enter 发送 · Shift + Enter 换行</span>
          {/* 新增对话：输入框旁一键开新会话（与左侧栏「新会话」等效；空会话防重复） */}
          <button
            className="chat-send new-session"
            onClick={startNewSession}
            title="新增对话（Alt+N）"
            aria-label="新增对话"
          >
            <PlusIcon />
          </button>
          {/* 上下文进度圆圈（spec §5.3 v2）：紧贴发送/停止按钮左侧；点击经 portal 在输入条上方展开详情 */}
          <ContextMeter />
          {/* 按钮形态（W0-L1 根因修复）：
              空闲=发送；流式+空草稿=停止独占；流式+有草稿=停止与排队双按钮并排。
              此前流式+有草稿时单按钮把「停止」替换成了「排队」，导致输入追问后完全失去停止入口
              （移动端无 Esc 键更无法中止）。 */}
          {streaming ? (
            <>
              <button className="chat-send stop" onClick={doInterrupt} disabled={interrupting} title={interrupting ? '停止中…' : '停止'} aria-label="停止">
                <StopIcon />
              </button>
              {canSend && (
                <button className="chat-send queue" onClick={doSend} disabled={!canSend} title="排队（流式结束后自动发送）" aria-label="排队">
                  <QueueIcon />
                  {queueLen > 0 && <span className="chat-queue-badge">{queueLen}</span>}
                </button>
              )}
            </>
          ) : (
            <button className="chat-send" onClick={doSend} disabled={!canSend} title="发送" aria-label="发送">
              <SendIcon />
            </button>
          )}
      </div>
      {/* @ 联想浮层（W0-L2：portal 挂 #plite-overlay-root，脱离 .shell-input overflow:hidden 裁切） */}
      {mentionOpen && mentionPos && createPortal(
        <div
          className="mention-pop"
          data-testid="mention-pop"
          role="listbox"
          aria-label="提及聊天室成员"
          style={{ left: mentionPos.left, width: mentionPos.width, bottom: mentionPos.bottom }}
        >
          {mentionFiltered.map((m, i) => (
            <button
              key={m.id}
              type="button"
              className={`mention-item${i === mentionSel ? ' sel' : ''}${m.active === false ? ' off' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); applyMention(m); }}
              onMouseEnter={() => setMentionSel(i)}
            >
              <span className="mention-av">{m.name.slice(0, 1)}</span>
              <span className="mention-info">
                <span className="mention-nm">{m.name}</span>
                <span className="mention-ds">{m.persona.slice(0, 30)}</span>
              </span>
              {m.active === false && <span className="mention-off-tag">已停用</span>}
            </button>
          ))}
        </div>,
        getOverlayRoot(),
      )}
      {/* 附件菜单：AttachMenu 内部已 portal 至 #plite-overlay-root，外层不再二次套 createPortal（W0-L2） */}
      {attachMenuPos && (
        <AttachMenu
          pos={attachMenuPos}
          disabled={false}
          onPickImages={() => imageFileRef.current?.click()}
          onPickFiles={() => fileRef.current?.click()}
          onShot={handleShotFile}
          onInsertPath={insertPath}
          onClose={() => setAttachMenuPos(null)}
        />
      )}
      {/* 工作目录选择浮层：统一 portal 到 #plite-overlay-root（输入槽 overflow:hidden 会裁掉内联面板） */}
      {pickerPos && createPortal(
        <div
          ref={popRef}
          className="chat-ws-pop"
          role="dialog"
          aria-label="选择工作目录"
          style={{ left: pickerPos.left, bottom: pickerPos.bottom, width: pickerPos.width, maxHeight: pickerPos.maxHeight }}
        >
          <div className="chat-picker-head">
            <span className="chat-picker-title">工作目录</span>
            <button className="chat-picker-done" onClick={closePicker}>完成</button>
          </div>
          {/* 选中不自动关（对齐侧栏入口）：点外面 / 点完成 / Esc 三通道关闭。
              此前裸属性 closeOnPickMain（=true）导致输入区入口选完即关、无法继续调整关联目录。 */}
          <WorkspacePickerBody
            workspaceId={sessionWorkspaceId ?? undefined}
            linkedWorkspaceIds={sessionLinkedIds}
            onPickMain={(id) => {
              // 空态还没有会话：选择本身就是「要在这个目录里干活」的意图，直接建会话并绑定，
              // 否则选择看起来生效了、实际没有落点（用户会以为又丢了）
              const sid = activeId ?? createSession();
              setSessionWorkspace(sid, id);
            }}
            onToggleLinked={(id) => {
              const sid = activeId ?? createSession();
              const cur = useSessionStore.getState().sessions.find((s) => s.id === sid)?.linkedWorkspaceIds ?? [];
              const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(0, 3);
              setSessionLinkedWorkspaces(sid, next);
            }}
            closeOnPickMain={false}
            onRequestClose={closePicker}
            locked={!!streaming}
          />
        </div>,
        getOverlayRoot(),
      )}
    </div>
  );
}
