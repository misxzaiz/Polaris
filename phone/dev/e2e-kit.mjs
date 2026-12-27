/**
 * 端到端测试共用的小件。
 *
 * 桌面（无头 Chrome + 开发桥）和 Android（模拟器里真正的壳）两套脚本都用它，
 * 保证两边走的是同一种操作、同一套断言。断言的都是用户真正看得到的东西。
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 向系统要一个此刻空闲的 TCP 端口：给测试里需要「停掉再原样启动」的服务用 */
export async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** 界面上稳定的定位符。 */
export const S = {
  sheet: '.pp-sheet',
  sheetClose: '.pp-sheet [aria-label="关闭"]',
  back: '[aria-label="返回"]',
  drawerButton: '[aria-label="会话列表"]',
  drawer: '.pp-drawer',
  capsButton: '[aria-label="设置"]',
  addAttachment: '[aria-label="添加附件"]',
  composer: '.pp-composer',
  textarea: '.pp-composer textarea',
  sendButton: '[aria-label="发送"]',
  stopButton: '[aria-label="停止"]',
  tab: (t) => ({ text: t, exact: true, sel: '.pp-tab' }),
  provider: {
    name: '.pp-sheet [name="pp-name"]',
    base: '.pp-sheet [name="pp-baseurl"]',
    key: '.pp-sheet [name="pp-apikey"]',
    model: '.pp-sheet [name="pp-model"]',
    vision: '.pp-sheet [role="switch"]',
  },
  computer: {
    url: '[name="pp-computer-url"]',
    token: '[name="pp-computer-token"]',
  },
};

/** 在步骤里抛出它表示「这台设备上没法验证」，记录为跳过，不算通过也不算失败。 */
export class Skip extends Error {}

/** 一步一步执行，记录通过与否；失败时截一张图再停下。 */
export function createRunner({ shotDir, withShots, getPage }) {
  const results = [];
  const shot = (name) => (withShots ? getPage()?.screenshot(path.join(shotDir, name)).catch(() => {}) : Promise.resolve());

  async function step(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`✔ ${name}（${Date.now() - t0} ms）`);
    } catch (e) {
      if (e instanceof Skip) {
        results.push({ name, ok: true, skipped: true });
        console.log(`－ ${name}（跳过：${e.message}）`);
        return;
      }
      results.push({ name, ok: false });
      console.log(`✖ ${name}\n    ${String(e.message).split('\n').join('\n    ')}`);
      if (withShots) await getPage()?.screenshot(path.join(shotDir, `FAIL-${results.length}.png`)).catch(() => {});
      throw e;
    }
  }

  function summary(label) {
    const passed = results.filter((r) => r.ok && !r.skipped).length;
    const skipped = results.filter((r) => r.skipped).length;
    const allOk = results.every((r) => r.ok);
    console.log(`\n${label}：通过 ${passed}，跳过 ${skipped}，共 ${results.length} 步${withShots ? `，截图在 ${shotDir}` : ''}`);
    return allOk;
  }

  return { step, summary, shot, results };
}

