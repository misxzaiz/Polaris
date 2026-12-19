import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const DOC_NAMES = ['AGENTS.md', 'CLAUDE.md'];
const MAX_TOTAL_CHARS = 8000;

/**
 * 从 cwd 向上查找项目规范文档（AGENTS.md / CLAUDE.md），最多 8 层且不越出 roots。
 */
export async function discoverProjectDocs(cwd, roots, isInsideFn) {
  if (!cwd) return [];
  const found = [];
  const seen = new Set();
  let cur = path.resolve(cwd);
  let total = 0;

  for (let depth = 0; depth < 8; depth += 1) {
    if (roots.length && !roots.some((r) => isInsideFn(r, cur))) break;
    for (const name of DOC_NAMES) {
      const full = path.join(cur, name);
      if (seen.has(full)) continue;
      const st = await stat(full).catch(() => null);
      if (!st?.isFile()) continue;
      seen.add(full);
      const raw = await readFile(full, 'utf8').catch(() => '');
      if (!raw.trim()) continue;
      const budget = MAX_TOTAL_CHARS - total;
      if (budget <= 100) break;
      const content = raw.length > budget ? `${raw.slice(0, budget)}\n…（规范过长已截断）` : raw;
      found.push({ path: full, name, content });
      total += content.length;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return found;
}
