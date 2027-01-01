/**
 * 卡顿验证·生产 build 复审轮：
 * 上轮 E/B 场景全部在 Vite dev 模式测得，jsxDEV/开发检查会显著放大 React 开销。
 * 本轮用 vite preview 服务生产 dist 重测，全部 4x CPU 节流：
 *   A') 主对话短会话流式（基线）
 *   E') 主对话 600 条历史流式
 *   B') 聊天室 300 条历史流式
 * 同时检查长历史首屏挂载、进度条直跳、跨窗口阅读位置与滚动展开。
 *
 *   npm run build 后执行 node dev/e2e-jank-repro4.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from './cdp.mjs';
import { sleep } from './e2e-kit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREVIEW_PORT = 5281;

function buildLongReply(rounds) {
  const parts = [];
  for (let i = 0; i < rounds; i++) {
    parts.push(`第${i + 1}段：今天聊聊最近的天气变化，听说周末要降温，大家记得添衣服。我还看到一条新闻说今年冬天会是近几年最冷的，不过来源不太确定。`);
  }
  return parts.join('\n\n');
}
const LONG_REPLY = buildLongReply(60);
const REASONING = '先梳理话题脉络，评估各来源可信度，再决定从哪个角度切入。逐条核对城市与数据，避免与既有记忆重复。'.repeat(40);

function startLlmServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.url?.includes('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-jank-pro' }] }));
        return;
      }
      const parsed = JSON.parse(body || '{}');
      const sys = String(parsed.messages?.[0]?.content ?? '');
      // 聊天室 gate 请求（值得聊判定）
      if (sys.includes('群聊导演与角色') || sys.includes('自然冒泡闲聊')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ worthTalking: true, score: 90, selectedIndex: 0, reason: '测试', bubbles: [] }));
        return;
      }
      // 聊天室正文：输出聊天室标签协议的 6K 字回复（模拟 group 模式群聊长流）
      let content;
      if (sys.includes('接着用户的话聊天')) {
        const rounds = [];
        for (let i = 0; i < 48; i++) {
          rounds.push(`[${['老周', '阿慧', '小美'][i % 3]}]\n第${i + 1}轮：今天聊聊最近的天气变化，听说周末要降温，大家记得添衣服。我还看到新闻说今年冬天会是近几年最冷的，不知道真假。(reaction:点头)\n`);
        }
        content = rounds.join('');
      } else {
        content = LONG_REPLY;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const rChunks = [];
      for (let i = 0; i < REASONING.length; i += 12) rChunks.push(REASONING.slice(i, i + 12));
      for (const c of rChunks) { write({ choices: [{ delta: { reasoning_content: c } }] }); await new Promise((r) => setTimeout(r, 8)); }
      const cChunks = [];
      for (let i = 0; i < content.length; i += 12) cChunks.push(content.slice(i, i + 12));
      for (const c of cChunks) { write({ choices: [{ delta: { content: c } }] }); await new Promise((r) => setTimeout(r, 8)); }
      write({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const INJECT_PROBE = () => {
  window.__jank = { longTasks: [], frames: [], t0: performance.now() };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__jank.longTasks.push(Math.round(e.duration));
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
  let last = performance.now();
  const tick = (now) => {
    const d = now - last; last = now;
    if (d > 8) window.__jank.frames.push(Math.round(d));
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
const COLLECT = () => {
  const j = window.__jank;
  const sorted = [...j.frames].sort((a, b) => a - b);
  return {
    totalMs: Math.round(performance.now() - j.t0),
    longTaskCount: j.longTasks.length,
    longMs: j.longTasks.reduce((s, x) => s + x, 0),
    worstLong: j.longTasks.reduce((m, x) => Math.max(m, x), 0),
    janky: j.frames.filter((d) => d > 50).length,
    p95: sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0,
  };
};
const RESET = () => { window.__jank.longTasks = []; window.__jank.frames = []; window.__jank.t0 = performance.now(); };

const SEED_LONG_SESSION = (count) => new Promise((resolve) => {
  const now = Date.now();
  const msgs = [];
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0;
    msgs.push({
      id: `sm_${i}`,
      role: isUser ? 'user' : 'assistant',
      at: now - (count - i) * 120_000,
      content: isUser
        ? `帮我看看第${Math.ceil((i + 1) / 2)}个问题，最近天气怎么样，有什么推荐的周末安排吗？`
        : `好的，关于这个问题：今天聊聊最近的天气变化，听说周末要降温，大家记得添衣服。我还看到一条新闻说今年冬天会是近几年最冷的，不过来源不太确定，需要再核实一下。\n\n- **要点一**：温度变化趋势明显\n- **要点二**：注意保暖措施\n\n\`\`\`js\nconsole.log("demo");\n\`\`\``,
      modelId: 'mock-jank-pro',
    });
  }
  const req = indexedDB.open('polaris-phone', 5);
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction('sessions', 'readwrite');
    tx.objectStore('sessions').put({ id: 'sess_longhist_e2e', title: '长历史测试会话', createdAt: now - count * 120_000, updatedAt: now, messages: msgs });
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => { db.close(); resolve(false); };
  };
  req.onerror = () => resolve(false);
});

const SEED_CHATROOM_HISTORY = (count) => {
  const mk = (() => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}`; })();
  const names = ['阿泽', '林夏', '老周', 'star'];
  const texts = [
    '划重点，灵活就业交社保取消户籍限制终于落地了',
    '早该改了，以前换个城市折腾社保差点跑断腿',
    '真的假的，那以后去别处旅居半年也稳了',
    '周末降温大家记得添衣服，我看了三条新闻都说今年是最冷冬天',
    '这个数据来源不太靠谱，等官宣再信吧',
    '刚在路上看到有人穿羽绒服了，离谱',
    '食堂新出的麻辣香锅真不错，就是排队能排二十分钟',
    '最近在追的剧更完了，结局居然是开放式，气死',
  ];
  const msgs = [];
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    msgs.push({
      id: `seed_${i}`,
      roomId: 'room_banter',
      senderId: ['persona_aze', 'persona_linxia', 'persona_laozhou', 'persona_star'][i % 4],
      senderName: names[i % 4],
      text: texts[i % texts.length],
      kind: 'text',
      at: now - (count - i) * 6 * 60_000,
      reactions: i % 7 === 0 ? { '🔥': ['persona_aze'] } : {},
    });
  }
  return new Promise((resolve) => {
    const req = indexedDB.open('polaris-phone', 5);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('plugin_kv', 'readwrite');
      const store = tx.objectStore('plugin_kv');
      store.put({ k: `chatroom:messages.room_banter.${mk}`, v: msgs });
      store.put({ k: 'chatroom:msg_index.room_banter', v: { months: [mk], totalCount: msgs.length } });
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onerror = () => { db.close(); resolve(false); };
    };
    req.onerror = () => resolve(false);
  });
};

function report(label, r) {
  console.log(`\n== ${label} ==`);
  if (!r) { console.log('  （无数据）'); return; }
  console.log(`  观测 ${r.totalMs}ms | 长任务 ${r.longTaskCount} 个/${r.longMs}ms(最差 ${r.worstLong}ms) | >50ms 帧间隔 ${r.janky} | P95 ${r.p95}ms`);
}

// 使用 Vite 的生产预览服务，开发桥只处理本机模拟请求。
import { preview as vitePreview } from 'vite';
import { devBridgePlugin } from './bridge-plugin.mjs';

async function startPreviewServer() {
  const bridge = devBridgePlugin();
  return vitePreview({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    preview: { host: '127.0.0.1', port: PREVIEW_PORT, strictPort: true },
    plugins: [{ name: bridge.name, configurePreviewServer: bridge.configureServer }],
  });
}

let chrome, llm, preview;
try {
  llm = await startLlmServer();
  preview = await startPreviewServer();
  const appUrl = `http://127.0.0.1:${PREVIEW_PORT}/`;
  chrome = await launchChrome({ width: 390, height: 844 });
  const P = chrome.page;
  await P.goto(appUrl);
  await P.waitFor('[data-testid="topbar-chatroom-btn"]', { timeoutMs: 15000 });
  await P.evaluate((mb) => {
    const raw = JSON.parse(localStorage.getItem('polaris-phone.settings.v1') || '{}');
    raw.v = 1;
    raw.providers = [{
      id: 'p_jank', name: 'MockJank', baseUrl: mb, apiKey: 'test',
      model: 'mock-jank-pro', activeModel: 'mock-jank-pro', models: ['mock-jank-pro'],
      modelConfigs: [{ id: 'mock-jank-pro', label: 'JankPro', capabilities: { tools: false, vision: false, reasoning: true, thinking: false, maxInputTokens: 64000, maxOutputTokens: 16384 } }],
      enabled: true,
    }];
    raw.activeProvider = 'p_jank';
    raw.activeModelRef = { providerId: 'p_jank', modelId: 'mock-jank-pro' };
    raw.trustedLocalHosts = ['127.0.0.1'];
    localStorage.setItem('polaris-phone.settings.v1', JSON.stringify(raw));
  }, `http://127.0.0.1:${llm.port}/v1`);
  await P.goto(appUrl);
  await P.waitFor('[data-testid="topbar-chatroom-btn"]', { timeoutMs: 15000 });
  await P.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await P.evaluate(INJECT_PROBE);

  // ---------- A') 主对话短会话基线 ----------
  await P.evaluate(RESET);
  await P.type('textarea.pp-input', '随便聊聊');
  await P.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes('发送') || b.className.includes('send'));
    btn?.click();
  });
  await P.waitFor(() => document.querySelector('.pp-msg-assistant[data-msg-id]')?.textContent.includes('第60段'), { timeoutMs: 90000, intervalMs: 500 });
  await sleep(600);
  const aShort = await P.evaluate(COLLECT);
  report("A') 生产 build 主对话短会话流式 · 4x", aShort);

  // ---------- E') 主对话 600 条历史 ----------
  const seeded = await P.evaluate(SEED_LONG_SESSION, 600);
  console.log(`长会话种入(600条): ${seeded ? '成功' : '失败'}`);
  // 种入后 reload 让 App 启动时从 IDB 读到新会话（store.sessions 来自启动时的 repo.list()）
  await P.reload();
  await sleep(2500);
  await P.waitFor('[data-testid="topbar-chatroom-btn"]', { timeoutMs: 20000 });
  await P.evaluate(INJECT_PROBE); // reload 后重新挂探针
  await P.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 }); // 确认节流仍在
  // 走真实 UI：开抽屉 → 点长历史会话
  const drawerOpened = await P.evaluate(() => {
    const btn = document.querySelector('.pp-menu-btn') ?? [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes('会话'));
    btn?.click();
    return !!btn;
  });
  await sleep(600);
  const drawerVisible = await P.evaluate(() => !!document.querySelector('.pp-drawer, .pp-session-list'));
  console.log(`抽屉打开: ${drawerOpened ? '点了' : '按钮没找到'} / 可见 ${drawerVisible}`);
  await P.evaluate(RESET);
  const opened = await P.evaluate(() => {
    const items = [...document.querySelectorAll('.pp-session-main')];
    const hit = items.find((n) => n.textContent?.includes('长历史测试会话'));
    hit?.click();
    return { found: !!hit, total: items.length };
  });
  console.log(`会话点击: ${JSON.stringify(opened)}`);
  assert.ok(seeded && opened.found);
  await P.waitFor('[data-msg-id="sm_599"]');
  await sleep(600);
  report('打开长会话 · 4x', await P.evaluate(COLLECT));
  const mounted = await P.evaluate(() => document.querySelectorAll('[data-session-id="sess_longhist_e2e"] .pp-msg').length);
  console.log('首屏挂载消息数', mounted);
  assert.ok(mounted > 0 && mounted < 60);
  await P.evaluate(RESET);
  await P.type('textarea.pp-input', '再聊聊');
  await P.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes('发送') || b.className.includes('send'));
    btn?.click();
  });
  await P.waitFor(() => {
    const list = document.querySelector('[data-session-id="sess_longhist_e2e"]');
    return [...list.querySelectorAll('.pp-msg-assistant[data-msg-id]')].at(-1)?.textContent.includes('第60段');
  }, { timeoutMs: 90000, intervalMs: 350 });
  await sleep(600);
  const eLong = await P.evaluate(COLLECT);
  report("E') 生产 build 主对话 600 条历史流式 · 4x", eLong);

  const atBottom = () => {
    const list = document.querySelector('[data-session-id="sess_longhist_e2e"]');
    return list.scrollHeight - list.clientHeight - list.scrollTop < 3;
  };
  await P.waitFor(atBottom);
  const rail = await P.evaluate(() => {
    const el = document.querySelector('.pp-rail');
    const rect = el.getBoundingClientRect();
    return { count: Number(el.getAttribute('aria-valuemax')), x: rect.left + rect.width / 2, y: rect.top + 0.5 };
  });
  assert.equal(rail.count, 301);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await P.cdp.send('Input.dispatchMouseEvent', { type, x: rail.x, y: rail.y, button: 'left', clickCount: 1 });
  }
  await P.waitFor(() => {
    const first = document.querySelector('[data-msg-id="sm_0"]');
    return first && first.closest('.pp-list').scrollTop < 30;
  });
  await P.waitFor('.pp-win-shell.is-active .pp-tobottom');
  await P.click('.pp-win-shell.is-active .pp-tobottom');
  await P.waitFor(atBottom);
  assert.ok(await P.evaluate(() => document.querySelectorAll('.pp-msg').length < 100), '跳转不应展开沿途全部消息');
  await P.evaluate(() => {
    const list = document.querySelector('[data-session-id="sess_longhist_e2e"]');
    const middle = list.querySelector('[data-history-start="300"]');
    list.scrollTop += middle.getBoundingClientRect().top - list.getBoundingClientRect().top;
  });
  await P.waitFor('[data-msg-id="sm_300"]');
  await P.waitFor('.pp-win-shell.is-active .pp-tobottom');
  const readingTop = await P.evaluate(() => document.querySelector('[data-session-id="sess_longhist_e2e"]').scrollTop);
  await P.evaluate(() => document.querySelector('.pp-win-shell:not(.is-active) .pp-win-close').click());
  await P.waitFor(() => !document.querySelector('.pp-pager'));
  const restored = await P.evaluate(() => document.querySelector('[data-msg-id="sm_300"]')?.closest('.pp-list').scrollTop);
  assert.ok(Math.abs(restored - readingTop) < 3, '切回单窗时恢复已展开的阅读位置');

  // ---------- B') 聊天室 300 条历史 ----------
  const seededRoom = await P.evaluate(SEED_CHATROOM_HISTORY, 300);
  console.log(`聊天室历史种入: ${seededRoom ? '成功' : '失败'}`);
  await P.evaluate(RESET);
  await P.click('[data-testid="topbar-chatroom-btn"]');
  await P.waitFor('[data-testid="chatroom-screen"]', { timeoutMs: 15000 });
  await sleep(600);
  await P.evaluate(RESET);
  assert.ok(seededRoom);
  await P.waitFor('[data-testid="cr-bubble-seed_299"]');
  const roomMounted = await P.evaluate(() => document.querySelectorAll('.pp-cr-block').length);
  assert.ok(roomMounted > 0 && roomMounted < 60);
  await P.type('[data-testid="chatroom-composer"] textarea.pp-input', '随便聊聊天气');
  await P.click('[data-testid="chatroom-send-btn"]');
  await P.waitFor(() => document.body.innerText.includes('第48轮') && !!document.querySelector('[data-testid="chatroom-send-btn"]'), { timeoutMs: 90000, intervalMs: 500 });
  await sleep(600);
  const bRoom = await P.evaluate(COLLECT);
  report("B') 生产 build 聊天室 300 条历史流式 · 4x", bRoom);

  console.log('\n== 生产 build 三场景对比（4x CPU 节流） ==');
  for (const [label, r] of [['A 主对话短会话', aShort], ['E 主对话600条', eLong], ['B 聊天室300条', bRoom]]) {
    if (r) console.log(`  ${label.padEnd(12)} 长任务 ${String(r.longTaskCount).padStart(3)} 个 / ${String(r.longMs).padStart(6)}ms 累计 / P95 ${String(r.p95).padStart(4)}ms`);
  }
  await P.evaluate(() => { document.querySelector('.pp-cr-list').scrollTop = 0; });
  await P.waitFor('[data-testid="cr-bubble-seed_0"]');
  assert.deepEqual(P.consoleErrors, []);
} finally {
  try { await chrome?.close(); } catch {}
  try { preview?.httpServer.close(); } catch {}
  try { await llm?.server?.close(); } catch {}
}
