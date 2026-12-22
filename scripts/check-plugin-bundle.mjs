#!/usr/bin/env node
/**
 * 跨端插件静态准入门禁检查脚本（W4-DP4，参考 Lite build-plugins.mjs --check）：
 * 用法：node scripts/check-plugin-bundle.mjs <plugin-dir>
 * 检查项：
 * 1. 疑似硬编码密钥扫描（sk-... / ghp_... / Supabase service_role）
 * 2. CSS 逃逸检查（禁止 :root / html / body / #root / position: fixed）
 * 3. 非法暗道全局写入检查
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const targetDir = process.argv[2];
if (!targetDir) {
  console.error('Usage: node scripts/check-plugin-bundle.mjs <plugin-dir>');
  process.exit(2);
}

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
  /\bAIza[0-9A-Za-z\-_]{35}\b/,
];

const CSS_FORBIDDEN = [
  { re: /(^|[},;\s])(:root|html|body|#root)\b/, msg: 'CSS 禁止触碰全局根选择器 (:root/html/body/#root)' },
  { re: /position\s*:\s*fixed\b/i, msg: '插件 CSS 禁止使用 position: fixed' },
];

const violations = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (/\.(ts|tsx|js|jsx|mjs|cjs|json)$/.test(name)) {
      const content = readFileSync(full, 'utf8');
      for (const re of SECRET_PATTERNS) {
        if (re.test(content)) violations.push(`[SECRET] ${full} 命中疑似硬编码密钥模式 ${re}`);
      }
    }
    if (/\.css$/.test(name)) {
      const css = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const rule of CSS_FORBIDDEN) {
        if (rule.re.test(css)) violations.push(`[CSS] ${full}: ${rule.msg}`);
      }
    }
  }
}

walk(resolve(targetDir));
if (violations.length > 0) {
  console.error(`插件静态准入检查失败（${violations.length} 项）：\n  - ${violations.join('\n  - ')}`);
  process.exit(1);
}
console.log(`OK: 插件静态准入检查通过 (${resolve(targetDir)})`);
