import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAutoFlowExtraSystem, buildAutoFlowExtraSystemParts } from '../src/core/auto-flow.ts';
import { buildInlineFollowupInstruction, buildInlineFollowupInstructionParts } from '../src/core/followup.ts';
import { buildPetSystemPrompt, buildPetSystemPromptParts } from '../src/core/pet.ts';
import { buildStudySystemPrompt, buildStudySystemPromptParts } from '../src/core/study.ts';
import { buildSystemPrompt } from '../src/core/prompt.ts';
import { normalizeSettings } from '../src/core/settings.ts';

/**
 * Prompt Cache 稳定性守护：
 * 各场景 builder 拆分为 static（进 system，吃缓存）与 dynamic（进当轮 user 前缀）两层后，
 * dynamic 内容每轮变化时 static 必须逐字节不变——否则 system Prompt Cache 被击穿，
 * Anthropic system+tools 断点全部 miss，每轮白付全价输入。
 */

test('pet: 情绪内驱/最近互动变化时 static 逐字节不变', () => {
  const mkBundle = (mood, energy, affection) => ({
    prefs: { enabled: true, activeCharacterId: 'c1' },
    characters: [
      {
        id: 'c1',
        name: '诺娃',
        rigId: 'chibi',
        persona: '安静的陪伴者',
        equipped: { hat: ['p_hat_1'] },
        drives: { mood, energy, affection },
      },
    ],
    customRigs: [],
    customParts: [],
    customMotions: [],
    rules: [],
  });
  const p1 = buildPetSystemPromptParts(mkBundle(60, 70, 50), ['摸了摸头']);
  const p2 = buildPetSystemPromptParts(mkBundle(20, 30, 99), ['喂了零食', '摸了摸头', '换了装扮']);
  assert.equal(p1.static, p2.static, '桌宠 static 层必须不随内驱数值/互动记录变化');
  assert.ok(p1.static.includes('人设：安静的陪伴者'), '人设留 static');
  assert.ok(p1.dynamic.includes('心情 60/100'), '情绪内驱进 dynamic');
  assert.notEqual(p1.dynamic, p2.dynamic, 'dynamic 层应随状态变化');

  // 旧签名等价：static 与 dynamic 都非空时 = static + '\n' + dynamic
  assert.equal(buildPetSystemPrompt(mkBundle(60, 70, 50), ['摸了摸头']), [p1.static, p1.dynamic].join('\n'));
});

test('study: 演播台快照/幕次/操作轨迹变化时 static 逐字节不变', async () => {
  const settings = normalizeSettings({});
  const mkState = (activeIndex, snapshot, actions) => ({
    sessionId: 's1',
    topic: '复利直觉',
    activeIndex,
    totalSteps: 3,
    stages: [
      { title: '第一幕', presetKind: 'curve' },
      { title: '第二幕', presetKind: 'stepper' },
      { title: '第三幕', presetKind: 'sandbox' },
    ],
    telemetry: { snapshot, actions },
    updatedAt: 1,
  });
  const p1 = await buildStudySystemPromptParts(mkState(0, { rate: 3 }, ['将利率调至 3%']), settings.study, 'full');
  const p2 = await buildStudySystemPromptParts(
    mkState(1, { rate: 8, extra: 'x'.repeat(40) }, ['将利率调至 3%', '将利率调至 8%']),
    settings.study,
    'full',
  );
  assert.equal(p1.static, p2.static, '演播台 static 层必须不随幕次/快照/操作轨迹变化');
  assert.ok(p1.static.includes('【私教与仿真铁律'), '铁律留 static');
  assert.ok(p1.static.includes('内置极速模板目录'), '模板目录留 static');
  assert.ok(p1.dynamic.includes('画布实时状态'), '实时快照进 dynamic');
  assert.ok(p2.dynamic.includes('操作轨迹'), '操作轨迹进 dynamic');
  assert.ok(p2.dynamic.includes('jump({index})'), '当前幕动作提示随幕次进 dynamic');
  assert.notEqual(p1.dynamic, p2.dynamic);

  // 旧签名等价
  const st1 = mkState(0, { rate: 3 }, ['将利率调至 3%']);
  assert.equal(
    await buildStudySystemPrompt(st1, settings.study, 'full'),
    [p1.static, p1.dynamic].join('\n'),
  );

  // bare/compact 分支同样动静分离
  const b1 = await buildStudySystemPromptParts(st1, settings.study, 'compact');
  const b2 = await buildStudySystemPromptParts(
    mkState(1, { rate: 9 }, ['操作A']),
    settings.study,
    'compact',
  );
  assert.equal(b1.static, b2.static, 'compact 分支 static 同样稳定');
  assert.ok(b2.dynamic.includes('演播台当前幕'), 'compact 分支实时幕进 dynamic');
});

