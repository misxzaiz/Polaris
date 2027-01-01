/**
 * 卡顿验证·生产 build 复审轮：
 * 上轮 E/B 场景全部在 Vite dev 模式测得，jsxDEV/开发检查会显著放大 React 开销。
 * 本轮用 vite preview 服务生产 dist 重测，全部 4x CPU 节流：
 *   A') 主对话短会话流式（基线）
 *   E') 主对话 600 条历史流式
 *   B') 聊天室 300 条历史流式
 * 并对 E' 抓函数级 profile 定位生产模式真凶。
 *
 *   node dev/e2e-jank-repro4.mjs
 */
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
  console.log(`  观测 ${r.totalMs}ms | 长任务 ${r.longTaskCount} 个/${r.longMs}ms(最差 ${r.worstLong}ms) | >50ms 丢帧 ${r.janky} | P95 ${r.p95}ms`);
}

// 简易静态文件服务 dist/ + 复用 dev 桥插件（~relay/~native 同源中继，生产 build 走真实桥路径）
import { readFile } from 'node:fs/promises';
import { createServer as createViteMiddleware } from 'vite';
import { devBridgePlugin } from './bridge-plugin.mjs';

function startPreviewServer() {
  return new Promise(async (resolve) => {
    const server = http.createServer();
    // 先挂 Vite 中间件（桥插件），不匹配的落到静态 dist
    const viteMiddleware = await createViteMiddleware({
      root: ROOT,
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false },
      plugins: [devBridgePlugin()],
      appType: 'custom',
    });
    server.on('request', (req, res) => {
      viteMiddleware.middlewares(req, res, async () => {
        try {
          let p = req.url?.split('?')[0] ?? '/';
          if (p === '/') p = '/index.html';
          const file = path.join(ROOT, 'dist', p);
          const data = await readFile(file);
          res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
          res.end(data);
        } catch {
          try {
            const data = await readFile(path.join(ROOT, 'dist', 'index.html'));
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(data);
          } catch {
            res.writeHead(404); res.end('not found');
          }
        }
      });
    });
    server.listen(PREVIEW_PORT, '127.0.0.1', () => resolve(server));
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };
let vite, chrome, llm, preview;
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
  await P.waitFor(() => document.body.innerText.includes('第60段'), { timeoutMs: 90000, intervalMs: 500 }).catch(async () => {
    const txt = await P.evaluate(() => document.body.innerText.slice(0, 400));
    const storeTurn = await P.evaluate(async () => {
      try { return { body: document.body.innerText.slice(0, 150) }; } catch { return null; }
    }).catch(() => null);
    console.log('  [诊断] 第60段未出现。页面文字头部:', txt.replace(/\n/g, '|').slice(0, 200));
    console.log('  [诊断] controller 可达:', JSON.stringify(storeTurn));
  });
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
  const opened = await P.evaluate(() => {
    const items = [...document.querySelectorAll('.pp-session-main')];
    const hit = items.find((n) => n.textContent?.includes('长历史测试会话'));
    hit?.click();
    return { found: !!hit, total: items.length };
  });
  console.log(`会话点击: ${JSON.stringify(opened)}`);
  await sleep(1500); // 等 600 条渲染
  // 关抽屉
  await P.evaluate(() => {
    const backdrop = document.querySelector('.pp-drawer-backdrop');
    backdrop?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await sleep(400);
  await P.evaluate(RESET);
  // 等流式 turn 出现并完成：长历史会话的消息节点从 600 → 601（新增 1 条助手消息）
  const before = await P.evaluate(() => document.querySelectorAll('.pp-pager [data-msg-id], .pp-list [data-msg-id]').length);
  await P.type('textarea.pp-input', '再聊聊');
  await P.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes('发送') || b.className.includes('send'));
    btn?.click();
  });
  // 等待：流式 turn 节点出现（is-streaming 类或新增消息）
  const streamingAppeared = await P.waitFor(() => {
    const cur = document.querySelectorAll('.pp-pager [data-msg-id], .pp-list [data-msg-id]').length;
    return cur > before;
  }, { timeoutMs: 20000, intervalMs: 300 }).catch(() => false);
  console.log(`E 流式开始: ${streamingAppeared ? '是' : '否'}（消息节点 ${before} → ${await P.evaluate(() => document.querySelectorAll('.pp-pager [data-msg-id], .pp-list [data-msg-id]').length)}）`);
  // 等流式完成：turn 结束（发送按钮恢复 / .pp-meta-live 消失）
  await P.waitFor(() => !document.querySelector('.pp-meta-live'), { timeoutMs: 90000, intervalMs: 800 }).catch(() => false);
  await sleep(600);
  const eLong = await P.evaluate(COLLECT);
  report("E') 生产 build 主对话 600 条历史流式 · 4x", eLong);

  // ---------- B') 聊天室 300 条历史 ----------
  const seededRoom = await P.evaluate(SEED_CHATROOM_HISTORY, 300);
  console.log(`聊天室历史种入: ${seededRoom ? '成功' : '失败'}`);
  await P.evaluate(RESET);
  await P.click('[data-testid="topbar-chatroom-btn"]');
  await P.waitFor('[data-testid="chatroom-screen"]', { timeoutMs: 15000 });
  await sleep(600);
  await P.evaluate(RESET);
  await P.type('[data-testid="chatroom-composer"] textarea.pp-input', '随便聊聊天气');
  await P.click('[data-testid="chatroom-send-btn"]');
  await P.waitFor(() => document.body.innerText.includes('第48轮'), { timeoutMs: 90000, intervalMs: 500 }).catch(() => false);
  await sleep(600);
  const bRoom = await P.evaluate(COLLECT);
  report("B') 生产 build 聊天室 300 条历史流式 · 4x", bRoom);

  console.log('\n== 生产 build 三场景对比（4x CPU 节流） ==');
  for (const [label, r] of [['A 主对话短会话', aShort], ['E 主对话600条', eLong], ['B 聊天室300条', bRoom]]) {
    if (r) console.log(`  ${label.padEnd(12)} 长任务 ${String(r.longTaskCount).padStart(3)} 个 / ${String(r.longMs).padStart(6)}ms 阻塞 / P95 ${String(r.p95).padStart(4)}ms`);
  }
  if (chrome?.consoleErrors?.length) console.log('\n页面错误:', chrome.consoleErrors.slice(0, 5));
} finally {
  try { await chrome?.close(); } catch {}
  try { await preview?.close(); } catch {}
  try { await llm?.server?.close(); } catch {}
}
