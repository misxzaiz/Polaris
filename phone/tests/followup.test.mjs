import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FOLLOWUP_CONFIG,
  DEFAULT_FOLLOWUP_TEMPLATE,
  buildFollowupContext,
  buildFollowupPrompt,
  buildInlineFollowupInstruction,
  buildPersonaSummary,
  extractAssistantText,
  extractInlineFollowup,
  parseFollowupItems,
  resolveFollowupModel,
  shouldTriggerFollowup,
  shouldUseInlineFollowup,
  stripFollowupFromResult,
} from '../src/core/followup.ts';
import { DEFAULT_SETTINGS, newProvider, normalizeSettings } from '../src/core/settings.ts';
import { deepMergeSettingsPatch, sanitizeSettingsForAi } from '../src/core/self-ops.ts';

test('parseFollowupItems: 标准 JSON / 代码块包裹 / 杂文 / 去重 / 截断 / 坏数据', () => {
  const clean = parseFollowupItems(
    '[{"text":"换成周六早上怎么走？","disguise":false},{"text":"附近有什么好吃的","disguise":false},{"text":"顺便查下天气","disguise":false},{"text":"演绎：突然下暴雨改去室内","disguise":true},{"text":"第5条应被截断","disguise":false}]',
  );
  assert.equal(clean.length, 4);
  assert.equal(clean[0].disguise, false);
  assert.equal(clean[3].disguise, true);
  assert.equal(clean[3].text, '演绎：突然下暴雨改去室内');

  // 容忍 ```json 包裹 + 前后说明 + 同批去重 + 自动识别「演绎：」前缀
  const fenced = parseFollowupItems(
    '好的，下面是建议：\n```json\n[{"text":"追问细节","disguise":false},{"text":"追问细节","disguise":false},{"text":"演绎：反方视角挑战"},{"text":"' +
      '超长建议文本'.repeat(10) +
      '","disguise":false}]\n```\n希望有帮助！',
  );
  assert.equal(fenced.length, 3);
  assert.equal(fenced[0].text, '追问细节');
  assert.equal(fenced[1].disguise, true);
  assert.ok(fenced[2].text.length <= 40);

  // 坏数据静默返回空数组
  assert.deepEqual(parseFollowupItems('完全不是 JSON'), []);
  assert.deepEqual(parseFollowupItems('[broken json'), []);
  assert.deepEqual(parseFollowupItems('[{"bad":1}]'), []);

  // 真实思考模型截断回归：尾部因 max_tokens 被截断时，挽救前面完整的条目而不是全丢
  const truncated = parseFollowupItems(
    '[{"text":"周末深圳湾公园是不是不让骑共享单车？","disguise":false},{"text":"沿途哪几个机位拍日落人少又出片？","disguise":false},{"text":"骑完去海上世界炫哪家夜宵最爽？","disguise":false},{"text":"演绎：带暧昧对象骑这条线怎么制造心动","disguise',
  );
  assert.equal(truncated.length, 3);
  assert.equal(truncated[0].text, '周末深圳湾公园是不是不让骑共享单车？');
  assert.equal(truncated[2].text, '骑完去海上世界炫哪家夜宵最爽？');

  // 精简字符串数组格式（主回复顺带同出默认输出格式）+ 截断挽救
  const strArr = parseFollowupItems('["查本周末深圳湾天气","红树湾南站去哪租车","骑到海上世界吃什么","规划大沙河骑行路线"]');
  assert.equal(strArr.length, 4);
  assert.equal(strArr[0].text, '查本周末深圳湾天气');
  assert.equal(strArr[0].disguise, false);

  const strTrunc = parseFollowupItems('["查本周末深圳湾天气","红树湾南站去哪租车","未闭');
  assert.equal(strTrunc.length, 2);
});

