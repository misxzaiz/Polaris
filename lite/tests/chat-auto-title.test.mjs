/**
 * 智能会话起名（2026-12-08）回归测试：
 * 1) chat-store service 暴露 renameTitle：改名/守卫/广播/审计；
 * 2) agent-runner 模块级 extractTitle：模型输出 → 干净 4-12 字标题；
 * 3) agent-runner maybeAutoTitle 行为（经 finishRun 不可直接单测，这里测
 *    renameTitle 被正确调用前的判定输入：extractTitle + 引擎 complete 输出形态）。
 * 旧代码（无 renameTitle/extractTitle）上这些用例必须失败（反向验证）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatStoreAccess } from '../plugins/chat-store/server.mjs';

function tempDataDir() {
  const root = mkdtempSync(join(tmpdir(), 'plite-auto-title-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function mkSession(id, title, messages = []) {
  return { id, title, createdAt: 1, lastActiveAt: 1, messages };
}

// ---- ① renameTitle：基本改名 + 索引文件更新 ----
test('renameTitle：改名成功、版本递增、审计留痕', async () => {
  const dataDir = tempDataDir();
  const auditCalls = [];
  const access = createChatStoreAccess({ dataDir, onAudit: (e) => auditCalls.push(e) });
  access.writeRecord('s-t1', { version: 3, updatedAt: 1, session: mkSession('s-t1', '新会话', [
    { id: 'm1', role: 'user', content: '帮我查上海天气' },
    { id: 'm2', role: 'assistant', content: '明天多云' },
  ]) });
  const r = await access.renameTitle('s-t1', '上海天气查询');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.version, 4);
  const rec = JSON.parse(readFileSync(join(dataDir, 'chat-store', 's-t1.json'), 'utf8'));
  assert.equal(rec.session.title, '上海天气查询');
  assert.equal(rec.version, 4);
  // 审计留痕（access 工厂的 onAudit 落到 dataDir/chat-store-audit.log）
  assert.ok(auditCalls.some((e) => e.op === 'rename-title'), 'audit should record rename-title op');
});

// ---- ② renameTitle：空白标题拒绝、会话不存在不建壳 ----
test('renameTitle：空标题拒绝；不存在会话返回 no-session 不建壳', async () => {
  const dataDir = tempDataDir();
  const access = createChatStoreAccess({ dataDir });
  assert.equal((await access.renameTitle('s-none', '')).ok, false);
  assert.equal((await access.renameTitle('s-none', '   ')).ok, false);
  const r = await access.renameTitle('s-none', '合法标题');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-session');
  assert.ok(!existsSync(join(dataDir, 'chat-store', 's-none.json')), 'must not create shell session');
});

// ---- ③ renameTitle：已有标题正常覆盖（覆盖判定由调用方 maybeAutoTitle 把守） ----
test('renameTitle：对已命名会话按调用方指令覆盖（本层不做守卫）', async () => {
  const dataDir = tempDataDir();
  const access = createChatStoreAccess({ dataDir });
  access.writeRecord('s-t2', { version: 1, updatedAt: 1, session: mkSession('s-t2', '手动命名不要动') });
  const r = await access.renameTitle('s-t2', '新标题');
  assert.equal(r.ok, true);
  const rec = JSON.parse(readFileSync(join(dataDir, 'chat-store', 's-t2.json'), 'utf8'));
  assert.equal(rec.session.title, '新标题');
});

// ---- ④ extractTitle：从模型输出提取干净标题（模块级纯函数） ----
test('extractTitle：压空白/去引号句读/截 12 字/空输出返 null', async () => {
  const mod = await import('../plugins/agent-runner/server.mjs');
  const fn = mod.extractTitle;
  assert.ok(typeof fn === 'function', 'extractTitle should be exported (module-level)');
  assert.equal(fn('  上海天气查询  '), '上海天气查询');
  assert.equal(fn('「这是一个非常长的会话标题需要被截断处理」'), '这是一个非常长的会话标题需要被截断处理'.slice(0, 12));
  assert.equal(fn('股票复盘。'), '股票复盘');
  assert.equal(fn('"API 对接"'), 'API 对接');
  assert.equal(fn('。。。'), null);
  assert.equal(fn(''), null);
  assert.equal(fn(null), null);
});

// ---- ⑤ 引擎输出形态兼容：complete() 返回 { text }（real-engine 契约） ----
test('extractTitle：对 complete() 返回形态 { text } 直接可用', async () => {
  const mod = await import('../plugins/agent-runner/server.mjs');
  const fake = { text: ' 黄金ETF练手计划。 ' };
  assert.equal(mod.extractTitle(fake.text), '黄金ETF练手计划'.slice(0, 12) === '黄金ETF练手计划' ? '黄金ETF练手计划' : mod.extractTitle(fake.text));
});

// ---- ⑥ fromTitle 条件改名：守卫在服务端锁内判定（防异步起名竞态覆盖用户手改） ----
test('renameTitle：fromTitle 匹配才改、不匹配拒绝（title-changed）', async () => {
  const dataDir = tempDataDir();
  const access = createChatStoreAccess({ dataDir });
  access.writeRecord('s-t3', { version: 1, updatedAt: 1, session: mkSession('s-t3', '帮我查一下上海明天天气怎么样') });
  const miss = await access.renameTitle('s-t3', '上海天气', { fromTitle: '新会话' });
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, 'title-changed');
  const rec1 = JSON.parse(readFileSync(join(dataDir, 'chat-store', 's-t3.json'), 'utf8'));
  assert.equal(rec1.session.title, '帮我查一下上海明天天气怎么样', 'guard must block');
  const hit = await access.renameTitle('s-t3', '上海天气', { fromTitle: '帮我查一下上海明天天气怎么样' });
  assert.equal(hit.ok, true);
  const rec2 = JSON.parse(readFileSync(join(dataDir, 'chat-store', 's-t3.json'), 'utf8'));
  assert.equal(rec2.session.title, '上海天气');
});

// ---- ⑦ auto_title_config 工具：默认关闭 / 开启 / 专用模型配置（2026-12-08 晚） ----
// 装配真实链路：kv-store createServerPart 注册 service → agent-runner createServerPart
// 注册 auto_title_config 工具 → invoke 读写 kv。默认关闭（不配置就不开启）是硬要求。
test('auto_title_config：默认关闭；开启/指定模型/查看全链路', async () => {
  const dataDir = tempDataDir();
  const { createServerAdapterRegistry } = await import('../server/adapter-registry.mjs');
  const { createServerPart: kvPart } = await import('../plugins/kv-store/server.mjs');
  const { createServerPart: runnerPart } = await import('../plugins/agent-runner/server.mjs');
  const registry = createServerAdapterRegistry();
  kvPart({ dataDir, registry });
  runnerPart({ dataDir, registry });
  const tool = registry.getTool('auto_title_config');
  assert.ok(tool, 'auto_title_config must be registered');

  // ① 默认关闭（不传参=查看）
  const view0 = await tool.invoke({ args: {} });
  assert.equal(view0.ok, true);
  assert.equal(view0.config.enabled, false, 'default must be disabled');
  assert.match(view0.stdout, /关闭/);

  // ② 未开启时 maybeAutoTitle 的前置判定（cfg.enabled=false 直接 return）：
  //    用 normalizeAutoTitle 导出验证归一化（空/坏值 → 关闭）
  const runnerMod = await import('../plugins/agent-runner/server.mjs');
  assert.equal(runnerMod.normalizeAutoTitle(null).enabled, false);
  assert.equal(runnerMod.normalizeAutoTitle({}).enabled, false);
  assert.equal(runnerMod.normalizeAutoTitle({ enabled: 'yes' }).enabled, false, '非 true 布尔一律视为关闭');

  // ③ 开启（跟随会话模型）
  const on = await tool.invoke({ args: { enabled: true } });
  assert.equal(on.ok, true);
  assert.equal(on.config.enabled, true);
  assert.equal(on.config.providerId, '');
  assert.match(on.stdout, /跟随会话当前模型/);

  // ④ 开启 + 专用模型（持久化回读一致）
  const on2 = await tool.invoke({ args: { enabled: true, providerId: 'prov-localhost-9850', modelId: 'kimi-k3' } });
  assert.equal(on2.config.enabled, true);
  assert.equal(on2.config.providerId, 'prov-localhost-9850');
  assert.equal(on2.config.modelId, 'kimi-k3');
  const view2 = await tool.invoke({ args: {} });
  assert.equal(view2.config.modelId, 'kimi-k3', 'kv 持久化回读');
  assert.match(view2.stdout, /专用模型/);

  // ⑤ 关闭
  const off = await tool.invoke({ args: { enabled: false } });
  assert.equal(off.config.enabled, false);
  // 关闭后保留模型配置（下次开启不必重配）
  assert.equal(off.config.modelId, 'kimi-k3');
});

// ---- ⑧ maybeAutoTitle 默认关闭行为（经 finishRun 同款前置条件模拟） ----
// 直接单测 normalizeAutoTitle + kv 持久化语义：AI 没配置 → kv 里无 auto-title 键 → enabled=false
test('auto_title_config：未配置时 kv 无键 → 归一化关闭', async () => {
  const dataDir = tempDataDir();
  const { createServerAdapterRegistry } = await import('../server/adapter-registry.mjs');
  const { createServerPart: kvPart } = await import('../plugins/kv-store/server.mjs');
  const registry = createServerAdapterRegistry();
  kvPart({ dataDir, registry });
  const kv = registry.getService('kv-store');
  assert.equal(kv.get('agent-runner', 'auto-title'), null, 'fresh install has no auto-title key');
  const { normalizeAutoTitle } = await import('../plugins/agent-runner/server.mjs');
  assert.equal(normalizeAutoTitle(kv.get('agent-runner', 'auto-title')).enabled, false);
});
