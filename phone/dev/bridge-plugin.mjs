/**
 * 桌面开发桥（Vite 插件）。
 *
 * 在开发服务器上实现与 Android 壳本地服务相同的协议：
 *   POST /~relay、POST /~native/<action>、GET /~events、GET /~plugins/<id>/<file>、GET /~preview/stream.html
 * 这样桌面浏览器里跑的就是 App 在手机上的那套代码路径（网络经中继、能力走桥、插件热部署同源托管），
 * 原生能力在桌面上用桩代替。
 */
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

/** 逐跳头与解压后的长度信息不透传 */
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade', 'host', 'content-encoding']);

const SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-pointer-lock; default-src 'self' 'unsafe-inline' data: blob: https:; connect-src 'none'; object-src 'none'; base-uri 'none'";

const STREAM_BOOTSTRAP_HTML = `<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><style>html,body{margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif;}</style></head><body><script>(function(){var full='',lastHead='',lastBody='',scheduled=false,follow=true,takeOverUntil=0;var ch=new MessageChannel();ch.port1.onmessage=function(){scheduled=false;render();};function schedule(){if(!scheduled){scheduled=true;ch.port2.postMessage(0);}}function render(){try{var doc=new DOMParser().parseFromString(full,'text/html');var nh=doc.head?doc.head.innerHTML:'';if(nh!==lastHead){lastHead=nh;document.head.innerHTML=nh;}var nb=doc.body?doc.body.innerHTML:'';if(nb!==lastBody){lastBody=nb;document.body.innerHTML=nb;}var h=Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);parent.postMessage({type:'pp:stream-height',h:h},'*');if(follow&&Date.now()>takeOverUntil)window.scrollTo(0,document.documentElement.scrollHeight);}catch(e){}}function pause(){takeOverUntil=Date.now()+600;if(follow){follow=false;parent.postMessage({type:'pp:stream-follow',on:false},'*');}}window.addEventListener('wheel',pause,{passive:true});window.addEventListener('touchstart',pause,{passive:true});window.addEventListener('message',function(e){var d=e.data;if(!d||typeof d!=='object')return;if(d.type==='pp:stream-set'){full=String(d.html||'');schedule();}else if(d.type==='pp:stream-chunk'){full+=String(d.html||'');schedule();}else if(d.type==='pp:stream-follow-bottom'){follow=true;takeOverUntil=0;window.scrollTo(0,document.documentElement.scrollHeight);parent.postMessage({type:'pp:stream-follow',on:true},'*');}});parent.postMessage({type:'pp:stream-ready'},'*');})();</script></body></html>`;

function mimeOf(name) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const map = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    json: 'application/json; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    txt: 'text/plain; charset=utf-8',
  };
  return map[ext] || 'application/octet-stream';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 64 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 一张 2×2 的测试图（PNG），给「拍照」桩用 */
const TEST_IMAGE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNAMDAwMABksD/3yXd3EAAAAASUVORK5CYII=', 'base64');