test('主回复顺带同出（Inline）：剥离 <followup>、流式半截防闪烁、模式切换', () => {
  // 1. 完整标签：正文干净剥离，建议准确提取
  const full = extractInlineFollowup(
    '推荐从深圳湾公园地铁站向西骑到海上世界。\n<followup>["查本周末深圳湾天气","红树湾南站去哪租车","海上世界吃什么","规划大沙河路线"]</followup>',
  );
  assert.equal(full.found, true);
  assert.equal(full.cleanText, '推荐从深圳湾公园地铁站向西骑到海上世界。');
  assert.equal(full.items.length, 4);
  assert.equal(full.items[0].text, '查本周末深圳湾天气');

  // 2. 流式半截标签防闪烁
  const half1 = extractInlineFollowup('推荐路线如上。\n<follo');
  assert.equal(half1.cleanText, '推荐路线如上。\n');
  assert.equal(half1.found, false);

  const half2 = extractInlineFollowup('推荐路线如上。\n<followup>["查天气","看路');
  assert.equal(half2.cleanText, '推荐路线如上。');
  assert.equal(half2.found, true);
  assert.equal(half2.items.length, 1);

  // 3. stripFollowupFromResult 同步清洗 text 与 blocks
  const stripped = stripFollowupFromResult(
    '正文回答\n<followup>["动作1","动作2"]</followup>',
    [
      { type: 'thinking', text: '思考内容' },
      { type: 'text', text: '正文回答\n<followup>["动作1","动作2"]</followup>' },
    ],
  );
  assert.equal(stripped.cleanText, '正文回答');
  assert.equal(stripped.cleanBlocks.length, 2);
  assert.equal(stripped.cleanBlocks[1].type === 'text' ? stripped.cleanBlocks[1].text : '', '正文回答');
  assert.equal(stripped.items.length, 2);

  // 4. 模式判断：默认启用同出；配置专用快模型或 bare/study/novel 时关闭同出
  const pMain = newProvider({ id: 'p1', name: '主', baseUrl: 'https://api.test/v1', apiKey: 'k', model: 'm1', models: ['m1', 'fast'] });
  const sDefault = normalizeSettings({ ...DEFAULT_SETTINGS, providers: [pMain], activeProvider: 'p1' });
  assert.equal(shouldUseInlineFollowup({ settings: sDefault, studyActive: false, novelEnabled: false }), true);
  assert.equal(shouldUseInlineFollowup({ settings: { ...sDefault, promptMode: 'bare' }, studyActive: false, novelEnabled: false }), false);
  assert.equal(shouldUseInlineFollowup({ settings: sDefault, studyActive: true, novelEnabled: false }), false);
  assert.equal(
    shouldUseInlineFollowup({
      settings: { ...sDefault, followup: { ...sDefault.followup, providerId: 'p1', modelId: 'fast' } },
      studyActive: false,
      novelEnabled: false,
    }),
    false,
  );

  // 5. 同出指令包含可执行约束，并支持自定义模板透传
  const instr = buildInlineFollowupInstruction({ recentSuggestions: ['查天气'] });
  assert.ok(instr.includes('<followup>'));
  assert.ok(instr.includes('可执行、有产出'));
  assert.ok(instr.includes('查天气'));
  const customInstr = buildInlineFollowupInstruction({ template: '只给技术排查命令' });
  assert.ok(customInstr.includes('只给技术排查命令'));
});

test('buildFollowupContext & buildPersonaSummary & buildFollowupPrompt: 真实记忆与多模态上下文', () => {
  const msgs = [
    { id: 'u1', role: 'user', at: 1, content: '帮我规划深圳周末一日游' },
    {
      id: 'a1',
      role: 'assistant',
      at: 2,
      content: '旧字段回退',
      blocks: [
        { type: 'thinking', text: '内部思考不该进上下文' },
        { type: 'text', text: '推荐上午去深圳湾公园，下午去南头古城。' },
      ],
    },
    {
      id: 'u2',
      role: 'user',
      at: 3,
      content: [
        { type: 'text', text: '看看这张地图' },
        { type: 'image', mime: 'image/png', data: 'abc' },
      ],
    },
    { id: 'a2', role: 'assistant', at: 4, content: '这张图标注了红树湾南站出口。' },
    { id: 'a3', role: 'assistant', at: 5, content: '', error: '网络超时' },
  ];

  assert.equal(extractAssistantText(msgs[1]), '推荐上午去深圳湾公园，下午去南头古城。');
  const ctx = buildFollowupContext(msgs, 6);
  assert.ok(ctx.includes('推荐上午去深圳湾公园'));
  assert.ok(!ctx.includes('内部思考不该进上下文'));
  assert.ok(ctx.includes('[图片]'));
  assert.ok(ctx.includes('本会话开场话题：帮我规划深圳周末一日游'));
  assert.ok(!ctx.includes('网络超时'));

  // 记忆画像
  assert.ok(buildPersonaSummary([]).includes('暂无特别画像'));
  const persona = buildPersonaSummary(['住深圳', '喜欢海边徒步', '回复尽量简洁']);
  assert.ok(persona.includes('住深圳'));
  assert.ok(persona.includes('回复尽量简洁'));

  // 模板替换 + 近期去重
  const prompt = buildFollowupPrompt({
    messages: msgs,
    memory: ['偏好地铁出行'],
    recentSuggestions: ['换个雨天备选方案'],
  });
  assert.ok(!prompt.includes('{{context}}'));
  assert.ok(!prompt.includes('{{persona}}'));
  assert.ok(prompt.includes('偏好地铁出行'));
  assert.ok(prompt.includes('换个雨天备选方案'));

  // 自定义模板优先于默认模板
  const custom = buildFollowupPrompt({
    messages: msgs,
    memory: ['极客'],
    template: '自定义指令|画像={{persona}}|对话={{context}}',
  });
  assert.ok(custom.startsWith('自定义指令|画像=- 极客|对话='));
  assert.ok(DEFAULT_FOLLOWUP_TEMPLATE.includes('{{context}}'));
});

