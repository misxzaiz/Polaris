import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function detectLineEndings(content) {
  if (content.includes('\r\n')) return '\r\n';
  if (content.includes('\r')) return '\r';
  return '\n';
}

export function applyLineEndings(lfContent, eol) {
  if (eol === '\n') return lfContent;
  return lfContent.replace(/\r?\n/g, eol);
}

function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  const sa = a.slice(0, 160);
  const sb = b.slice(0, 160);
  let maxLen = 0;
  for (let i = 0; i < sa.length; i += 1) {
    for (let j = 0; j < sb.length; j += 1) {
      let k = 0;
      while (i + k < sa.length && j + k < sb.length && sa[i + k] === sb[j + k]) k += 1;
      if (k > maxLen) maxLen = k;
    }
  }
  return Math.floor((maxLen * 100) / Math.max(sa.length, sb.length));
}

export function closestLineHint(content, oldString) {
  const firstNonEmpty = oldString.split(/\r?\n/).find((l) => l.trim().length > 0) || oldString;
  const needle = firstNonEmpty.trim();
  if (!needle) return '';
  const lines = content.split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const score = similarity(needle, trimmed);
    if (!best || score > best.score) best = { score, lineNo: i + 1, line: trimmed };
  }
  if (best && best.score >= 35) {
    return `最接近的行（第 ${best.lineNo} 行）："${best.line.slice(0, 160)}"`;
  }
  return '';
}

/**
 * 按行分页读取文本（1-based offset + limit），可选附带行号前缀。
 */
export function sliceFileLines(text, opts = {}) {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  // 去掉文件末尾纯换行符产生的多余空元素用于行计数
  const hasTrailingNl = normalized.endsWith('\n') && lines.length > 1;
  const totalLines = hasTrailingNl ? lines.length - 1 : lines.length;
  const offset = Math.max(1, Number(opts.offset) || 1);
  const limit = Math.min(2000, Math.max(1, Number(opts.limit) || 200));
  const numbered = opts.numbered !== false;
  const startIdx = Math.min(totalLines, offset - 1);
  const endIdx = Math.min(totalLines, startIdx + limit);
  const slice = lines.slice(startIdx, endIdx);
  const padWidth = String(Math.max(1, endIdx)).length;
  const content = numbered
    ? slice.map((line, i) => `${String(startIdx + i + 1).padStart(padWidth, ' ')}\t${line}`).join('\n')
    : slice.join('\n');
  return {
    content,
    totalLines,
    startLine: slice.length ? startIdx + 1 : offset,
    endLine: slice.length ? endIdx : startIdx,
    truncated: endIdx < totalLines,
  };
}

/**
 * 生成紧凑 unified-style diff 摘要（仅显示变更区域与少量上下文），控制输出体积。
 */
export function buildCompactDiff(oldText, newText, fileLabel = '') {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffixA = a.length - 1;
  let suffixB = b.length - 1;
  while (suffixA >= prefix && suffixB >= prefix && a[suffixA] === b[suffixB]) {
    suffixA -= 1;
    suffixB -= 1;
  }
  const removed = Math.max(0, suffixA - prefix + 1);
  const added = Math.max(0, suffixB - prefix + 1);
  const ctxBefore = Math.max(0, prefix - 2);
  const ctxAfterA = Math.min(a.length - 1, suffixA + 2);
  const ctxAfterB = Math.min(b.length - 1, suffixB + 2);
  const out = [];
  if (fileLabel) out.push(`@@ ${fileLabel} L${prefix + 1} (-${removed} +${added}) @@`);
  for (let i = ctxBefore; i < prefix; i += 1) out.push(` ${a[i]}`);
  const maxBody = 40;
  const delLines = a.slice(prefix, suffixA + 1);
  const addLines = b.slice(prefix, suffixB + 1);
  for (const l of delLines.slice(0, maxBody)) out.push(`-${l}`);
  if (delLines.length > maxBody) out.push(`-…（省略 ${delLines.length - maxBody} 行）`);
  for (const l of addLines.slice(0, maxBody)) out.push(`+${l}`);
  if (addLines.length > maxBody) out.push(`+…（省略 ${addLines.length - maxBody} 行）`);
  for (let i = suffixB + 1; i <= ctxAfterB && i - (suffixB - suffixA) <= ctxAfterA; i += 1) {
    out.push(` ${b[i]}`);
  }
  return { added, removed, diff: out.join('\n') };
}

/**
 * 在内存文本上执行 CRLF/LF 归一化精准局部替换。
 */
