/**
 * 极简 CDP（Chrome DevTools 协议）驱动，零依赖。
 *
 * 两处用到同一个驱动：
 *   - 桌面端：启动无头 Chrome，跑端到端测试；
 *   - Android：经 adb forward 连到 WebView 的调试端口，在真机/模拟器上做同样的事。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  `${process.env.LOCALAPPDATA ?? ''}/Google/Chrome/Application/chrome.exe`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

export function findChrome() {
  return CHROME_CANDIDATES.find((p) => p && existsSync(p)) ?? null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 连接一个调试目标的 WebSocket，返回发命令/收事件的客户端。 */
export function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const listeners = new Map();
    const onopen = () => {
      resolve({
        send(method, params = {}, timeoutMs = 30_000) {
          return new Promise((res, rej) => {
            const i = ++id;
            pending.set(i, { resolve: res, reject: rej, method });
            ws.send(JSON.stringify({ id: i, method, params }));
            setTimeout(() => {
              if (!pending.has(i)) return;
              pending.delete(i);
              rej(new Error(`CDP ${method} 超时`));
            }, timeoutMs);
          });
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event).add(fn);
          return () => listeners.get(event)?.delete(fn);
        },
        close() {
          try {
            ws.close();
          } catch {
            // 已关闭
          }
        },
      });
    };
    ws.addEventListener('open', onopen);
    ws.addEventListener('error', () => reject(new Error(`连不上调试目标：${wsUrl}`)));
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      } catch {
        return;
      }
      if (!msg) return;
      if (msg.id) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`CDP ${p.method} 失败：${msg.error.message}`));
        else p.resolve(msg.result);
      } else {
        for (const fn of listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
  });
}

/** 等一个 DevTools HTTP 端点就绪，并返回第一个页面目标的 WebSocket 地址（主机一律改写成 127.0.0.1，经 adb forward 时目标地址里的 localhost 可能不通）。 */
export async function pageTargetWs(port, { timeoutMs = 15_000 } = {}) {
  const base = `http://127.0.0.1:${port}`;
  const until = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < until) {
    try {
      const list = (await (await fetch(`${base}/json/list`)).json()) ?? [];
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && t.url) || list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return String(page.webSocketDebuggerUrl).replace(/^ws:\/\/[^/]+/i, `ws://127.0.0.1:${port}`);
      last = `目标列表：${list.map((t) => t.type).join(',') || '空'}`;
    } catch (e) {
      last = String(e.message ?? e);
    }
    await sleep(200);
  }
  throw new Error(`DevTools 端口 ${port} 没有就绪（${last}）`);
}

/**
 * 连到 Android WebView 的调试口。调用前先转发：
 *   adb forward tcp:<port> localabstract:webview_devtools_remote_<应用进程号>
 * 返回 { cdp, page }，page 的用法与桌面端一致。
 */
export async function androidPage(port, { timeoutMs = 15_000 } = {}) {
  const cdp = await connect(await pageTargetWs(port, { timeoutMs }));
  try {
    const page = await wrapPage(cdp, {});
    return { cdp, page };
  } catch (e) {
    cdp.close();
    throw e;
  }
}