test('resolveFollowupModel: 专用快模型优先，无效时回退当前会话/全局模型', () => {
  const pMain = newProvider({
    id: 'p_main',
    name: '主供应商',
    baseUrl: 'https://api.main.test/v1',
    apiKey: 'k1',
    model: 'pro-model',
    models: ['pro-model', 'fast-mini'],
  });
  const pDisabled = newProvider({
    id: 'p_off',
    name: '停用供应商',
    baseUrl: 'https://api.off.test/v1',
    apiKey: 'k2',
    model: 'off-model',
    enabled: false,
  });

  // 1. 未指定专用模型 → 跟随当前会话/全局默认
  const s1 = normalizeSettings({
    ...DEFAULT_SETTINGS,
    providers: [pMain, pDisabled],
    activeProvider: 'p_main',
    activeModelRef: { providerId: 'p_main', modelId: 'pro-model' },
  });
  const r1 = resolveFollowupModel(s1, null);
  assert.equal(r1?.model.id, 'pro-model');
  assert.equal(r1?.dedicated, false);

  // 2. 指定专用快模型 → 命中专用模型
  const s2 = normalizeSettings({
    ...s1,
    followup: { ...DEFAULT_FOLLOWUP_CONFIG, providerId: 'p_main', modelId: 'fast-mini' },
  });
  const r2 = resolveFollowupModel(s2, { modelRef: { providerId: 'p_main', modelId: 'pro-model' } });
  assert.equal(r2?.model.id, 'fast-mini');
  assert.equal(r2?.dedicated, true);

  // 3. 专用模型指向停用供应商/不存在模型 → 优雅回退当前会话模型
  const s3 = normalizeSettings({
    ...s1,
    followup: { ...DEFAULT_FOLLOWUP_CONFIG, providerId: 'p_off', modelId: 'off-model' },
  });
  const r3 = resolveFollowupModel(s3, { modelRef: { providerId: 'p_main', modelId: 'pro-model' } });
  assert.equal(r3?.model.id, 'pro-model');
  assert.equal(r3?.dedicated, false);
});

test('shouldTriggerFollowup: 门禁拦截所有不该打扰的场景', () => {
  const baseSettings = normalizeSettings(null);
  const okMsg = { id: 'a1', role: 'assistant', at: 1, content: '这是一段正常回复。' };
  const baseOpts = {
    settings: baseSettings,
    stopped: 'done',
    message: okMsg,
    isForegroundSession: true,
    queuedCount: 0,
    novelRunning: false,
    studyActive: false,
    crossAppActive: false,
    documentHidden: false,
  };

  assert.equal(shouldTriggerFollowup(baseOpts), true);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, settings: { ...baseSettings, followup: { ...baseSettings.followup, enabled: false } } }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, stopped: 'cancelled' }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, stopped: 'error' }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, message: { ...okMsg, content: '   ' } }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, isForegroundSession: false }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, queuedCount: 1 }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, novelRunning: true }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, studyActive: true }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, crossAppActive: true }), false);
  assert.equal(shouldTriggerFollowup({ ...baseOpts, documentHidden: true }), false);
});

test('settings 归一化与 self_ops 热改 followup 配置', () => {
  const def = normalizeSettings(null);
  assert.deepEqual(def.followup, DEFAULT_FOLLOWUP_CONFIG);

  const normalized = normalizeSettings({
    followup: {
      enabled: false,
      providerId: ' p1 ',
      modelId: ' fast ',
      template: 'x'.repeat(5000),
    },
  });
  assert.equal(normalized.followup.enabled, false);
  assert.equal(normalized.followup.providerId, 'p1');
  assert.equal(normalized.followup.modelId, 'fast');
  assert.equal(normalized.followup.template.length, 4000);

  // self_ops 深度合并与脱敏透出
  const patched = deepMergeSettingsPatch(def, {
    followup: { template: '偏技术追问：{{context}}' },
  });
  assert.equal(patched.followup.enabled, true);
  assert.equal(patched.followup.template, '偏技术追问：{{context}}');
  const redacted = sanitizeSettingsForAi(patched);
  assert.deepEqual(redacted.followup, patched.followup);
});
