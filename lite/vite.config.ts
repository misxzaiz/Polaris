import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createHost } from './server/host.mjs';

// 构建期注入当前 commit sha（app-updater 插件据此比对客户端/服务器版本）：
// - index.html 加 <meta name="plite-build-sha" content="<sha>">；
// - dev（vite dev 无 transformIndexHtml 之外的注入点）不注入；
// - git 不可用（便携包无 .git）时走回退链 PLITE_BUILD_SHA → package.json#plite.buildSha，
//   全部落空则明确告警（不再静默），app-updater 按「版本信息不可用」降级。
function buildSha(): string {
  // 取值顺序（回退链，防静默丢版本标识）：
  // 1. git rev-parse HEAD（仓库内有 .git 时）；
  // 2. 环境变量 PLITE_BUILD_SHA（便携包/CI 构建由更新器注入）；
  // 3. package.json 的 plite.buildSha（更新器切换后写入）；
  // 任一命中即返回；全部落空则**明确告警**并返回 ''（调用方不再静默）。
  try {
    const sha = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
    if (sha) return sha;
  } catch { /* 非 git 目录，走下一级 */ }
  const envSha = process.env.PLITE_BUILD_SHA?.trim();
  if (envSha) return envSha;
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'));
    const pkgSha = pkg?.plite?.buildSha?.trim();
    if (pkgSha) return pkgSha;
  } catch { /* 读不到 package.json，走告警 */ }
  console.warn('[vite] plite-build-sha: git 不可用且无 PLITE_BUILD_SHA / package.json#plite.buildSha，构建产物将无版本标识（app-updater 按不可用降级）');
  return '';
}
const injectBuildSha = {
  name: 'polaris-lite-build-sha',
  transformIndexHtml(html: string) {
    const sha = buildSha();
    if (!sha) return html;
    return html.replace(
      '<meta name="theme-color" content="#ffffff" />',
      `<meta name="theme-color" content="#ffffff" />\n    <meta name="plite-build-sha" content="${sha}" />`,
    );
  },
};

// 宿主内嵌服务端（dev 形态）：鉴权 / 供应商配置 / 模型中继 全部走 server/host.mjs，
// 与 prod(node server) 同一份实现，避免两套行为漂移。
// 单端口 9825；密钥只在服务端（.polaris-lite/providers.json），前端永不持有明文。
const embeddedHost = {
  name: 'polaris-lite-embedded-host',
  configureServer(server) {
    // 插件产物禁缓存：build:plugins 改版后 reload 必须拉新 bundle，否则浏览器磁盘
    // 缓存启发式命中旧版（transferSize=0），表现为「改了没生效」的假象。
    // 仅 dev 服务端行为；prod 静态服务不受影响。
    server.middlewares.use((req, res, next) => {
      if (req.url?.startsWith('/plugins/')) {
        res.setHeader('Cache-Control', 'no-store');
      }
      next();
    });
    const { middlewares } = createHost({ dataDir: process.env.PLITE_DATA_DIR });
    for (const mw of middlewares) server.middlewares.use(mw);
  },
};

export default defineConfig({
  plugins: [react(), injectBuildSha, embeddedHost],
  resolve: {
    alias: { '@': resolve(__dirname, 'src') },
  },
  server: {
    port: 9825,
    strictPort: true,
    host: '0.0.0.0', // 允许内网穿透/局域网访问（鉴权由会话 cookie 把守）
  },
  build: {
    target: 'es2020',
  },
});
