/**
 * P3 守恒测试：首包拆分把模板注册表「轻副本」（固定字符串 / 固定 ID Set）
 * 与权威注册表（panel-templates.ts / study-presets.ts）分离，
 * 两侧一旦漂移（新增模板忘改轻副本）此测试立即红，杜绝静默不一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (p) => readFileSync(path.join(root, '..', 'src', p), 'utf8');

test('HtmlPreviewCard 固定 15-ID Set 与模板注册表权威一致', async () => {
  // 权威：panel-templates 聚合的 11 套 + study-presets 演播台 4 套 sim = 15
  const { ALL_BUILTIN_TEMPLATES } = await import('../src/core/panel-templates.ts');
  const { BUILTIN_STUDY_TEMPLATES } = await import('../src/core/study-presets.ts');
  const authoritativeIds = new Set([
    ...ALL_BUILTIN_TEMPLATES.map((t) => t.id),
    ...BUILTIN_STUDY_TEMPLATES.map((t) => t.id),
  ]);

  // 轻副本：HtmlPreviewCard.tsx 源码内固定 Set（P3 拆分产物）
  const src = readSrc('app/HtmlPreviewCard.tsx');
  const m = src.match(/const BUILTIN_TEMPLATE_IDS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(m, 'HtmlPreviewCard 应保留 BUILTIN_TEMPLATE_IDS 固定集合');
  const localIds = new Set(
    m[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"`]|['"`]$/g, ''))
      .filter(Boolean),
  );

  assert.deepEqual(
    [...localIds].sort(),
    [...authoritativeIds].sort(),
    'HtmlPreviewCard 的内置模板 ID 副本必须与注册表权威一致（新增模板须同步两处）',
  );
});

test('self-ops BUILTIN_TEMPLATE_BRIEF 固定串与 5 套日常模板元数据逐字一致', async () => {
  const { BUILTIN_PANEL_TEMPLATES } = await import('../src/core/panel-templates.ts');
  // 权威：由注册表实时拼出「id(name)」序列
  const derived = BUILTIN_PANEL_TEMPLATES.map((t) => `${t.id}(${t.name})`).join(' / ');

  // 轻副本：self-ops.ts 源码内固定字符串（P3 拆分产物）
  const src = readSrc('core/self-ops.ts');
  const m = src.match(/const BUILTIN_TEMPLATE_BRIEF = '([^']+)'/);
  assert.ok(m, 'self-ops 应保留 BUILTIN_TEMPLATE_BRIEF 固定串');
  assert.equal(m[1], derived, 'BUILTIN_TEMPLATE_BRIEF 必须与 panel-templates 的 id/name 逐字一致');
});
