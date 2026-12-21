/**
 * `@` 提及（house 聊天室成员）纯函数：基于光标位置探测与替换（W0-L2）。
 *
 * 根因修复：
 * 1. 旧实现用 `val.lastIndexOf('@')`，用户在句子中间编辑或文本尾部含邮箱时定位错乱；
 * 2. 旧实现不检查 `@` 前导字符，输入 `user@example.com` 或 `@scope/pkg` 会误唤起浮层。
 */

export interface MentionRange {
  start: number;
  end: number;
  query: string;
}

/** `@` 前允许的分隔符（行首、空白、常见中英文标点）；字母/数字/点等紧邻字符视为邮箱而非提及 */
const BOUNDARY_BEFORE_AT = /[\s,，、。;；:：([（【{"'‘“]/;

export function findMentionAtCaret(
  text: string,
  caret: number,
  maxQueryLen = 16,
): MentionRange | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !BOUNDARY_BEFORE_AT.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > maxQueryLen) return null;
  // 含空白或 `/`（如 @scope/pkg）不视为成员提及
  if (/[\s/]/.test(query)) return null;
  return { start: at, end: safeCaret, query };
}

export function applyMentionAtRange(
  text: string,
  range: Pick<MentionRange, 'start' | 'end'>,
  memberName: string,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(range.start, text.length));
  const end = Math.max(start, Math.min(range.end, text.length));
  const insert = `@${memberName} `;
  const nextText = text.slice(0, start) + insert + text.slice(end);
  return { text: nextText, caret: start + insert.length };
}
