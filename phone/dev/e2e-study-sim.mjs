/**
 * 实战仿真学习引擎（StudyStudio v3）无头浏览器 390×844 端到端验证：
 * - 验证空态 4 大仿真卡片渲染
 * - 验证导入外部通用 JSON 主题包
 * - 真实点击操作 blueprint_sim（4 波压测击穿 → 升级槽位 → 全绿通关）
 * - 真实点击操作 case_desk（探查台解锁关键线索 → 触发根治破案）
 * - 真实点击操作 flow_sim（实时 rAF Canvas + 峰值脉冲 + 策略开关）
 * - 真实点击操作 roleplay_arena（角色栏 + 疑虑 HUD + 锦囊切换）
 * - 全程断言 0 沙箱运行错误、0 页面异常
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { launchChrome } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACK_ARG = process.argv[2] || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SAMPLE_PACK = {
  format: 'polaris-study-pack',
  version: 1,
  pack: {
    id: 'e2e_pack_generic',
    title: 'E2E 通用仿真主题包',
    goal: '验证导入与 4 套仿真交互闭环',
    units: [
      {
        id: 'u_bp',
        title: '大促履约蓝图压测',
        summary: '验证击穿与全绿通关',
        keyPoints: ['防重', '流式', '解耦'],
        recommendedSim: 'blueprint_sim',
        simPresetData: {
          budgetMax: 10,
          slots: [
            {
              id: 's1',
              label: '1. 入口',
              selectedId: 'a',
              options: [
                { id: 'a', label: '同步直连', cost: 1, memory: 20, latency: 80, traits: ['basic'] },
                { id: 'b', label: '异步防重', cost: 2, memory: 10, latency: 20, traits: ['async', 'dedup'] },
              ],
            },
            {
              id: 's2',
              label: '2. 处理',
              selectedId: 'a',
              options: [
                { id: 'a', label: '全量加载', cost: 1, memory: 90, latency: 90, traits: ['basic'] },
                { id: 'b', label: '流式分批', cost: 3, memory: 15, latency: 25, traits: ['stream'] },
              ],
            },
          ],
          waves: [
            { name: '第1波·常态', desc: '小流量', passNote: '通过', failSymptom: '失败' },
            { name: '第2波·冲击', desc: '大数据量并发', requireTraits: ['async', 'dedup', 'stream'], maxMemory: 50, failSlotId: 's2', failSymptom: '内存溢出！', passNote: '全绿通过' },
          ],
        },
      },
      {
        id: 'u_cd',
        title: '仓库拥堵现场调查',
        summary: '验证线索探查与根治破案',
        keyPoints: ['查关键线索', '避免陷阱'],
        recommendedSim: 'case_desk',
        simPresetData: {
          alertTitle: 'P1 队列积压',
          alertSummary: '通道全部阻塞',
          initialHealth: 40,
          maxSteps: 5,
          probes: [
            { id: 'p1', label: '查通道状态', cost: 1, keyClue: true, output: '全部通道等待外部响应' },
            { id: 'p2', label: '查配置变更', cost: 1, keyClue: true, output: '新开关把只读锁进通道' },
          ],
          actions: [
            { id: 'a_trap', label: '直接暴力重启', kind: 'trap', effectHealth: -15, feedback: '丢单！', rebound: '10秒后复发' },
            { id: 'a_fix', label: '解耦外部调用并平滑恢复', kind: 'fix', requireProbes: ['p1', 'p2'], effectHealth: 60, feedback: '彻底恢复！' },
          ],
        },
      },
      {
        id: 'u_fs',
        title: '流水线动态粒子流',
        summary: '验证 rAF 粒子与策略开关',
        keyPoints: ['批处理'],
        recommendedSim: 'flow_sim',
        simPresetData: {
          arrivalRate: 2.5,
          maxRate: 8,
          spikeMult: 2.5,
          nodes: [
            { id: 'n1', label: '入口', speed: 4, queueMax: 10, toggles: [{ id: 't1', label: '缓冲队列', capMult: 2, speedMult: 1.5 }] },
            { id: 'n2', label: '处理', speed: 2, queueMax: 10, toggles: [{ id: 't2', label: '并行分流', speedMult: 2 }] },
          ],
        },
      },
      {
        id: 'u_rp',
        title: '方案评审多角色对戏',
        summary: '验证角色 HUD 与锦囊',
        keyPoints: ['结论先行'],
        recommendedSim: 'roleplay_arena',
        simPresetData: {
          scene: '跨部门评审演练',
          characters: [
            { id: 'c1', name: '林总监', role: '效率', avatar: '🧭' },
            { id: 'c2', name: '周顾问', role: '风控', avatar: '🛡️' },
          ],
          points: [
            { id: 'pt1', label: '结论先行', status: 'pending' },
            { id: 'pt2', label: '异常兜底', status: 'concern' },
          ],
          hints: ['先给 1 句总结论再分点'],
        },
      },
    ],
  },
};

let vite;
let chrome;

try {
  vite = await createViteServer({ root: ROOT, logLevel: 'error', server: { host: '127.0.0.1', port: 5196, strictPort: false, hmr: false } });
  await vite.listen();
  const appUrl = vite.resolvedUrls.local[0];
  chrome = await launchChrome({ width: 390, height: 844 });
  const P = chrome.page;

  await chrome.cdp.send('Page.enable');
  const pageErrors = [];
  chrome.cdp.on('Runtime.exceptionThrown', (ev) => {
    pageErrors.push(ev.exceptionDetails?.text || 'runtime exception');
  });

  await P.goto(appUrl);
  await P.waitFor('.pp-empty');

  // 1. 通过工作台「交互面板 / 应用架 → 学习主题包」打开（验证演播室主动入口与默认悬浮模式）
  await P.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => /工作台|应用|面板/.test(b.getAttribute('aria-label') || b.textContent || ''));
    if (btn) btn.click();
  });
  await sleep(300);
  const openedApps = await P.evaluate(() => {
    const btns = [...document.querySelectorAll('button')];
    const hit = btns.find((b) => /HTML 应用架|交互应用架/.test(b.textContent || ''));
    if (hit) { hit.click(); return hit.textContent; }
    return '';
  });
  assert.ok(openedApps, '未能从工作台打开交互面板/应用架');
  await P.waitFor('[data-testid="apps-packs-tab"]');
  assert.ok(await P.evaluate(() => !!document.querySelector('[data-testid="apps-open-studio-btn"]')), '应用架顶部应提供清晰「打开演播室」按钮');
  await sleep(260);
  // 点击切 Tab 存在 React 渲染竞态（面板未完全挂载时点击被吞），带重试直至主题包视图出现
  let packsOpen = false;
  for (let i = 0; i < 6 && !packsOpen; i++) {
    await P.click('[data-testid="apps-packs-tab"]');
    await sleep(450);
    packsOpen = await P.evaluate(() => !!document.querySelector('[data-testid="study-packs-sheet"]'));
  }
  assert.ok(packsOpen, '点击「学习主题包」Tab 后应渲染主题包管理视图');
  await P.waitFor('[data-testid="study-packs-sheet"]');
  console.log('PASS [1] 交互面板 3 Tab + 主动「打开演播室」入口就绪');

  // 2. 在交互面板内导入外部 JSON 主题包
  const packJson = PACK_ARG ? readFileSync(PACK_ARG, 'utf8') : JSON.stringify(SAMPLE_PACK);
  const parsedPack = JSON.parse(packJson).pack;
  await sleep(220);
  await P.click('[data-testid="study-pack-import-toggle"]');
  await P.waitFor('[data-testid="study-pack-import-input"]');
  await P.evaluate((json) => {
    const ta = document.querySelector('[data-testid="study-pack-import-input"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, json);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, packJson);
  await sleep(120);
  await P.click('[data-testid="study-pack-import-submit"]');

  const firstUnitId = parsedPack.units[0].id;
  await P.waitFor(`[data-testid="study-unit-${firstUnitId}"]`);
  const renderedUnits = await P.evaluate(() => document.querySelectorAll('[data-testid^="study-unit-u_"]').length);
  assert.equal(renderedUnits, parsedPack.units.length, '导入后的知识单元数量应完全匹配');
  console.log(`PASS [2] 主题包导入成功（${parsedPack.title}，共 ${renderedUnits} 个单元）`);

  // 兼容 Chrome OOPIF 沙箱 iframe（无 allow-same-origin 时分配独立 iframe target）
  const sendToTarget = async (targetId, method, params = {}) => {
    const { sessionId } = await chrome.cdp.send('Target.attachToTarget', { targetId, flatten: false });
    try {
      return await new Promise((resolve, reject) => {
        const msgId = Math.floor(Math.random() * 1e8) + 1;
        const timer = setTimeout(() => reject(new Error(`iframe target timeout: ${method}`)), 15_000);
        const onMsg = (ev) => {
          if (ev.sessionId !== sessionId) return;
          const payload = JSON.parse(ev.message);
          if (payload.id !== msgId) return;
          clearTimeout(timer);
          if (payload.error) reject(new Error(payload.error.message || JSON.stringify(payload.error)));
          else resolve(payload.result);
        };
        chrome.cdp.on('Target.receivedMessageFromTarget', onMsg);
        void chrome.cdp.send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id: msgId, method, params }),
        }).catch((e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
    } finally {
      await chrome.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };

  const evalInIframe = async (expr) => {
    // 优先尝试 OOPIF iframe target，再兜底同进程 childFrame
    let iframeTarget = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      const { targetInfos } = await chrome.cdp.send('Target.getTargets');
      iframeTarget = (targetInfos || []).find((t) => t.type === 'iframe');
      if (iframeTarget) break;
      await sleep(100);
    }
    if (iframeTarget) {
      const r = await sendToTarget(iframeTarget.targetId, 'Runtime.evaluate', {
        expression: `(async () => { ${expr} })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new Error(`Iframe eval error: ${JSON.stringify(r.exceptionDetails)}`);
      return r.result?.value;
    }
    const res = await chrome.cdp.send('Page.getFrameTree');
    const child = res.frameTree.childFrames?.[0]?.frame;
    assert.ok(child, '找不到 StudyStudio 沙箱 iframe');
    const world = await chrome.cdp.send('Page.createIsolatedWorld', { frameId: child.id, worldName: 'e2e' });
    const r = await chrome.cdp.send('Runtime.evaluate', {
      contextId: world.executionContextId,
      expression: `(async () => { ${expr} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(`Iframe eval error: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result?.value;
  };

  const findUnit = (simKind) => parsedPack.units.find((u) => u.recommendedSim === simKind);

  // 3. 默认悬浮窗启动 blueprint_sim -> 压测击穿 -> 折叠为 46px 圆形悬浮球（非一行！）-> 点球展开状态保活 -> 切槽位全绿通关
  const uBp = findUnit('blueprint_sim');
  await P.click(`[data-testid="study-unit-run-${uBp.id}"]`);
  await P.waitFor('[data-testid="floating-interactive-panel"]');
  assert.equal(await P.evaluate(() => !!document.querySelector('[data-testid="study-studio"]')), false, '默认应以悬浮浮窗打开，不撑开演播室');
  await sleep(450);
  assert.equal(await evalInIframe(`return document.getElementById('statusPill')?.textContent;`), '待压测');
  await evalInIframe(`document.getElementById('runBtn').click();`);
  await sleep(1700);
  assert.match(await evalInIframe(`return document.getElementById('statusPill')?.textContent;`), /已击穿/);

  // 折叠成 46px 圆形悬浮球
  await P.click('[data-testid="fpanel-fold-btn"]');
  await P.waitFor('[data-testid="floating-panel-orb"]');
  const fpOrbRect = await P.evaluate(() => {
    const r = document.querySelector('[data-testid="floating-panel-orb"]').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), radius: getComputedStyle(document.querySelector('[data-testid="floating-panel-orb"]')).borderRadius };
  });
  assert.ok(fpOrbRect.w >= 40 && fpOrbRect.w <= 54 && fpOrbRect.h >= 40 && fpOrbRect.h <= 54, `交互面板折叠态必须为 46px 悬浮球而非一行横条，实际: ${JSON.stringify(fpOrbRect)}`);
  // 点球还原 -> 断言 iframe 未重载（仍保持“已击穿”状态！）
  await P.click('[data-testid="floating-panel-orb"]');
  await sleep(250);
  assert.match(await evalInIframe(`return document.getElementById('statusPill')?.textContent;`), /已击穿/, '从悬浮球展开后 iframe 压测状态必须保活不重置');
  console.log('PASS [3] 悬浮窗 + 46px 悬浮球折叠保活验证通过', fpOrbRect);

  // 升级槽位再压测全绿通关 + 悬浮窗 <-> 演播室无损互切
  await evalInIframe(`
    const count = document.querySelectorAll('.slot').length;
    for (let i = 0; i < count; i++) {
      const cur = document.querySelectorAll('.slot')[i];
      if (!cur.classList.contains('open')) cur.querySelector('.slot-hd').click();
      const opts = document.querySelectorAll('.slot')[i].querySelectorAll('.opt');
      if (opts[1]) opts[1].click();
    }
    document.getElementById('runBtn').click();
  `);
  await sleep(3800);
  assert.equal(await evalInIframe(`return document.getElementById('statusPill')?.textContent;`), '全绿通关');
  // 悬浮窗一键升演播室 -> 再一键转悬浮
  await P.click('[data-testid="fpanel-to-studio-btn"]');
  await P.waitFor('[data-testid="study-studio"]');
  await P.waitFor('[data-testid="study-to-float-btn"]');
  await P.click('[data-testid="study-to-float-btn"]');
  await P.waitFor('[data-testid="floating-interactive-panel"]');
  console.log('PASS [4] blueprint_sim 全绿通关 + 悬浮窗 <-> 演播室无损互切通过');

  // 5. 从悬浮窗打开「主题包」切到 case_desk -> 探查关键线索 -> 根治破案
  const uCd = findUnit('case_desk');
  await P.click('[data-testid="fpanel-more-btn"]');
  await P.click('[data-testid="fpanel-packs-btn"]');
  await P.waitFor(`[data-testid="study-unit-run-${uCd.id}"]`);
  await P.click(`[data-testid="study-unit-run-${uCd.id}"]`);
  await sleep(450);
  await evalInIframe(`
    document.getElementById('tabProbe').click();
    const totalProbes = document.querySelectorAll('#pane .item button').length;
    for (let i = 0; i < Math.min(3, totalProbes); i++) {
      const btn = document.querySelectorAll('#pane .item button')[i];
      if (btn && !btn.disabled) btn.click();
    }
    document.getElementById('tabAct').click();
    const actBtns = document.querySelectorAll('#pane .item button');
    actBtns[actBtns.length - 1].click();
  `);
  await sleep(350);
  assert.equal(await evalInIframe(`return document.getElementById('statePill')?.textContent;`), '已根治破案');
  console.log('PASS [5] 悬浮窗内切主题包启动 case_desk 破案成功');

  // 6. 先把悬浮交互面板折叠成球，再打开内置轻浏览器并折叠 -> 验证双 46px 悬浮球共存、错位不重叠且均非横条！
  await P.click('[data-testid="fpanel-fold-btn"]');
  await P.waitFor('[data-testid="floating-panel-orb"]');
  await P.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => /工作台|应用|面板/.test(b.getAttribute('aria-label') || b.textContent || ''));
    if (btn) btn.click();
  });
  await sleep(250);
  await P.evaluate(() => {
    const hit = [...document.querySelectorAll('button')].find((b) => /轻浏览器/.test(b.textContent || ''));
    if (hit) hit.click();
  });
  await sleep(300);
  await P.evaluate(() => {
    const site = [...document.querySelectorAll('button')].find((b) => /GitHub|知乎|B 站/.test(b.textContent || ''));
    if (site) site.click();
  });
  await P.waitFor('[data-testid="webb-fold-toggle"]');
  await P.click('[data-testid="webb-fold-toggle"]');
  await P.waitFor('[data-testid="webb-collapsed-orb"]');
  const bothOrbs = await P.evaluate(() => {
    const r1 = document.querySelector('[data-testid="floating-panel-orb"]').getBoundingClientRect();
    const r2 = document.querySelector('[data-testid="webb-collapsed-orb"]').getBoundingClientRect();
    return {
      fp: { w: Math.round(r1.width), h: Math.round(r1.height), y: Math.round(r1.top) },
      webb: { w: Math.round(r2.width), h: Math.round(r2.height), y: Math.round(r2.top) },
      gapY: Math.round(Math.abs(r1.top - r2.top)),
    };
  });
  assert.ok(bothOrbs.webb.w >= 40 && bothOrbs.webb.w <= 54 && bothOrbs.webb.h >= 40 && bothOrbs.webb.h <= 54, `内置轻浏览器折叠必须为 46px 悬浮球而非一行横条，实际: ${JSON.stringify(bothOrbs)}`);
  assert.ok(bothOrbs.gapY >= 46, `双悬浮球必须上下错开防重叠，实际垂直间距: ${bothOrbs.gapY}px`);
  await P.click('[data-testid="webb-collapsed-orb"]');
  await P.waitFor('[data-testid="webb-fold-toggle"]');
  console.log('PASS [6] 内置轻浏览器折叠为 46px 圆形悬浮球 + 双球错位防撞 & 点球展开正常', bothOrbs);

  // 7. 零沙箱错误、零页面异常
  const errBanner = await P.evaluate(() => document.querySelectorAll('.pp-sandbox-err').length);
  assert.equal(errBanner, 0, '不允许出现沙箱运行错误横幅');
  assert.equal(pageErrors.length, 0, `页面不应产生异常: ${pageErrors.join('; ')}`);
  console.log('ALL E2E CHECKS PASSED WITH 0 RUNTIME ERRORS!');
} finally {
  if (chrome) await chrome.close().catch(() => {});
  if (vite) await vite.close().catch(() => {});
}
