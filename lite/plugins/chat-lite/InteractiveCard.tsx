/**
 * 交互卡（对齐 Polaris ask_user_question / form / confirm）：
 * - question：多选 + 自定义输入；
 * - form：表单字段收集；
 * - confirm：确认/取消（一步提交，点了就直接回填）。
 * 用户作答 → respondInteractive（window 桥 → cap.interactive）→ agent-loop 继续下一轮。
 *
 * 渲染约定：块已内嵌于 assistant 气泡（含 AI 头像），本组件不重复包 chat-msg 外壳
 * ——外层结构由 BlockGroup/renderBlocks 所在的 chat-bubble 决定。
 */
import { useState } from 'react';
import { respondInteractive } from './interactive-bridge';
import { answerRunnerInteractive } from './runnerBridge';
import type { InteractiveCardData } from './store';

export interface InteractiveCardProps {
  callId: string;
  kind: InteractiveCardData['kind'];
  title: string;
  payload: Record<string, unknown>;
  status?: InteractiveCardData['status'];
  answer?: Record<string, unknown>;
  /** 所属会话（服务端 runner 通道作答回填用；旧通道可缺省） */
  sessionId?: string;
}

/** 将已提交的交互答复格式化为人类可读摘要（W0-L4：替代裸 JSON.stringify） */
function formatInteractiveReceipt(
  kind: InteractiveCardData['kind'],
  finalAnswer: Record<string, unknown>,
  fields: Array<{ name?: string; label?: string }>,
): string {
  if ((finalAnswer as { __skipped?: unknown })?.__skipped === true) return '已跳过';
  if (kind === 'confirm') {
    if (finalAnswer.confirmed === true) return '已确认';
    if (finalAnswer.confirmed === false) return '已取消';
  }
  if (kind === 'question') {
    const parts: string[] = [];
    const sel = finalAnswer.selected;
    if (Array.isArray(sel) && sel.length > 0) parts.push(sel.map(String).join('、'));
    else if (typeof sel === 'string' && sel.trim()) parts.push(sel.trim());
    if (typeof finalAnswer.customInput === 'string' && finalAnswer.customInput.trim()) {
      parts.push(finalAnswer.customInput.trim());
    }
    if (parts.length > 0) return `已提交 · ${parts.join(' / ')}`;
  }
  const labelMap = new Map<string, string>();
  fields.forEach((f, i) => {
    const key = f.name ?? `field${i}`;
    labelMap.set(key, f.label ?? f.name ?? `字段${i + 1}`);
  });
  const pairs = Object.entries(finalAnswer)
    .filter(([k, v]) => k !== '__skipped' && v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `${labelMap.get(k) ?? k}: ${Array.isArray(v) ? v.join('、') : String(v)}`);
  return pairs.length > 0 ? `已提交 · ${pairs.join('；')}` : '已提交';
}

