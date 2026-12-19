/**
 * 主题令牌契约测试（2026-11-29 主题一致性治理）。
 *
 * 背景：面板/插件曾大量引用从未定义的 --plite-*「幽灵令牌」，靠 var() fallback
 * 硬编码兜底，导致浅色/深色主题下忽明忽暗不可读。治理定稿：
 *  1. 别名（--plite-fg/-bg/-accent/… → 既有语义令牌）只在 :root 声明一次，
 *     引用型值 var() 自动跟随主题，两套主题同时成立；
 *  2. 新增别名必须映射到既有令牌，禁止自造颜色值；
 *  3. 浅深两套主题的基元令牌键集一致性由本测试把关，删令牌/漏补一眼可见。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(resolve(root, 'src/plite-tokens.css'), 'utf8');

/** 从一段 CSS 文本中提取 `--name: value` 键值对（行首缩进两格的声明） */
function pickDecls(block) {
  const out = new Map();
  for (const m of block.matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gm)) out.set(m[1], m[2].trim());
  return out;
}

const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf(":root[data-theme='dark']"));
const darkBlock = css.slice(css.indexOf(":root[data-theme='dark']"));

const rootDecls = pickDecls(rootBlock);
const darkDecls = pickDecls(darkBlock);

test('浅色主题的基元令牌在深色主题中都有对应定义', () => {
  // 别名/引用型令牌（var() 引用会自动跟随主题）与一次性令牌（字体/时长等）
  // 无需深色重定义；真正的颜色基元必须两套主题都给值。
  const REF_OR_ONCE = (v) => v.includes('var(') || /^\d+(\.\d+)?(px|ms)/.test(v) || /^cubic/.test(v) || v.startsWith('Inter') || v.includes("'") || v.startsWith('monospace');
  const missing = [];
  for (const [k, v] of rootDecls) {
    if (!darkDecls.has(k) && !REF_OR_ONCE(v)) missing.push(k);
  }
  assert.deepEqual(missing, [], `以下浅色令牌在深色主题缺失：${missing.join(', ')}`);
});

test('深色主题不得引入浅色没有的令牌', () => {
  const extra = [...darkDecls.keys()].filter((k) => !rootDecls.has(k));
  assert.deepEqual(extra, [], `深色主题独有令牌：${extra.join(', ')}`);
});

test('治理别名齐全：幽灵令牌一次补齐后不得回退', () => {
  const required = ['--plite-fg', '--plite-fg-dim', '--plite-fg-muted', '--plite-bg', '--plite-bg-muted',
    '--plite-bg-subtle', '--plite-accent', '--plite-accent-bg', '--plite-accent-fg', '--plite-border',
    '--plite-border-muted', '--plite-line', '--plite-ok', '--plite-warn', '--plite-radius-md',
    '--plite-radius-lg', '--plite-success', '--plite-warning', '--plite-danger', '--plite-info',
    '--plite-neutral-soft', '--on-accent'];
  const missing = required.filter((k) => !rootDecls.has(k));
  assert.deepEqual(missing, [], `别名缺失：${missing.join(', ')}`);
});

test('别名必须是引用型映射，不得自造颜色', () => {
  const aliases = ['--plite-fg', '--plite-fg-dim', '--plite-fg-muted', '--plite-bg', '--plite-bg-muted',
    '--plite-bg-subtle', '--plite-accent', '--plite-accent-bg', '--plite-accent-fg', '--plite-border',
    '--plite-border-muted', '--plite-line', '--plite-ok', '--plite-warn'];
  for (const a of aliases) {
    const v = rootDecls.get(a);
    assert.ok(v && v.startsWith('var('), `${a} 必须映射到既有令牌（当前值：${v}）`);
  }
});

test('两套主题 on-accent 与 accent 配对成立（浅=深蓝底白字 / 深=金底深字）', () => {
  assert.equal(rootDecls.get('--on-accent'), '#ffffff');
  assert.equal(darkDecls.get('--on-accent'), '#17130d');
});
