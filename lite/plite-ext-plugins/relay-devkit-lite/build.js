// build.js — esbuild 打包脚本：将 SPA 打包为 polaris-lite 外部插件 plugin.js。
// 适配 polaris-lite 外部插件契约：单文件 plugin.js（React external，CSS 内联注入）。
// 与 Polaris 原版差异：输出单文件 plugin.js（非 dist/panel.js），CSS 由 loader text 内联。
import { build } from 'esbuild'

const isProd = process.argv.includes('--minify')

try {
  await build({
    entryPoints: ['src/panel.jsx'],
    bundle: true,
    outfile: 'plugin.js',
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    // React 由 polaris-lite 宿主经 import map（/plugins/esm-shim.mjs）提供，不打包进来。
    external: ['react', 'react-dom'],
    // CSS 作为文本导入（import cssText from './main.css'），运行时注入 <style> 标签。
    loader: { '.css': 'text' },
    minify: isProd,
    sourcemap: false,
    target: 'es2022',
  })
  console.log('✓ Plugin bundle built: plugin.js')
} catch (e) {
  console.error('✗ Build failed:', e)
  process.exit(1)
}
