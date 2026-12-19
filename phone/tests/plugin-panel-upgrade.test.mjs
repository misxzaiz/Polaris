/**
 * 插件面板空白修复、零重载全屏协议、AI 对话内嵌全量面板、本地零 eval 插件工具、
 * 局部改码/版本回滚、停用开关、含数据备份导入与外部导入权限边界回归测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';
import { validateManifest, pluginToCapability } from '../src/core/plugins.ts';
import { panelRuntime } from '../src/core/panel-runtime.ts';
import { AppController } from '../src/app/controller.ts';
import { MemoryRepo } from '../src/core/sessions.ts';

function installNodeGlobals() {
  if (!globalThis.window) {
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: { origin: 'http://127.0.0.1:5180' },
    };
  }
  if (!globalThis.document) {
    globalThis.document = {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
  if (!globalThis.CustomEvent) {
    globalThis.CustomEvent = class CustomEvent extends Event {
      constructor(type, init) {
        super(type);
        this.detail = init?.detail;
      }
    };
  }
}

function memKv() {
  const m = new Map();
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
  };
}

test('Phase 1: buildSandboxedDocument 注入 fill/auto 双布局、防 100vh 测高、热换肤、全屏与存储监听', () => {
  const doc = buildSandboxedDocument('<html><body><div id="root">hello</div></body></html>', { a: 1 }, 'dark');
  for (const token of [
    'html[data-pl-layout="fill"]',
    'measureNaturalHeight',
    'polaris:theme',
    'polaris:layout-change',
    'polaris:storage-changed',
    'setFullscreen:',
    'isFullscreen:',
    'getLayoutMode:',
    'onLayoutChange:',
    'onChange:',
  ]) {
    assert.ok(doc.includes(token), `缺少沙箱能力片段: ${token}`);
  }
});

test('Phase 3: validateManifest 支持 storage / panelAction / openView 本地零 eval 工具并拒绝冲突或缺失执行器', () => {
  const goodLocal = {
    id: 'habit_tracker',
    name: '习惯打卡',
    version: '1.0.0',
    emoji: '✅',
    color: '#1f9a62',
    uiPath: '/~plugins/habit_tracker/index.html',
    tools: [
      {
        name: 'add_habit',
        label: '新增习惯',
        description: '向本地习惯表插入一条习惯',
        parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        storage: { collection: 'habits', op: 'insert', defaults: { done: false, createdAt: '$now' }, showPanel: true },
      },
      {
        name: 'trigger_reset',
        label: '重置今日',
        description: '调用面板动作重置今日打卡',
        parameters: { type: 'object', properties: {} },
        panelAction: { action: 'reset_today', openMode: 'inline' },
      },
      {
        name: 'show_stats',
        label: '查看统计',
        description: '带参在对话内嵌展示统计页',
        parameters: { type: 'object', properties: { range: { type: 'string' } } },
        openView: { mode: 'inline', title: '打卡统计', passArgsAsInitialData: true },
      },
    ],
  };
  assert.deepEqual(validateManifest(goodLocal), []);

  // 既无执行器也无 http -> 报错
  assert.ok(
    validateManifest({
      ...goodLocal,
      tools: [{ name: 'bad_tool', label: '坏', description: '坏', parameters: { type: 'object' } }],
    }).length > 0,
  );

  // 同时声明两种执行器 -> 报错
  assert.ok(
    validateManifest({
      ...goodLocal,
      tools: [
        {
          name: 'dup_exec',
          label: '冲突',
          description: '冲突',
          parameters: { type: 'object' },
          http: { url: 'https://example.com/a' },
          storage: { collection: 'c', op: 'list' },
        },
      ],
    }).length > 0,
  );

  // 停用状态下 pluginToCapability 不暴露工具给 AI
  const disabledCap = pluginToCapability({ ...goodLocal, enabled: false }, async () => new Response('{}'));
  assert.equal(disabledCap.tools.length, 0);
});

test('Phase 2+3+4 全链路: panel_open 全量内置面板 + plugin_deploy 默认内嵌 + 本地 storage 工具并发无丢写 + 精准 edit/回滚 + 停用/含数据导入导出 + 权限边界', async () => {
  installNodeGlobals();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 404 });

  const ctrl = new AppController();
  const storageEvents = [];
  const offStorage = panelRuntime.on('plugin:storage-changed', (ev) => storageEvents.push(ev));

  try {
    await ctrl.init(new MemoryRepo(), memKv());
    const findTool = (name) => ctrl.state.caps.flatMap((c) => c.tools).find((t) => t.name === name);

    // 1. panel_open 描述包含全部内置面板（含 ledger / phone / browser 等），默认 inline 并正确解析标题
    const panelOpen = findTool('panel_open');
    assert.ok(panelOpen);
    assert.match(panelOpen.description, /ledger\(日常记账\)/);
    assert.match(panelOpen.description, /phone\(手机中枢\)/);
    const ledgerInline = await panelOpen.run({ panelId: 'ledger' });
    assert.equal(ledgerInline.card.kind, 'panel');
    assert.equal(ledgerInline.card.title, '日常记账');
    assert.equal(ledgerInline.card.data.panelId, 'ledger');

    // 2. plugin_deploy 带 UI 时默认 openPanel=true，自动产出对话内嵌卡片，且可声明本地 storage/openView 工具
    const deploy = findTool('plugin_deploy');
    const deployed = await deploy.run({
      manifest: {
        id: 'todo_box',
        name: '番茄待办',
        version: '1.0.0',
        emoji: '🍅',
        color: '#dc3d43',
        tools: [
          {
            name: 'add',
            label: '添加待办',
            description: '插入一条待办事项',
            parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
            storage: { collection: 'items', op: 'insert', defaults: { done: false, day: '$date' }, showPanel: true },
          },
          {
            name: 'list',
            label: '列出待办',
            description: '列出所有待办',
            parameters: { type: 'object', properties: {} },
            storage: { collection: 'items', op: 'list' },
          },
          {
            name: 'show',
            label: '内嵌展示',
            description: '带筛选条件内嵌打开',
            parameters: { type: 'object', properties: { filter: { type: 'string' } } },
            openView: { mode: 'inline', passArgsAsInitialData: true },
          },
        ],
      },
      files: { 'index.html': '<!doctype html><html><body><h1>番茄待办 v1</h1></body></html>' },
    });
    assert.equal(typeof deployed, 'object', '带 UI 的 plugin_deploy 缺省应内嵌展示');
    assert.equal(deployed.card.data.panelId, 'plugin:todo_box');
    assert.equal(deployed.card.data.pluginId, 'todo_box');
    const revAfterDeploy = ctrl.state.pluginRevisions.todo_box;
    assert.ok(revAfterDeploy >= 1);

    // 显式 openPanel: false 则不返回卡片
    const silentDeploy = await deploy.run({
      manifest: { id: 'todo_box', name: '番茄待办', version: '1.0.1', emoji: '🍅', tools: ctrl.state.plugins[0].tools },
      files: { 'index.html': '<!doctype html><html><body><h1>番茄待办 v1.0.1</h1></body></html>' },
      openPanel: false,
    });
    assert.equal(typeof silentDeploy, 'string');

    // 3. 本地 storage 工具：同轮 Promise.all 并发 5 笔写入全部保留（FIFO 锁生效）并广播 storage-changed
    const addTool = findTool('todo_box__add');
    const listTool = findTool('todo_box__list');
    const showTool = findTool('todo_box__show');
    assert.ok(addTool && listTool && showTool);

    const results = await Promise.all([
      addTool.run({ title: '任务1' }),
      addTool.run({ title: '任务2' }),
      addTool.run({ title: '任务3' }),
      addTool.run({ title: '任务4' }),
      addTool.run({ title: '任务5' }),
    ]);
    assert.equal(results[0].card.kind, 'panel', 'showPanel=true 时返回内嵌面板卡片');
    const rows = JSON.parse(String(await listTool.run({})));
    assert.equal(rows.length, 5, '并发 5 笔写入必须全部落库不丢写');
    assert.ok(rows.every((r) => r.done === false && typeof r.day === 'string' && r.day.length === 10));
    assert.ok(storageEvents.some((e) => e.pluginId === 'todo_box' && e.collection === 'items'));

    const viewOut = await showTool.run({ filter: 'today' });
    assert.equal(viewOut.card.kind, 'panel');
    assert.deepEqual(viewOut.card.data.initialData, { filter: 'today' });

    // 4. app_act plugin.edit_file 局部精准修改 + pluginRevisions 自增 + plugin.rollback 回滚（不丢 KV 数据）
    const appAct = findTool('app_act');
    const editRes = JSON.parse(
      String(
        await appAct.run({
          action: 'plugin.edit_file',
          params: { pluginId: 'todo_box', oldText: '番茄待办 v1.0.1', newText: '番茄待办 v2-定制版' },
        }),
      ),
    );
    assert.equal(editRes.ok, true);
    assert.equal(editRes.replacements, 1);
    assert.match((await ctrl.getPluginFiles('todo_box'))['index.html'], /v2-定制版/);
    assert.ok(ctrl.state.pluginRevisions.todo_box > revAfterDeploy);

    const backups = await ctrl.listPluginBackups('todo_box');
    assert.ok(backups.length >= 2, '升级和局部改码都应保留版本快照');

    await appAct.run({ action: 'plugin.rollback', params: { pluginId: 'todo_box' } });
    assert.match((await ctrl.getPluginFiles('todo_box'))['index.html'], /v1\.0\.1/, '回滚应恢复改码前源码');
    const rowsAfterRollback = JSON.parse(String(await listTool.run({})));
    assert.equal(rowsAfterRollback.length, 5, '代码回滚不得丢失插件数据');

    // 5. 停用/启用开关：停用后工具不再注入 caps，重新启用后恢复
    ctrl.setPluginEnabled('todo_box', false);
    assert.equal(findTool('todo_box__add'), undefined, '停用后 AI 工具应暂停注入');
    ctrl.setPluginEnabled('todo_box', true);
    assert.ok(findTool('todo_box__add'), '重新启用后 AI 工具应恢复');

    // 6. 含数据导出 + 导入（恢复数据并自动标记 source='import'）+ 外部导入权限门禁
    const bundleJson = await ctrl.exportPluginBundle('todo_box', { includeData: true });
    const parsedBundle = JSON.parse(bundleJson);
    assert.ok(parsedBundle.kv && parsedBundle.kv['__col:items'], '含数据导出应包含 collection 数据');

    // 清除后再通过导入恢复
    await ctrl.pluginKvClear('todo_box');
    await ctrl.removePlugin('todo_box');
    const imported = await ctrl.importPluginBundle(bundleJson);
    assert.equal(imported.ok, true);
    assert.equal(imported.manifest.source, 'import', '外部导入插件应标记 source=import');
    const restoredRows = await ctrl.pluginCollectionOp('todo_box', 'items', 'list');
    assert.equal(restoredRows.length, 5, '含数据导入应完整恢复 5 条待办');

    // 外部导入未声明 clipboard 权限 → 触发 sandboxDialog 确认，拒绝返回 false，允许返回 true 且会话内缓存
    const pDeny = ctrl.checkPluginPermission('todo_box', 'clipboard', '读取剪贴板');
    assert.ok(ctrl.state.sandboxDialog, '外部导入越权应弹出宿主确认框');
    ctrl.resolveSandboxDialog(false);
    assert.equal(await pDeny, false);

    const pAllow = ctrl.checkPluginPermission('todo_box', 'clipboard', '读取剪贴板');
    assert.ok(ctrl.state.sandboxDialog);
    ctrl.resolveSandboxDialog(true);
    assert.equal(await pAllow, true);
    assert.equal(await ctrl.checkPluginPermission('todo_box', 'clipboard', '读取剪贴板'), true, '允许后同会话不再反复打扰');
  } finally {
    offStorage();
    ctrl.stopPolling();
    globalThis.fetch = origFetch;
  }
});
