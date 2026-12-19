/**
 * 零依赖轻量代码语法高亮（单遍词法正则 + 严格先转义防 XSS）：
 * 支持 js/ts/jsx/tsx/json/html/xml/svg/css/python/bash/sh/sql/java/go/rust。
 * 未知语言或超长代码（> 40KB）自动退回纯转义文本，保证移动端 60fps 不卡顿。
 */

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const KW_JS =
  'abstract|as|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|from|function|if|implements|import|in|instanceof|interface|let|new|null|of|package|private|protected|public|readonly|return|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|with|yield';
const KW_PY =
  'False|None|True|and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield';
const KW_SQL =
  'SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|DROP|ALTER|JOIN|LEFT|RIGHT|INNER|OUTER|ON|GROUP|BY|ORDER|ASC|DESC|LIMIT|OFFSET|HAVING|AS|AND|OR|NOT|NULL|PRIMARY|KEY|INDEX|UNION|ALL|DISTINCT|COUNT|SUM|AVG|MAX|MIN';
const KW_SH = 'if|then|else|elif|fi|for|do|done|while|case|esac|function|return|export|local|echo|cd|ls|grep|sed|awk|curl|npm|node|git|exit|true|false';

function wrap(cls: string, raw: string): string {
  return `<span class="hl-${cls}">${esc(raw)}</span>`;
}

function highlightWith(code: string, re: RegExp, classify: (m: RegExpExecArray) => string): string {
  let out = '';
  let last = 0;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += esc(code.slice(last, m.index));
    const cls = classify(m);
    out += cls ? wrap(cls, m[0]) : esc(m[0]);
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex += 1;
  }
  if (last < code.length) out += esc(code.slice(last));
  return out;
}

export function highlightCode(raw: string, langRaw = ''): string {
  if (!raw) return '';
  if (raw.length > 40_000) return esc(raw);
  const lang = langRaw.trim().toLowerCase();
  if (!lang) return esc(raw);

  if (lang === 'json' || lang === 'jsonc') {
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\/\/[^\n]*/g;
    return highlightWith(raw, re, (m) => {
      if (m[0].startsWith('//')) return 'com';
      if (m[1]) return m[2] ? 'key' : 'str';
      if (m[3]) return 'kw';
      return 'num';
    });
  }

  if (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg') {
    const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][\w:-]*|\s+[a-zA-Z_:][\w:.-]*(?=\s*=)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/?>/g;
    return highlightWith(raw, re, (m) => {
      const s = m[0];
      if (s.startsWith('<!--')) return 'com';
      if (s.startsWith('<') || s === '>' || s === '/>') return 'tag';
      if (s.startsWith('"') || s.startsWith("'")) return 'str';
      return 'attr';
    });
  }

  if (lang === 'css' || lang === 'scss') {
    const re = /\/\*[\s\S]*?\*\/|@[a-z-]+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|--[\w-]+|#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|s|ms)?\b|[a-z-]+(?=\s*:)/g;
    return highlightWith(raw, re, (m) => {
      const s = m[0];
      if (s.startsWith('/*')) return 'com';
      if (s.startsWith('@')) return 'kw';
      if (s.startsWith('"') || s.startsWith("'")) return 'str';
      if (s.startsWith('--')) return 'attr';
      if (s.startsWith('#') || /^\d/.test(s)) return 'num';
      return 'key';
    });
  }

  if (lang === 'py' || lang === 'python') {
    const re = new RegExp(`#[^\\n]*|"""[\\s\\S]*?"""|'''[\\s\\S]*?'''|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\b(?:${KW_PY})\\b|\\b\\d+(?:\\.\\d+)?\\b`, 'g');
    return highlightWith(raw, re, (m) => {
      const s = m[0];
      if (s.startsWith('#')) return 'com';
      if (s.startsWith('"') || s.startsWith("'")) return 'str';
      if (/^\d/.test(s)) return 'num';
      return 'kw';
    });
  }

  if (lang === 'sh' || lang === 'bash' || lang === 'zsh' || lang === 'shell') {
    const re = new RegExp(`#[^\\n]*|"(?:\\\\.|[^"\\\\])*"|'[^']*'|\\$[A-Za-z_][\\w]*|\\$\\{[^}]+\\}|\\b(?:${KW_SH})\\b|\\b\\d+\\b`, 'g');
    return highlightWith(raw, re, (m) => {
      const s = m[0];
      if (s.startsWith('#')) return 'com';
      if (s.startsWith('"') || s.startsWith("'")) return 'str';
      if (s.startsWith('$')) return 'attr';
      if (/^\d/.test(s)) return 'num';
      return 'kw';
    });
  }

  if (lang === 'sql') {
    const re = new RegExp(`--[^\\n]*|'(?:''|[^'])*'|\\b(?:${KW_SQL})\\b|\\b\\d+(?:\\.\\d+)?\\b`, 'gi');
    return highlightWith(raw, re, (m) => {
      const s = m[0];
      if (s.startsWith('--')) return 'com';
      if (s.startsWith("'")) return 'str';
      if (/^\d/.test(s)) return 'num';
      return 'kw';
    });
  }

  if (/^(js|jsx|ts|tsx|mjs|cjs|javascript|typescript|java|go|rs|rust|c|cpp|cs|kotlin|swift)$/.test(lang)) {
    const re = new RegExp(
      `\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`|\\b(?:${KW_JS})\\b|\\b\\d+(?:\\.\\d+)?\\b`,
      'g',
    );
    return highlightWith(raw, re, (m) => {
      const s = m[0];
      if (s.startsWith('//') || s.startsWith('/*')) return 'com';
      if (s.startsWith('"') || s.startsWith("'") || s.startsWith('`')) return 'str';
      if (/^\d/.test(s)) return 'num';
      return 'kw';
    });
  }

  return esc(raw);
}
