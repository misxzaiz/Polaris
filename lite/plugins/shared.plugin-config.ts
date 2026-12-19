/**
 * 外部插件构建共享配置。
 * 插件与宿主完全解耦：各自独立仓库式构建，产物为自足 ESM bundle。
 * react/react-dom 通过 import map 外部化（宿主已提供），不打进插件包。
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 以调用方配置文件所在目录为基准解析（shared 配置被各插件 vite.config 引用，
// import.meta.url 指向本文件，需要再向上一级到 plugins/，再拼插件子目录）。
const sharedDir = dirname(fileURLToPath(import.meta.url));
// 宿主版本（构建期烧进插件 bundle）：设备指纹等场景需要「手机+版本」随 /start 上报
const hostVersion = JSON.parse(readFileSync(resolve(sharedDir, '..', 'package.json'), 'utf8')).version ?? '';

export function createPluginConfig(pluginDir: string, entry: string, outDir: string) {
  const base = resolve(sharedDir, pluginDir);
  return defineConfig({
    // 插件产物只含自身 bundle：不把宿主 public/ 拷进 outDir。
    // 否则 public/plugins/<id>/ 会被拷成 dist/plugins/<id>/，每 build 一次多套一层（39MB 自嵌套）。
    publicDir: false,
    plugins: [react()],
    resolve: {
      alias: {
        // 插件唯一允许的宿主依赖面：@sdk → plugins/sdk（只含类型与常量契约）。
        // 刻意不再提供 '@' → src 别名：插件误引宿主实现会在构建期直接暴露，而不是形成隐式耦合。
        '@sdk': resolve(sharedDir, 'sdk'),
      },
      // 插件间共享的纯前端工具（无宿主依赖）：随引用方 bundle 打包。
      // 注意：这里的模块不得 import 宿主 src/ 或 Node API，保持插件自足。
      dedupe: [],
    },
    build: {
      lib: {
        entry: resolve(base, entry),
        formats: ['es'],
        fileName: () => 'plugin.js',
      },
      outDir: resolve(base, outDir),
      emptyOutDir: true,
      rollupOptions: {
        external: ['react', 'react-dom', 'react-dom/client'],
        output: {
          // 外部依赖以裸 import 引用，由宿主 import map 解析
          globals: {},
          // CSS 一律收拢为单文件 style.css（2026-12-07 修复：插件内 import 的
          // 多个 css 在 lib 模式下默认会各自产出 assets/<name>.css，而宿主只按
          // plugin.json 的 style 字段加载一个文件——其余 css 静默丢失，
          // multi-window.css 的 touch-action:pan-x 就这样丢过，表现为手机滑不动）。
          assetFileNames: (info) => (info.names?.some((n) => n.endsWith('.css')) ? 'style.css' : 'asset-[name]-[hash][extname]'),
        },
      },
    },
    define: {
      // 插件 bundle 运行在浏览器，无 Node process；react 内部的分支按生产路径折叠
      'process.env.NODE_ENV': JSON.stringify('production'),
      // 宿主版本（构建期注入，前端设备指纹用）
      __PLITE_VERSION__: JSON.stringify(hostVersion),
    },
  });
}