export function InteractiveCard({ callId, kind, title, payload, status = 'awaiting', answer, sessionId }: InteractiveCardProps) {
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  // W0-L4：记录本地提交的实际答案（含 confirm/cancel/skip override），防止乐观态回执显示 `{}`
  const [localAnswer, setLocalAnswer] = useState<Record<string, unknown> | null>(null);
  const [submitted, setSubmitted] = useState(status === 'answered');
  // 已回执（事件回填 answered）：展示答案摘要，交互控件收起
  const answered = submitted || status === 'answered';
  const finalAnswer = answer ?? localAnswer ?? draft;

  const options = Array.isArray(payload.options) ? payload.options.map(String) : [];
  const fields = Array.isArray(payload.fields) ? (payload.fields as Array<{ name?: string; label?: string }>) : [];
  const multiple = payload.multiple === true;

  // W0-L4：阻止空 `{}` 误提交（用户如需跳过有独立「跳过」按钮）
  const canSubmit = (() => {
    if (kind === 'question') {
      const sel = draft.selected;
      const hasSel = Array.isArray(sel) ? sel.length > 0 : typeof sel === 'string' && sel.trim().length > 0;
      const hasCustom = typeof draft.customInput === 'string' && draft.customInput.trim().length > 0;
      return hasSel || hasCustom;
    }
    if (kind === 'form') {
      return Object.values(draft).some((v) => typeof v === 'string' && v.trim().length > 0);
    }
    return true;
  })();

  const submit = (override?: Record<string, unknown>) => {
    if (answered) return;
    const a = override ?? draft;
    if (!override && !canSubmit) return;
    setLocalAnswer(a);
    setSubmitted(true);
    // 服务端 runner 通道：作答回填到服务端挂起（任意在线设备先到先得）；
    // 回填失败/网络异常（runner 不可用/非 runner 会话）回落旧 window 桥（interactive-cards）。
    if (sessionId) {
      void answerRunnerInteractive(sessionId, callId, a)
        .catch(() => false)
        .then((handled) => {
          if (handled) return;
          respondInteractive(callId, a);
        });
    } else {
      respondInteractive(callId, a);
    }
  };

  if (answered) {
    return (
      <div className="tc-ia answered" data-testid={`tc-ia-${callId}`}>
        <div className="tc-ia-title">{title}</div>
        <div className="tc-receipt">{formatInteractiveReceipt(kind, finalAnswer, fields)}</div>
      </div>
    );
  }

  return (
    <div className="tc-ia" data-testid={`tc-ia-${callId}`}>
      <div className="tc-ia-title">{title}</div>
      {kind === 'question' && (
        <div className="tc-ia-options">
          {options.map((opt, i) => {
            const selectedArr = Array.isArray(draft.selected) ? (draft.selected as string[]) : [];
            const checked = multiple ? selectedArr.includes(opt) : draft.selected === opt;
            return (
              <label key={i} className="tc-ia-option">
                <input
                  type={multiple ? 'checkbox' : 'radio'}
                  name={callId}
                  onChange={() => {
                    if (multiple) {
                      setDraft((a) => {
                        const prev = Array.isArray(a.selected) ? (a.selected as string[]) : [];
                        const next = prev.includes(opt) ? prev.filter((x) => x !== opt) : [...prev, opt];
                        return { ...a, selected: next };
                      });
                    } else {
                      setDraft((a) => ({ ...a, selected: opt }));
                    }
                  }}
                  checked={checked}
                />
                <span>{opt}</span>
              </label>
            );
          })}
          <input
            className="tc-ia-custom"
            placeholder="自定义回答（可选）"
            value={typeof draft.customInput === 'string' ? draft.customInput : ''}
            onChange={(e) => setDraft((a) => ({ ...a, customInput: e.target.value }))}
          />
        </div>
      )}
      {kind === 'form' && (
        <div className="tc-ia-form">
          {fields.map((f, i) => {
            const key = f.name ?? `field${i}`;
            return (
              <label key={i} className="tc-ia-field">
                <span>{f.label ?? f.name ?? `字段${i + 1}`}</span>
                <input
                  value={typeof draft[key] === 'string' ? (draft[key] as string) : ''}
                  onChange={(e) => setDraft((a) => ({ ...a, [key]: e.target.value }))}
                />
              </label>
            );
          })}
        </div>
      )}
      {kind === 'confirm' && (
        <div className="tc-ia-confirm">
          <button className="tc-btn primary" onClick={() => submit({ confirmed: true })}>确认</button>
          <button className="tc-btn danger" onClick={() => submit({ confirmed: false })}>取消</button>
        </div>
      )}
      {kind !== 'confirm' && (
        // 跳过：不填任何答案直接结束本次交互（对齐无人值守超时语义，AI 收到跳过提示后自行继续）
        <div className="tc-ia-actions">
          <button className="tc-btn primary" disabled={!canSubmit} onClick={() => submit()}>提交</button>
          <button className="tc-btn" onClick={() => submit({ __skipped: true })}>跳过</button>
        </div>
      )}
    </div>
  );
}