/** 对页面的一组操作与读取。 */
export function pageHelpers(P) {
  const bodyText = () => P.evaluate(() => document.body.innerText);
  const sheetText = () => P.evaluate(() => `${document.querySelector('.pp-sheet')?.innerText ?? ''}\n${document.querySelector('.pp-sheet-foot')?.innerText ?? ''}`);

  const send = async (text) => {
    await P.type(S.textarea, text);
    // 发送一生效，输入框立刻被清空 —— 以此确认点击到位（偶尔落空就重点）
    await clickUntil(P, S.sendButton, () => !document.querySelector('.pp-composer textarea')?.value, { timeoutMs: 1200 });
    // 消息先落盘、这一轮才开始，中间有一小段空档：等到停止按钮出现，后面的「等结束」才有意义。
    // 等不到也算了：回复极短时可能已经结束，或者根本没开始 —— 后面的断言会说明是哪种。
    try {
      await P.waitFor(() => !!document.querySelector('[aria-label="停止"]'), { timeoutMs: 4000, intervalMs: 50 });
    } catch (e) {
      if (/页面内执行出错/.test(String(e.message))) throw e;
      // 见上
    }
  };

  /** 这一轮回复彻底结束：停止按钮消失。返回是否在限定时间内结束。 */
  const waitDone = () =>
    P.evaluate(
      () =>
        new Promise((resolve) => {
          const t0 = Date.now();
          const tick = () => {
            if (!document.querySelector('[aria-label="停止"]')) return resolve(true);
            if (Date.now() - t0 > 30000) return resolve(false);
            setTimeout(tick, 120);
          };
          tick();
        }),
    );

  const lastAssistant = () =>
    P.evaluate(() => {
      const el = [...document.querySelectorAll('.pp-msg-assistant')].at(-1);
      return el ? { text: el.innerText, html: el.innerHTML } : { text: '', html: '' };
    });

  const toolCards = async () => {
    // 思考过程已并入统一折叠过程组：若最后一条消息的工具组处于折叠态，先展开再读取工具卡
    const collapsed = await P.evaluate(() => {
      const last = [...document.querySelectorAll('.pp-msg-assistant')].at(-1);
      if (!last) return false;
      if (last.querySelectorAll('.pp-tool').length > 0) return false;
      const bar = last.querySelector('.pp-group-summary');
      if (!bar) return false;
      bar.click();
      return true;
    });
    if (collapsed) await sleep(60);
    return P.evaluate(() =>
      [...[...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelectorAll('.pp-tool') ?? []].map((t) => ({
        cls: t.className,
        label: t.querySelector('.pp-tool-label')?.textContent ?? '',
        summary: t.querySelector('.pp-tool-summary')?.textContent ?? '',
        status: t.querySelector('.pp-tool-status')?.textContent ?? '',
      })),
    );
  };

  const waitApproval = async () => {
    await P.waitFor('.pp-approval');
    return P.evaluate(() => document.querySelector('.pp-approval').innerText);
  };

  return { bodyText, sheetText, send, waitDone, lastAssistant, toolCards, waitApproval };
}

/**
 * 点一个控件，并等到「点了之后应该马上出现的状态」；没出现就再点。
 * 用坐标模拟的点击偶尔会落空（Android 上软键盘弹出/收起会让布局瞬间位移），重点过会打印出来，
 * 免得把时灵时不灵的问题悄悄盖住。
 */
export async function clickUntil(P, spec, condition, { tries = 3, timeoutMs = 1500 } = {}) {
  for (let i = 1; i <= tries; i++) {
    try {
      await P.click(spec);
    } catch (e) {
      // 重试时元素可能已被上一次点击消费掉（比如点「设置」进了设置页，按钮随之隐藏）：
      // 先看条件是否已经满足，满足了就算成功
      if (await P.waitFor(condition, { timeoutMs: 300 }).then(() => true, () => false)) return;
      if (i === tries) throw e;
    }
    try {
      await P.waitFor(condition, { timeoutMs });
      if (i > 1) console.log(`  （「${typeof spec === 'string' ? spec : spec.text}」点了 ${i} 次才生效）`);
      return;
    } catch (e) {
      // 判断条件自己在页面里执行出错，是测试写错了（多半是引用了脚本侧的变量）：直接报出来，不要当成点击落空去重试
      if (/页面内执行出错/.test(String(e.message))) throw e;
      await sleep(200);
    }
  }
  throw new Error(`点了 ${tries} 次「${typeof spec === 'string' ? spec : spec.text}」都没有出现预期的结果`);
}

const SETTINGS_ENTRY_MAP = {
  模型服务: 'models',
  models: 'models',
  提示词: 'prompts',
  prompts: 'prompts',
  行为: 'behavior',
  对话行为: 'behavior',
  behavior: 'behavior',
  能力: 'capabilities',
  capabilities: 'capabilities',
  服务: 'services',
  外部服务: 'services',
  services: 'services',
  电脑: 'computer',
  computer: 'computer',
  插件: 'plugins',
  plugins: 'plugins',
  通用: 'appearance',
  外观: 'appearance',
  appearance: 'appearance',
  数据: 'data',
  data: 'data',
  高级: 'advanced',
  advanced: 'advanced',
  关于: 'about',
  about: 'about',
};

/** 几个跨页面复用的操作流程。 */
export const flows = {
  async openSettings(P, tab) {
    const inSettings = await P.evaluate(() => !!document.querySelector('[data-testid="settings-screen"]'));
    if (!inSettings) {
      // 设置页是懒加载 chunk，冷启动首开可能要好几秒：这里条件达成窗口放宽到 12 秒，
      // 否则点进去后按钮被隐藏、重试再也找不到，误报「找不到可点击元素」
      await clickUntil(P, S.capsButton, () => !!document.querySelector('[data-testid="settings-screen"]'), { tries: 3, timeoutMs: 4000 });
      await P.waitFor(() => !!document.querySelector('[data-testid="settings-screen"]'), { timeoutMs: 8000 });
    }
    if (!tab) return;
    const id = SETTINGS_ENTRY_MAP[tab] ?? tab;
    const onHome = await P.evaluate(() => !!document.querySelector('[data-testid="settings-home"]'));
    if (!onHome) {
      const hasAllBtn = await P.evaluate(() => [...document.querySelectorAll('header button')].some((b) => b.textContent?.trim() === '全部设置'));
      if (hasAllBtn) {
        await clickUntil(P, { text: '全部设置', exact: true, root: 'header' }, () => !!document.querySelector('[data-testid="settings-home"]'));
      } else {
        await clickUntil(P, '[aria-label="返回设置首页"]', () => !!document.querySelector('[data-testid="settings-home"]'));
      }
    }
    await P.click(`[data-testid="settings-entry-${id}"]`);
    await P.waitFor(() => !document.querySelector('[data-testid="settings-home"]'), { timeoutMs: 4000 });
  },

  async backToChat(P) {
    for (let i = 0; i < 3; i++) {
      if (await P.evaluate(() => !!document.querySelector('.pp-composer'))) return;
      const hasSubBack = await P.evaluate(() => !!document.querySelector('[aria-label="返回设置首页"]'));
      if (hasSubBack) await P.click('[aria-label="返回设置首页"]');
      else await P.click(S.back);
      await sleep(120);
    }
    await P.waitFor(S.composer);
  },

  /** 填写模型服务表单（表单须已打开），点「测试连接」并等它出结果。 */
  async fillProvider(P, { name, url, key, model }) {
    await P.type(S.provider.name, name);
    await P.type(S.provider.base, url);
    await P.type(S.provider.key, key);
    await P.type(S.provider.model, model);
    // 「添加」把模型名收进列表（b16365a5 多 Key 池改版后 sheet 里的 [role=switch] 是
    // 「启用此供应商」，不再是模型的看图开关；开关藏进模型卡详情，这里不再去点它）
    // sheet 里有两个「添加」（API Key 的「+ 添加 Key」不含二字，但 Key 池另有一个禁用的「添加」）：
    // 精确匹配第 1 个可点的（模型输入旁那个）
    await clickUntil(P, { text: '添加', exact: true, root: '.pp-sheet', index: 1 }, () => /模型列表（[1-9]/.test(document.querySelector('.pp-sheet')?.innerText ?? ''), { tries: 4, timeoutMs: 1500 });
    // 点下去按钮会立刻变成「测试中…」，以此确认点击生效；结果要等网络往返，另行等待
    await clickUntil(P, { text: '测试连接' }, () => /测试中…/.test(document.querySelector('.pp-sheet')?.innerText ?? ''), { tries: 4, timeoutMs: 2500 });
    await P.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const t0 = Date.now();
          const tick = () => {
            const text = document.querySelector('.pp-sheet')?.innerText ?? '';
            if (text.includes('连接正常')) return resolve(true);
            if (/连接失败|模型服务返回|网络请求失败|请求超时|连不上/.test(text) || Date.now() - t0 > 20000) {
              return reject(new Error(`测试连接结果不对：${text.slice(0, 200)}`));
            }
            setTimeout(tick, 100);
          };
          tick();
        }),
    );
  },

  async saveSheet(P) {
    await clickUntil(P, { text: '保存', exact: true }, () => !document.querySelector('.pp-sheet'), { timeoutMs: 2500 });
  },

  /** 在设置里把电脑接上：填地址与令牌 → 保存并测试 → 等到「已连接」。 */
  async connectComputer(P, { url, token }) {
    await flows.openSettings(P, 'computer');
    await P.type(S.computer.url, url);
    await P.type(S.computer.token, token);
    await clickUntil(P, { text: '保存并测试连接' }, () => /连接中…|已连接「|连不上|失败/.test(document.body.innerText));
    await P.waitFor(() => document.body.innerText.includes('已连接「'), { timeoutMs: 25000 });
  },

  /**
   * 电脑关机（把伴生服务停掉）。调用前应用停在「电脑」设置页、电脑在线；comp 之后要能原样重启。
   * 返回时电脑已经「重新开机」，但界面还不知道——屏幕上应如实写着「连不上电脑」和原因。
   */
  async computerGoesOffline(P, comp) {
    await comp.stop();
    try {
      await clickUntil(P, '[aria-label="重新检测"]', () => document.body.innerText.includes('连不上电脑'), { timeoutMs: 9000 });
    } finally {
      await comp.start();
    }
    const text = await P.evaluate(() => document.body.innerText);
    // 光说「连不上」不够：是没回应、连不到地址，还是令牌不对，该查的东西完全不同
    assert.match(text, /连不上电脑[\s\S]*?(连不上电脑（|连不上对方|没有及时回应|没有运行电脑伴生服务|令牌不正确)/);
    assert.match(text, /重新检测/, '连不上时也要能重新检测');
    assert.match(text, /断开连接/, '连不上时也要能断开连接');
  },

  /** 电脑回来之后点「重新检测」，应恢复在线（name 是这台电脑的名字） */
  async computerBackOnline(P, name) {
    // 等「名字」和「在线」同时出现：只看名字可能在旧状态残留的那一帧命中，
    // 断言时又已经退回「连不上」，造成假失败。要的是恢复在线这个稳定态。
    await clickUntil(P, { text: '重新检测' }, () => {
      const t = document.body.innerText;
      return t.includes(name) && t.includes('在线');
    }, { timeoutMs: 9000 });
    assert.match(await P.evaluate(() => document.body.innerText), /在线/);
  },
};
