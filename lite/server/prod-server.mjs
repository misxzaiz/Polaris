/**
 * 生产形态：单端口 node server —— 静态 dist + 内嵌鉴权/供应商/中继路由。
 * 与 dev（vite middleware）共用 server/host.mjs，行为一致。
 *
 * 安全要点：
 * - 静态服务做真实路径校验（原实现 join(dist, decodeURIComponent(url)) 可 `..` 穿越到仓库根）；
 * - 插件产物与入口页禁强缓存（避免旧插件 bundle 继续用旧凭据约定）；
 * - 请求/响应超时，避免慢连接堆积。
 *
 * 形态：导出 createProdServer() 供测试装配；直接 `node server/prod-server.mjs` 时才监听端口。
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHost } from './host.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

/** 解析到 dist 内的真实文件路径；越界统一回落到 index.html（SPA fallback） */
export function resolveStatic(rawUrl, dist) {
  const indexPath = join(dist, 'index.html');
  let urlPath;
  try {
    urlPath = decodeURIComponent((rawUrl ?? '/').split('?')[0]);
  } catch {
    return { file: indexPath, fallback: true }; // 畸形 percent-encoding
  }
  const candidate = resolve(dist, `.${urlPath}`); // 绝对化后再校验前缀
  if (candidate !== dist && !candidate.startsWith(dist + sep)) {
    return { file: indexPath, fallback: true }; // 路径穿越尝试
  }
  try {
    const real = realpathSync(candidate);
    if (real !== dist && !real.startsWith(dist + sep)) return { file: indexPath, fallback: true };
    if (!existsSync(real) || statSync(real).isDirectory()) return { file: indexPath, fallback: true };
    return { file: real, fallback: false };
  } catch {
    return { file: indexPath, fallback: true };
  }
}

/**
 * R1：便携包实例回填版本戳。
 * 若 <dataDir>/app-updater-version.json 不存在，就从 dist/index.html 的
 * plite-build-sha meta 读出并写入 { sha, subject: 'portable build', time }。
 * 已存在则不覆盖（deploy-9826 写入的戳优先级更高）；meta 缺失（dev 未注入）
 * 则跳过，保持 app-updater 的「版本信息不可用」降级语义。
 */
function ensureVersionStamp(dist, dataDir) {
  try {
    const versionFile = resolve(dataDir, 'app-updater-version.json');
    if (existsSync(versionFile)) return; // 已存在：deploy 写入的戳优先
    const indexPath = join(dist, 'index.html');
    if (!existsSync(indexPath)) return;
    const html = readFileSync(indexPath, 'utf8');
    const m = html.match(/<meta name="plite-build-sha" content="([0-9a-f]{7,64})"/i);
    if (!m) return; // 无 meta：dev/未注入，保持降级
    const sha = m[1];
    let time = null;
    try {
      time = statSync(indexPath).mtime.toISOString();
    } catch { /* mtime 拿不到就留 null */ }
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(versionFile, JSON.stringify({ sha, subject: 'portable build', time }, null, 2), 'utf8');
    console.log(`[polaris-lite] 版本戳回填：${sha.slice(0, 7)}（portable build）`);
  } catch (e) {
    console.warn(`[polaris-lite] 版本戳回填跳过：${e?.message ?? e}`);
  }
}

export async function createProdServer({ dist = resolve(process.cwd(), 'dist'), dataDir = process.env.PLITE_DATA_DIR, secureCookies = false, policyOptions } = {}) {
  // R1：便携包形态（无 deploy 流程）启动时回填版本戳，让 /api/app-updater/version 返回真实 sha
  ensureVersionStamp(dist, resolve(dataDir ?? '.polaris-lite'));
  const host = createHost({ dataDir, secureCookies, policyOptions });
  const { middlewares } = host;

  const serveStatic = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end('method not allowed');
    }
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
    }
    const { file, fallback } = resolveStatic(req.url, dist);
    const ext = extname(file);
    // 动态清单与外部插件产物禁缓存——真机 E2E 发现：grants/registry/ext-plugins 被按
    // immutable 强缓存一年，手机端永远拉旧版，新旧 manifest/grants 错配致插件加载失败。
    const isDynamicList =
      req.url === '/grants.json' ||
      req.url.startsWith('/plugins/registry.json') ||
      req.url.startsWith('/ext-plugins/');
    const noCache = fallback || ext === '.html' || file.includes(`${sep}plugins${sep}`) || isDynamicList;
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).on('error', () => res.end()).pipe(res);
  };

  const server = createServer((req, res) => {
    if (process.env.PLITE_REQ_LOG === '1') {
      res.on('finish', () => {
        if (req.url?.startsWith('/api/')) console.log(`[req] ${req.method} ${req.url} → ${res.statusCode}`);
      });
    }
    const chain = [...middlewares, serveStatic];
    let i = 0;
    const next = () => {
      const h = chain[i++];
      if (!h) return;
      try {
        h(req, res, next);
      } catch (err) {
        console.error('[polaris-lite] middleware failed:', err);
        if (!res.headersSent) res.writeHead(500);
        res.end('internal error');
      }
    };
    next();
  });

  // 慢连接保护：头 15s、整体 5min（长流式回复仍有余量）
  server.headersTimeout = 15_000;
  server.requestTimeout = 300_000;
  server.keepAliveTimeout = 30_000;
  return server;
}

// 直接运行时才监听（被 import 时不副作用启动）。
// 兼容 PM2 fork 容器：ProcessContainerFork.js 动态 import 本文件且不设 argv[1]，
// 故以 process.env.PM2_HOME 判定「由 PM2 托管」时也视为需要监听。
// 例外：node --test 的子进程会带 NODE_TEST_CONTEXT——即便在 PM2 托管 shell 里跑测试，
// import 本文件也不得抢占端口（否则整份测试被环境变量毒化）。
const inTest = !!process.env.NODE_TEST_CONTEXT;
const isMain = !inTest && ((process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)))
  || !!process.env.PM2_HOME);
if (isMain) {
  const port = Number(process.env.PORT ?? 9825);
  // 桌面侧车档（lite/desktop 壳拉起）经 HOST 显式钉回环；缺省不传 host 保持
  // 旧行为（绑所有网卡）——9826 生产实例与 PM2 部署零影响。
  const host = process.env.HOST || undefined;
  // 进程级异常留痕（默认行为也是崩，这里只是把死因写进 stdout 日志便于排查——
  // 万次压测中出现过无日志蒸发，Windows 下只能靠事件日志追）。
  process.on('uncaughtException', (err) => {
    console.error('[polaris-lite] uncaughtException:', err?.stack ?? err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[polaris-lite] unhandledRejection:', reason instanceof Error ? reason.stack : reason);
  });
  const _srv = await createProdServer({
    secureCookies: process.env.PLITE_COOKIE_SECURE === '1',
    // 上游策略默认不限制（http/私网均可）；PLITE_UPSTREAM_STRICT=1 恢复旧白名单模式。
    policyOptions: { strict: process.env.PLITE_UPSTREAM_STRICT === '1' },
  });
  _srv.listen(port, host, () => console.log(`[polaris-lite] prod server on http://${host ?? '0.0.0.0'}:${port}`));
}