test('auto-flow: 历史要点追加时场景指令（static）逐字节不变', () => {
  const opts = { presetId: 'interview' };
  const p1 = buildAutoFlowExtraSystemParts(opts, ['已考：React Fiber']);
  const p2 = buildAutoFlowExtraSystemParts(opts, ['已考：React Fiber', '已考：事件循环', '已考：闭包']);
  assert.ok(p1.static.includes('无限面试题模式'), '场景指令留 static');
  assert.equal(p1.static, p2.static, 'static 不随历史要点变化');
  assert.ok(p2.dynamic.includes('闭包'), '历史要点进 dynamic');
  assert.notEqual(p1.dynamic, p2.dynamic);

  // 旧签名等价（两段均非空时 join('\n\n')）
  assert.equal(
    buildAutoFlowExtraSystem(opts, ['已考：React Fiber']),
    [p1.static, p1.dynamic].join('\n\n'),
  );
});

test('followup: 近期建议变化时指令正文（static）逐字节不变', () => {
  const p1 = buildInlineFollowupInstructionParts({ recentSuggestions: ['查天气'] });
  const p2 = buildInlineFollowupInstructionParts({ recentSuggestions: ['查天气', '算账', '列清单', '写代码', '比方案', '挑地方'] });
  assert.equal(p1.static, p2.static, '建议指令正文不随近期建议变化');
  assert.ok(p1.static.includes('<followup>'), '格式指令留 static');
  assert.ok(p2.dynamic.includes('挑地方'), '近期建议去重行进 dynamic');
  assert.ok(!p1.static.includes('查天气'), 'static 不含动态建议');

  // 自定义 template 路径同样分离
  const c1 = buildInlineFollowupInstructionParts({ template: '只给技术排查命令', recentSuggestions: ['查日志'] });
  const c2 = buildInlineFollowupInstructionParts({ template: '只给技术排查命令', recentSuggestions: ['查日志', '查版本'] });
  assert.equal(c1.static, c2.static);
  assert.ok(c1.static.includes('只给技术排查命令'), '自定义模板透传留 static');
  assert.ok(c2.dynamic.includes('查版本'));
});

test('buildSystemPrompt: 相同输入两轮构建逐字节一致（system Prompt Cache 前提）', () => {
  const settings = normalizeSettings({});
  const ctx = {
    now: new Date('2026-12-30T10:00:00'),
    device: { platform: 'android', brand: 'Xiaomi', model: '14', os: 'Android 15', app: '12.5.0' },
    caps: ['联网搜索'],
    computer: null,
    memory: [],
    memoryStatic: '[长期记忆]\n- 早睡',
    extraSystem: '【连续故事模式】保持文风连贯。\n\n[共视可玩学习模式] 用演播台教学。',
    workMode: 'general',
  };
  const a = buildSystemPrompt(settings, ctx);
  const b = buildSystemPrompt(settings, { ...ctx, now: new Date('2026-12-30T10:00:00') });
  assert.equal(a, b, '相同输入的 system 必须逐字节一致');
  assert.ok(a.includes('【连续故事模式】'));
});
