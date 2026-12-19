/**
 * 结构化交互表单卡片（InteractiveCard）：
 * - question：单选 / 多选 + 可选自定义回答
 * - form：支持 text / textarea / number / select / checkbox / date + 必填校验
 * - confirm：一步确认 / 取消
 * 用户提交或跳过后，直接调用 app.respondInteractive(callId, answer) 唤醒挂起中的 AI 工具循环。
 */
import { useState } from 'react';
import type { InteractiveCardPayload } from '../core/types.ts';
import { app } from './controller.ts';
import { Button } from './ui.tsx';

function formatAnswerSummary(ans?: Record<string, unknown>): string {
  if (!ans) return '已提交';
  if (ans.__skipped === true) return '已跳过';
  if (ans.__timeout === true) return '等待超时，已继续';
  if (ans.__cancelled === true) return '已取消';
  if (typeof ans.confirmed === 'boolean') return ans.confirmed ? '已确认' : '已取消';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(ans)) {
    if (v === '' || v === undefined || v === null) continue;
    if (Array.isArray(v)) parts.push(`${k}: ${v.join('、')}`);
    else parts.push(`${k}: ${String(v)}`);
  }
  return parts.length ? parts.join(' · ') : '已提交';
}

export function InteractiveCard({ payload }: { payload: InteractiveCardPayload }): React.JSX.Element {
  const fields = payload.fields ?? [];
  const options = payload.options ?? [];

  const [draft, setDraft] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const f of fields) {
      if (f.defaultValue !== undefined) init[f.name] = f.defaultValue;
      else if (f.type === 'checkbox') init[f.name] = false;
      else if (f.type === 'select' && f.options?.length) init[f.name] = f.options[0];
      else init[f.name] = '';
    }
    if (payload.multiple) init.selected = [];
    return init;
  });
  const [submitted, setSubmitted] = useState(payload.status === 'answered');
  const [localAnswer, setLocalAnswer] = useState<Record<string, unknown> | undefined>(payload.answer);
  const [error, setError] = useState('');

  const answered = submitted || payload.status === 'answered';
  const finalAnswer = payload.answer ?? localAnswer;

  const submit = (override?: Record<string, unknown>): void => {
    if (answered) return;
    if (!override && payload.kind === 'form') {
      for (const f of fields) {
        const val = draft[f.name];
        if (f.required && (val === '' || val === undefined || val === null)) {
          setError(`请填写「${f.label}」`);
          return;
        }
      }
    }
    setError('');
    const ans = override ?? { ...draft };
    setSubmitted(true);
    setLocalAnswer(ans);
    app.respondInteractive(payload.callId, ans);
  };

  const toggleMulti = (opt: string): void => {
    setDraft((prev) => {
      const cur = Array.isArray(prev.selected) ? (prev.selected as string[]) : [];
      const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
      return { ...prev, selected: next };
    });
  };

  if (answered) {
    return (
      <div className="pp-ia is-answered" data-testid={`ia-${payload.callId}`}>
        <div className="pp-ia-title">{payload.title}</div>
        <div className="pp-ia-receipt">{formatAnswerSummary(finalAnswer)}</div>
      </div>
    );
  }

  return (
    <div className="pp-ia" data-testid={`ia-${payload.callId}`}>
      <div className="pp-ia-title">{payload.title}</div>
      {payload.description && <div className="pp-muted pp-small">{payload.description}</div>}

      {payload.kind === 'question' && (
        <div className="pp-ia-options">
          {options.map((opt, i) => {
            const checked = payload.multiple
              ? Array.isArray(draft.selected) && (draft.selected as string[]).includes(opt)
              : draft.selected === opt;
            return (
              <label key={i} className={`pp-ia-opt${checked ? ' is-on' : ''}`}>
                <input
                  type={payload.multiple ? 'checkbox' : 'radio'}
                  name={`ia-${payload.callId}`}
                  checked={checked}
                  onChange={() =>
                    payload.multiple ? toggleMulti(opt) : setDraft((prev) => ({ ...prev, selected: opt }))
                  }
                />
                <span>{opt}</span>
              </label>
            );
          })}
          <input
            className="pp-input pp-input-block"
            value={String(draft.customInput ?? '')}
            placeholder="自定义补充回答（可选）"
            onChange={(e) => setDraft((prev) => ({ ...prev, customInput: e.target.value }))}
          />
        </div>
      )}

      {payload.kind === 'form' && (
        <div className="pp-ia-form">
          {fields.map((f) => {
            const val = draft[f.name];
            return (
              <label key={f.name} className="pp-ia-field">
                <span className="pp-field-label">
                  {f.label}
                  {f.required && <span className="pp-req"> *</span>}
                </span>
                {f.type === 'textarea' ? (
                  <textarea
                    className="pp-input pp-input-block pp-area"
                    rows={3}
                    value={String(val ?? '')}
                    placeholder={f.placeholder}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [f.name]: e.target.value }))}
                  />
                ) : f.type === 'select' && f.options?.length ? (
                  <select
                    className="pp-input pp-input-block"
                    value={String(val ?? f.options[0])}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [f.name]: e.target.value }))}
                  >
                    {f.options.map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                ) : f.type === 'checkbox' ? (
                  <span className="pp-ia-check">
                    <input
                      type="checkbox"
                      checked={Boolean(val)}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [f.name]: e.target.checked }))}
                    />
                    <span>{f.placeholder || '是'}</span>
                  </span>
                ) : (
                  <input
                    className="pp-input pp-input-block"
                    type={f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}
                    value={String(val ?? '')}
                    placeholder={f.placeholder}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        [f.name]: f.type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value,
                      }))
                    }
                  />
                )}
              </label>
            );
          })}
        </div>
      )}

      {error && <div className="pp-field-error">{error}</div>}

      {payload.kind === 'confirm' ? (
        <div className="pp-ia-actions">
          <Button small variant="soft" onClick={() => submit({ confirmed: false })}>
            取消
          </Button>
          <Button small variant="primary" onClick={() => submit({ confirmed: true })}>
            确认
          </Button>
        </div>
      ) : (
        <div className="pp-ia-actions">
          <Button small variant="soft" onClick={() => submit({ __skipped: true })}>
            跳过
          </Button>
          <Button small variant="primary" onClick={() => submit()}>
            提交
          </Button>
        </div>
      )}
    </div>
  );
}
