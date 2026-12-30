/**
 * 消息渲染（v1.3 旗舰打磨版）：
 * - 代码块带顶部语言栏（语言徽标 + 行数 + HTML/SVG 预览 + 长代码折叠 + 复制）与词法语法高亮；
 * - 消息元信息行（时间点 + 实际耗时 + 模型标签 + 流式实时跳秒 LiveTimer）；
 * - 用户消息支持复制 / 原地编辑重发 / 回填输入框 / 删除；
 * - 助手消息支持复制 / 排图 / 朗读 / 重新生成 / 更多菜单（分叉新会话 Fork / 删除）。
 */
import { Component, memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { attachInlineCursor, renderMarkdown, splitMarkdownForStreaming } from '../core/markdown.ts';
import { highlightCode } from '../core/highlight.ts';
import { groupBlocksForDisplay, isArtifactTool, type DisplayGroup, type ProcessStep } from '../core/blocks.ts';
import { extractInlineFollowup } from '../core/followup.ts';
import { TRANSLATE_LANGS, langLabelOf } from '../core/translate.ts';
import type { ToolDef } from '../core/loop.ts';
import { contentToText } from '../core/sessions.ts';
import type { AiRawSseEvent, FilePart, ImagePart, Msg, MsgBlock } from '../core/types.ts';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { HtmlPreviewCard } from './HtmlPreviewCard.tsx';
import { Button, IconButton, Icon, Sheet, Spinner } from './ui.tsx';
import { ToolCard } from './ToolCard.tsx';

export class MessageErrorBoundary extends Component<{ children: React.ReactNode }, { err: string | null }> {
  state = { err: null as string | null };
  static getDerivedStateFromError(e: Error) {
    return { err: e.message || '消息渲染失败' };
  }
  render() {
    if (this.state.err) {
      return <div className="pp-note pp-note-error">该条消息渲染出错（{this.state.err}），已隔离保护。</div>;
    }
    return this.props.children;
  }
}

function fmtClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtDur(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s % 60)}s`;
}

function LiveTimer({ since }: { since: number }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, []);
  return (
    <span className="pp-meta-live">
      <i className="pp-meta-dot" />
      {fmtDur(Math.max(0, now - since))}
    </span>
  );
}

/** 过程组：将相邻的思考过程与普通工具调用（或关闭中间文本展示时的过渡语）收进一个可折叠过程条 */
function ProcessGroup({ steps, active, toolMap }: { steps: ProcessStep[]; active: boolean; toolMap: Map<string, ToolDef> }) {
  const toolSteps = steps.filter((s): s is Extract<ProcessStep, { kind: 'tool' }> => s.kind === 'tool');
  const thinkingCount = steps.filter((s) => s.kind === 'thinking').length;
  const toolCount = toolSteps.length;
  // 多步（含「思考+工具」「过渡语+工具」「2+工具」「2+思考」）结束后统一折成一行汇总条；单工具无思考保持单条紧凑卡
  const collapsible = steps.length > 1;
  const [expanded, setExpanded] = useState(active || !collapsible);
  useEffect(() => {
    if (!active && collapsible) setExpanded(false);
    if (active) setExpanded(true);
  }, [active, collapsible]);

  const anyFail = toolSteps.some((s) => s.trace.status === 'error' || s.trace.status === 'denied');
  const running = toolSteps.some((s) => s.trace.status === 'running');

  if (expanded || !collapsible) {
    return (
      <div className="pp-tools pp-process-steps">
        {steps.map((s, i) =>
          s.kind === 'thinking' ? (
            <ThinkingBlock key={`p-r-${i}`} reasoning={s.text} streaming={active && i === steps.length - 1} />
          ) : s.kind === 'text' ? (
            <div key={`p-t-${i}`} className="pp-process-note">
              <MarkdownView text={s.text} cursor={active && i === steps.length - 1} />
            </div>
          ) : (
            <ToolCard key={s.trace.id} trace={s.trace} tool={toolMap.get(s.trace.name)} />
          ),
        )}
        {!active && collapsible && (
          <button type="button" className="pp-group-collapse" onClick={() => setExpanded(false)}>
            收起过程
          </button>
        )}
      </div>
    );
  }

  const label = thinkingCount > 0 && toolCount > 0 ? '思考与工具调用' : toolCount > 0 ? '工具调用' : '思考与过程';
  const countText =
    thinkingCount > 0 && toolCount > 0
      ? `${thinkingCount} 步思考 · ${toolCount} 项`
      : toolCount > 0
        ? `${toolCount} 项`
        : `${thinkingCount} 步思考`;

  return (
    <button type="button" className={`pp-group-summary${running ? ' live' : ''}`} onClick={() => setExpanded(true)} aria-expanded={false}>
      <span className="pp-group-label">{label}</span>
      {toolCount > 0 && (
        <span className={`pp-group-chip${anyFail ? ' fail' : ''}`}>{anyFail ? '有失败' : running ? '执行中' : '全部完成'}</span>
      )}
      <span className="pp-group-count">{countText}</span>
      <Icon name="down" size={13} className="pp-tool-chev" />
    </button>
  );
}

function useThrottled<T>(value: T, ms: number, active = true): T {
  const [v, setV] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    if (!active) {
      setV(value);
      return;
    }
    const left = Math.max(0, ms - (Date.now() - last.current));
    const t = window.setTimeout(() => {
      last.current = Date.now();
      setV(value);
    }, left);
    return () => window.clearTimeout(t);
  }, [value, ms, active]);
  return active ? v : value;
}

function useElapsed(active: boolean): number {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (!active) return;
    setSec(0);
    const t = window.setInterval(() => setSec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return active ? sec : 0;
}

function unescHtml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

/** 为代码块包上顶部语言栏（语言徽标 + 行数 + HTML/SVG 预览 + 长代码折叠 + 复制）并在展示层施加词法高亮 */
function withCodeChrome(html: string): string {
  if (!html.includes('class="md-code"')) return html;
  return html.replace(
    /<pre class="md-code"(?: data-lang="([^"]*)")?><code>([\s\S]*?)<\/code><\/pre>/g,
    (_match, lang?: string, escapedBody?: string) => {
      const langName = lang || '';
      const langLabel = (langName || 'code').toUpperCase();
      const raw = unescHtml(escapedBody ?? '');
      const lines = raw ? raw.split('\n').length : 0;
      const isPreviewable = /^(html|htm|svg)$/i.test(langName);
      const previewBtn = isPreviewable ? '<button type="button" class="md-code-preview">预览</button>' : '';
      const foldBtn = lines > 22 ? '<button type="button" class="md-code-fold">折叠</button>' : '';
      const highlighted = langName ? highlightCode(raw, langName) : (escapedBody ?? '');
      const langAttr = langName ? ` data-lang="${langName}"` : '';
      return `<div class="md-code-wrap"><div class="md-code-head"><span class="md-code-lang">${langLabel}${lines ? ` · ${lines}行` : ''}</span><div class="md-code-btns">${previewBtn}${foldBtn}<button type="button" class="md-code-copy">复制</button></div></div><pre class="md-code"${langAttr}><code>${highlighted}</code></pre></div>`;
    },
  );
}

/** 流式长文已定型块：块内容不变时永久命中 memo，避免整篇 O(N^2) 重跑正则与代码高亮 */
const MarkdownSettledChunk = memo(function MarkdownSettledChunk({ text }: { text: string }) {
  const html = useMemo(() => withCodeChrome(renderMarkdown(text, { blockAnchors: false })), [text]);
  return <div className="pp-md-chunk" dangerouslySetInnerHTML={{ __html: html }} />;
});

export function MarkdownView({ text, cursor = false }: { text: string; cursor?: boolean }) {
  const useStreamSplit = cursor && text.length > 600;
  const split = useMemo(
    () => (useStreamSplit ? splitMarkdownForStreaming(text) : null),
    [text, useStreamSplit],
  );
  const tailHtml = useMemo(() => {
    const src = split ? split.tail : text;
    const base = withCodeChrome(renderMarkdown(src, { blockAnchors: !useStreamSplit }));
    return cursor ? attachInlineCursor(base) : base;
  }, [split, text, cursor, useStreamSplit]);
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);

  const onClick = (e: MouseEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest('.md-code-copy') as HTMLButtonElement | null;
    if (copyBtn) {
      const code = copyBtn.closest('.md-code-wrap')?.querySelector('pre code');
      if (code) {
        void navigator.clipboard?.writeText(code.textContent ?? '');
        copyBtn.textContent = '已复制';
        window.setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1200);
      }
      return;
    }
    const foldBtn = target.closest('.md-code-fold') as HTMLButtonElement | null;
    if (foldBtn) {
      const wrap = foldBtn.closest('.md-code-wrap');
      if (wrap) {
        const folded = wrap.classList.toggle('is-folded');
        foldBtn.textContent = folded ? '展开' : '折叠';
      }
      return;
    }
    const prevBtn = target.closest('.md-code-preview') as HTMLButtonElement | null;
    if (prevBtn) {
      const code = prevBtn.closest('.md-code-wrap')?.querySelector('pre code');
      const raw = code?.textContent ?? '';
      if (raw.trim()) setPreviewHtml(raw);
    }
  };

  return (
    <>
      {split && split.settled.length > 0 ? (
        <div className="pp-md" onClick={onClick}>
          {split.settled.map((chunk, idx) => (
            <MarkdownSettledChunk key={idx} text={chunk} />
          ))}
          <div className="pp-md-chunk" dangerouslySetInnerHTML={{ __html: tailHtml }} />
        </div>
      ) : (
        <div className="pp-md" onClick={onClick} dangerouslySetInnerHTML={{ __html: tailHtml }} />
      )}
      {previewHtml !== null && (
        <Sheet title="代码块预览" onClose={() => setPreviewHtml(null)}>
          <HtmlPreviewCard title="HTML 代码块预览" html={previewHtml} height={380} />
        </Sheet>
      )}
    </>
  );
}

export const UserBubble = memo(function UserBubble({
  msg,
  sessionId: sessionIdProp,
  busy = false,
  onEnsureTopVisible,
}: {
  msg: Msg;
  sessionId?: string | null;
  busy?: boolean;
  onEnsureTopVisible?: (el: HTMLElement) => void;
}) {
  const globalSessionId = useStore(app.store, (s) => s.sessionId);
  const sessionId = sessionIdProp !== undefined ? sessionIdProp : globalSessionId;
  const text = typeof msg.content === 'string' ? msg.content : null;
  const images = typeof msg.content === 'string' ? [] : msg.content.filter((p): p is ImagePart => p.type === 'image');
  const files = typeof msg.content === 'string' ? [] : msg.content.filter((p): p is FilePart => p.type === 'file');
  const note = typeof msg.content === 'string' ? '' : msg.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ').trim();
  const plain = text ?? note;

  const [actionsOpen, setActionsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(plain);
  const [canFold, setCanFold] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const msgRef = useRef<HTMLDivElement>(null);
  const clipRef = useRef<HTMLDivElement>(null);

  // 超长用户消息默认按半屏高度折叠（内容超出半屏上限 >56px 才启用）
  useEffect(() => {
    if (editing) return;
    const el = clipRef.current;
    if (!el) return;
    const check = (): void => {
      const limit = Math.min(Math.round((typeof window !== 'undefined' ? window.innerHeight : 780) * 0.46), 360);
      setCanFold(el.scrollHeight > limit + 56);
    };
    check();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null;
    ro?.observe(el);
    window.addEventListener('resize', check);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', check);
    };
  }, [editing, plain, images.length, files.length]);

  const folded = canFold && !expanded;

  const saveEdit = (): void => {
    if (!sessionId || !draft.trim()) return;
    setEditing(false);
    setActionsOpen(false);
    void app.editAndResend(sessionId, msg.id, draft);
  };

  return (
    <div ref={msgRef} className="pp-msg pp-msg-user" data-msg-id={msg.id} data-role="user">
      <div className="pp-user-col">
        {editing ? (
          <div className="pp-edit-box">
            <textarea
              className="pp-input pp-input-block pp-area"
              rows={3}
              value={draft}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="pp-row" style={{ justifyContent: 'flex-end' }}>
              <Button small variant="soft" onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button small variant="primary" disabled={!draft.trim() || busy} onClick={saveEdit}>
                保存并重发
              </Button>
            </div>
          </div>
        ) : (
          <div className={`pp-bubble${canFold ? ' is-foldable' : ''}${folded ? ' is-folded' : ''}`} onClick={() => setActionsOpen((v) => !v)}>
            <div ref={clipRef} className={`pp-bubble-clip${folded ? ' is-folded' : ''}`}>
              {text && <div className="pp-bubble-text" data-tb={0} data-mb={0}>{text}</div>}
              {!text && note && <div className="pp-bubble-text" data-tb={0} data-mb={0}>{note}</div>}
              {images.length > 0 && (
                <div className={`pp-thumbs${images.length > 1 ? ' is-multi' : ''}`}>
                  {images.map((p, i) => (
                    <img key={i} src={`data:${p.mime};base64,${p.data}`} alt={p.name ?? '图片'} />
                  ))}
                </div>
              )}
              {files.map((f, i) => (
                <div key={i} className="pp-chip">
                  <Icon name="file" size={14} />
                  <span className="pp-chip-text">{f.name}</span>
                </div>
              ))}
              {folded && <div className="pp-bubble-fade" aria-hidden="true" />}
            </div>
            {canFold && (
              <button
                type="button"
                className={`pp-bubble-foldbtn${expanded ? ' is-expanded' : ''}`}
                data-testid={expanded ? 'user-msg-collapse' : 'user-msg-expand'}
                onClick={(e) => {
                  e.stopPropagation();
                  if (expanded) {
                    setExpanded(false);
                    if (msgRef.current) onEnsureTopVisible?.(msgRef.current);
                  } else {
                    setExpanded(true);
                  }
                }}
              >
                {expanded ? '收起消息 ▴' : `展开全文${plain.length > 0 ? `（${plain.length} 字）` : ''} ▾`}
              </button>
            )}
          </div>
        )}
        <div className="pp-msg-meta is-user">
          <span>{fmtClock(msg.at)}</span>
          {actionsOpen && !editing && (
            <span className="pp-user-acts">
              <button
                type="button"
                className="pp-meta-act"
                onClick={() => {
                  void navigator.clipboard?.writeText(contentToText(msg.content));
                  app.toast('已复制', 'info');
                  setActionsOpen(false);
                }}
              >
                复制
              </button>
              {plain && !busy && (
                <button
                  type="button"
                  className="pp-meta-act"
                  onClick={() => {
                    setDraft(plain);
                    setEditing(true);
                  }}
                >
                  编辑重发
                </button>
              )}
              {plain && (
                <button
                  type="button"
                  className="pp-meta-act"
                  onClick={() => {
                    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: plain }));
                    setActionsOpen(false);
                  }}
                >
                  回填
                </button>
              )}
              {sessionId && !busy && (
                <button
                  type="button"
                  className="pp-meta-act danger"
                  onClick={() => {
                    void app.deleteMessage(sessionId, msg.id);
                    setActionsOpen(false);
                  }}
                >
                  删除
                </button>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

export interface AssistantProps {
  sessionId?: string | null;
  msg?: Msg;
  turn?: {
    text: string;
    reasoning: string;
    tools: Msg['tools'];
    blocks?: MsgBlock[];
    firstTokenAt: number;
    startedAt: number;
  };
  toolMap: Map<string, ToolDef>;
  onRegenerate?: () => void;
  onContinue?: (boostSteps?: boolean) => void;
  onScrollToTop?: (el: HTMLElement) => void;
}

function ThinkingBlock({ reasoning, streaming }: { reasoning: string; streaming: boolean }) {
  const [showReasoning, setShowReasoning] = useState(false);
  const lineRef = useRef<HTMLDivElement>(null);
  const reasoningLine = reasoning.length > 90 ? `…${reasoning.slice(-90)}` : reasoning;
  useEffect(() => {
    const el = lineRef.current;
    if (streaming && !showReasoning && el) el.scrollLeft = el.scrollWidth;
  }, [reasoningLine, streaming, showReasoning]);
  return (
    <div className={`pp-reasoning${showReasoning ? ' is-open' : ''}${streaming ? ' live' : ''}`}>
      <button type="button" className="pp-reasoning-head" onClick={() => setShowReasoning((v) => !v)}>
        <Icon name="down" size={14} className="pp-tool-chev" />
        <span>{streaming ? '深度思考中' : '思考过程'}</span>
      </button>
      {showReasoning ? (
        <div className="pp-reasoning-body">{reasoning}</div>
      ) : (
        <div className="pp-reasoning-line" ref={lineRef} aria-hidden="true">
          {reasoningLine.replace(/\s+/g, ' ').trim()}
        </div>
      )}
    </div>
  );
}

export const AssistantBlock = memo(function AssistantBlock({ sessionId: sessionIdProp, msg, turn, toolMap, onRegenerate, onContinue, onScrollToTop }: AssistantProps) {
  const globalSessionId = useStore(app.store, (s) => s.sessionId);
  const sessionId = sessionIdProp !== undefined ? sessionIdProp : globalSessionId;
  const compactMsgs = useStore(app.store, (s) => s.settings.ui.chrome.compactMessages);
  const showIntermediateText = useStore(app.store, (s) => s.settings.ui.chrome.showIntermediateText);
  const throttleMs = useStore(app.store, (s) => s.settings.runtime.renderThrottleMs);
  const streaming = !!turn;
  const rawText = useThrottled(turn ? turn.text : typeof msg?.content === 'string' ? msg.content : '', throttleMs, streaming);
  const text = useMemo(() => extractInlineFollowup(rawText).cleanText, [rawText]);
  const reasoningRaw = turn ? turn.reasoning : msg?.reasoning ?? '';
  const reasoning = useThrottled(reasoningRaw, throttleMs, streaming);
  const tools = (turn ? turn.tools : msg?.tools) ?? [];
  const rawBlocks = turn ? turn.blocks : msg?.blocks;
  const blocks = useThrottled(rawBlocks && rawBlocks.length > 0 ? rawBlocks : null, throttleMs, streaming);
  const grouped = useMemo<DisplayGroup[] | null>(() => {
    if (!blocks) return null;
    const cleaned = blocks
      .map((b) => (b.type === 'text' ? { ...b, text: extractInlineFollowup(b.text).cleanText } : b))
      .filter((b) => b.type !== 'text' || !!b.text);
    return groupBlocksForDisplay(cleaned, { showIntermediateText });
  }, [blocks, showIntermediateText]);

  const waiting = streaming && !turn!.firstTokenAt && tools.length === 0;
  const elapsed = useElapsed(waiting);
  const stopped = msg?.stopped;
  const [copied, setCopied] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const [isLong, setIsLong] = useState(false);
  const [inlineTr, setInlineTr] = useState<{ open: boolean; to: string; resolvedTo?: string; dst: string; loading: boolean; error: string } | null>(null);
  const msgRef = useRef<HTMLDivElement>(null);

  const runInlineTranslate = async (overrideTo?: string): Promise<void> => {
    if (!text.trim()) return;
    const targetTo = overrideTo ?? inlineTr?.to ?? app.state.settings.translate.defaultTarget ?? 'auto';
    setInlineTr({ open: true, to: targetTo, dst: inlineTr?.dst ?? '', loading: true, error: '' });
    try {
      const r = await app.translateText(text, { to: targetTo, saveHistory: true });
      setInlineTr({ open: true, to: targetTo, resolvedTo: r.to, dst: r.dst, loading: false, error: '' });
    } catch (e) {
      setInlineTr({ open: true, to: targetTo, dst: '', loading: false, error: app.errorText(e) });
    }
  };

  useEffect(() => {
    if (streaming || !msg) {
      setIsLong(false);
      return;
    }
    const el = msgRef.current;
    if (!el) return;
    const check = (): void => {
      const vh = typeof window !== 'undefined' ? window.innerHeight : 780;
      setIsLong(el.offsetHeight > Math.max(360, Math.round(vh * 0.55)));
    };
    check();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [streaming, msg?.id, text.length]);

  const copy = (): void => {
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  if (!streaming && !msg) return null;
  const hasRunningTool = tools.some((t) => t.status === 'running');

  return (
    <MessageErrorBoundary>
      <div ref={msgRef} className="pp-msg pp-msg-assistant" data-msg-id={msg?.id} data-role="assistant">
        {grouped && grouped.length > 0 ? (() => {
          let tbSeq = 0;
          return grouped.map((g, idx) => {
            if (g.kind === 'text') {
              const showCursor = streaming && !hasRunningTool && idx === grouped.length - 1;
              const tbIdx = tbSeq++;
              return (
                <div key={`t-${idx}`} className="pp-body" data-tb={tbIdx}>
                  <MarkdownView text={g.text} cursor={showCursor} />
                </div>
              );
            }
            if (g.kind === 'thinking') {
              return <ThinkingBlock key={`r-${idx}`} reasoning={g.text} streaming={streaming && idx === grouped.length - 1} />;
            }
            if (g.kind === 'artifact-tool') {
              return (
                <div key={`a-${g.trace.id}`} className="pp-tools">
                  <ToolCard trace={g.trace} tool={toolMap.get(g.trace.name)} />
                </div>
              );
            }
            const isLast = idx === grouped.length - 1;
            const groupActive = streaming && (isLast || g.steps.some((s) => s.kind === 'tool' && s.trace.status === 'running'));
            return <ProcessGroup key={`p-${idx}`} steps={g.steps} active={groupActive} toolMap={toolMap} />;
          });
        })() : (
          <>
            {text && (
              <div className="pp-body" data-tb={0}>
                <MarkdownView text={text} cursor={streaming && !hasRunningTool && tools.length === 0} />
              </div>
            )}
            {(() => {
              const normalTools = tools.filter((t) => !isArtifactTool(t));
              const artifactTools = tools.filter((t) => isArtifactTool(t));
              const steps: ProcessStep[] = [
                ...(reasoning ? [{ kind: 'thinking' as const, text: reasoning }] : []),
                ...normalTools.map((trace) => ({ kind: 'tool' as const, trace })),
              ];
              return (
                <>
                  {steps.length === 1 && steps[0].kind === 'thinking' ? (
                    <ThinkingBlock reasoning={steps[0].text} streaming={streaming} />
                  ) : steps.length > 0 ? (
                    <ProcessGroup steps={steps} active={streaming} toolMap={toolMap} />
                  ) : null}
                  {artifactTools.map((t) => (
                    <div key={t.id} className="pp-tools">
                      <ToolCard trace={t} tool={toolMap.get(t.name)} />
                    </div>
                  ))}
                </>
              );
            })()}
          </>
        )}
        {waiting && (
          <div className="pp-waiting">
            <Spinner size={14} />
            <span>正在思考{elapsed > 0 ? ` · ${elapsed} 秒` : ''}</span>
          </div>
        )}
        {streaming && !waiting && !text && !reasoning && tools.length === 0 && (
          <div className="pp-waiting">
            <Spinner size={14} />
            <span>正在连接</span>
          </div>
        )}
        {stopped === 'error' && (
          <div className="pp-note pp-note-error">
            <Icon name="alert" size={15} />
            <span className="pp-note-text">{msg?.error || '出了点问题'}</span>
            {onRegenerate && (
              <button type="button" className="pp-note-btn" onClick={onRegenerate}>
                重试
              </button>
            )}
          </div>
        )}
        {stopped === 'max_steps' && (
          <div className="pp-note pp-note-limit" data-testid="max-steps-note">
            <span className="pp-note-text">{msg?.error || '已达到单次最大工具轮数，已汇总当前进度'}</span>
            {onContinue && (
              <span className="pp-note-acts">
                <button
                  type="button"
                  className="pp-note-btn is-primary"
                  data-testid="max-steps-continue"
                  onClick={() => onContinue(false)}
                >
                  继续执行
                </button>
                <button
                  type="button"
                  className="pp-note-btn"
                  data-testid="max-steps-boost"
                  onClick={() => onContinue(true)}
                >
                  加轮继续
                </button>
              </span>
            )}
          </div>
        )}
        {stopped === 'cancelled' && (
          <div className="pp-note">
            已停止
            {onRegenerate && (
              <button type="button" className="pp-note-btn" onClick={onRegenerate}>
                重新生成
              </button>
            )}
          </div>
        )}

        {/* 原地双语译文区（由「更多 → 翻译此条回复」展开，不污染对话历史） */}
        {inlineTr?.open && (
          <div className="pp-msg-tr" data-testid="msg-inline-translate">
            <div className="pp-msg-tr-head">
              <Icon name="globe" size={13} />
              <select
                className="pp-tr-lang-sel"
                aria-label="本条译文目标语言"
                value={inlineTr.to}
                onChange={(e) => void runInlineTranslate(e.target.value)}
              >
                {TRANSLATE_LANGS.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.code === 'auto' ? '自动互译' : `译为 ${l.label}`}
                  </option>
                ))}
              </select>
              {inlineTr.resolvedTo && <span className="pp-muted pp-small">→ {langLabelOf(inlineTr.resolvedTo)}</span>}
              <span className="pp-grow" />
              {inlineTr.dst && (
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => {
                    void navigator.clipboard?.writeText(inlineTr.dst);
                    app.toast('译文已复制', 'info');
                  }}
                >
                  复制
                </button>
              )}
              <button type="button" className="pp-mini-btn" onClick={() => setInlineTr(null)}>
                收起
              </button>
            </div>
            {inlineTr.loading ? (
              <div className="pp-row pp-muted pp-small">
                <Spinner size={13} />
                <span>正在翻译本条回复…</span>
              </div>
            ) : inlineTr.error ? (
              <div className="pp-note pp-note-error">{inlineTr.error}</div>
            ) : (
              <div className="pp-msg-tr-body">{inlineTr.dst}</div>
            )}
          </div>
        )}

        {/* 元信息行（时间点 / 流式实时跳秒 / 耗时 / 模型名）与精炼操作条 */}
        <div className="pp-asst-foot">
          <div className="pp-msg-meta">
            {streaming ? (
              <LiveTimer since={turn!.startedAt} />
            ) : (
              msg && (
                <>
                  <span>{fmtClock(msg.at)}</span>
                  {msg.durationMs !== undefined && (
                    <>
                      <span>·</span>
                      <span>{fmtDur(msg.durationMs)}</span>
                    </>
                  )}
                  {!compactMsgs && msg.modelId && (
                    <>
                      <span>·</span>
                      <span className="pp-meta-model">{msg.modelId}</span>
                    </>
                  )}
                </>
              )
            )}
          </div>
          {!streaming && msg && (
            <div className="pp-actions">
              {isLong && onScrollToTop && (
                <IconButton
                  label="回到本条消息顶部"
                  data-testid="msg-scroll-top"
                  onClick={() => msgRef.current && onScrollToTop(msgRef.current)}
                >
                  <Icon name="toTop" size={15} />
                </IconButton>
              )}
              {text && (
                <IconButton label={copied ? '已复制' : '复制'} onClick={copy}>
                  <Icon name={copied ? 'check' : 'copy'} size={15} />
                </IconButton>
              )}
              {!compactMsgs && text && (
                <IconButton
                  label="从此连播语音"
                  onClick={() => {
                    if (sessionId && msg?.id) void app.playVoiceFromMessage(sessionId, msg.id);
                    else void app.speak(text).catch((e) => app.toast(app.errorText(e), 'error'));
                  }}
                >
                  <Icon name="volume" size={15} />
                </IconButton>
              )}
              {onRegenerate && (
                <IconButton label="重新生成" onClick={onRegenerate}>
                  <Icon name="refresh" size={15} />
                </IconButton>
              )}
              <IconButton label="更多消息操作" onClick={() => setMoreOpen(true)}>
                <Icon name="more" size={15} />
              </IconButton>
            </div>
          )}
        </div>

        {moreOpen && msg && (
          <Sheet title="消息操作" onClose={() => setMoreOpen(false)}>
            <div className="pp-stack">
              {text && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    if (sessionId && msg?.id) void app.playVoiceFromMessage(sessionId, msg.id, { continuous: true });
                    else void app.speak(text).catch((e) => app.toast(app.errorText(e), 'error'));
                  }}
                >
                  <Icon name="volume" size={16} /> 从此条连续朗读
                </Button>
              )}
              {msg.aiTrace && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    void app.openAiTraceDetails(msg.id).then(() => setTraceOpen(true));
                  }}
                >
                  <Icon name="spark" size={16} /> AI 调用过程
                </Button>
              )}
              {text && sessionId && msg?.id && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    void app.playVoiceFromMessage(sessionId, msg.id, { continuous: false });
                  }}
                >
                  <Icon name="volume" size={16} /> 仅朗读本条
                </Button>
              )}
              {text && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    void runInlineTranslate();
                  }}
                >
                  <Icon name="globe" size={16} /> 翻译此条回复
                </Button>
              )}
              {text && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    app.galleryEnqueueFromText(text);
                  }}
                >
                  <Icon name="image" size={16} /> 分片排入本地画廊
                </Button>
              )}
              {sessionId && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    void app.forkSession(sessionId, msg.id);
                  }}
                >
                  <Icon name="newChat" size={16} /> 从此处分叉为新会话（Fork）
                </Button>
              )}
              {text && (
                <Button
                  variant="soft"
                  onClick={() => {
                    setMoreOpen(false);
                    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: text }));
                  }}
                >
                  <Icon name="edit" size={16} /> 回填到输入框
                </Button>
              )}
              {sessionId && (
                <Button
                  variant="danger"
                  onClick={() => {
                    setMoreOpen(false);
                    void app.deleteMessage(sessionId, msg.id);
                  }}
                >
                  <Icon name="trash" size={16} /> 删除此条消息
                </Button>
              )}
            </div>
          </Sheet>
        )}
        {traceOpen && msg?.aiTrace && (
          <Sheet title={`AI 调用过程 · ${msg.aiTrace.callCount} 次`} onClose={() => setTraceOpen(false)}>
            <div className="pp-stack">
              {msg.aiTrace.calls.map((call) => (
                <div key={call.callId} className="pp-note">
                  <div>第 {call.step} 步 · {call.kind} · {call.finishReason || '未知'}{call.streamIncomplete ? ' · 流中断' : ''}</div>
                  <div className="pp-muted pp-small">工具 {call.toolCallCount} 个 · {(call.durationMs / 1000).toFixed(1)}s · {call.modelId}</div>
                  {call.tools.map((tool) => (
                    <div key={tool.callId} className="pp-muted pp-small">🔧 {tool.name} · {tool.status}{tool.parsed ? '' : ' · 参数解析失败'}</div>
                  ))}
                </div>
              ))}
              {(app.store.get().aiTraceDetails[msg.id] ?? []).map((detail) => (
                <details key={detail.callId} className="pp-note">
                  <summary>原样内容：{detail.callId}</summary>
                  <pre className="pp-pre">{detail.request.bodyRaw}</pre>
                  {detail.response.rawEvents.map((ev: AiRawSseEvent, i: number) => (
                    <pre key={i} className="pp-pre">{ev.event ? `${ev.event}\n` : ''}{ev.data}</pre>
                  ))}
                </details>
              ))}
            </div>
          </Sheet>
        )}
      </div>
    </MessageErrorBoundary>
  );
});
