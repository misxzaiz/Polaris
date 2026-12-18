import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppController } from '../src/app/controller.ts';
import { normalizeSettings } from '../src/core/settings.ts';

// controller 用到 window（回到前台检测等）；node 环境补一个最小替身
globalThis.window = globalThis.window ?? {};


/**
 * 复现并守住「电脑页状态错乱」的竞态：
 *
 * refreshCaps 可能被多个来源并发触发（启动重试、回到前台、配对链接、改设置、
 * 手动点重新检测……）。每次探测都要 ping 电脑，而 ping 最多等 5 秒。
 * 如果一次旧的探测（电脑关机时发起、 ping 慢）和一次新的探测（电脑回来后发起、
 * ping 快）重叠，旧的那次虽然结果已经过期，却可能后完成并覆盖新的状态，
 * 于是界面在「已在线」之后又倒退回「连不上 / 检测中」。
 *
 * 这里用可控的 gate 精确制造「旧探测慢、新探测快」的交错，验证：
 * 无论完成顺序如何，最终状态都必须反映最后一次发起的探测。
 */

const INFO = {
  name: 'E2E 测试机',
  os: 'Windows 11',
  version: '0.1.0',
  shell: 'bash',
  caps: { exec: true, read: true, write: true, screenshot: true },
  roots: ['D:\\work'],
};

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** 造一个只有 computer 一项能力的控制器，computer.status 的开合由调用方控制 */
function controllerWithComputerStatus(statusImpl) {
  const app = new AppController();
  const cap = { id: 'computer', title: '电脑', desc: '', tools: [], status: statusImpl };
  const settings = normalizeSettings({
    computer: { baseUrl: 'http://192.168.1.8:7797', token: 'tokentokentoken', name: INFO.name },
  });
  app.store.set({ caps: [cap], settings });
  return app;
}

test('并发探测：旧探测的过期结果不得覆盖新探测的结果', async () => {
  const slow = deferred();
  let call = 0;
  const app = controllerWithComputerStatus(async () => {
    call++;
    if (call === 1) {
      // 旧探测：电脑还关着，ping 卡住，稍后带「连不上」回来
      await slow.promise;
      return { available: false, detail: '连不上', reason: '电脑在 5 秒内没有及时回应。' };
    }
    // 新探测：电脑已回来，ping 立刻成功
    return { available: true, detail: `已连接 ${INFO.name} · ${INFO.os}`, info: INFO };
  });

  const old = app.refreshCaps(); // 旧探测发起，卡在 ping
  await new Promise((r) => setTimeout(r, 0)); // 让旧探测进入 status()
  assert.equal(call, 1, '旧探测已进入 ping');

  const fresh = app.refreshCaps(); // 新探测发起（电脑回来了）
  await fresh; // 新探测先完成：此刻界面应显示在线
  assert.equal(app.state.computerInfo?.name, INFO.name, '新探测完成后应显示在线');

  slow.resolve(); // 旧探测这才带着「连不上」醒来
  await old;

  // 关键断言：旧探测即使后完成，也不能把已经在线的状态倒退回「连不上」
  assert.equal(app.state.computerInfo?.name, INFO.name, '旧探测的过期结果不得覆盖新状态');
  assert.equal(app.state.capStatus.computer.available, true, '最终状态必须反映最新探测');
});

test('并发探测：最新的三次探测交错完成时，以最后一次发起的为准', async () => {
  const gates = [deferred(), deferred(), deferred()];
  let call = 0;
  const app = controllerWithComputerStatus(async () => {
    const idx = call++;
    await gates[idx].promise;
    // name 保持一致，避免末尾 updateSettings 因改名又连锁触发新一轮探测，干扰本次断言
    return { available: true, detail: `第 ${idx} 次`, info: INFO };
  });

  const p0 = app.refreshCaps();
  await new Promise((r) => setTimeout(r, 0));
  const p1 = app.refreshCaps();
  await new Promise((r) => setTimeout(r, 0));
  const p2 = app.refreshCaps();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(call, 3);

  // 故意乱序完成：先完成最新的第 2 次，再完成最旧的第 0、1 次
  gates[2].resolve();
  await p2;
  gates[0].resolve();
  await p0;
  gates[1].resolve();
  await p1;

  assert.equal(app.state.capStatus.computer.detail, '第 2 次', '以最后一次发起的探测为准');
});

test('回填电脑名字不触发新一轮探测，不会用「连不上」覆盖刚连上的「在线」', async () => {
  // 真实端到端暴露的链条：电脑回来后探测成功（name 从空回填成「新电脑」），
  // 若 name 变化也算「电脑配置变了」，就会再发一轮探测；这轮恰好赶上伴生服务
  // 刚重启、瞬时 fetch failed，于是用「连不上」覆盖了刚写入的「在线」。
  let call = 0;
  const app = controllerWithComputerStatus(async () => {
    return call++ === 0
      ? { available: true, detail: '已连接', info: INFO }
      : { available: false, detail: '连不上', reason: '网络请求失败：fetch failed' };
  });
  // 从「名字还没回填」的状态开始
  app.store.set({ settings: normalizeSettings({ computer: { baseUrl: 'http://192.168.1.8:7797', token: 'tok', name: '' } }) });

  await app.refreshCaps();
  await new Promise((r) => setTimeout(r, 30)); // 给可能连锁触发的探测留出时间

  assert.equal(call, 1, '探测成功后回填名字，不应再发起第二轮探测');
  assert.equal(app.state.computerInfo?.name, INFO.name, '最终应保持在线');
  assert.equal(app.state.capStatus.computer.available, true, '在线状态不应被「连不上」覆盖');
});

test('改地址或令牌仍会重新探测', async () => {
  let call = 0;
  const app = controllerWithComputerStatus(async () => {
    call++;
    return { available: true, detail: 'ok', info: INFO };
  });
  await app.refreshCaps();
  assert.equal(call, 1);
  app.updateSettings({ computer: { ...app.state.settings.computer, token: '新令牌' } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(call, 2, '令牌变化必须重新探测');
});

test('并发探测：capsRefreshing 在全部探测结束后归位', async () => {
  const gate = deferred();
  let call = 0;
  const app = controllerWithComputerStatus(async () => {
    if (call++ === 0) await gate.promise;
    return { available: true, detail: 'ok', info: INFO };
  });

  const p0 = app.refreshCaps();
  await new Promise((r) => setTimeout(r, 0));
  const p1 = app.refreshCaps();
  await p1;
  // p0 还没结束，仍在检测中
  assert.equal(app.state.capsRefreshing, true, '还有探测在跑时应保持检测中');
  gate.resolve();
  await p0;
  assert.equal(app.state.capsRefreshing, false, '全部探测结束后应归位');
});
