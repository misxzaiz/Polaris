/** FloatingOrbs 纯逻辑单测：吸附/错开/分页/过滤（不动 React，Node 直跑）。
 *  组件交互（拖拽/长按/下拉翻页）由 ego 手机端实测覆盖。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// 用 esbuild 把 TSX 打成 CJS（绕开 Node 不认 TS 的问题；与 chat-multiwindow 同打法）。
// @sdk 是 vite alias（plugins/sdk/index.ts），esbuild 无 tsconfig paths → 打包时先内联解析。
const { execSync } = await import('node:child_process');
execSync('npx esbuild plugins/chat-lite/FloatingOrbs.tsx --bundle --platform=node --format=cjs --external:react --external:react-dom --alias:@sdk=' + process.cwd().replace(/\\/g, '/') + '/plugins/sdk/index.ts --outfile=tests/.forb.cjs', { stdio: 'pipe' });

const require_ = createRequire(import.meta.url);
const mod = require_('./.forb.cjs');

// clampPos：视口内夹取（顶让 66、底让工具栏、左右最小 8）
{
  const p = mod.clampPos({ x: -100, y: -100 }, 42, 400, 800, 90);
  assert.ok(p.x >= 8 + 21 && p.y >= 66 + 21, `clampPos 下界：${JSON.stringify(p)}`);
  const p2 = mod.clampPos({ x: 9999, y: 9999 }, 42, 400, 800, 90);
  assert.ok(p2.x <= 400 - 8 - 21 && p2.y <= 800 - 90 - 21, `clampPos 上界：${JSON.stringify(p2)}`);
}

// nearEdge：距左右边缘 ≤56px 才算贴边；中部不算
{
  assert.equal(mod.nearEdge({ x: 30, y: 400 }, 400), true, '左近边');
  assert.equal(mod.nearEdge({ x: 380, y: 400 }, 400), true, '右近边');
  assert.equal(mod.nearEdge({ x: 200, y: 400 }, 400), false, '中部不贴边');
}

// snapPos：贴边吸附到边缘 8px 留白；不贴边原样返回
{
  const s = mod.snapPos({ x: 30, y: 300 }, 42, 400);
  assert.equal(s.x, 8 + 21, '左吸附');
  const s2 = mod.snapPos({ x: 380, y: 300 }, 42, 400);
  assert.equal(s2.x, 400 - 8 - 21, '右吸附');
  const keep = mod.snapPos({ x: 200, y: 300 }, 42, 400);
  assert.deepEqual(keep, { x: 200, y: 300 }, '中部不吸附');
}

// spread：同侧且垂直间距 <50 → 上下各错开 25
{
  const [a, b] = mod.spread({ x: 380, y: 100 }, { x: 382, y: 130 }, 400);
  assert.equal(Math.abs(a.y - b.y), 50, `错开后间距 50：${a.y},${b.y}`);
  // 不同侧不互斥
  const [c, d] = mod.spread({ x: 20, y: 100 }, { x: 380, y: 120 }, 400);
  assert.equal(c.y, 100); assert.equal(d.y, 120, '不同侧不动');
  // 同侧但已隔开
  const [e, f] = mod.spread({ x: 380, y: 100 }, { x: 380, y: 200 }, 400);
  assert.equal(e.y, 100); assert.equal(f.y, 200, '间距足够不挤');
}

// pageSlice：分页切片
{
  const arr = Array.from({ length: 47 }, (_, i) => i);
  assert.equal(mod.pageSlice(arr, 1, 10).length, 10);
  assert.equal(mod.pageSlice(arr, 5, 10).length, 47); // 最后一页不满
  assert.equal(mod.pageSlice(arr, 6, 10).length, 47);
}

// visibleSessions：过滤桌宠/小屋 + 搜索标题与首条消息
{
  const sessions = [
    { id: 'a', title: '多窗口联调', messages: [{ content: 'hello' }] },
    { id: 'b', title: '记账本', messages: [{ content: '买咖啡' }] },
    { id: 'pet-1', kind: 'pet', title: '桌宠', messages: [] },
    { id: 'house-x', title: '小屋', messages: [] },
  ];
  assert.equal(mod.visibleSessions(sessions, '').length, 2, '过滤 pet/house');
  assert.equal(mod.visibleSessions(sessions, '记账').length, 1);
  assert.equal(mod.visibleSessions(sessions, '咖啡').length, 1, '首条消息也命中');
  assert.equal(mod.visibleSessions(sessions, '不存在').length, 0);
}

// panelGeom：面板锚定球旁 + 防重叠（2026-12-07 修订）
{
  const vw = 412, vh = 800;
  // 球在右缘（x=370）→ 面板在其左侧且右缘距球左缘 6px
  const gRight = mod.panelGeom({ x: 370, y: 400 }, 190, 300, vw, vh);
  assert.ok(Math.abs((gRight.x + 190) - (370 - 21 - 6)) <= 1, '面板右缘贴球左缘-6');
  // 防重叠：面板与球（x 349~391）不相交
  assert.ok(gRight.x + 190 <= 349 - 6 + 0.5, '右缘球：面板不压球');
  // 球在左缘 → 面板在球右侧
  const gLeft = mod.panelGeom({ x: 42, y: 400 }, 190, 300, vw, vh);
  assert.ok(gLeft.x >= 42 + 21 + 6 - 0.5, '左缘球：面板不压球');
  // 垂直：面板顶部 1/4 处对准球心（2026-12-07 小陈修订：面板中心对齐改 1/4 锚点）
  {
    const g = mod.panelGeom({ x: 200, y: 300 }, 190, 300, vw, vh);
    assert.ok(Math.abs((g.y + 75) - 300) <= 1, `1/4 锚点：top+H/4≈球心（got top=${g.y}）`);
  }
  // 球偏下时面板向上让、不越底部安全区
  {
    const g = mod.panelGeom({ x: 200, y: 760 }, 190, 300, vw, vh);
    assert.ok(g.y + 300 <= 800 - 90 + 0.5, `底部安全区钳制（got bottom=${g.y + 300}）`);
  }
}

// pinyinInitial：中文名拼音首字母（2026-12-09 快捷功能面板分区）
{
  const cases = { 记账: 'J', 版本: 'B', 设置: 'S', 文件: 'W', 分享: 'F', 翻译: 'F', 取证: 'Q', 陪读: 'P', 能力: 'N', 开场白: 'K', 记忆: 'J', 通知: 'T', 商城: 'S', 台账: 'T', 定时: 'D', 空间: 'K', 端点: 'D', 视频: 'S', 技能: 'J', 钩子: 'G', 审批: 'S', 手机: 'S', 账号: 'Z', 中枢: 'Z', 命令: 'M', 模型: 'M', 收件箱: 'S', 提示词: 'T', 插件: 'C', 预览: 'Y', 备忘录: 'B' };
  for (const [name, want] of Object.entries(cases)) {
    assert.equal(mod.pinyinInitial(name), want, `pinyinInitial(${name})`);
  }
  assert.equal(mod.pinyinInitial('App医生'), 'A', '英文开头取首字母');
  assert.equal(mod.pinyinInitial('MCP'), 'M');
  assert.equal(mod.pinyinInitial('Git'), 'G');
  assert.equal(mod.pinyinInitial(''), '#', '空串');
}

// partitionPanels：置顶区(空字母)在前 + 拼音 A→Z 分区
{
  const items = [
    { id: 'a', title: '设置' }, { id: 'b', title: '版本' }, { id: 'c', title: '记账' },
    { id: 'd', title: 'App医生' }, { id: 'e', title: '文件' }, { id: 'f', title: '翻译' },
  ];
  const parts = mod.partitionPanels(items, (it) => it.id === 'b' || it.id === 'c');
  assert.equal(parts[0].letter, '', '首段=置顶区');
  assert.deepEqual(parts[0].items.map((x) => x.title), ['版本', '记账'], '置顶区按拼音排序');
  const letters = parts.slice(1).map((p) => p.letter);
  assert.deepEqual(letters, [...letters].sort(), `字母分区有序：${letters.join(',')}`);
  const flat = parts.flatMap((p) => p.items.map((x) => x.title));
  assert.deepEqual(flat.slice(2), ['App医生', '翻译', '设置', '文件'], '非置顶按拼音排：' + flat.join(','));
  // 无置顶：没有空字母段
  const parts2 = mod.partitionPanels(items, () => false);
  assert.ok(parts2[0].letter !== '', '无置顶时无置顶段');
}

// fetchPanelList：合并运行时面板索引（含外部插件）+ 静态 panels.json 兜底
{
  const origFetch = globalThis.fetch; // Node 有全局 fetch，恢复它避免影响后续用例
  // 运行时桥含外部插件面板（module 走 /ext-plugins/，构建期 panels.json 不含它们）
  // 以及全部已装配的内置面板（host.slots.list('panel') 是权威：禁用/加载失败的插件
  // 面板不在运行时清单，也不该出现在功能菜单——点了也打不开）。
  const runtimePanels = [
    { pluginId: 'hello-tool', component: 'HelloPanel', title: '打招呼', order: 90 },
    { pluginId: 'chat-lite', component: 'ChatSettingsPanel', title: '设置', order: 35 },
    { pluginId: 'cap-panel', component: 'CapPanel', title: '能力', order: 1 },
  ];
  globalThis.__PLITE_PANEL_INDEX__ = () => runtimePanels;
  // 静态 panels.json（本地内置面板）
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ panels: [
      { id: 'chat-lite.ChatSettingsPanel', title: '设置', order: 35 },
      { id: 'cap-panel.CapPanel', title: '能力', order: 1 },
    ] }),
  });
  const list = await mod.fetchPanelList();
  // 运行时桥权威：含外部插件面板 hello-tool.HelloPanel，id 映射为 pluginId.component
  assert.ok(list.some((p) => p.id === 'hello-tool.HelloPanel' && p.title === '打招呼'), '外部插件面板已并入');
  assert.ok(list.some((p) => p.id === 'cap-panel.CapPanel'), '内置面板仍保留');
  assert.ok(list.some((p) => p.id === 'chat-lite.ChatSettingsPanel'), 'chat-lite 面板在运行时清单');
  // order 排序生效（cap-panel order=1 应排最前）
  assert.equal(list[0].id, 'cap-panel.CapPanel', '按 order 排序');
  // 清理
  delete globalThis.__PLITE_PANEL_INDEX__;
  globalThis.fetch = origFetch;
}

// 点击数：bump 内存 +1、防抖回写（kv 不可达不抛错）
{
  assert.equal(mod.bumpActClick('x.y'), 1, '首次 +1');
  assert.equal(mod.bumpActClick('x.y'), 2, '再次 +1');
  assert.equal(mod.getActClicks()['x.y'], 2);
  mod.resetActClicks();
  assert.equal(Object.keys(mod.getActClicks()).length, 0, '重置为空');
}

console.log('floating-orbs 纯逻辑单测通过');
setTimeout(() => process.exit(0), 500); // 防 esbuild 残留句柄挂住进程
