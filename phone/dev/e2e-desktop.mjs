/**
 * 桌面端端到端测试。
 *
 * 自己拉起 mock 模型 + Vite 开发服务器（带桌面桥）+ 电脑伴生服务 + 无头 Chrome，
 * 然后在 390×844 的手机视口里把整个 App 走一遍。不依赖任何外部服务和 Key。
 *
 *   node dev/e2e-desktop.mjs            跑全部
 *   node dev/e2e-desktop.mjs --shots    同时把关键步骤截图存到 .e2e/
 *
 * 断言的是用户真正能看到的东西：界面文字、卡片状态、电脑磁盘上真实出现的文件。
 * 同一套流程在 Android 模拟器上还会再跑一遍（dev/e2e-android.mjs）。
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createMockModel } from './mock-model.mjs';
import { createCompanion } from '../computer/companion.mjs';
import { launchChrome } from './cdp.mjs';
import { S, clickUntil, createRunner, flows, freePort, pageHelpers, sleep } from './e2e-kit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, '.e2e');
const WITH_SHOTS = process.argv.includes('--shots');
const TOKEN = 'e2e_computer_token_01';

let vite;
let mock;
let comp;
let chrome;
let pcDir;

const { step, summary, shot } = createRunner({ shotDir: SHOTS, withShots: WITH_SHOTS, getPage: () => chrome?.page });

try {
  // ---------- 联调环境 ----------
  mock = createMockModel({ delayMs: 2, chunkBytes: 96, slowMs: 40 });
  await mock.start(0, '127.0.0.1');
  const modelUrl = `http://127.0.0.1:${mock.server.address().port}/v1`;

  pcDir = await mkdtemp(path.join(tmpdir(), 'polaris-phone-pc-'));
  await mkdir(path.join(pcDir, '子目录'));
  await writeFile(path.join(pcDir, 'notes.txt'), '这是电脑上的一个测试文件', 'utf8');
  // 端口先定下来：后面有一步要「把电脑关掉再原样开机」，重启后必须还在同一个端口
  comp = await createCompanion({ token: TOKEN, allow: [pcDir], name: 'E2E 测试机', port: await freePort(), host: '127.0.0.1' });
  const compAddr = await comp.start();

  vite = await createViteServer({ root: ROOT, logLevel: 'error', server: { host: '127.0.0.1', port: 5190, strictPort: false, hmr: false } });
  await vite.listen();
  const appUrl = vite.resolvedUrls.local[0];

  if (WITH_SHOTS) await rm(SHOTS, { recursive: true, force: true });

  chrome = await launchChrome({ width: 390, height: 844 });
  const P = chrome.page;
  const { bodyText, sheetText, send, waitDone, lastAssistant, toolCards, waitApproval } = pageHelpers(P);

  /** 模型最近一次收到的工具结果：证明工具真的执行了，而且结果确实送回了模型 */
  const lastToolResult = () => {
    for (let i = mock.state.requests.length - 1; i >= 0; i--) {
      const tools = mock.state.requests[i].messages.filter((m) => m.role === 'tool');
      if (tools.length) return String(tools.at(-1).content);
    }
    return '';
  };

  /** 点击匹配到的最后一个元素（多轮对话后裸选择器会点到前面历史消息里的旧元素） */
  const clickLast = async (sel) => {
    const ok = await P.evaluate((s) => {
      document.querySelectorAll('[data-e2e-last]').forEach((e) => e.removeAttribute('data-e2e-last'));
      const el = [...document.querySelectorAll(s)].at(-1);
      if (!el) return false;
      el.setAttribute('data-e2e-last', '1');
      return true;
    }, sel);
    assert.ok(ok, `找不到最后一个元素：${sel}`);
    await P.click('[data-e2e-last="1"]');
  };

  await P.goto(appUrl);
  await P.waitFor('.pp-empty');

  await step('首屏：极简纯净空状态 + 开场建议（默认无双悬浮球/无2×2大卡片/无角标）', async () => {
    assert.match(await bodyText(), /有什么可以帮你/);
    assert.ok(!(await bodyText()).includes('在电脑上执行'));
    const clean = await P.evaluate(() => ({
      orbs: document.querySelectorAll('.pp-forb-ball').length,
      emptyCards: document.querySelectorAll('.pp-empty-card').length,
      topbarBadges: document.querySelectorAll('.pp-panel-badge').length,
      preset: document.documentElement.dataset.preset,
    }));
    assert.equal(clean.orbs, 0, '极简默认态不应出现双悬浮球');
    assert.equal(clean.emptyCards, 0, '极简默认态不应出现 2×2 能力大卡片');
    assert.equal(clean.topbarBadges, 0, '极简默认态不应出现顶栏数字角标');
    assert.equal(clean.preset, 'minimal');
    await shot('01-empty.png');
  });

  await step('没配模型时点建议：提示并自动跳到「模型服务」', async () => {
    await P.click({ text: '现在几点了' });
    await P.waitFor(() => document.body.innerText.includes('还没有配置模型服务'));
    await P.waitFor(() => document.body.innerText.includes('添加模型服务'), { timeoutMs: 5000 });
    assert.match(await bodyText(), /添加模型服务/);
  });

  await step('添加模型服务：填写 → 测试连接 → 保存', async () => {
    await P.click({ text: '添加模型服务' });
    await P.waitFor(S.sheet);
    const t = await sheetText();
    assert.match(t, /^添加模型服务/, '新增时标题应该是「添加」');
    // 12-20 起 ProviderSheet 正文含「保留配置不删除」提示文案，须查删除按钮本体而非全文匹配
    assert.ok(!(await P.evaluate(() => !!document.querySelector('.pp-sheet-foot .pp-btn-danger'))), '新增时不应该出现删除按钮');
    assert.ok(!(await P.evaluate(() => !!document.querySelector('.pp-toast'))), '弹层打开后，之前的提示条应该让位');
    await flows.fillProvider(P, { name: 'Mock', url: modelUrl, key: 'mock-key', model: 'mock-small' });
    await shot('02-provider.png');
    await flows.saveSheet(P);
    const all = await bodyText();
    assert.match(all, /Mock/);
    assert.match(all, /127\.0\.0\.1[\s\S]*?mock-small/);
  });

  await step('连接电脑：填地址与令牌 → 保存并测试 → 显示电脑信息', async () => {
    await flows.connectComputer(P, { url: `http://127.0.0.1:${compAddr.port}`, token: TOKEN });
    const t = await bodyText();
    assert.match(t, /已连接「E2E 测试机」/);
    assert.match(t, /E2E 测试机[\s\S]*?Windows/);
    assert.match(t, /可读写目录/);
  });

  await step('能力页：手机能力与电脑并列成卡片，电脑显示已连接', async () => {
    await flows.openSettings(P, 'capabilities');
    // 手机/电脑能力 8 张 + 扩展内置能力 5 张 + 生活能力 3 张（记账/翻译/建议池）= 16+ 张
    await P.waitFor(() => document.querySelectorAll('.pp-cap').length >= 16, { timeoutMs: 8000 });
    const t = await bodyText();
    for (const name of ['剪贴板', '通知', '设备', '定位', '语音', '网页', '时间', '电脑', 'HTML 预览与应用', '地图与地铁出行', '画图与动态画廊', '交互表单与确认卡', 'AI 自主控制与热部署', '日常记账', '多语翻译', '开场建议池']) {
      assert.ok(t.includes(name), `缺少能力卡片：${name}`);
    }
    assert.match(t, /已连接 E2E 测试机 · Windows/);
    // f82965bb 起文案改为「电脑专注模式与演播台会话会自动临时直出对应专属工具」
    assert.match(t, /电脑专注模式与演播台会话会自动临时直出对应专属工具/);
    await shot('03-capabilities.png');
  });

  await step('回到对话：开场建议里出现了电脑，且主屏顶部无冗余电脑状态条', async () => {
    await flows.backToChat(P);
    await P.waitFor('.pp-empty');
    assert.ok((await bodyText()).includes('在电脑上执行'));
    const compBarCount = await P.evaluate(() => document.querySelectorAll('.pp-comp-bar').length);
    assert.equal(compBarCount, 0, '连接电脑后主屏顶部不应出现电脑状态条');
  });

  await step('独立对话：流式输出 + Markdown 渲染（表格/代码/列表/转义）', async () => {
    await send('你好，介绍一下你自己');
    await P.waitFor('.pp-cursor');
    await shot('04-streaming.png');
    assert.ok(await waitDone(), '回复应该在限定时间内结束');
    const a = await lastAssistant();
    assert.match(a.text, /你好，这是 Mock 模型 ?的回复/);
    assert.ok(a.html.includes('<table class="md-table"'), '表格');
    assert.ok(a.html.includes('<pre class="md-code"'), '代码块');
    // 代码块里的 code 不该套上行内代码的浅色底（浅底衬浅字会看不清）
    assert.equal(await P.evaluate(() => getComputedStyle(document.querySelector('.md-code code')).backgroundColor), 'rgba(0, 0, 0, 0)', '代码块内的 code 不应有自己的底色');
    assert.ok(a.html.includes('<strong>Mock 模型</strong>'), '粗体');
    // 1eddb887 起非流式整段渲染带块锚点，<li data-li="0"> 形态；断言改查 class 化的 md-list 与 li 元素本体
    assert.ok(a.html.includes('<ul class="md-list"'), '列表');
    assert.ok(a.html.includes('&lt;b&gt;'), '模型输出里的原始 HTML 被转义');
    assert.ok(!a.html.includes('<b>'));
    assert.equal(await P.evaluate(() => document.querySelector('.pp-title').textContent), '你好，介绍一下你自己');
  });

  await step('手机能力：AI 写入剪贴板（工具卡完成）', async () => {
    await send('#call clipboard_write {"text":"来自手机的剪贴板"}');
    await P.waitFor('.pp-tool-row');
    assert.ok(await waitDone());
    const cards = await toolCards();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].label, '写入剪贴板');
    assert.equal(cards[0].summary, '来自手机的剪贴板');
    assert.ok(cards[0].cls.includes('pp-tool-done'));
    assert.match((await lastAssistant()).text, /已写入剪贴板/);
  });

  await step('手机能力：AI 读回剪贴板', async () => {
    await send('#call clipboard_read {}');
    assert.ok(await waitDone());
    assert.equal((await toolCards())[0].label, '读取剪贴板');
    assert.match((await lastAssistant()).text, /来自手机的剪贴板/);
  });

  await step('手机能力：定位', async () => {
    await send('#call location_get {}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /纬度 22\.5431，经度 114\.0579/);
    assert.equal((await toolCards())[0].label, '获取位置');
  });

  await step('电脑能力：执行命令先弹确认，允许后在电脑上真实执行', async () => {
    await send('#call computer_exec {"cmd":"echo hello-from-phone"}');
    const approval = await waitApproval();
    assert.ok(approval.includes('echo hello-from-phone'));
    await shot('05-approval.png');
    await P.click({ text: '允许', exact: true });
    assert.ok(await waitDone());
    const cards = await toolCards();
    assert.ok(cards.at(-1).cls.includes('pp-tool-done'), JSON.stringify(cards.at(-1)));
    assert.equal(cards.at(-1).label, '电脑上执行命令');
    const a = await lastAssistant();
    assert.match(a.text, /退出码 0/);
    assert.match(a.text, /hello-from-phone/);
  });

  await step('电脑能力：用户拒绝时不执行，并如实告知', async () => {
    await send('#call computer_exec {"cmd":"echo should-not-run"}');
    await waitApproval();
    await P.click({ text: '拒绝', exact: true });
    assert.ok(await waitDone());
    const cards = await toolCards();
    assert.ok(cards.at(-1).cls.includes('pp-tool-denied'));
    assert.match((await lastAssistant()).text, /用户拒绝/);
  });

  await step('电脑能力：写文件、读文件、列目录（写文件真实落在电脑磁盘上）', async () => {
    const target = path.join(pcDir, 'from-phone.txt');
    await send(`#call computer_write ${JSON.stringify({ path: target, content: '手机写来的内容' })}`);
    await waitApproval();
    await P.click({ text: '允许', exact: true });
    assert.ok(await waitDone());
    assert.equal(await readFile(target, 'utf8'), '手机写来的内容');

    await send(`#call computer_read ${JSON.stringify({ path: path.join(pcDir, 'notes.txt') })}`);
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /这是电脑上的一个测试文件/, '读到的文件正文要送回模型');
    assert.equal((await toolCards()).length, 1, '读文件不需要确认');

    await send(`#call computer_list ${JSON.stringify({ path: pcDir })}`);
    assert.ok(await waitDone());
    const listed = lastToolResult();
    assert.match(listed, /notes\.txt/);
    assert.match(listed, /from-phone\.txt/);
    assert.match(listed, /子目录/);
  });

  await step('v2.1.1 方案 B：工具前过渡语与思考全部收进过程折叠条，最终正文独占下方清爽呈现', async () => {
    await send('#call clipboard_read {}');
    assert.ok(await waitDone());
    // 方案 B：最终正文之前的所有过渡语、思考与工具收进 .pp-group-summary，位于最终 .pp-body 上方；且折叠态不外露 .pp-reasoning 或工具前过渡语
    const check = await P.evaluate(() => {
      const last = [...document.querySelectorAll('.pp-msg-assistant')].at(-1);
      const bodies = [...(last?.querySelectorAll('.pp-body') ?? [])];
      const proc = last?.querySelector('.pp-group-summary');
      const exposedReasoning = last?.querySelectorAll('.pp-reasoning').length ?? 0;
      const bodyText = bodies.map((b) => b.textContent ?? '').join('');
      const order =
        proc && bodies[0]
          ? proc.compareDocumentPosition(bodies[0]) & Node.DOCUMENT_POSITION_FOLLOWING
            ? 'process-before-final-body'
            : 'wrong'
          : 'missing';
      return { order, bodyCount: bodies.length, exposedReasoning, hasPreToolFiller: bodyText.includes('我需要先调用工具') };
    });
    assert.equal(check.order, 'process-before-final-body', `过程折叠条应在最终正文上方：${JSON.stringify(check)}`);
    assert.equal(check.bodyCount, 1, '最终答复外不应再散落工具前过渡语正文');
    assert.equal(check.exposedReasoning, 0, '折叠态下思考过程不应单独外露');
    assert.equal(check.hasPreToolFiller, false, '工具前过渡语「我需要先调用工具」应被折叠进过程组');
  });

  await step('v0.2 工具卡自动折叠：执行完收成一行摘要，点开能看详情', async () => {
    // 思考过程已一并折进过程汇总条：若当前在汇总条折叠态，先展开过程组再验单条工具卡默认折叠
    const hasSummary = await P.evaluate(() => !![...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-group-summary'));
    if (hasSummary) {
      await clickLast('.pp-group-summary');
      await P.waitFor(() => ([...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelectorAll('.pp-tool').length ?? 0) >= 1);
    }
    const collapsed = await P.evaluate(() => {
      const card = [...document.querySelectorAll('.pp-tool')].at(-1);
      return { open: card?.querySelector('.pp-tool-row')?.getAttribute('aria-expanded'), detail: !!card?.querySelector('.pp-tool-detail') };
    });
    assert.equal(collapsed.open, 'false', '执行完的工具卡默认折叠');
    assert.equal(collapsed.detail, false, '折叠时不渲染详情');
    await clickLast('.pp-tool-row');
    await P.waitFor(() => !![...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-tool-detail'));
  });

  await step('v1.0.1 工具卡展开：参数折叠块 + 输出复制按钮（此前零测试）', async () => {
    // clipboard_read 参数为空没有参数块；用带参数的 clipboard_write 验证
    await send('#call clipboard_write {"text":"参数折叠验证内容"}');
    assert.ok(await waitDone());
    const hasSummary = await P.evaluate(() => !![...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-group-summary'));
    if (hasSummary) {
      await clickLast('.pp-group-summary');
      await P.waitFor(() => ([...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelectorAll('.pp-tool').length ?? 0) >= 1);
    }
    const last = () => P.evaluate(() => {
      const card = [...document.querySelectorAll('.pp-tool')].at(-1);
      return { toggle: !!card?.querySelector('.pp-args-toggle'), open: card?.querySelector('.pp-args-toggle')?.getAttribute('aria-expanded'), output: !!card?.querySelector('.pp-out-copy') };
    });
    // 工具卡折叠态：先点开最后一张卡片，参数折叠块才渲染
    let c = await last();
    if (!c.toggle) {
      await clickLast('.pp-tool-row');
      await P.waitFor(() => !![...document.querySelectorAll('.pp-tool')].at(-1)?.querySelector('.pp-args-toggle'));
      c = await last();
    }
    assert.ok(c.toggle, '参数折叠块要存在');
    assert.equal(c.open, 'false', '参数默认折叠');
    assert.ok(c.output, '输出要有复制按钮');
    // 点开参数：pretty JSON 出现且含参数值
    await clickLast('.pp-args-toggle');
    await P.waitFor(() => ([...document.querySelectorAll('.pp-tool')].at(-1)?.querySelector('.pp-tool-detail pre')?.textContent ?? '').includes('参数折叠验证内容'));
    await shot('09-args-open.png');
    // 点输出复制按钮：按钮可点并反馈已复制（headless localhost 允许写剪贴板；若环境禁剪贴板也不抛 JS 错）
    await clickLast('.pp-out-copy');
  });

  await step('v1.0.1 思考单行 90 字截断：超长思考取尾部 90 字，展开才看全文', async () => {
    await send('#long-think');
    assert.ok(await waitDone());
    const a = await lastAssistant();
    assert.ok(a.html.includes('pp-reasoning-line'), '折叠态要有单行思考');
    assert.ok(!a.html.includes('pp-reasoning-body'), '未展开时不渲染全文块');
    const lineText = await P.evaluate(() => [...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-reasoning-line')?.textContent ?? '');
    assert.ok(lineText.startsWith('…'), `超长思考折叠行应以省略号开头，实际：${lineText.slice(0, 30)}`);
    assert.match(lineText, /尾部最新结论在这里/, '折叠行要保留尾部最新思考');
    assert.ok(!lineText.includes('开头思考内容'), '折叠行不应含已被截掉的开头');
    assert.ok(lineText.length <= 95, `折叠行长度应 ≤95，实际 ${lineText.length}`);
    await clickLast('.pp-reasoning-head');
    await P.waitFor(() => !![...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-reasoning-body'));
    const fullText = await P.evaluate(() => [...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-reasoning-body')?.textContent ?? '');
    assert.match(fullText, /开头思考内容/, '展开后能看到完整思考');
    await shot('07-reasoning-open.png');
    await clickLast('.pp-reasoning-head');
    await P.waitFor(() => !![...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.querySelector('.pp-reasoning-line'));
  });

  await step('长任务模式：开启后多步工具轮正文保持纯净，不再末尾拼任务摘要', async () => {
    // 打开长任务模式（对话行为与权限）
    await flows.openSettings(P, 'behavior');
    await P.waitFor(() => !!document.querySelector('[aria-label="长任务模式"]'), { timeoutMs: 4000 });
    await P.click('[aria-label="长任务模式"]');
    await flows.backToChat(P);
    await send('#call clipboard_read {}\n#call location_get {}');
    assert.ok(await waitDone());
    const a = await lastAssistant();
    assert.ok(!a.text.includes('任务摘要'), `正文不应拼接冗余任务摘要，实际：${a.text}`);
    await flows.openSettings(P, 'behavior');
    await P.click('[aria-label="长任务模式"]');
    await flows.backToChat(P);
  });

  await step('v0.5/v1.0.1 插件：示例改名+安装→卸载→坏 JSON 与 SSRF 内网地址均被拒', async () => {
    await flows.openSettings(P, '插件');
    const initText = await P.evaluate(() => document.querySelector('.pp-settings-body')?.innerText ?? '');
    assert.match(initText, /货币换算/, '原 countdown 已改名为货币换算');
    assert.ok(!initText.includes('倒数换算'), '旧名「倒数换算」不应再出现');
    await P.click({ text: '安装', exact: true });
    await P.waitFor(() => (document.querySelector('.pp-settings-body')?.innerText ?? '').includes('已安装'), { timeoutMs: 5000 });
    const t = await P.evaluate(() => document.querySelector('.pp-settings-body')?.innerText ?? '');
    assert.match(t, /汇率/, '插件卡片出现');
    assert.match(t, /查汇率/, '工具名可见');
    // 卸载
    await P.click('[aria-label="卸载插件 汇率"]');
    await P.waitFor(() => !(document.querySelector('.pp-settings-body')?.innerText ?? '').includes('查汇率'), { timeoutMs: 5000 });
    // 从 JSON 装一个坏的：要被拒绝并给出原因
    await P.type('[aria-label="插件 JSON"]', '{"id":"x","tools":[]}');
    await P.click({ text: '安装插件' });
    await P.waitFor(() => ((document.querySelector('.pp-settings-body')?.innerText ?? '').match(/name 必需|不是合法/) ?? [])[0], { timeoutMs: 4000 });
    // 从 JSON 装一个指向内网的：SSRF 防线在界面上也要拒收
    await P.type('[aria-label="插件 JSON"]', '{"id":"scan","name":"扫描","version":"1.0.0","tools":[{"name":"probe","label":"探测","description":"d","parameters":{"type":"object","properties":{}},"http":{"url":"http://192.168.1.1/admin"}}]}');
    await P.click({ text: '安装插件' });
    await P.waitFor(() => (document.querySelector('.pp-settings-body')?.innerText ?? '').includes('内网'), { timeoutMs: 4000 });
    await flows.backToChat(P);
  });

  await step('v0.3/v2.1.1 思考与工具统一折叠组：思考与多项工具合并成一行汇总条，点开按序回看全部', async () => {
    // 一条消息里连调两个工具 + 思考过程（mock 返回工具后带 reasoning）
    await send('#call clipboard_read {}\n#call location_get {}');
    assert.ok(await waitDone());
    // 思考过程与两个工具已一并收拢为单行汇总条，且折叠态不再单独外露 .pp-reasoning
    const folded = await P.evaluate(() => {
      const last = [...document.querySelectorAll('.pp-msg-assistant')].at(-1);
      const bar = last?.querySelector('.pp-group-summary');
      return {
        summary: bar ? bar.innerText.replace(/\n/g, ' ') : null,
        exposedReasoning: last?.querySelectorAll('.pp-reasoning').length ?? 0,
      };
    });
    assert.ok(folded.summary, '思考与多个工具结束后应有统一汇总条');
    assert.equal(folded.exposedReasoning, 0, '折叠态下思考过程应一并收进汇总条，不单独外露');
    assert.match(folded.summary, /思考与工具调用/);
    assert.match(folded.summary, /全部完成/);
    assert.match(folded.summary, /1 步思考 · 2 项/);
    // 点开汇总条：两张工具卡与思考过程均完整呈现
    await clickLast('.pp-group-summary');
    await P.waitFor(() => {
      const last = [...document.querySelectorAll('.pp-msg-assistant')].at(-1);
      return (last?.querySelectorAll('.pp-tool').length ?? 0) >= 2 && (last?.querySelectorAll('.pp-reasoning').length ?? 0) >= 1;
    });
    await shot('08-tool-group-open.png');
  });

  await step('v0.2 工作区：设置里添加别名，AI 用「别名:相对路径」定位到真实目录', async () => {
    await flows.openSettings(P, '电脑');
    await P.type('[name="pp-ws-name"]', 'ws');
    await P.type('[name="pp-ws-path"]', pcDir);
    await P.click({ text: '添加工作区' });
    await P.waitFor(() => document.body.innerText.includes('ws'), { timeoutMs: 4000 });
    await flows.backToChat(P);
    await send(`#call computer_read ${JSON.stringify({ path: 'ws:notes.txt' })}`);
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /这是电脑上的一个测试文件/, '「别名:相对路径」要解析到真实文件');
  });

  await step('v0.2 审批「允许，之后不再逐条确认」：后续执行不再弹确认', async () => {
    await send('#call computer_exec {"cmd":"echo skip-once"}');
    await waitApproval();
    await P.click({ text: '之后不再逐条确认' });
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /skip-once/);
    // 再执行一次（新的对话轮）：不再有审批卡
    await send('#call computer_exec {"cmd":"echo skip-twice"}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /skip-twice/);
    assert.equal(await P.evaluate(() => !!document.querySelector('.pp-approval')), false, '后续执行不再弹确认');
  });

  await step('v1.0.1 工具卡运行中实时计时：长命令执行期间显示秒数（此前零测试）', async () => {
    // 免审已生效：执行一条 ~1.5s 的命令，实时观测 .pp-tool-live 出现并跳秒
    await send('#call computer_exec {"cmd":"node -e \\"setTimeout(()=>console.log(\'tick-done\'),1600)\\""}');
    await P.waitFor(() => {
      const live = document.querySelector('.pp-tool-live');
      return !!live && /\d+ 秒/.test(live.textContent ?? '');
    }, { timeoutMs: 5000, intervalMs: 80 });
    // 等至少跳到 1 秒（证明 setInterval 真的在走，不是死文字）
    await P.waitFor(() => {
      const live = document.querySelector('.pp-tool-live');
      return !!live && /[1-9]\d* 秒/.test(live.textContent ?? '');
    }, { timeoutMs: 4000, intervalMs: 100 });
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /tick-done/);
  });

  await step('停止：生成途中点停止，立刻停下并保留已输出的内容', async () => {
    await send('#slow');
    await P.waitFor(() => [...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.innerText.includes('这是一段很慢的输出'), { timeoutMs: 20000 });
    const t0 = Date.now();
    await P.click('[aria-label="停止"]');
    await P.waitFor(() => document.body.innerText.includes('已停止'), { timeoutMs: 5000 });
    assert.ok(Date.now() - t0 < 3000, '停止应该立刻生效，而不是等模型说完');
    const a = await lastAssistant();
    assert.match(a.text, /这是一段很慢的输出/, '已经输出的部分要保留');
    assert.ok(a.text.length < 150, `不应该把剩下的内容读完，实际保留了 ${a.text.length} 字`);
    assert.ok(!(await P.evaluate(() => !!document.querySelector('[aria-label="停止"]'))));
    await shot('05b-stopped.png');
  });

  await step('分享接收：别的 App 分享来的文字，原生一通知就立刻领到', async () => {
    await P.evaluate(() => new Promise((resolve) => setTimeout(resolve, 4300))); // 错开正在进行的轮询
    const t0 = Date.now();
    const r = await fetch(new URL('__share', appUrl).href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '分享进来的文字' }) });
    assert.ok(r.ok);
    await P.evaluate(() => window.dispatchEvent(new Event('polaris:host'))); // 原生壳在有新事件时会这样通知页面
    await P.waitFor(() => document.body.innerText.includes('收到分享的文字'), { timeoutMs: 3000 });
    assert.ok(Date.now() - t0 < 2500, '不该等下一次轮询');
    await shot('06-inbox.png');
    await P.click({ text: '加入输入框' });
    await P.waitFor(() => document.querySelector('.pp-composer textarea')?.value === '分享进来的文字');
    assert.ok(!(await bodyText()).includes('收到分享的'), '领取后横幅消失');
  });

  await step('没处理的分享不会丢：刷新后横幅还在；处理过的不再出现', async () => {
    await P.evaluate(() => new Promise((resolve) => setTimeout(resolve, 4300))); // 错开正在进行的轮询
    const r = await fetch(new URL('__share', appUrl).href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '还没来得及处理的分享' }) });
    assert.ok(r.ok);
    await P.evaluate(() => window.dispatchEvent(new Event('polaris:host')));
    await P.waitFor('.pp-inbox');
    // 用户还没点「加入输入框」页面就重载了（比如网页进程崩溃后恢复）
    await P.reload();
    await P.waitFor('.pp-inbox', { timeoutMs: 10000 });
    await P.click({ text: '加入输入框' });
    await P.waitFor(() => document.querySelector('.pp-composer textarea')?.value.endsWith('还没来得及处理的分享'));
    await P.waitFor(() => !document.querySelector('.pp-inbox'));
    // 处理过之后再刷新，就不该再弹了
    await P.reload();
    await P.waitFor(() => document.querySelectorAll('.pp-msg').length >= 1);
    await sleep(1500);
    assert.ok(!(await P.evaluate(() => !!document.querySelector('.pp-inbox'))), '处理过的分享刷新后不该再弹');
  });

  const before = await P.evaluate(() => document.querySelectorAll('.pp-msg').length);

  await step('会话列表：本轮对话成为一个会话', async () => {
    await P.click(S.drawerButton);
    await P.waitFor(S.drawer);
    assert.equal(await P.evaluate(() => document.querySelectorAll('.pp-session').length), 1);
    assert.match(await bodyText(), /你好，介绍一下你自己/);
    await sleep(300); // 等抽屉滑入的动画结束再截图
    await shot('07-drawer.png');
    await P.click({ text: '你好，介绍一下你自己', root: '.pp-session-list' });
    await P.waitFor(() => !document.querySelector('.pp-drawer'));
  });

  await step('编辑已有模型服务：标题是「编辑」、带删除按钮、多模型配置可见', async () => {
    await flows.openSettings(P, '模型服务');
    await P.click('.pp-provider-card [aria-label="编辑"]');
    await P.waitFor(S.sheet);
    const t = await sheetText();
    assert.match(t, /^编辑模型服务/);
    assert.match(t, /删除/);
    assert.match(t, /mock-small/, '多模型列表里应包含已保存的 mock-small');
    await shot('09-edit-provider.png');
    await P.click(S.sheetClose);
    await P.waitFor(() => !document.querySelector('.pp-sheet'));
    await flows.backToChat(P);
  });

  await step('持久化：刷新后会话、模型与电脑配置都还在，处理过的分享不会再弹', async () => {
    await P.reload();
    await P.waitFor(() => document.querySelectorAll('.pp-msg').length >= 1);
    assert.equal(await P.evaluate(() => document.querySelectorAll('.pp-msg').length), before);
    await sleep(1500); // 给「启动后立刻领一次事件」留出时间
    assert.ok(!(await P.evaluate(() => !!document.querySelector('.pp-inbox'))), '刷新后不该把已经处理过的分享再弹一遍');
    await flows.openSettings(P, '电脑');
    await P.waitFor(() => document.body.innerText.includes('E2E 测试机'));
  });

  await step('电脑关机再开机：如实显示「连不上电脑」和原因，回来后一点「重新检测」就恢复', async () => {
    await flows.computerGoesOffline(P, comp);
    await shot('07a-computer-offline.png');
    await flows.computerBackOnline(P, 'E2E 测试机');
    await shot('07b-computer-online.png');
  });

  await step('电脑只是一项能力：断开电脑后，对话照常', async () => {
    await P.click({ text: '断开连接' });
    await P.waitFor(() => document.body.innerText.includes('已断开'));
    await flows.openSettings(P, 'capabilities');
    await P.waitFor(() => /电脑[\s\S]*?未连接/.test(document.querySelector('.pp-cap-list')?.innerText ?? ''), { timeoutMs: 8000 });
    assert.match(await P.evaluate(() => document.querySelector('.pp-cap-list').innerText), /电脑[\s\S]*?未连接/);
    await P.evaluate(() => [...document.querySelectorAll('.pp-cap')].find((n) => n.textContent.startsWith('电脑'))?.scrollIntoView({ block: 'center' }));
    await shot('08-capabilities-disconnected.png');
    await flows.backToChat(P);
    await send('电脑不在时也能聊天');
    assert.ok(await waitDone());
    assert.match((await lastAssistant()).text, /电脑不在时也能聊天/);
  });

  await step('新对话', async () => {
    await P.click(S.drawerButton);
    await P.waitFor(S.drawer);
    await P.click({ text: '新对话', root: '.pp-drawer' });
    await P.waitFor('.pp-empty');
  });

  await step('拍照：从相机入口拍一张，照片进入输入框', async () => {
    await P.click(S.addAttachment);
    await P.click({ text: '拍照', root: '.pp-menu' });
    await P.waitFor('.pp-attach.is-image');
    assert.equal(await P.evaluate(() => document.querySelector('.pp-attach-name').textContent), 'photo-dev.png');
    await shot('10-photo.png');
    await P.click('.pp-attach-x');
    await P.waitFor(() => !document.querySelector('.pp-attach'));
  });

  await step('数据导出：App 里走系统的「保存到…」，默认不带 API Key', async () => {
    await flows.openSettings(P, '数据');
    await P.click({ text: '导出全部数据' });
    await P.waitFor(() => /已导出 \d+ 个会话/.test(document.body.innerText));
    const { data } = await (await fetch(new URL('__saved', appUrl))).json();
    assert.equal(data.length, 1);
    assert.match(data[0].name, /^polaris-phone-\d{4}-\d{2}-\d{2}\.json$/);
    const backup = JSON.parse(data[0].text);
    assert.equal(backup.app, 'polaris-phone');
    assert.ok(backup.sessions.length >= 1);
    assert.equal(backup.settings.providers[0].apiKey, '', '默认不导出 API Key');
    await shot('11-export.png');
  });

  await step('v1.0.1 抽屉导出 Markdown：文件名带会话标题、内容完整落盘（此前零测试）', async () => {
    await flows.backToChat(P);
    await P.click(S.drawerButton);
    await P.waitFor(S.drawer);
    await P.click('[aria-label="会话操作"]');
    await P.waitFor('.pp-sheet');
    await P.click({ text: '导出 Markdown', root: '.pp-sheet' });
    await P.waitFor(() => !document.querySelector('.pp-sheet'), { timeoutMs: 4000 });
    await sleep(300);
    const { data } = await (await fetch(new URL('__saved', appUrl))).json();
    assert.equal(data.length, 2, '应新增一份 Markdown 导出文件');
    const mdFile = data[1];
    assert.match(mdFile.name, /\.md$/, `文件名应为 .md，实际：${mdFile.name}`);
    assert.match(mdFile.text, /^# /, '正文应以会话标题开头');
    assert.match(mdFile.text, /## 🧑 我/);
    assert.match(mdFile.text, /## 🤖 Polaris/);
    await P.click('.pp-drawer [aria-label="关闭"]');
    await P.waitFor(() => !document.querySelector('.pp-drawer'));
  });

  await step('v1.1 精简 6 键输入工具栏 + 会话设置上拉面板 + 上下文用量圆圈', async () => {
    const btns = await P.evaluate(() => {
      const bar = document.querySelector('[data-testid="composer-toolbar"]');
      if (!bar) return [];
      return [...bar.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.textContent?.trim() || '');
    });
    assert.equal(btns.length, 6, `输入工具栏应严格只有 6 个按钮，实际：${JSON.stringify(btns)}`);
    assert.ok(btns.includes('添加附件'));
    assert.ok(btns.includes('开启新会话'));
    assert.ok(btns.includes('会话设置'));
    assert.ok(btns.some((b) => b.startsWith('上下文用量')));
    assert.ok(btns.includes('语音输入'));
    assert.ok(btns.includes('发送'));

    // 打开会话设置上拉面板（精简 2 Tab）并切换至「对话与模式」开启自由模式
    await P.click('[aria-label="会话设置"]');
    await P.waitFor('.pp-sheet');
    assert.match(await sheetText(), /模型与思考[\s\S]*对话与模式/);
    await P.click({ text: '对话与模式', root: '.pp-sheet' });
    await P.click({ text: '自由', root: '.pp-sheet' });
    await shot('12-session-settings.png');
    await P.click(S.sheetClose);
    await P.waitFor(() => !document.querySelector('.pp-sheet'));

    // 点击上下文用量圆圈弹出轻量浮层（而非全屏 Sheet）
    await P.click('.pp-ctx-btn');
    await P.waitFor('.pp-ctx-popover');
    const popText = await P.evaluate(() => document.querySelector('.pp-ctx-popover')?.innerText ?? '');
    assert.match(popText, /上下文详情[\s\S]*tokens[\s\S]*压缩策略/);
    await shot('13-context-meter.png');
    await P.click('.pp-ctx-popover [aria-label="关闭"]');
    await P.waitFor(() => !document.querySelector('.pp-ctx-popover'));
  });

  await step('v1.1 流式输出中切到其他会话正常显示、不串流且可并发对话', async () => {
    await P.click('[aria-label="开启新会话"]');
    await P.waitFor('.pp-empty');
    await send('#slow');
    await P.waitFor(() => [...document.querySelectorAll('.pp-msg-assistant')].at(-1)?.innerText.includes('这是一段很慢的输出'), { timeoutMs: 20000 });
    await P.click('[aria-label="开启新会话"]');
    await P.waitFor('.pp-empty');
    assert.ok(!(await bodyText()).includes('这是一段很慢的输出'), '切到新会话后绝不能显示后台流式内容');
    assert.ok(await P.evaluate(() => !!document.querySelector('.pp-bg-dot')), '顶栏应显示后台流式运行指示点');
    await send('后台流式期间并发聊天');
    assert.ok(await waitDone());
    assert.match((await lastAssistant()).text, /后台流式期间并发聊天/);
    await shot('14-concurrent-chat.png');
    await P.click(S.drawerButton);
    await P.waitFor(S.drawer);
    await P.click({ text: '#slow', root: '.pp-session-list' });
    await P.waitFor(() => !document.querySelector('.pp-drawer'));
    if (await P.evaluate(() => !!document.querySelector('[aria-label="停止"]'))) {
      await P.click('[aria-label="停止"]');
      await sleep(300);
    }
  });

  await step('v1.1 HTML 实时预览 + 应用架 + 工作台「地图·地铁」交互面板', async () => {
    await P.click('[aria-label="开启新会话"]');
    await P.waitFor('.pp-empty');
    const htmlPayload = JSON.stringify({
      title: '交互计数器',
      html: '<!doctype html><html><body style="font-family:sans-serif;padding:12px"><h3>计数器</h3><button id="b" onclick="this.textContent=Number(this.textContent)+1">0</button></body></html>',
      saveAsApp: true,
    });
    await send(`#call render_html ${htmlPayload}`);
    assert.ok(await waitDone());
    await P.waitFor('.pp-html-card iframe[src^="/~preview/doc/"]', { timeoutMs: 8000 });
    const htmlFrameInfo = await P.evaluate(async () => {
      const f = document.querySelector('.pp-html-card iframe');
      const r = f.getBoundingClientRect();
      const resp = await fetch(f.getAttribute('src'));
      const body = await resp.text();
      return { src: f.getAttribute('src'), w: r.width, h: r.height, status: resp.status, csp: resp.headers.get('content-security-policy') || '', hasTitle: body.includes('计数器'), hasSdk: body.includes('window.polaris=') };
    });
    assert.equal(htmlFrameInfo.status, 200);
    assert.ok(htmlFrameInfo.h >= 180 && htmlFrameInfo.w >= 200, `HTML 预览 iframe 高度/宽度不能塌陷：${JSON.stringify(htmlFrameInfo)}`);
    assert.match(htmlFrameInfo.csp, /sandbox allow-scripts/, '预览端点必须带独立 SANDBOX_CSP');
    assert.ok(htmlFrameInfo.hasTitle && htmlFrameInfo.hasSdk, '暂存文档必须含正文与 window.polaris SDK');
    assert.match(await bodyText(), /交互计数器/);
    await shot('15-html-preview.png');

    await P.click('[aria-label="工作台面板"]');
    await P.waitFor('[data-testid="panel-hub-home"]');
    assert.match(await sheetText(), /地图·地铁[\s\S]*本地画廊[\s\S]*HTML 应用架/);
    await P.click('[data-testid="hub-card-map"]');
    await P.waitFor('.lm-stage', { timeoutMs: 5000 });
    assert.equal(await P.evaluate(() => document.querySelectorAll('.pp-panelhub-tabs').length), 0, '单面板沉浸视图不应出现外层横滑 Tab 堆叠');
    await P.click({ text: '测距', root: '.pp-panelhub' });
    await P.waitFor(() => (document.querySelector('.pp-panelhub')?.innerText ?? '').includes('结束测距'));
    await shot('16-panel-map.png');
    await P.click({ text: '路线', root: '.pp-panelhub' });
    assert.match(await sheetText(), /地铁·公交/);
    await P.click({ text: '天气', root: '.pp-panelhub' });
    assert.match(await sheetText(), /查天气/);
    await P.click('[data-testid="panel-hub-back"]');
    await P.waitFor('[data-testid="panel-hub-home"]');
    await P.click('[data-testid="hub-card-apps"]');
    assert.match(await sheetText(), /交互计数器/);
    await shot('17-panel-apps.png');
    await P.click('[aria-label="关闭工作台"]');
    await P.waitFor(() => !document.querySelector('.pp-panelhub'));
  });

  await step('v1.2 受控模型表单防丢数据 + 200K 上下文窗口单一真理', async () => {
    await flows.openSettings(P, '模型服务');
    await P.click('.pp-provider-card [aria-label="编辑"]');
    await P.waitFor(S.sheet);
    // 改上下文窗口为 200k 后直接点保存（绝不先 blur），验证受控表单不丢数据
    await P.type('.pp-sheet [name="pp-maxin-mock-small"]', '200k');
    await flows.saveSheet(P);
    assert.match(await bodyText(), /200K/, '保存后模型徽章应立刻显示 200K');
    await flows.backToChat(P);
    await P.click('.pp-ctx-btn');
    await P.waitFor('.pp-ctx-popover');
    await sleep(200);
    const popText = await P.evaluate(() => document.querySelector('.pp-ctx-popover')?.innerText ?? '');
    assert.match(popText, /200K/, '上下文圆圈分母应采用模型 200K，不被旧 80000 字符截断');
    await P.click('.pp-ctx-popover [aria-label="关闭"]');
    await P.waitFor(() => !document.querySelector('.pp-ctx-popover'));
  });

  await step('v1.2 画廊直连画图模型（零电脑服务）+ AI draw 工具出图', async () => {
    await P.click('[aria-label="工作台面板"]');
    await P.waitFor('[data-testid="panel-hub-home"]');
    await P.click('[data-testid="hub-card-gallery"]');
    await P.waitFor(() => (document.querySelector('.pp-panelhub')?.innerText ?? '').includes('独立生图接口'), { timeoutMs: 6000 });
    await P.click({ text: '独立生图接口', root: '.pp-panelhub' });
    await P.type('.pp-panelhub input[placeholder="https://api.openai.com/v1"]', modelUrl);
    await P.type('.pp-panelhub input[placeholder*="临时画面描述"]', '星夜灯塔');
    await P.click({ text: '出一张', root: '.pp-panelhub' });
    await P.waitFor(() => document.querySelectorAll('.pp-gal-cell').length >= 1, { timeoutMs: 8000 });
    await shot('19-gallery-local.png');
    await P.click('[aria-label="关闭工作台"]');
    await P.waitFor(() => !document.querySelector('.pp-panelhub'));

    await send('#call draw {"prompt":"未来地铁站概念图"}');
    assert.ok(await waitDone());
    await P.waitFor('.pp-card-img-single img', { timeoutMs: 8000 });
    assert.match(await bodyText(), /已生成 1 张图片/);
  });

  await step('v1.2 真实交互表单闭环：AI 调 interactive 挂起 → 填表提交 → AI 收到 JSON 继续回复', async () => {
    const iaArgs = JSON.stringify({
      kind: 'form',
      title: '填写出行需求',
      fields: [
        { name: 'dest', label: '目的地', type: 'text', required: true },
        { name: 'budget', label: '预算', type: 'number' },
      ],
    });
    await send(`#call interactive ${iaArgs}`);
    await P.waitFor('.pp-ia', { timeoutMs: 8000 });
    assert.match(await bodyText(), /填写出行需求/);
    await P.type('.pp-ia input[type="text"]', '市民中心');
    await P.type('.pp-ia input[type="number"]', '50');
    await shot('20-interactive-form.png');
    await P.click({ text: '提交', exact: true, root: '.pp-ia' });
    assert.ok(await waitDone());
    await P.waitFor('.pp-ia.is-answered', { timeoutMs: 8000 });
    assert.match(lastToolResult(), /市民中心/, 'AI 必须真正收到用户提交的表单 JSON');
    assert.match(await bodyText(), /市民中心/);
  });

  await step('v1.2 AI 自主热部署交互插件（自动注入 window.polaris SDK + 真实点击回传）', async () => {
    const deployArgs = JSON.stringify({
      manifest: { id: 'hello_app', name: '热部署小看板', version: '1.0.0', description: 'AI 现场创建' },
      files: {
        'index.html':
          '<!doctype html><html><body style="padding:12px"><h2>AI 交互看板</h2><button id="go" onclick="window.polaris.kv.set(\'k1\',\'ok\').then(()=>window.polaris.ask(\'来自插件面板的回传消息\'))">测试桥接</button></body></html>',
      },
      openPanel: true,
    });
    await send(`#call plugin_deploy ${deployArgs}`);
    assert.ok(await waitDone());
    await P.waitFor('.pp-plugin-iframe', { timeoutMs: 8000 });
    await P.click('[aria-label="工作台面板"]');
    await P.waitFor('[data-testid="panel-hub-home"]');
    assert.match(await sheetText(), /热部署小看板/);
    await P.evaluate(() => document.querySelector('[data-testid="hub-card-plugin-hello_app"]')?.scrollIntoView({ block: 'center' }));
    await sleep(80);
    await P.click('[data-testid="hub-card-plugin-hello_app"]');
    await P.waitFor('.pp-panel-iframe[src^="/~preview/doc/"]', { timeoutMs: 8000 });
    const plugFrameInfo = await P.evaluate(async () => {
      const f = document.querySelector('.pp-panel-iframe');
      const r = f.getBoundingClientRect();
      const resp = await fetch(f.getAttribute('src'));
      const body = await resp.text();
      return { src: f.getAttribute('src'), w: r.width, h: r.height, status: resp.status, hasContent: body.includes('AI 交互看板'), hasSdk: body.includes('window.polaris=') };
    });
    assert.equal(plugFrameInfo.status, 200);
    assert.ok(plugFrameInfo.h >= 200 && plugFrameInfo.w >= 200, `插件面板 iframe 不能白屏塌陷：${JSON.stringify(plugFrameInfo)}`);
    assert.ok(plugFrameInfo.hasContent && plugFrameInfo.hasSdk);
    await shot('18-panel-hotdeploy.png');
    await P.click('[aria-label="关闭工作台"]');
    await P.waitFor(() => !document.querySelector('.pp-panelhub'));
  });

  await step('v1.3 斜杠命令浮窗(/map /theme) + 主题系统切换 + 沙箱运行报错自动捕获与一键 AI 修复', async () => {
    // 1. 输入 / 唤起斜杠命令浮窗，点击 /theme 切换主题
    await P.type(S.textarea, '/theme');
    await P.waitFor('.pp-slash-menu', { timeoutMs: 4000 });
    await P.click('.pp-slash-item');
    await P.waitFor(() => document.documentElement.dataset.theme === 'obsidian', { timeoutMs: 4000 });

    // 2. 渲染一段故意抛运行时错的 HTML，验证沙箱错误自动捕获条与「让 AI 自动修复」按钮浮现
    const buggy = JSON.stringify({
      title: '报错自愈测试',
      html: '<!doctype html><html><body><script>throw new Error("boom-from-sandbox");</script></body></html>',
    });
    await send(`#call render_html ${buggy}`);
    assert.ok(await waitDone());
    await P.waitFor('.pp-sandbox-err', { timeoutMs: 8000 });
    const errText = await P.evaluate(() => document.querySelector('.pp-sandbox-err')?.innerText ?? '');
    assert.match(errText, /boom-from-sandbox/);
    assert.match(errText, /让 AI 自动修复/);

    // 3. 助手消息更多操作 → 分叉新会话（Fork）
    await clickLast('[aria-label="更多消息操作"]');
    await P.waitFor('.pp-sheet');
    await P.click({ text: '从此处分叉为新会话（Fork）', root: '.pp-sheet' });
    await P.waitFor(() => (document.querySelector('.pp-title')?.textContent ?? '').includes('(分支)'), { timeoutMs: 5000 });
  });

  await step('v2.0 320px/360px 窄屏零溢出与置顶画廊 3 钮防挤压门禁', async () => {
    // 1. 让 AI 通过 panel_act 把画廊切到顶部停靠
    await send('#call panel_act {"panelId":"gallery","action":"setPosition","params":{"position":"top"}}');
    assert.ok(await waitDone());
    await P.waitFor('.pp-dock-top .pp-dock-head', { timeoutMs: 5000 });

    // 2. 在 360px 与 320px 两种窄屏下分别做几何溢出与标题单行不挤压断言
    for (const vw of [360, 320]) {
      await P.cdp.send('Emulation.setDeviceMetricsOverride', { width: vw, height: 740, deviceScaleFactor: 2, mobile: true });
      await sleep(120);
      const metrics = await P.evaluate(() => {
        const dockHead = document.querySelector('.pp-dock-top .pp-dock-head');
        const wrap = document.querySelector('.pp-dock-top .pp-dock-title-wrap');
        const title = document.querySelector('.pp-dock-top .pp-dock-title');
        const actBtns = document.querySelectorAll('.pp-dock-top .pp-dock-acts button');
        const wr = wrap?.getBoundingClientRect();
        const tr = title?.getBoundingClientRect();
        const hr = dockHead?.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          btnCount: actBtns.length,
          wrapW: wr ? Math.round(wr.width) : 0,
          titleH: tr ? Math.round(tr.height) : 0,
          titleClipped: title ? title.scrollWidth > title.clientWidth + 1 : true,
          headH: hr ? Math.round(hr.height) : 0,
        };
      });
      assert.ok(metrics.docOverflow <= 1, `${vw}px 主屏出现横向溢出：${JSON.stringify(metrics)}`);
      assert.ok(metrics.btnCount <= 3, `${vw}px 置顶画廊顶栏按钮过多：${JSON.stringify(metrics)}`);
      assert.ok(metrics.titleH > 0 && metrics.titleH <= 24, `${vw}px 置顶画廊标题被挤换行：${JSON.stringify(metrics)}`);
      assert.ok(metrics.wrapW >= 90 && !metrics.titleClipped, `${vw}px 置顶画廊标题区被挤压：${JSON.stringify(metrics)}`);
    }

    // 3. 展开「⋯」更多菜单，验证不溢出并切回隐藏
    await P.click('[aria-label="画廊更多选项"]');
    await P.waitFor('.pp-dock-more-bar', { timeoutMs: 3000 });
    await shot('21-v2-narrow-dock-320.png');
    await P.click({ text: '隐藏', exact: true, root: '.pp-dock-more-bar' });
    await P.waitFor(() => !document.querySelector('.pp-dock-top'), { timeoutMs: 3000 });

    // 4. 在 320px 下检查设置首页、外观页与外部服务密钥页均无横向溢出
    await flows.openSettings(P);
    await P.waitFor('[data-testid="settings-home"]');
    const homeOverflow = await P.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(homeOverflow <= 1, `320px 设置首页横向溢出：${homeOverflow}`);

    await flows.openSettings(P, 'appearance');
    await sleep(150);
    const segAudit = await P.evaluate(() => {
      const segs = [...document.querySelectorAll('.pp-seg')];
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        badSegs: segs.filter((s) => s.scrollWidth > s.clientWidth + 2).map((s) => ({ sw: s.scrollWidth, cw: s.clientWidth, txt: s.textContent })),
      };
    });
    assert.ok(segAudit.docOverflow <= 1, `320px 外观设置横向溢出：${JSON.stringify(segAudit)}`);
    assert.equal(segAudit.badSegs.length, 0, `320px 分段控件溢出：${JSON.stringify(segAudit)}`);

    await flows.openSettings(P, 'services');
    await P.waitFor('[data-testid="settings-services-page"]');
    const svcText = await P.evaluate(() => document.querySelector('[data-testid="settings-services-page"]')?.innerText ?? '');
    assert.match(svcText, /联网搜索引擎[\s\S]*语音输入[\s\S]*高德地图[\s\S]*多语翻译[\s\S]*Supabase/);
    const svcOverflow = await P.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(svcOverflow <= 1, `320px 外部服务页横向溢出：${svcOverflow}`);

    await flows.backToChat(P);
    await P.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(100);
  });

  await step('v2.0 双向面板 RPC + OS SDK：AI 通过 panel_act 直接操控热部署插件并经 panel_state 读取快照', async () => {
    const todoHtml = `<!doctype html><html><body style="padding:12px;font-family:sans-serif">
      <h3>V2 双向待办</h3><ul id="list"></ul>
      <script>
        (async function(){
          const col = window.polaris.storage.collection('tasks');
          async function refresh(){
            const rows = await col.list();
            document.getElementById('list').innerHTML = rows.map(r => '<li>' + r.title + '</li>').join('');
            window.polaris.panel.setStateSnapshot({ count: rows.length, titles: rows.map(r => r.title) });
            return rows;
          }
          window.polaris.panel.registerActions([{ name: 'addItem', description: '添加待办 {title}' }]);
          window.polaris.panel.onCommand('addItem', async (p) => {
            await col.insert({ title: String(p.title || '未命名') });
            const rows = await refresh();
            return { ok: true, count: rows.length, latest: rows[rows.length - 1].title };
          });
          await refresh();
        })();
      </script></body></html>`;
    const deployArgs = JSON.stringify({
      manifest: { id: 'todo_v2', name: 'V2双向待办', version: '2.0.0', permissions: ['ai', 'host'] },
      files: { 'index.html': todoHtml },
      openPanel: false,
    });
    await send(`#call plugin_deploy ${deployArgs}`);
    assert.ok(await waitDone());

    // 直接让 AI 远程操控尚未打开的 todo_v2 面板，验证自动拉起工作台 + waitFor 等待脚本就绪 + 双向 RPC 执行
    await send('#call panel_act {"panelId":"plugin:todo_v2","action":"addItem","params":{"title":"AI远程写入的2.0事项"}}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /AI远程写入的2\.0事项/, 'panel_act 必须收到插件返回结果');
    await shot('22-v2-panel-rpc.png');

    // 关闭工作台后再让 AI 经 panel_state 读取快照（验证快照缓存可用且输入框不被遮挡）
    if (await P.evaluate(() => !!document.querySelector('.pp-panelhub'))) {
      await P.click('[aria-label="关闭工作台"]');
      await P.waitFor(() => !document.querySelector('.pp-panelhub'));
    }

    await send('#call panel_state {"panelId":"plugin:todo_v2"}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /AI远程写入的2\.0事项/, 'panel_state 必须读到插件上报的最新状态快照');
  });

  await step('双悬浮球(绿对话球+蓝功能球)与日常记账插件面板贯通（由 AI app_act 热切完整模式唤醒）', async () => {
    await send('#call app_act {"action":"ui.preset","params":{"preset":"full"}}');
    assert.ok(await waitDone());
    await P.waitFor('[data-testid="orb-dir"]');
    await P.waitFor('[data-testid="orb-act"]');
    // 点绿球展开对话目录
    await P.click('[data-testid="orb-dir"]');
    await P.waitFor('[data-testid="orb-dir-panel"]');
    assert.ok((await P.evaluate(() => document.querySelector('[data-testid="orb-dir-panel"]')?.innerText ?? '')).includes('对话目录'));
    // 点蓝球互斥切到功能菜单，再点「记账」打开记账面板
    await P.click('[data-testid="orb-act"]');
    await P.waitFor('[data-testid="orb-act-panel"]');
    assert.equal(await P.evaluate(() => !!document.querySelector('[data-testid="orb-dir-panel"]')), false, '双球面板必须全局互斥');
    await P.click({ text: '记账', exact: true, sel: '.pp-forb-cell' });
    await P.waitFor('[data-testid="ledger-panel"]', { timeoutMs: 8000 });
    // AI 调 ledger 记一笔并验证落盘展示
    await P.click('[aria-label="关闭工作台"]');
    await P.waitFor(() => !document.querySelector('.pp-panelhub'));
    await send('#call ledger {"action":"add","amount":28.5,"category":"餐饮","note":"E2E牛肉面"}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /28\.50/);
  });

  await step('v2.1 AI 全量热控：自定义 CSS 注入 + 自定义斜杠命令 + 个人空间 panel_act + 一键切回极简纯净', async () => {
    // 1. AI 热注入自定义 CSS 到宿主页面
    await send('#call app_act {"action":"ui.set_css","params":{"css":"body{--pp-v21-flag:1;}"}}');
    assert.ok(await waitDone());
    const cssText = await P.evaluate(() => document.getElementById('pp-custom-css')?.textContent ?? '');
    assert.match(cssText, /--pp-v21-flag/);

    // 2. AI 直接通过 panel_act 操控此前零接入的「个人空间」面板
    await send('#call panel_act {"panelId":"personal-hub","action":"add","params":{"kind":"todo","title":"v2.1自控待办"}}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /v2\.1自控待办/);

    // 3. AI 新增自定义 /clean 斜杠命令，用户输入 /clean 一键切回极简纯净态（双悬浮球立刻消失）
    const slashPayload = JSON.stringify({
      action: 'slash.upsert',
      params: { cmd: '/clean', title: '一键极简', desc: 'AI自建命令', kind: 'app_act', value: 'ui.preset', params: { preset: 'minimal' } },
    });
    await send(`#call app_act ${slashPayload}`);
    assert.ok(await waitDone());
    await P.type(S.textarea, '/clean');
    await P.waitFor('.pp-slash-menu', { timeoutMs: 4000 });
    await P.click('.pp-slash-item');
    await P.waitFor(() => document.documentElement.dataset.preset === 'minimal', { timeoutMs: 4000 });
    assert.equal(await P.evaluate(() => document.querySelectorAll('.pp-forb-ball').length), 0, '切回极简后双悬浮球应立刻隐藏');
    await shot('27-v21-minimal-restored.png');
  });

  await step('v2 共视可玩演播台：专注上下分屏 + 可玩曲线原语 + 静默双向感知 + AI 反向操控', async () => {
    await P.click('[aria-label="开启新会话"]');
    await P.waitFor('.pp-empty');
    // 通过 /learn 进入专注带学视口（浮球自动让位，不再弹出 4 Tab 后台）
    await P.type(S.textarea, '/learn');
    await P.waitFor('.pp-slash-menu', { timeoutMs: 4000 });
    await P.click('.pp-slash-item');
    await P.waitFor('[data-testid="study-studio"]', { timeoutMs: 6000 });
    assert.equal(await P.evaluate(() => !!document.querySelector('[data-testid="orb-dir"]')), false, '专注演播台视口应隐藏浮球让位');
    assert.equal(await P.evaluate(() => !!document.querySelector('[data-testid="study-quickbar"]')), false, '不应有机器人指令快捷胶囊');

    // AI 调 study_stage 渲染 curve 可玩原语到上半区唯一演播台（不在聊天流重复画卡）
    const stageArgs = {
      topic: '复利直觉',
      title: '观察 20 年复利拐点',
      challenge: '把利率调到 8% 以上看看后半段曲线',
      totalSteps: 4,
      preset: {
        kind: 'curve',
        xLabel: '年',
        xMin: 0,
        xMax: 20,
        sliders: [{ id: 'rate', label: '年化利率', min: 1, max: 15, step: 1, value: 4, unit: '%' }],
        curves: [{ label: '本金倍数', expr: 'Math.pow(1 + p.rate/100, x)' }],
        target: { x: 20, y: 4, label: '4倍目标' },
      },
    };
    await send(`#call study_stage ${JSON.stringify(stageArgs)}`);
    assert.ok(await waitDone());
    await P.waitFor('[data-testid="study-stage-canvas"] iframe[src^="/~preview/doc/"]', { timeoutMs: 8000 });
    await sleep(400);

    // 验证 390px 移动端视口无横向溢出、演播台高度充足、对话流不重复渲染大画布卡
    const layout = await P.evaluate(() => {
      const studio = document.querySelector('[data-testid="study-studio"]');
      const r = studio?.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        studioH: r ? Math.round(r.height) : 0,
        dupCardsInChat: document.querySelectorAll('.pp-thread .pp-html-card, .pp-thread .pp-study-card').length,
      };
    });
    assert.ok(layout.overflow <= 2, `390px 演播台出现横向溢出：${JSON.stringify(layout)}`);
    assert.ok(layout.studioH >= 240, `演播台高度过小：${JSON.stringify(layout)}`);
    assert.equal(layout.dupCardsInChat, 0, '演播台是唯一主角，聊天流绝不重复渲染画布');
    await shot('23-study-studio-curve.png');

    // AI 调 study_control 反向操控演播台把滑块平滑拉到 12%，验证人机共操闭环
    await send('#call study_control {"action":"setParam","params":{"id":"rate","value":12}}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /setParam/, 'study_control 应成功驱动演播台画布');

    // 退出带学模式，恢复普通对话与顶栏
    await P.click('[aria-label="收起演播台"]');
    await P.waitFor(() => !document.querySelector('[data-testid="study-studio"]'), { timeoutMs: 4000 });
    await P.waitFor('.pp-topbar', { timeoutMs: 4000 });
  });

  await step('v3.8 高频技能宏闭环：AI 保存宏 → 列表可见 → 秒级回放 → 手机控制面板可见', async () => {
    const saveArgs = {
      action: 'save',
      name: '桌面冒烟宏',
      description: '打开示例网页验证秒级回放',
      steps: [{ tool: 'browser_open', args: { url: 'https://example.com', mode: 'floating' }, delayMs: 0 }],
    };
    await send(`#call action_macro ${JSON.stringify(saveArgs)}`);
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /已保存技能宏「桌面冒烟宏」/);

    await send('#call action_macro {"action":"list"}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /桌面冒烟宏/);

    await send('#call action_macro {"action":"run","name":"桌面冒烟宏","delayMs":0}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /高速回放完成（共 1\/1 步/);

    // 关闭浏览器并清理测试宏
    await send('#call browser_act {"action":"mode","mode":"hide"}');
    assert.ok(await waitDone());
    await send('#call action_macro {"action":"delete","name":"桌面冒烟宏"}');
    assert.ok(await waitDone());
    assert.match(lastToolResult(), /已删除技能宏/);
  });

  await step('回复后继续对话建议：生成胶囊、点字填入、点箭头直发、会话设置开关与模型模板', async () => {
    await send('帮我总结一下今天的任务计划');
    assert.ok(await waitDone());

    await P.waitFor('[data-testid="followup-chips"] .pp-followup-chip', { timeoutMs: 8000 });
    const info = await P.evaluate(() => {
      const box = document.querySelector('[data-testid="followup-chips"]');
      const chips = [...document.querySelectorAll('[data-testid="followup-chips"] .pp-followup-chip')];
      const topbar = document.querySelector('.pp-topbar');
      const boxRect = box?.getBoundingClientRect();
      const topRect = topbar?.getBoundingClientRect();
      return {
        count: chips.length,
        firstText: chips[0]?.querySelector('.pp-followup-text')?.textContent?.trim() ?? '',
        secondText: chips[1]?.querySelector('.pp-followup-text')?.textContent?.trim() ?? '',
        lastDisguise: chips.at(-1)?.classList.contains('is-disguise') ?? false,
        belowTopbar: !!boxRect && !!topRect && boxRect.top >= topRect.bottom - 1,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        userMsgCount: document.querySelectorAll('.pp-bubble').length,
      };
    });
    assert.equal(info.count, 4, `应生成 4 条继续对话建议：${JSON.stringify(info)}`);
    assert.equal(info.lastDisguise, true, '第 4 条场景演绎建议使用虚线区分');
    assert.equal(info.belowTopbar, true, '继续对话建议不得遮挡顶栏');
    assert.ok(info.overflow <= 2, `390px 下建议胶囊不得造成横向溢出：${JSON.stringify(info)}`);

    // 1. 点击第 1 条文字 → 仅填入输入框（不自动发送）
    await P.click('[data-testid="followup-chips"] .pp-followup-chip:first-child .pp-followup-text-btn');
    await sleep(120);
    const filled = await P.evaluate(() => ({
      val: document.querySelector('textarea.pp-input')?.value ?? '',
      userMsgCount: document.querySelectorAll('.pp-bubble').length,
    }));
    assert.equal(filled.val, info.firstText, '点击建议文字应填入输入框');
    assert.equal(filled.userMsgCount, info.userMsgCount, '点击建议文字不应自动发送');

    // 2. 点击第 2 条右侧发送圆钮 → 直接发送并生成新一轮回复
    const targetBubbles = info.userMsgCount + 1;
    await P.evaluate((t) => { window.__e2eTargetBubbles = t; }, targetBubbles);
    await P.click('[data-testid="followup-chips"] .pp-followup-chip:nth-child(2) .pp-followup-send');
    await P.waitFor(() => document.querySelectorAll('.pp-bubble').length >= window.__e2eTargetBubbles, { timeoutMs: 6000 });
    assert.ok(await waitDone());
    const afterSendCount = await P.evaluate(() => document.querySelectorAll('.pp-bubble').length);
    assert.equal(afterSendCount, targetBubbles, '点击建议发送圆钮应直接发出消息');
    await P.waitFor('[data-testid="followup-chips"] .pp-followup-chip', { timeoutMs: 8000 });

    // 3. 设置 -> 对话行为与权限：展开模型与模板 + 关闭开关即隐藏且后续不再生成
    await flows.openSettings(P, 'behavior');
    await P.waitFor('[data-testid="followup-settings-card"]', { timeoutMs: 4000 });
    await P.click('[data-testid="followup-adv-toggle"]');
    await P.waitFor('[data-testid="followup-model-select"]', { timeoutMs: 4000 });
    await P.waitFor('[data-testid="followup-template-input"]', { timeoutMs: 4000 });

    // 关闭开关
    await P.click('[data-testid="followup-settings-card"] .pp-toggle');
    await sleep(120);
    await flows.backToChat(P);
    await sleep(150);
    const hiddenNow = await P.evaluate(() => !document.querySelector('[data-testid="followup-chips"]'));
    assert.equal(hiddenNow, true, '关闭继续对话建议开关后应立即隐藏胶囊');

    // 关闭状态下再发一轮，确认不再出现建议胶囊
    await send('关闭建议后再发一条普通消息');
    assert.ok(await waitDone());
    await sleep(400);
    const stillHidden = await P.evaluate(() => !document.querySelector('[data-testid="followup-chips"]'));
    assert.equal(stillHidden, true, '开关关闭时回复后不应再生成建议胶囊');

    // 恢复开启
    await flows.openSettings(P, 'behavior');
    await P.waitFor('[data-testid="followup-settings-card"]', { timeoutMs: 4000 });
    await P.click('[data-testid="followup-settings-card"] .pp-toggle');
    await flows.backToChat(P);
  });

  await step('长对话导航：用户超长消息默认半屏折叠 + AI 长回复回顶钮 + 生图入折叠菜单 + 侧边极窄进度条跳转', async () => {
    await P.click('[aria-label="开启新会话"]');
    await P.waitFor('.pp-empty');

    // 第 1 轮：发送超长用户消息（> 46dvh 折叠上限），验证默认半屏折叠 + 展开 + 收起不误触操作条
    const longUser = Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 行用户长粘贴内容：用于验证默认半屏折叠与羽化渐隐效果，不会撑爆手机屏幕。`).join('\n');
    await send(longUser);
    assert.ok(await waitDone());
    await P.waitFor('[data-testid="user-msg-expand"]', { timeoutMs: 5000 });
    const foldedMetrics = await P.evaluate(() => {
      const clip = document.querySelector('.pp-bubble-clip.is-folded');
      return clip ? { h: Math.round(clip.getBoundingClientRect().height), sh: clip.scrollHeight } : null;
    });
    assert.ok(foldedMetrics && foldedMetrics.h <= 365 && foldedMetrics.sh > foldedMetrics.h + 50, `用户超长消息应默认折叠到半屏以内：${JSON.stringify(foldedMetrics)}`);

    await P.click('[data-testid="user-msg-expand"]');
    await P.waitFor('[data-testid="user-msg-collapse"]', { timeoutMs: 4000 });
    const expandedInfo = await P.evaluate(() => ({
      actsOpen: !!document.querySelector('.pp-user-acts'),
      h: Math.round(document.querySelector('.pp-bubble-clip')?.getBoundingClientRect().height ?? 0),
    }));
    assert.equal(expandedInfo.actsOpen, false, '点「展开全文」不应误触气泡操作栏');
    assert.ok(expandedInfo.h > foldedMetrics.h + 100, '展开后气泡高度应明显增大');

    await P.click('[data-testid="user-msg-collapse"]');
    await P.waitFor('[data-testid="user-msg-expand"]', { timeoutMs: 4000 });

    // 第 2 轮：AI 长回复，验证底栏出现「回到本条消息顶部」按钮、不外露生图按钮、生图在「更多」菜单里
    await send('#long-reply 第二轮超长答复');
    assert.ok(await waitDone());
    await P.waitFor('[data-testid="msg-scroll-top"]', { timeoutMs: 5000 });
    const exposedDrawCount = await P.evaluate(
      () => document.querySelectorAll('.pp-actions [aria-label*="画廊"]').length,
    );
    assert.equal(exposedDrawCount, 0, '生图/排入画廊按钮应统一收进折叠菜单，不再外露在消息底栏');

    // 点击最后一条长回复的「回到本条消息顶部」确认滚动位置上移至该条消息顶部附近
    await P.evaluate(() => {
      const list = document.querySelector('.pp-list');
      if (list) list.scrollTop = list.scrollHeight;
    });
    const beforeScroll = await P.evaluate(() => document.querySelector('.pp-list')?.scrollTop ?? 0);
    await clickLast('[data-testid="msg-scroll-top"]');
    await sleep(550);
    const afterScroll = await P.evaluate(() => {
      const list = document.querySelector('.pp-list');
      const msgs = [...document.querySelectorAll('.pp-msg-assistant')];
      const target = msgs.at(-1);
      const relTop = list && target ? Math.round(target.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop) : 0;
      return {
        scrollTop: Math.round(list?.scrollTop ?? 0),
        targetTop: relTop,
      };
    });
    assert.ok(afterScroll.scrollTop < beforeScroll - 150, `点击回到本条顶部后应明显上滚：before=${beforeScroll} after=${JSON.stringify(afterScroll)}`);
    assert.ok(Math.abs(afterScroll.scrollTop - Math.max(0, afterScroll.targetTop - 10)) <= 40, `应定位到本条消息顶部附近：${JSON.stringify(afterScroll)}`);

    // 打开「更多消息操作」验证生图在折叠菜单中
    await clickLast('[aria-label="更多消息操作"]');
    await P.waitFor(S.sheet);
    assert.match(await sheetText(), /分片排入本地画廊/);
    await P.click(S.sheetClose);
    await P.waitFor(() => !document.querySelector('.pp-sheet'));

    // 第 3 轮：凑齐 3 轮对话，验证侧边极窄对话进度条出现且点击顶部可快速跳回第 1 轮
    await send('第三轮简短追问，用于触发侧边进度条');
    assert.ok(await waitDone());
    await P.waitFor('[data-testid="chat-progress-rail"]', { timeoutMs: 5000 });
    await P.evaluate(() => {
      const list = document.querySelector('.pp-list');
      if (list) list.scrollTop = list.scrollHeight;
    });
    await sleep(150);
    const railRect = await P.evaluate(() => {
      const r = document.querySelector('[data-testid="chat-progress-rail"]')?.getBoundingClientRect();
      return r ? { x: r.left + r.width / 2, topY: r.top + 4, midY: r.top + r.height / 2, w: r.width, overflow: document.documentElement.scrollWidth - window.innerWidth } : null;
    });
    assert.ok(railRect && railRect.w <= 24, `侧边进度条宽度应保持极窄不占空间：${JSON.stringify(railRect)}`);
    assert.ok(railRect.overflow <= 1, `挂载侧边进度条后不应产生横向溢出：${JSON.stringify(railRect)}`);

    // 模拟按住轨道上方触发预览浮签并松手跳回第 1 轮
    await P.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: railRect.x, y: railRect.topY, button: 'left', clickCount: 1 });
    await P.waitFor('[data-testid="chat-rail-preview"]', { timeoutMs: 3000 });
    const previewTxt = await P.evaluate(() => document.querySelector('[data-testid="chat-rail-preview"]')?.innerText ?? '');
    assert.match(previewTxt, /1 \/ 3[\s\S]*第 1 行用户长粘贴内容/);
    await P.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: railRect.x, y: railRect.topY, button: 'left', clickCount: 1 });
    await P.waitFor(() => Math.round(document.querySelector('.pp-list')?.scrollTop ?? 9999) <= 40, { timeoutMs: 3000 });
    const jumpedTop = await P.evaluate(() => Math.round(document.querySelector('.pp-list')?.scrollTop ?? 9999));
    assert.ok(jumpedTop <= 40, `点击进度条第 1 轮应快速回到顶部第 1 条消息，实际 scrollTop=${jumpedTop}`);
  });

  await step('翻译升级：默认目标语持久化 + 应用内划词浮标翻译 + AI 回复原地翻译 + 跨App划词直译', async () => {
    // 1. 打开翻译面板修改默认目标语为日语并验证持久化
    await P.click('[aria-label="工作台面板"]');
    await P.waitFor('[data-testid="panel-hub-home"]');
    await P.click('[data-testid="hub-card-translate"]');
    await P.waitFor('[data-testid="translate-default-lang"]');
    await P.evaluate(() => {
      const sel = document.querySelector('[data-testid="translate-default-lang"]');
      if (sel) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'jp');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await sleep(120);
    await P.click('[aria-label="关闭工作台"]');
    await P.waitFor(() => !document.querySelector('.pp-panelhub'));

    // 2. 应用内划词翻译：选中助手回复一段英文/中文文字 → 浮出「译」胶囊 → 点开译文浮卡（默认译为日语）→ 切中文重译
    await P.evaluate(() => {
      const bodies = [...document.querySelectorAll('.pp-msg-assistant .pp-body')];
      const target = bodies.at(-1);
      if (!target) return;
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && (node.textContent?.trim().length ?? 0) < 4) node = walker.nextNode();
      if (!node) return;
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await P.waitFor('[data-testid="translate-sel-chip"]', { timeoutMs: 3000 });
    await P.click('[data-testid="translate-sel-chip"]');
    await P.waitFor('[data-testid="translate-quick-card"]', { timeoutMs: 4000 });
    await P.waitFor(() => (document.querySelector('[data-testid="translate-quick-result"]')?.innerText ?? '').includes('Mock译→日语'), { timeoutMs: 6000 });

    // 在浮卡内一键切为英文重译
    await P.evaluate(() => {
      const sel = document.querySelector('[data-testid="translate-quick-lang"]');
      if (sel) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'en');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await P.waitFor(() => (document.querySelector('[data-testid="translate-quick-result"]')?.innerText ?? '').includes('Mock译→英文'), { timeoutMs: 6000 });
    await P.click('[aria-label="关闭翻译浮卡"]');
    await P.waitFor(() => !document.querySelector('[data-testid="translate-quick-card"]'));

    // 3. AI 回复「更多 → 翻译此条回复」原地展开双语译文块
    await clickLast('[aria-label="更多消息操作"]');
    await P.waitFor(S.sheet);
    await P.click({ text: '翻译此条回复', root: '.pp-sheet' });
    await P.waitFor('[data-testid="msg-inline-translate"]', { timeoutMs: 6000 });
    await P.waitFor(() => (document.querySelector('[data-testid="msg-inline-translate"]')?.innerText ?? '').includes('Mock译→日语'), { timeoutMs: 6000 });

    // 4. 跨 App 系统划词「Polaris 翻译」（share 事件带 mode: 'translate'）→ 直接弹译文浮卡，不出现 .pp-inbox
    await fetch(new URL('__share', appUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Cross app selected text', mode: 'translate' }),
    });
    await P.evaluate(() => window.dispatchEvent(new Event('polaris:host')));
    await P.waitFor('[data-testid="translate-quick-card"]', { timeoutMs: 5000 });
    await P.waitFor(() => (document.querySelector('[data-testid="translate-quick-result"]')?.innerText ?? '').includes('Mock译→日语'), { timeoutMs: 6000 });
    const hasInbox = await P.evaluate(() => !!document.querySelector('.pp-inbox'));
    assert.equal(hasInbox, false, '跨 App 划词直译不应污染主屏分享收件条');
    await P.click('[aria-label="关闭翻译浮卡"]');
    await P.waitFor(() => !document.querySelector('[data-testid="translate-quick-card"]'));
  });

  await step('全程没有 JavaScript 报错', async () => {
    const noise = /favicon|React DevTools|\[vite\]/;
    assert.deepEqual(P.consoleErrors.filter((e) => !noise.test(e)), []);
  });
} catch (e) {
  console.error('\n端到端测试失败：', e.message ?? e);
} finally {
  await chrome?.close().catch(() => {});
  await vite?.close().catch(() => {});
  await mock?.stop().catch(() => {});
  await comp?.stop().catch(() => {});
  await sleep(200);
  if (pcDir) await rm(pcDir, { recursive: true, force: true }).catch(() => {});
}

process.exit(summary('桌面端到端') ? 0 : 1);
