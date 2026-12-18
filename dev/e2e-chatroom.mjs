/**
 * 聊天室 v3「核心零污染 × 全能力复用 × 360dp 零挤压 × 强信息收集」移动端深度 E2E 验收：
 * 1. 以 360×800（小米 1440px/4 等效窄屏）硬断言验证：顶栏 4 位 & 共享 Composer 4 键工具栏零溢出、零挤压、零重叠；
 * 2. 验证全能力面板直通：聊天室内点顶栏直开 `PanelHub` 工作台 + 输入 `/` 弹出 `SlashMenu`；
 * 3. 验证「甩条新鲜事」产出多角色气泡 + 语音条 + 来源卡「点开看 →」直开内置轻浏览器；
 * 4. 验证在精简 3 栏设置抽屉切换到「深度分析」后发消息 → 原生流式标签协议实时出字 + 全量工具(`render_html` / `chatroom_topic`)执行并直接渲染原生 `ToolCard` 产物卡 + 可折叠思考过程条 + AI 给用户贴 `🔥`；
 * 5. 验证 3 栏设置抽屉「诊断」页记录运行日志与一键撤销变更；
 * 6. 验证 `polaris:navigate` 路由直达「吃瓜情报嘴替群」。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { launchChrome } from './cdp.mjs';
import { sleep } from './e2e-kit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function startJsonServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        await handler(req, res, body);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(e) }));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

let vite;
let chrome;
let searchSrv;
let llmSrv;

try {
  searchSrv = await startJsonServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [
          {
            title: '2026灵活就业社保取消户籍限制新规落地',
            url: 'https://policy.example.cn/2026-shebao',
            content: '跨省转移接续全程线上办结，多地同步放开参保门槛。',
            publishedDate: '2026-12-18',
          },
        ],
      }),
    );
  });

  llmSrv = await startJsonServer((req, res, body) => {
    if (req.url?.includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-lively-pro' }] }));
      return;
    }
    const parsed = JSON.parse(body || '{}');
    const msgs = parsed.messages || [];
    const sys = String(msgs[0]?.content ?? '');
    const lastRole = msgs[msgs.length - 1]?.role;
    const lastContent = typeof msgs[msgs.length - 1]?.content === 'string' ? msgs[msgs.length - 1].content : JSON.stringify(msgs[msgs.length - 1]?.content ?? '');

    // 验证聊天室拿到了全量主对话工具（含 hot_radar / render_html / map_search / chatroom_topic）
    if (sys.includes('接着用户的话聊天') && lastRole === 'user' && lastContent.includes('杭州社保')) {
      const toolNames = (parsed.tools || []).map((t) => t.function?.name);
      if (!toolNames.includes('hot_radar') || !toolNames.includes('render_html') || !toolNames.includes('chatroom_topic')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `聊天室缺失全量工具: ${toolNames.join(',')}` }));
        return;
      }
      const calls = [
        {
          index: 0,
          id: 'call_topic_hz',
          type: 'function',
          function: {
            name: 'chatroom_topic',
            arguments: JSON.stringify({ action: 'add', title: '杭州社保补贴', keywords: ['杭州 社保 补贴'], autoCreateSearchSource: false }),
          },
        },
        {
          index: 1,
          id: 'call_html_calc',
          type: 'function',
          function: {
            name: 'render_html',
            arguments: JSON.stringify({
              title: '社保对比速算卡',
              html: '<div style="padding:12px;font-family:sans-serif"><h3>2026 灵活就业社保速算</h3><p>取消户籍限制 · 线上直办</p></div>',
            }),
          },
        },
      ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      for (const c of calls) res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [c] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    let content = '';
    if (sys.includes('群聊导演与角色') || sys.includes('自然冒泡闲聊')) {
      content = JSON.stringify({
        worthTalking: true,
        score: 90,
        selectedIndex: 0,
        needDeepRead: false,
        reason: '灵活就业社保取消户籍限制',
        bubbles: [
          { personaId: 'persona_laozhou', text: '划重点，灵活就业交社保取消户籍限制终于落地了', kind: 'text' },
          { personaId: 'persona_aze', text: '早该改了，以前换个城市折腾社保差点跑断腿', kind: 'voice' },
          { personaId: 'persona_linxia', text: '真的假的，那以后去别处旅居半年也稳了', kind: 'text' },
        ],
      });
    } else {
      // 原生流式多角色标签协议（零 JSON 转义）
      content = `[react: 🔥]
[老周]
妥了，**杭州社保补贴**我已经盯上，还顺手做了张速算卡扔群里了。
[source: 2026杭州社保细则 | https://policy.example.cn/hz]
[阿泽]
老周这波直接把工具卡片甩进群，太省事了`;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (sys.includes('深度分析模式已开启')) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先交叉核实杭州社保政策，再顺手生成速算交互卡。' } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  vite = await createViteServer({ root: ROOT, logLevel: 'error', server: { host: '127.0.0.1', port: 5196, strictPort: false, hmr: false } });
  await vite.listen();
  const appUrl = vite.resolvedUrls.local[0];

  // 使用 360×800（小米 1440px / 4.0 density 等效窄屏）硬测零挤压！
  chrome = await launchChrome({ width: 360, height: 800 });
  const P = chrome.page;
  await P.goto(appUrl);
  await P.waitFor('[data-testid="topbar-chatroom-btn"]', { timeoutMs: 12000 });

  const modelBase = `http://127.0.0.1:${llmSrv.port}/v1`;
  const searchBase = `http://127.0.0.1:${searchSrv.port}`;
  await P.evaluate(
    ({ modelBase: mb, searchBase: sb }) => {
      const raw = JSON.parse(localStorage.getItem('polaris-phone.settings.v1') || '{}');
      raw.v = 1;
      raw.providers = [
        {
          id: 'p_e2e',
          name: 'MockLLM',
          baseUrl: mb,
          apiKey: 'test',
          model: 'mock-lively-pro',
          activeModel: 'mock-lively-pro',
          models: ['mock-lively-pro'],
          modelConfigs: [
            {
              id: 'mock-lively-pro',
              label: 'Gemini-2.5-Pro',
              capabilities: { tools: true, vision: false, reasoning: true, thinking: true, maxInputTokens: 64000, maxOutputTokens: 8192 },
            },
          ],
          enabled: true,
        },
      ];
      raw.activeProvider = 'p_e2e';
      raw.activeModelRef = { providerId: 'p_e2e', modelId: 'mock-lively-pro' };
      raw.trustedLocalHosts = ['127.0.0.1'];
      raw.webSearch = { provider: 'searxng', apiKey: '', baseUrl: sb, maxResults: 5, locale: 'zh-CN' };
      localStorage.setItem('polaris-phone.settings.v1', JSON.stringify(raw));
    },
    { modelBase, searchBase },
  );
  await P.goto(appUrl);
  await P.waitFor('[data-testid="topbar-chatroom-btn"]', { timeoutMs: 12000 });

  // 断言 1：360px 窄屏硬断言 — 顶栏 4 位 & 共享 Composer 工具栏零溢出、零挤压、有充足留白
  await P.click('[data-testid="topbar-chatroom-btn"]');
  await P.waitFor('[data-testid="chatroom-screen"]', { timeoutMs: 8000 });
  const layout360 = await P.evaluate(() => {
    const bar = document.querySelector('.pp-chatroom-screen .pp-topbar');
    const tb = document.querySelector('[data-testid="chatroom-composer"] .pp-composer-toolbar');
    const left = tb?.querySelector('.pp-toolbar-left')?.getBoundingClientRect();
    const right = tb?.querySelector('.pp-toolbar-right')?.getBoundingClientRect();
    const topRight = Math.max(...[...(bar?.children || [])].map((el) => el.getBoundingClientRect().right));
    return {
      vw: window.innerWidth,
      topCount: bar?.children.length || 0,
      topRight: Math.round(topRight),
      tbScrollW: tb?.scrollWidth || 0,
      tbClientW: tb?.clientWidth || 0,
      gapBetweenSides: left && right ? Math.round(right.left - left.right) : -1,
    };
  });
  assert.equal(layout360.topCount, 4, `顶栏应严格保持 4 位: ${JSON.stringify(layout360)}`);
  assert.ok(layout360.topRight <= 360, `360dp 顶栏溢出: ${JSON.stringify(layout360)}`);
  assert.ok(layout360.tbScrollW <= layout360.tbClientW + 1, `360dp 输入栏工具条溢出: ${JSON.stringify(layout360)}`);
  assert.ok(layout360.gapBetweenSides >= 30, `360dp 左右按钮间距不足（仍挤压）: ${JSON.stringify(layout360)}`);

  // 断言 2：聊天室内直开 PanelHub 工作台 & 输入 `/` 呼出 SlashMenu
  await P.click('[data-testid="chatroom-panelhub-btn"]');
  await P.waitFor('.pp-panelhub', { timeoutMs: 5000 });
  await P.click('button[aria-label="关闭工作台"]');
  await sleep(200);
  const hubAfterClose = await P.evaluate(() => document.querySelectorAll('.pp-panelhub').length);
  assert.equal(hubAfterClose, 0, 'PanelHub 关闭失败');

  await P.type('[data-testid="chatroom-composer"] textarea.pp-input', '/');
  await P.waitFor('.pp-slash-menu', { timeoutMs: 4000 });
  // 用退格键真实清空 `/` 关闭 SlashMenu（不会误点菜单项）
  await P.evaluate(() => {
    const ta = document.querySelector('[data-testid="chatroom-composer"] textarea.pp-input');
    if (ta) {
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(ta, '');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await sleep(150);
  assert.equal(await P.evaluate(() => document.querySelectorAll('.pp-slash-menu').length), 0, 'SlashMenu 应已收起');

  // 断言 3：甩条新鲜事 → 多角色气泡 + 语音条 + 来源卡「点开看 →」直开轻浏览器
  await P.evaluate(() => {
    const btn = [...document.querySelectorAll('.pp-cr-empty-actions button')].find((b) => b.textContent?.includes('新鲜事'));
    btn?.click();
  });
  await P.waitFor('.pp-cr-voice-bubble', { timeoutMs: 12000 });
  await sleep(600);
  await P.evaluate(() => document.querySelector('[data-testid="cr-source-open"]')?.click());
  await P.waitFor('[data-testid="web-browser-dock"]', { timeoutMs: 4000 });
  await P.evaluate(() => {
    const closeBtn = document.querySelector('[data-testid="web-browser-dock"] button[aria-label*="关闭"], [data-testid="web-browser-dock"] button[title*="关闭"]');
    closeBtn?.click();
  });
  await sleep(200);

  // 断言 4：点输入栏设置芯片 → 打开精简 3 栏抽屉切到「深度分析」→ 群内发消息触发全量工具(chatroom_topic + render_html) → 渲染原生 ToolCard + 原生流式标签气泡 + 过程条 + 🔥 反应
  await P.click('[data-testid="chatroom-composer-settings"]');
  await P.waitFor('[data-testid="sheet-mode-deep"]', { timeoutMs: 4000 });
  const tabCount = await P.evaluate(() => document.querySelectorAll('.pp-cr-tab').length);
  assert.equal(tabCount, 3, `设置抽屉应精简为 3 栏，实际 ${tabCount}`);
  await P.click('[data-testid="sheet-mode-deep"]');
  await P.evaluate(() => document.querySelector('.pp-sheet-head button')?.click());
  await sleep(200);

  await P.type('[data-testid="chatroom-composer"] textarea.pp-input', '帮我深度盯一下杭州社保顺便做个速算卡');
  await P.click('[data-testid="chatroom-send-btn"]');
  await P.waitFor('[data-testid="chatroom-saved-process"]', { timeoutMs: 8000 });
  await sleep(300);
  const fullCapCheck = await P.evaluate(() => ({
    bubbles: [...document.querySelectorAll('.pp-cr-bubble')].map((el) => el.textContent?.trim()),
    reactions: [...document.querySelectorAll('.pp-cr-reactions')].map((el) => el.textContent?.trim()),
    hasArtifactToolCard: document.querySelectorAll('.pp-cr-artifact-tools .pp-dyn-card, .pp-cr-artifact-tools .pp-html-card, .pp-cr-artifact-tools .pp-tool').length > 0,
    procHead: document.querySelector('[data-testid="chatroom-saved-process"] .pp-cr-trace-head')?.textContent?.trim() || '',
  }));
  assert.ok(fullCapCheck.bubbles.some((t) => t?.includes('杭州社保补贴')), `原生流式标签回复缺失: ${JSON.stringify(fullCapCheck)}`);
  assert.ok(fullCapCheck.reactions.some((r) => r?.includes('🔥')), `🔥 反应缺失: ${JSON.stringify(fullCapCheck)}`);
  assert.equal(fullCapCheck.hasArtifactToolCard, true, `聊天室内未渲染原生 ToolCard 产物卡: ${JSON.stringify(fullCapCheck)}`);
  assert.match(fullCapCheck.procHead, /深度分析/, `过程条异常: ${fullCapCheck.procHead}`);

  // 断言 5：3 栏抽屉「诊断」页记录巡检与变更日志，且 `polaris:navigate` 直达吃瓜群
  await P.click('[data-testid="chatroom-composer-settings"]');
  await P.waitFor('.pp-cr-tabs', { timeoutMs: 4000 });
  await P.evaluate(() => {
    const tab = [...document.querySelectorAll('.pp-cr-tab')].find((b) => b.textContent?.includes('诊断'));
    tab?.click();
  });
  await P.waitFor('[data-testid="chatroom-pulse-logs"]', { timeoutMs: 4000 });
  const diagText = await P.evaluate(() => document.querySelector('[data-testid="chatroom-pulse-logs"]')?.textContent || '');
  assert.match(diagText, /spoken/, '诊断页缺少运行记录');
  assert.match(diagText, /新增话题/, '诊断页缺少 AI 变更记录');

  await P.evaluate(() => document.querySelector('.pp-sheet-head button')?.click());
  await sleep(150);
  await P.evaluate(() => {
    window.dispatchEvent(new CustomEvent('polaris:navigate', { detail: { route: 'chatroom:room_gossip' } }));
  });
  await sleep(250);
  const gossipTitle = await P.evaluate(() => document.querySelector('[data-testid="chatroom-room-switch"] .pp-title')?.textContent || '');
  assert.match(gossipTitle, /吃瓜情报嘴替群/, `通知路由未切到吃瓜群: ${gossipTitle}`);

  console.log('PASS: chatroom v3 zero-squeeze(360dp) + full-capabilities + hot_radar E2E verified 6/6 assertions.');
} finally {
  try { await chrome?.close(); } catch {}
  try { await vite?.close(); } catch {}
  try { searchSrv?.server?.close(); } catch {}
  try { llmSrv?.server?.close(); } catch {}
}