/** 启动一个无头 Chrome，返回 { cdp, page, close }。 */
export async function launchChrome({ width = 390, height = 844, chrome, scale = 1 } = {}) {
  const exe = chrome ?? findChrome();
  if (!exe) throw new Error('找不到 Chrome/Edge，可用 chrome 参数指定路径');
  const port = 9400 + Math.floor(Math.random() * 400);
  const profile = await mkdtemp(path.join(tmpdir(), 'pp-chrome-'));
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    `--force-device-scale-factor=${scale}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--hide-scrollbars',
    '--mute-audio',
    'about:blank',
  ];
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  const cdp = await connect(await pageTargetWs(port));
  const page = await wrapPage(cdp, { width, height, scale });
  return {
    cdp,
    page,
    async close() {
      try {
        await Promise.race([cdp.send('Browser.close', {}, 3000), sleep(1500)]);
      } catch {
        // 浏览器可能已经退出
      }
      cdp.close();
      try {
        proc.kill();
      } catch {
        // 已退出
      }
      await sleep(300);
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/**
 * 把 CDP 连接包装成好用的页面操作：定位、点击、输入、等待、截图、取控制台错误。
 * 定位符可以是 CSS 选择器，或 { text, root?, exact? }（按可见文字找可点元素）。
 */
export async function wrapPage(cdp, { width, height, scale } = {}) {
  const consoleErrors = [];
  cdp.on('Runtime.exceptionThrown', (p) => {
    consoleErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? '未知异常');
  });
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  if (width && height) await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale ?? 1, mobile: false });

  const evaluate = async (fn, arg) => {
    const expression = `(${fn.toString()})(${JSON.stringify(arg) ?? 'undefined'})`;
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 60_000);
    if (r.exceptionDetails) {
      throw new Error(`页面内执行出错：${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    }
    return r.result.value;
  };

  const locate = (spec) =>
    evaluate((s) => {
      let el = null;
      if (typeof s === 'string') el = document.querySelector(s);
      else {
        const root = s.root ? document.querySelector(s.root) : document;
        const sel = s.sel ?? 'button, [role="button"], a, .pp-suggest-item, .pp-tab, .pp-tool-row, .pp-reasoning-head';
        const visible = (n) => n.getClientRects().length > 0;
        const cands = [...(root?.querySelectorAll(sel) ?? [])].filter((n) => visible(n) && (s.exact ? n.textContent.trim() === s.text : n.textContent.includes(s.text)));
        el = cands[s.index ?? 0] ?? null;
      }
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    }, spec);

  const click = async (spec) => {
    const c = await locate(spec);
    if (!c) {
      const ctx = await evaluate(() => JSON.stringify({
        url: location.href,
        labels: [...document.querySelectorAll('[aria-label]')].map((n) => n.getAttribute('aria-label')).slice(0, 30),
        testids: [...document.querySelectorAll('[data-testid]')].map((n) => n.dataset.testid).slice(0, 15),
        body: document.body.innerText.slice(0, 120),
        ready: document.readyState,
      })).catch(() => null);
      throw new Error(`找不到可点击元素：${typeof spec === 'string' ? spec : spec.text}；页面上下文：${ctx ?? '（取不到）'}`);
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', clickCount: 1 });
  };

  /** 点击目标并把焦点放进去，再用输入法通道打字（会触发真实的 input 事件） */
  const type = async (spec, text) => {
    const c = await locate(spec);
    if (!c) throw new Error(`找不到输入框：${typeof spec === 'string' ? spec : spec.text}`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    await evaluate((s) => {
      const el = typeof s === 'string' ? document.querySelector(s) : null;
      if (el) {
        el.focus();
        if ('select' in el) el.select();
      }
    }, typeof spec === 'string' ? spec : null);
    await cdp.send('Input.insertText', { text });
  };

  const waitFor = async (spec, { timeoutMs = 15_000, intervalMs = 120 } = {}) => {
    const until = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < until) {
      try {
        const ok = typeof spec === 'string' ? await evaluate((s) => !!document.querySelector(s), spec) : await evaluate(spec);
        if (ok) return true;
        last = await evaluate(() => document.body.innerText.slice(0, 300)).catch(() => '');
      } catch (e) {
        last = String(e.message ?? e);
      }
      await sleep(intervalMs);
    }
    throw new Error(`等待超时：${typeof spec === 'string' ? spec : spec.toString().slice(0, 160)}\n页面文字：${String(last).replace(/\n/g, ' | ')}`);
  };

  const screenshot = async (file) => {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, 20_000);
    if (file) {
      const { writeFile, mkdir } = await import('node:fs/promises');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.from(r.data, 'base64'));
    }
    return Buffer.from(r.data, 'base64').length;
  };

  return {
    cdp,
    consoleErrors,
    evaluate,
    locate,
    click,
    type,
    waitFor,
    screenshot,
    goto: (url) => cdp.send('Page.navigate', { url }),
    reload: () => cdp.send('Page.reload', { ignoreCache: true }),
    text: () => evaluate(() => document.body.innerText),
    sleep,
  };
}
