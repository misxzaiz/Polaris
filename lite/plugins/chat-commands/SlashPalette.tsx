/**
 * SlashPalette：对话命令浮窗（cmd 列表 / arg 参数补全 / form 片段表单三态 + 全局 toast）。
 *
 * 渲染在 overlay root 的挂载点上（index.ts 负责 mount）；定位锚定对话输入条上方，
 * 复用 chat-lite computePickerPos 的口径（42dvh 裁剪铁律：绝不内联在输入条里）。
 */
import { useEffect, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ArgItem, CmdItem } from './slash/core';
import type { CommandController } from './slash/controller';

interface PopPos {
  left: number;
  width: number;
  bottom: number;
  maxHeight: number;
}

function computePos(ta: HTMLTextAreaElement): PopPos {
  const r = ta.getBoundingClientRect();
  const gap = 8;
  return {
    left: Math.max(8, r.left),
    width: Math.min(r.width, 440),
    bottom: Math.max(gap, window.innerHeight - r.top + gap),
    maxHeight: Math.max(160, Math.min(460, r.top - gap * 2)),
  };
}

function groupLabel(group: string): string {
  return group;
}

export function SlashPalette({ controller }: { controller: CommandController }) {
  const [, force] = useReducer((x: number) => x + 1, 0);
  const [pos, setPos] = useState<PopPos | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => controller.subscribe(force), [controller]);

  const s = controller.state;

  // 定位 + 跟随（软键盘/旋转/滚动），口径对齐 ChatInput.computePickerPos
  useEffect(() => {
    if (!s.open || !s.ta) {
      setPos(null);
      return;
    }
    const update = () => setPos(computePos(s.ta!));
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [s.open, s.ta]);

  // 选中项滚入可视区（键盘导航时）
  useEffect(() => {
    const el = listRef.current?.querySelector('[data-sel="1"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [s.selected, s.items, s.mode]);

  if (!s.open && !s.toast) return null;

  const argMode = s.mode === 'arg';
  const formMode = s.mode === 'form';
  // 搜索态（token 有内容）= 平铺 ranked 列表，不渲染组头；空查询才按组分组
  const showGroups = !argMode && !formMode && !(s.token?.body ?? '').trim();

  return (
    <>
      {s.toast ? (
        <div className="ccmd-toast" role="status">
          {s.toast.msg}
        </div>
      ) : null}
      {s.open && pos ? (
        <div
          className="ccmd-pop"
          style={{ left: pos.left, width: pos.width, bottom: pos.bottom, maxHeight: pos.maxHeight }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {formMode ? (
            <div className="ccmd-form" onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                controller.confirmForm();
              }
            }}>
              <div className="ccmd-form-title">填写模板变量</div>
              {s.formVars.map((v, idx) => (
                <label key={v} className="ccmd-form-field">
                  <span>{`{{${v}}}`}</span>
                  <input
                    autoFocus={idx === 0}
                    value={s.formValues[v] ?? ''}
                    onChange={(e) => controller.setFormValue(v, e.target.value)}
                    placeholder={`变量 ${v}`}
                  />
                </label>
              ))}
              <div className="ccmd-form-btns">
                <button type="button" onClick={() => controller.cancelForm()}>取消</button>
                <button type="button" className="primary" onClick={() => controller.confirmForm()}>插入</button>
              </div>
            </div>
          ) : (
            <>
              {argMode ? (
                <div className="ccmd-arg-head">
                  <span className="ccmd-arg-cmd">{s.argCmd?.argToken?.trim() ?? ''}</span>
                  <span className="ccmd-arg-hint">{s.argCmd?.argPlaceholder ?? ''}</span>
                  {s.loading ? <span className="ccmd-loading">加载中…</span> : null}
                </div>
              ) : null}
              <div className="ccmd-list" ref={listRef}>
                {s.items.length === 0 ? (
                  <div className="ccmd-empty">{s.loading ? "加载中…" : "无匹配命令"}</div>
                ) : (
                  renderItems(controller, s.items as Array<(CmdItem & { score: number }) | ArgItem>, argMode, showGroups)
                )}
              </div>
              {!argMode && !formMode ? <div className="ccmd-foot">↑↓ 选择 · Enter 确认 · Esc 关闭</div> : null}
            </>
          )}
        </div>
      ) : null}
    </>
  );
}

function renderItems(
  controller: CommandController,
  items: Array<(CmdItem & { score: number }) | ArgItem>,
  argMode: boolean,
  showGroups: boolean,
): ReactNode {
  if (argMode) {
    return items.map((raw, i) => {
      const it = raw as ArgItem;
      return (
        <Row
          key={`${it.title}.${i}`}
          index={i}
          selected={controller.state.selected === i}
          title={it.title}
          hint={it.hint ?? ''}
          kind={it.descend ? '目录' : it.effect ? labelOfEffect(it.effect) : '填充'}
          onSelect={() => controller.selectIndex(i)}
        />
      );
    });
  }
  let lastGroup = '';
  return items.map((it, i) => {
    const cmd = it as CmdItem & { score: number };
    const showGroup = showGroups && cmd.group !== lastGroup;
    lastGroup = cmd.group;
    return (
      <div key={cmd.id}>
        {showGroup ? <div className="ccmd-group">{groupLabel(cmd.group)}</div> : null}
        <Row
          index={i}
          selected={controller.state.selected === i}
          title={cmd.title}
          hint={cmd.hint ?? ''}
          kind={cmd.args ? '补全' : labelOfEffect(cmd.effect)}
          onSelect={() => controller.selectIndex(i)}
        />
      </div>
    );
  });
}

function labelOfEffect(effect: { type: string }): string {
  if (effect.type === 'insert') return '带入';
  if (effect.type === 'text') return '文本';
  return '执行';
}

function Row(props: {
  index: number;
  selected: boolean;
  title: string;
  hint: string;
  kind: string;
  onSelect: () => void;
}) {
  return (
    <div
      className={`ccmd-row${props.selected ? ' sel' : ''}`}
      data-sel={props.selected ? '1' : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={props.onSelect}
    >
      <div className="ccmd-row-main">
        <div className="ccmd-row-title">{props.title}</div>
        {props.hint ? <div className="ccmd-row-hint">{props.hint}</div> : null}
      </div>
      <span className="ccmd-kind">{props.kind}</span>
    </div>
  );
}
