/**
 * Markdown 渲染层（把 markdown-parse 产出的 AST 变成 React 元素）。
 *
 * 为什么不装 marked / react-markdown：
 * 1. 插件 bundle 的裸 import 由宿主 import map 解析，多一个包就要同步 external、
 *    esm-shim、import map 三处；一个渲染器不值得这份耦合成本；
 * 2. 全程构造 React 元素，**不用 dangerouslySetInnerHTML**——原文里的 HTML 标签
 *    被当普通文字显示，天然免疫注入（`<img onerror>` 这类 payload 只会变成一行字）；
 * 3. 解析与渲染分离：正则边界由 markdown-parse.ts 承担并可被单元测试覆盖。
 */
import { memo, useMemo, useState, type ReactNode } from 'react';
import { parseBlocks, parseInline, type Block, type Inline, type ListItem } from './markdown-parse';
import { tokenizeCode } from './code-highlight';
import { copyText } from '../shared/copyText';
import { CheckIcon, CopyIcon } from './icons';

/** 超过该长度不再做 Markdown 解析：长文档逐帧重排会明显掉帧，退回纯文本更诚实 */
export const MARKDOWN_MAX_CHARS = 40_000;

/** 代码块：语言标签 + 轻量词法高亮 + 复制按钮（复制失败不静默，按钮上给出反馈） */
function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'fail'>('idle');
  const tokens = useMemo(() => tokenizeCode(code, lang), [code, lang]);
  const copy = () => {
    void (async () => {
      const ok = await copyText(code);
      setState(ok ? 'done' : 'fail');
      setTimeout(() => setState('idle'), 1400);
    })();
  };
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="md-code-lang">{lang || 'text'}</span>
        <button
          className={`md-code-copy ${state === 'done' ? 'done' : ''}`}
          onClick={copy}
          title="复制代码"
        >
          {state === 'done' ? <CheckIcon /> : <CopyIcon />}
          <span>{state === 'done' ? '已复制' : state === 'fail' ? '复制失败' : '复制'}</span>
        </button>
      </div>
      <pre>
        <code>
          {tokens.map((t, idx) =>
            t.kind === 'plain' ? t.value : <span key={idx} className={`md-tok-${t.kind}`}>{t.value}</span>,
          )}
        </code>
      </pre>
    </div>
  );
}

function renderInline(nodes: Inline[], keyPrefix: string): ReactNode[] {
  return nodes.map((n, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (n.type) {
      case 'text':
        return n.value;
      case 'plain':
        return n.value;
      case 'code':
        return <code key={key} className="inline">{n.value}</code>;
      case 'strong':
        return <strong key={key}>{renderInline(n.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInline(n.children, key)}</em>;
      case 'del':
        return <del key={key}>{renderInline(n.children, key)}</del>;
      case 'link':
        return (
          <a key={key} href={n.href} target="_blank" rel="noreferrer noopener">
            {renderInline(n.children, key)}
          </a>
        );
      case 'image':
        return <img key={key} className="md-img" src={n.src} alt={n.alt} loading="lazy" />;
      default:
        return null;
    }
  });
}

function renderList(ordered: boolean, items: ListItem[], key: string): ReactNode {
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag key={key} className="md-list">
      {items.map((it, i) => (
        <li key={i} className={typeof it.checked === 'boolean' ? 'md-task-item' : undefined}>
          {typeof it.checked === 'boolean' && (
            <input type="checkbox" className="md-task-box" checked={it.checked} readOnly aria-label={it.checked ? '已完成' : '未完成'} />
          )}
          <span>{renderInline(it.children, `${key}-${i}`)}</span>
          {it.sublists?.map((sub, si) => renderList(sub.ordered, sub.items, `${key}-${i}-sub-${si}`))}
        </li>
      ))}
    </Tag>
  );
}

function renderBlock(b: Block, key: string): ReactNode {
  switch (b.type) {
    case 'code':
      return <CodeBlock key={key} lang={b.lang} code={b.value} />;
    case 'heading': {
      const Tag = `h${b.level}` as 'h1';
      return <Tag key={key}>{renderInline(b.children, key)}</Tag>;
    }
    case 'hr':
      return <hr key={key} />;
    case 'quote':
      return <blockquote key={key}>{renderInline(b.children, key)}</blockquote>;
    case 'list':
      return renderList(b.ordered, b.items, key);
    case 'table':
      return (
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>{b.head.map((h, i) => <th key={i}>{renderInline(parseInline(h), `${key}-h${i}`)}</th>)}</tr>
            </thead>
            <tbody>
              {b.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => <td key={ci}>{renderInline(parseInline(cell), `${key}-${ri}-${ci}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'p':
      return <p key={key}>{renderInline(b.children, key)}</p>;
    default:
      return null;
  }
}

// 简单字符串哈希：块级稳定 key 用（非加密，只求碰撞低、快）
function hashKey(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) & 0x7fffffff;
  return h.toString(36);
}

/**
 * 助手消息正文：Markdown 渲染入口。
 *
 * 流式抖动修复（两处）：
 * 1. useMemo 缓存解析结果——text 不变（整段消息重渲时）不再全文重 parseBlocks；
 * 2. 块 key 两段式：前面「已完成」的块用内容哈希做 key，跨帧保持稳定，
 *    React 按 key 复用 DOM，前文布局完全静止；只有末尾正在生长的块用
 *    位置索引 key（它内容本就每帧都变，重挂无妨）。旧实现全用 b${i} 位置
 *    key，流式中前文块一分裂/合并，后续所有块索引位移 → 整段卸载重挂，
 *    布局跳变就是抖动感的第二大来源。
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  // 根因修复（W0-L1）：useMemo 必须位于早返回之前。旧实现在超过 MARKDOWN_MAX_CHARS 时
  // 提前 return，导致流式消息从 ≤40k 跨过 40k 字符时触发 React Hooks 数量不匹配崩溃。
  const tooLong = text.length > MARKDOWN_MAX_CHARS;
  const blocks = useMemo(() => (tooLong ? null : parseBlocks(text)), [text, tooLong]);
  if (tooLong || !blocks) {
    // 超长正文（贴日志/长文）：不做解析，保持纯文本 + 保留换行
    return <span className="md">{text}</span>;
  }
  const last = blocks.length - 1;
  // W1-L3：按内容哈希 + 出现次序构造稳定 key，既保前文流式零抖动，又消除重复 `---`/标题撞 key
  const seen = new Map<string, number>();
  return (
    <div className="md">
      {blocks.map((b, i) => {
        if (i === last) return renderBlock(b, `b-live-${i}`);
        const h = hashKey(JSON.stringify(b));
        const occ = seen.get(h) ?? 0;
        seen.set(h, occ + 1);
        return renderBlock(b, `b-${h}-${occ}`);
      })}
    </div>
  );
});
