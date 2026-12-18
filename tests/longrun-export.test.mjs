/**
 * 备份脱敏回归：
 * - exportData 脱敏：includeKeys=false 时 providers[].apiKey 与 computer.token 都要为空
 * - AppController.exportData 实例级直测（内存 repo + 无 DOM 依赖路径）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';

// ---------- 备份脱敏（P0-2 的 exportData 行为） ----------

test('exportData：includeKeys=false 时 API Key 与电脑令牌都脱敏；true 时都保留', async () => {
  // AppController 不依赖 DOM 的路径只有构造；init 需要 repo。用最小桩直接驱动 exportData。
  const { AppController } = await import('../src/app/controller.ts');
  const c = new AppController();
  const repo = new MemoryRepo();
  const doc = createSession('备份测试');
  doc.messages.push({ id: 'm1', role: 'user', at: 1, content: 'hi' });
  await repo.put(doc);
  // 不走 init（它要 detectBridge/浏览器环境），手工注入 repo 与设置
  c['repo'] = repo;
  c.store.set({
    settings: {
      v: 1,
      providers: [{ id: 'p1', name: 'mock', baseUrl: 'https://x/v1', apiKey: 'sk-secret', model: 'm', models: [], vision: false, chatPath: '/chat/completions', extraBody: {} }],
      activeProvider: 'p1',
      systemPrompt: 'x',
      maxSteps: 12,
      contextChars: 80000,
      caps: {},
      computer: { baseUrl: 'http://192.168.1.8:7797', token: 'computer-secret-token', askFirst: true, name: 'pc', workspaces: {}, defaultWorkspace: '' },
      longRun: false,
    },
    memory: [],
  });

  const plain = JSON.parse(await c.exportData(false));
  assert.equal(plain.settings.providers[0].apiKey, '', 'API Key 必须脱敏');
  assert.equal(plain.settings.computer.token, '', '电脑令牌必须脱敏（v1.0.1 修复的核心断言）');
  assert.equal(plain.settings.computer.baseUrl, 'http://192.168.1.8:7797', '非敏感配置保留');
  assert.equal(plain.sessions.length, 1);

  const withKeys = JSON.parse(await c.exportData(true));
  assert.equal(withKeys.settings.providers[0].apiKey, 'sk-secret', '勾选时 Key 保留');
  assert.equal(withKeys.settings.computer.token, 'computer-secret-token', '勾选时令牌保留');
});
