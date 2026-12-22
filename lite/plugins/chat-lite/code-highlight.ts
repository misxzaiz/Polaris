/**
 * 零依赖轻量代码语法高亮分词器（W1-L3）：
 * - 不引入 highlight.js / prism，避免扩大宿主 importmap 或拖重首屏；
 * - 纯函数输出 Token 列表，由 React 构造 <span>，彻底杜绝 dangerouslySetInnerHTML；
 * - 覆盖常见语言（js/ts/jsx/tsx/rust/py/json/bash/sh/css/html/sql/yaml），超长代码自动降级纯文本。
 */

export type CodeTokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'type' | 'attr';

export interface CodeToken {
  kind: CodeTokenKind;
  value: string;
}

const HIGHLIGHT_MAX_CHARS = 12_000;

const COMMON_KEYWORDS = new Set([
  // JS / TS
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if',
  'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'private',
  'protected', 'public', 'readonly', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'yield', 'as', 'satisfies',
  // Rust
  'crate', 'dyn', 'fn', 'impl', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'self',
  'Self', 'struct', 'trait', 'unsafe', 'use', 'where',
  // Python
  'and', 'def', 'elif', 'except', 'global', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or',
  'pass', 'raise', 'with', 'True', 'False',
  // Shell / SQL
  'fi', 'then', 'done', 'esac', 'echo', 'local', 'select', 'SELECT', 'FROM', 'WHERE', 'INSERT',
  'UPDATE', 'DELETE', 'JOIN', 'ORDER', 'GROUP', 'BY', 'LIMIT', 'CREATE', 'TABLE', 'AND', 'OR',
]);

const BUILTIN_TYPES = new Set([
  'string', 'number', 'boolean', 'unknown', 'never', 'any', 'object', 'symbol', 'bigint',
  'Promise', 'Array', 'Record', 'Partial', 'Pick', 'Omit', 'Map', 'Set', 'Error',
  'String', 'Vec', 'Option', 'Result', 'Arc', 'Mutex', 'HashMap', 'HashSet', 'Box', 'Path', 'PathBuf',
  'u8', 'u16', 'u32', 'u64', 'usize', 'i8', 'i16', 'i32', 'i64', 'isize', 'f32', 'f64', 'bool', 'str',
  'int', 'float', 'dict', 'list', 'tuple', 'bytes',
]);

const LANG_HASH_COMMENT = new Set(['py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml', 'rb', 'dockerfile']);

export function tokenizeCode(code: string, lang = ''): CodeToken[] {
  if (!code || code.length > HIGHLIGHT_MAX_CHARS) {
    return [{ kind: 'plain', value: code }];
  }
  const normLang = lang.trim().toLowerCase();
  const isJson = normLang === 'json' || normLang === 'jsonc';
  const hashComment = LANG_HASH_COMMENT.has(normLang);

  // 合并词法正则：注释 / 字符串 / 数字 / 标识符
  const re = hashComment
    ? /(#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g
    : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;

  const tokens: CodeToken[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) {
      tokens.push({ kind: 'plain', value: code.slice(last, m.index) });
    }
    const raw = m[0];
    if (m[1]) {
      tokens.push({ kind: 'comment', value: raw });
    } else if (m[2]) {
      // JSON 属性键（紧跟冒号）用 attr 着色区分值字符串
      const after = code.slice(m.index + raw.length);
      if (isJson && /^\s*:/.test(after)) {
        tokens.push({ kind: 'attr', value: raw });
      } else {
        tokens.push({ kind: 'string', value: raw });
      }
    } else if (m[3]) {
      tokens.push({ kind: 'number', value: raw });
    } else if (m[4]) {
      if (COMMON_KEYWORDS.has(raw)) {
        tokens.push({ kind: 'keyword', value: raw });
      } else if (BUILTIN_TYPES.has(raw)) {
        tokens.push({ kind: 'type', value: raw });
      } else {
        tokens.push({ kind: 'plain', value: raw });
      }
    }
    last = m.index + raw.length;
  }
  if (last < code.length) {
    tokens.push({ kind: 'plain', value: code.slice(last) });
  }
  return tokens;
}