export function devBridgePlugin() {
  let clip = '';
  let seq = 0;
  const epoch = randomUUID();
  let queue = [];
  const saved = [];
  /** 内存托管的插件静态文件：pluginId -> Map<relPath, content> */
  const pluginFiles = new Map();
  /** 同源沙箱预览文档暂存表（64 条 LRU） */
  const stagedPreviews = new Map();
  /** 开发桥内存模拟本机自动快照与桌宠资产镜像 */
  const backups = [];
  const backupAssets = new Map();

  const pushEvent = (type, data) => {
    queue.push({ id: ++seq, epoch, type, data });
    queue = queue.slice(-50);
  };

  // ---------- 内置终端桩：term.* 动作映射到本机真实进程 ----------
  // 协议与 Android 侧 TermEngine 一致（哨兵帧、按序号增量读），桌面浏览器里可以全链路调通面板与 bash 工具。
  // Windows 桩用 cmd 的 ERRORLEVEL 记号代替控制字符哨兵（cmd 没有 base64），shell 分支用与真机相同的帧。
  const termSessions = new Map();
  const termJobs = new Map();
  let termSeq = 0;
  const IS_WIN = os.platform() === 'win32';
  const TERM_SHELL = IS_WIN ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const nextTermId = (prefix) => `${prefix}${++termSeq}`;

  function termFrameArgv(command) {
    const b64 = Buffer.from(command, 'utf8').toString('base64');
    if (IS_WIN) return ['/c', `${command}\r\n@echo __PP__%ERRORLEVEL%__QQ__%CD%__RR__`];
    return [
      '-c',
      `__PP=$'\\001' __QQ=$'\\002' __RR=$'\\003'; { eval "$(printf %s '${b64}' | base64 -d)"; } </dev/null; __rc=$?; printf '%s%s%s%s%s\\n' "$__PP" "$__rc" "$__QQ" "$(pwd | base64 | tr -d '\\n')" "$__RR"`,
    ];
  }

  function openTermSession(kind = 'user') {
    const id = nextTermId('t');
    const state = {
      id,
      kind,
      mode: 'pipe', // 桩没有 tmux：面板里的用户会话也按管道模式跑（真机是 pty）
      distro: '',
      alive: true,
      cwd: process.cwd(),
      busy: false,
      runningRunId: null,
      createdAt: Date.now(),
      cols: 80,
      rows: 24,
      out: '',
      runId: null,
      startedAt: 0,
      done: true,
      exitCode: null,
      cancelled: false,
      timedOut: false,
      sessionDead: false,
      child: null,
      timer: null,
    };
    termSessions.set(id, state);
    return state;
  }

  function startTermRun(state, command, timeoutMs = 0) {
    const child = spawn(TERM_SHELL, termFrameArgv(command), { cwd: state.cwd, env: { ...process.env, TERM: 'xterm-256color' } });
    state.child = child;
    state.runId = nextTermId('r');
    state.startedAt = Date.now();
    state.done = false;
    state.exitCode = null;
    state.out = '';
    state.cancelled = false;
    state.timedOut = false;
    state.sessionDead = false;
    let pending = '';
    child.stdout.on('data', (c) => {
      pending += c.toString('utf8');
      for (;;) {
        const m = pending.match(IS_WIN ? /__PP__(\d+)__QQ__(.*?)__RR__(\r?\n|$)/ : /\x01(\d+)\x02([A-Za-z0-9+/=]+)\x03\n/);
        if (!m) break;
        state.out += pending.slice(0, m.index);
        state.exitCode = Number(m[1]);
        if (!IS_WIN) {
          try {
            state.cwd = Buffer.from(m[2], 'base64').toString('utf8');
          } catch {}
        }
        pending = pending.slice(m.index + m[0].length);
        state.done = true;
      }
    });
    child.stderr.on('data', (c) => {
      state.out += c.toString('utf8');
    });
    child.on('error', () => {
      state.sessionDead = true;
      state.done = true;
      state.busy = false;
    });
    child.on('close', (code) => {
      // 没等到哨兵也按进程退出码收尾（cmd 桩走这条），残余的 pending 原样并入输出
      if (!state.done) {
        state.done = true;
        state.exitCode = code ?? -1;
        state.out += pending;
      }
      if (state.timer) clearTimeout(state.timer);
      state.busy = false;
      state.runningRunId = null;
    });
    state.busy = true;
    state.runningRunId = state.runId;
    if (timeoutMs > 0) {
      state.timer = setTimeout(() => {
        if (!state.done) {
          state.timedOut = true;
          child.kill('SIGKILL');
        }
      }, Math.min(timeoutMs, 900_000));
      state.timer.unref?.();
    }
    return state.runId;
  }

  function termStatus() {
    const sessions = [...termSessions.values()].map((s) => {
      const { child, timer, ...info } = s;
      return info;
    });
    const jobs = [...termJobs.values()].map((j) => ({
      jobId: j.id,
      command: j.command,
      cwd: j.cwd,
      distro: '',
      status: j.exitCode === null ? 'running' : j.exitCode === 0 ? 'done' : 'failed',
      exitCode: j.exitCode,
      pid: j.pid,
      startedAt: j.startedAt,
      endedAt: j.endedAt,
      logBytes: j.log.length,
    }));
    return {
      abi: IS_WIN ? 'x86_64' : 'aarch64',
      backend: 'toolbox',
      bootstrap: 'ready',
      bootstrapError: '',
      execFromData: true,
      toolbox: { revision: 'dev-stub', prefix: '', tmux: false, proot: false },
      home: os.homedir(),
      shell: TERM_SHELL,
      maxSessions: 12,
      distro: { installed: [], installing: null, lastError: '', catalog: [] },
      sessions,
      jobs,
    };
  }

  const termNative = (action, args) => {
    const name = action.slice('term.'.length);
    switch (name) {
      case 'status':
      case 'bootstrap':
        return termStatus();
      case 'session.open': {
        const s = openTermSession(args.kind === 'ai' ? 'ai' : 'user');
        return { ok: true, session: { ...s, child: undefined, timer: undefined }, sessionId: s.id, mode: s.mode, cwd: s.cwd };
      }
      case 'session.list':
        return { ok: true, sessions: termStatus().sessions };
      case 'session.read': {
        const s = termSessions.get(String(args.sessionId ?? ''));
        if (!s) throw new Error(`会话不存在或已关闭：${args.sessionId}`);
        const max = Math.max(1, Number(args.maxChars) || 16000);
        return { ok: true, sessionId: s.id, data: s.out.slice(0, max), next: s.out.length, trimmed: false, session: { ...s, child: undefined, timer: undefined } };
      }
      case 'session.write': {
        const s = termSessions.get(String(args.sessionId ?? ''));
        if (!s) throw new Error(`会话不存在或已关闭：${args.sessionId}`);
        if (s.busy) throw new Error('这条会话里有命令正在执行，等它结束再输入');
        return { ok: true };
      }
      case 'session.close': {
        const s = termSessions.get(String(args.sessionId ?? ''));
        if (s) {
          if (s.timer) clearTimeout(s.timer);
          try {
            s.child?.kill('SIGKILL');
          } catch {}
          termSessions.delete(s.id);
        }
        return { ok: true };
      }
      case 'run.start': {
        const s = termSessions.get(String(args.sessionId ?? ''));
        if (!s) throw new Error(`会话不存在或已关闭：${args.sessionId}`);
        if (s.busy) throw new Error('这个会话里还有命令在执行，等它结束或先取消');
        const runId = startTermRun(s, String(args.command ?? ''), Number(args.timeoutMs) || 0);
        return { ok: true, runId, sessionId: s.id, since: 0 };
      }
      case 'run.poll': {
        const s = termSessions.get(String(args.sessionId ?? ''));
        if (!s) throw new Error(`会话不存在或已关闭：${args.sessionId}`);
        if (s.runId !== String(args.runId ?? '')) throw new Error('这次运行已经结束并被新的运行取代，取不到它的输出了');
        return {
          ok: true,
          runId: s.runId,
          sessionId: s.id,
          data: s.out,
          next: s.out.length,
          done: s.done,
          exitCode: s.done ? s.exitCode : null,
          cwd: s.cwd,
          cancelled: s.cancelled,
          timedOut: s.timedOut,
          sessionDead: s.sessionDead,
          trimmed: false,
          startedAt: s.startedAt,
        };
      }
      case 'run.cancel': {
        const s = termSessions.get(String(args.sessionId ?? ''));
        if (s && s.runId === String(args.runId ?? '') && !s.done) {
          s.cancelled = true;
          try {
            s.child?.kill('SIGKILL');
          } catch {}
        }
        return { ok: true, cancelled: true };
      }
      case 'job.start': {
        const id = nextTermId('j');
        const cwd = String(args.cwd || process.cwd());
        const argv = IS_WIN ? ['/c', String(args.command ?? '')] : ['-c', String(args.command ?? '')];
        const child = spawn(TERM_SHELL, argv, { cwd, env: { ...process.env, TERM: 'xterm-256color' } });
        const job = { id, command: String(args.command ?? ''), cwd, pid: child.pid ?? -1, startedAt: Date.now(), endedAt: 0, exitCode: null, log: '' };
        termJobs.set(id, job);
        child.stdout?.on('data', (c) => {
          job.log += c.toString('utf8');
        });
        child.stderr?.on('data', (c) => {
          job.log += c.toString('utf8');
        });
        child.on('close', (code) => {
          job.exitCode = code ?? -1;
          job.endedAt = Date.now();
        });
        return {
          ok: true,
          job: { jobId: id, command: job.command, cwd: job.cwd, distro: '', status: 'running', exitCode: null, pid: job.pid, startedAt: job.startedAt, endedAt: null, logBytes: 0 },
        };
      }
      case 'job.list':
        return { ok: true, jobs: termStatus().jobs };
      case 'job.output': {
        const j = termJobs.get(String(args.jobId ?? ''));
        if (!j) throw new Error(`任务不存在：${args.jobId}`);
        const since = Math.max(0, Number(args.since) || 0);
        const max = Math.max(1, Number(args.maxChars) || 12000);
        return {
          ok: true,
          jobId: j.id,
          data: j.log.slice(since, since + max),
          next: Math.min(j.log.length, since + max),
          done: j.exitCode !== null,
          status: j.exitCode === null ? 'running' : j.exitCode === 0 ? 'done' : 'failed',
          exitCode: j.exitCode,
          startedAt: j.startedAt,
        };
      }
      case 'job.stop': {
        const j = termJobs.get(String(args.jobId ?? ''));
        if (!j) throw new Error(`任务不存在：${args.jobId}`);
        if (j.exitCode === null) {
          try {
            process.kill(j.pid, 'SIGKILL');
          } catch {}
          j.exitCode = 130;
          j.endedAt = Date.now();
        }
        return { ok: true, job: { jobId: j.id, status: 'stopped', exitCode: j.exitCode, pid: j.pid } };
      }
      default:
        // pty.*（没有 tmux）、fs.*、env.*：桩不支持，让前端按需提示（真机可用）
        throw new Error(`桌面开发桩不支持 term.${name}（真机可用）`);
    }
  };

  const native = (action, args) => {
    if (action.startsWith('term.')) return termNative(action, args);
    switch (action) {
      case 'device.info':
        return {
          platform: 'dev',
          model: '桌面浏览器',
          os: `${os.platform()} ${os.release()}`,
          app: '1.2.0-dev',
          actions: [
            'term.status',
            'term.session.open',
            'term.session.list',
            'term.session.read',
            'term.session.write',
            'term.session.close',
            'term.run.start',
            'term.run.poll',
            'term.run.cancel',
            'term.job.start',
            'term.job.list',
            'term.job.output',
            'term.job.stop',
            'photo.take',
            'data.save',
            'keep_awake',
            'permission.request',
            'proactive.schedule',
            'proactive.cancel',
            'proactive.consume_pending',
            'proactive.sync_snapshot',
            'proactive.drain_inbox',
            'plugin.save',
            'plugin.remove',
            'plugin.list',
            'backup.save',
            'backup.list',
            'backup.read',
            'backup.delete',
            'backup.asset_put',
            'backup.asset_list',
            'backup.asset_get',
          ],
          epoch,
        };
      case 'clipboard.read':
        return { text: clip };
      case 'clipboard.write':
        clip = String(args.text ?? '');
        return {};
      case 'notify':
        console.log(`[dev 桥] 通知：${args.title ?? ''} | ${args.text ?? ''}${args.route ? ` [route=${args.route}]` : ''}`);
        return {};
      case 'proactive.schedule':
        return { scheduled: true, triggerAt: Number(args.triggerAt) || 0 };
      case 'proactive.cancel':
        return { cancelled: true };
      case 'proactive.consume_pending':
        return { pendingAt: 0 };
      case 'proactive.sync_snapshot':
        return { synced: true };
      case 'proactive.drain_inbox':
        return { entries: [] };
      case 'location.get':
        return { latitude: 22.5431, longitude: 114.0579, accuracy: 18 };
      case 'permission.request':
        return { granted: true };
      case 'photo.take':
        return { url: '/__photo.png', name: 'photo-dev.png', mime: 'image/png', size: TEST_IMAGE.length };
      case 'data.save':
        saved.push({ name: args.name, mime: args.mime, text: args.text });
        return { chars: String(args.text ?? '').length };
      case 'plugin.save': {
        const id = String(args.id ?? '').trim();
        if (!/^[a-z][a-z0-9_-]{1,31}$/.test(id)) throw new Error('非法插件 id');
        const files = args.files && typeof args.files === 'object' ? args.files : {};
        const map = new Map();
        for (const [k, v] of Object.entries(files)) {
          if (k.includes('..') || k.startsWith('/') || typeof v !== 'string') continue;
          map.set(k, v);
        }
        pluginFiles.set(id, map);
        return { id, count: map.size };
      }
      case 'plugin.remove': {
        const id = String(args.id ?? '').trim();
        pluginFiles.delete(id);
        return { id };
      }
      case 'plugin.list':
        return { ids: [...pluginFiles.keys()] };
      case 'backup.save': {
        const jsonStr = String(args.json ?? '');
        if (!jsonStr) throw new Error('缺少备份内容 json');
        const at = Date.now();
        const id = `core_${at}`;
        const bytes = Buffer.byteLength(jsonStr, 'utf8');
        const entry = {
          id,
          at,
          bytes,
          sessionsCount: Math.max(0, Number(args.sessionsCount) || 0),
          petCustomCount: Math.max(0, Number(args.petCustomCount) || 0),
          memoryCount: Math.max(0, Number(args.memoryCount) || 0),
          reason: String(args.reason || 'auto').slice(0, 64),
        };
        backups.unshift({ entry, json: jsonStr });
        if (backups.length > 5) backups.length = 5;
        return { entry, count: backups.length };
      }
      case 'backup.list':
        return { backups: backups.map((b) => b.entry) };
      case 'backup.read': {
        const wanted = String(args.id ?? '').trim();
        const hit = wanted ? backups.find((b) => b.entry.id === wanted) : backups[0];
        if (!hit) throw new Error('未找到可用的本机快照');
        return { id: hit.entry.id, json: hit.json, bytes: hit.entry.bytes };
      }
      case 'backup.delete': {
        const wanted = String(args.id ?? '').trim();
        const idx = backups.findIndex((b) => b.entry.id === wanted);
        if (idx >= 0) backups.splice(idx, 1);
        return { id: wanted, removed: idx >= 0 };
      }
      case 'backup.asset_put': {
        const rel = String(args.rel ?? '').trim();
        const data = String(args.data ?? '');
        const mime = String(args.mime || 'image/png');
        if (!rel || !data) throw new Error('缺少 rel 或 data');
        backupAssets.set(rel, { mime, data, bytes: Math.floor((data.length * 3) / 4) });
        return { rel, bytes: Math.floor((data.length * 3) / 4) };
      }
      case 'backup.asset_list':
        return { assets: [...backupAssets.keys()] };
      case 'backup.asset_get': {
        const rel = String(args.rel ?? '').trim();
        const hit = backupAssets.get(rel);
        if (!hit) throw new Error(`未找到镜像资产：${rel}`);
        return { rel, mime: hit.mime, data: hit.data, bytes: hit.bytes };
      }
      case 'vibrate':
      case 'speak':
      case 'open.url':
      case 'keep_awake':
        return {};
      default:
        return { __unsupported: true, message: `桌面开发环境不支持「${action}」（请在 App 里使用）` };
    }
  };

  const middleware = async (req, res, next) => {
    const url = new URL(req.url, 'http://dev');
    const p = url.pathname;
    const json = (status, obj) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };

    if (p === '/~preview/stream.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': SANDBOX_CSP,
        'Cache-Control': 'no-store',
      });
      res.end(STREAM_BOOTSTRAP_HTML);
      return;
    }

    if (p === '/~preview/stage' && req.method === 'POST') {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total <= 4 * 1024 * 1024) chunks.push(c);
      });
      req.on('end', () => {
        if (total > 4 * 1024 * 1024) return json(413, { ok: false, error: '预览内容过大' });
        const id = randomUUID().replace(/-/g, '').slice(0, 20);
        stagedPreviews.set(id, Buffer.concat(chunks).toString('utf8'));
        if (stagedPreviews.size > 64) stagedPreviews.delete(stagedPreviews.keys().next().value);
        json(200, { ok: true, id, url: `/~preview/doc/${id}` });
      });
      return;
    }

    if (p.startsWith('/~preview/doc/')) {
      const id = p.slice('/~preview/doc/'.length);
      const html = stagedPreviews.get(id);
      if (html === undefined) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': SANDBOX_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    if (p.startsWith('/~plugins/')) {
      const rel = p.slice('/~plugins/'.length);
      const slash = rel.indexOf('/');
      if (slash <= 0 || rel.includes('..')) {
        json(400, { error: '非法插件路径' });
        return;
      }
      const id = rel.slice(0, slash);
      const file = rel.slice(slash + 1);
      const content = pluginFiles.get(id)?.get(file);
      if (content === undefined) {
        json(404, { error: '插件资源不存在' });
        return;
      }
      const headers = {
        'Content-Type': mimeOf(file),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      };
      if (file.endsWith('.html')) headers['Content-Security-Policy'] = SANDBOX_CSP;
      res.writeHead(200, headers);
      res.end(content);
      return;
    }

    if (p.startsWith('/~native/')) {
      try {
        const action = p.slice('/~native/'.length);
        const out = native(action, await readJson(req));
        if (out && out.__unsupported) json(200, { ok: false, error: 'unsupported', message: out.message });
        else json(200, { ok: true, data: out });
      } catch (e) {
        json(500, { ok: false, error: 'internal', message: String(e?.message ?? e) });
      }
      return;
    }
    if (p === '/~events') {
      const sameEpoch = url.searchParams.get('epoch') === epoch;
      const since = sameEpoch ? Number(url.searchParams.get('since')) || 0 : 0;
      json(200, { ok: true, epoch, data: queue.filter((e) => e.id > since) });
      return;
    }
    if (p === '/~relay' && req.method === 'POST') {
      let body;
      try {
        body = await readJson(req);
      } catch (e) {
        json(400, { error: String(e?.message ?? e) });
        return;
      }
      const ac = new AbortController();
      const reqTimeout = Number(body.timeoutMs ?? 0);
      const timer = reqTimeout > 0 ? setTimeout(() => ac.abort(new Error('请求超时')), Math.max(1_000, reqTimeout)) : null;
      const onClose = () => ac.abort();
      req.socket.on('close', onClose);
      try {
        const reqBody = typeof body.bodyBase64 === 'string' && body.bodyBase64
          ? Buffer.from(body.bodyBase64, 'base64')
          : (body.body ?? undefined);
        const up = await fetch(body.url, { method: body.method || 'GET', headers: body.headers ?? {}, body: reqBody, signal: ac.signal });
        const headers = {};
        up.headers.forEach((v, k) => {
          if (!HOP.has(k.toLowerCase())) headers[k] = v;
        });
        if (res.destroyed) {
          await up.body?.cancel();
        } else {
          res.writeHead(up.status, headers);
          if (up.body) {
            for await (const chunk of up.body) {
              if (res.destroyed) {
                await up.body.cancel().catch(() => {});
                break;
              }
              res.write(chunk);
            }
          }
          res.end();
        }
      } catch (e) {
        if (!res.headersSent) json(580, { error: `网络请求失败：${String(e?.message ?? e).replace(/^AbortError: ?/, '')}` });
        else res.end();
      } finally {
        clearTimeout(timer);
        req.socket.off('close', onClose);
      }
      return;
    }
    if (p === '/__share' && req.method === 'POST') {
      try {
        pushEvent('share', await readJson(req));
        json(200, { ok: true, id: seq });
      } catch (e) {
        json(400, { error: String(e?.message ?? e) });
      }
      return;
    }
    if (p === '/__clipboard' && req.method === 'POST') {
      clip = String((await readJson(req).catch(() => ({}))).text ?? '');
      json(200, { ok: true, text: clip });
      return;
    }
    if (p === '/__photo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(TEST_IMAGE);
      return;
    }
    if (p === '/__saved') {
      json(200, { ok: true, data: saved });
      return;
    }
    next();
  };

  return {
    name: 'polaris-phone-dev-bridge',
    configureServer(server) {
      server.middlewares.use(middleware);
      server.config.server.open = server.config.server.open ?? false;
    },
  };
}