export function applyTextEdit(original, { oldString, newString, replaceAll = false, expectedReplacements }) {
  if (typeof oldString !== 'string' || !oldString.length) {
    return { ok: false, code: 'bad-request', message: 'oldString 不能为空' };
  }
  if (typeof newString !== 'string') {
    return { ok: false, code: 'bad-request', message: '缺少 newString' };
  }
  if (oldString === newString) {
    return { ok: false, code: 'bad-request', message: 'oldString 与 newString 完全相同，无需修改' };
  }
  const eol = detectLineEndings(original);
  const lfOrig = original.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lfOld = oldString.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lfNew = newString.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  let count = 0;
  let pos = 0;
  while ((pos = lfOrig.indexOf(lfOld, pos)) !== -1) {
    count += 1;
    pos += lfOld.length;
  }
  if (count === 0) {
    const hint = closestLineHint(lfOrig, lfOld);
    return {
      ok: false,
      code: 'not-found',
      message: `未找到待替换文本。${hint ? ` ${hint}` : '请先用 computer_read 查看文件最新内容后再编辑。'}`,
    };
  }
  const want = expectedReplacements !== undefined && expectedReplacements !== null ? Number(expectedReplacements) : null;
  if (want !== null && (!Number.isInteger(want) || want < 1)) {
    return { ok: false, code: 'bad-request', message: 'expectedReplacements 必须是正整数' };
  }
  if (!replaceAll && want === null && count > 1) {
    return {
      ok: false,
      code: 'ambiguous',
      message: `待替换文本在文件中出现了 ${count} 次，无法唯一定位。请补充更多上下文行使其唯一，或传 replaceAll: true。`,
    };
  }
  if (want !== null && count !== want) {
    return {
      ok: false,
      code: 'count-mismatch',
      message: `预期命中 ${want} 处，实际命中 ${count} 处，已中止替换以防误改。`,
    };
  }

  const lfNext = lfOrig.split(lfOld).join(lfNew);
  const next = applyLineEndings(lfNext, eol);
  const { added, removed, diff } = buildCompactDiff(lfOrig, lfNext);
  return { ok: true, next, replacements: count, added, removed, diff, eol };
}

export async function editFileOnDisk({ file, oldString, newString, replaceAll, expectedReplacements, expectedMtimeMs, maxBytes = 4 * 1024 * 1024 }) {
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) {
    return { ok: false, status: 400, code: 'bad-request', message: `文件不存在：${file}` };
  }
  if (st.size > maxBytes) {
    return { ok: false, status: 400, code: 'bad-request', message: `文件过大（${st.size} 字节），超过编辑上限` };
  }
  if (expectedMtimeMs !== undefined && expectedMtimeMs !== null && Number.isFinite(Number(expectedMtimeMs))) {
    if (Math.abs(st.mtimeMs - Number(expectedMtimeMs)) > 5) {
      return {
        ok: false,
        status: 409,
        code: 'conflict',
        message: '文件在读取后已被外部修改（mtime 变化），请重新读取最新内容后再编辑。',
      };
    }
  }
  const buf = await readFile(file);
  for (let i = 0; i < Math.min(buf.length, 8192); i += 1) {
    if (buf[i] === 0) {
      return { ok: false, status: 400, code: 'binary', message: '不支持对二进制文件进行文本局部编辑' };
    }
  }
  const orig = buf.toString('utf8');
  const applied = applyTextEdit(orig, { oldString, newString, replaceAll, expectedReplacements });
  if (!applied.ok) {
    return { ok: false, status: 400, code: applied.code, message: applied.message };
  }
  const outBuf = Buffer.from(applied.next, 'utf8');
  const tmp = `${file}.polaris-edit-${process.pid}-${Date.now()}`;
  await writeFile(tmp, outBuf);
  await rename(tmp, file);
  const nextSt = await stat(file).catch(() => null);
  return {
    ok: true,
    path: file,
    bytes: outBuf.length,
    mtimeMs: nextSt?.mtimeMs ?? Date.now(),
    replacements: applied.replacements,
    added: applied.added,
    removed: applied.removed,
    diff: applied.diff,
  };
}

export async function performFsOp({ action, target, dest, resolveInside, roots, writeEnabled }) {
  const act = String(action || '').trim();
  if (!['stat', 'mkdir', 'move', 'copy', 'delete'].includes(act)) {
    throw Object.assign(new Error('action 必须是 stat、mkdir、move、copy 或 delete'), { status: 400, code: 'bad-request' });
  }
  if (act !== 'stat' && !writeEnabled) {
    throw Object.assign(new Error('电脑端关闭了远程写入文件'), { status: 403, code: 'write-disabled' });
  }
  const resolvedTarget = await resolveInside(roots, target);

  if (act === 'stat') {
    const st = await stat(resolvedTarget).catch(() => null);
    if (!st) return { exists: false, path: resolvedTarget };
    return {
      exists: true,
      path: resolvedTarget,
      kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other',
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  }

  if (act === 'mkdir') {
    await mkdir(resolvedTarget, { recursive: true });
    return { ok: true, action: 'mkdir', path: resolvedTarget };
  }

  if (act === 'delete') {
    // 禁止直接删掉允许根目录本身
    if (roots.some((r) => path.resolve(r) === path.resolve(resolvedTarget))) {
      throw Object.assign(new Error('不允许删除根目录本身'), { status: 403, code: 'outside-roots' });
    }
    const st = await stat(resolvedTarget).catch(() => null);
    if (!st) throw Object.assign(new Error(`目标不存在：${resolvedTarget}`), { status: 400, code: 'bad-request' });
    await rm(resolvedTarget, { recursive: true, force: false });
    return { ok: true, action: 'delete', path: resolvedTarget, kind: st.isDirectory() ? 'dir' : 'file' };
  }

  const resolvedDest = await resolveInside(roots, dest);
  if (act === 'move') {
    await mkdir(path.dirname(resolvedDest), { recursive: true });
    await rename(resolvedTarget, resolvedDest);
    return { ok: true, action: 'move', from: resolvedTarget, to: resolvedDest };
  }
  if (act === 'copy') {
    await mkdir(path.dirname(resolvedDest), { recursive: true });
    await cp(resolvedTarget, resolvedDest, { recursive: true, force: true });
    return { ok: true, action: 'copy', from: resolvedTarget, to: resolvedDest };
  }
}
