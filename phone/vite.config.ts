import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { devBridgePlugin } from './dev/bridge-plugin.mjs';

// 产物以相对路径引用资源：同一份构建既能由 Android 壳的本地服务提供，也能放到任意静态目录。
// 编译开关：内置终端（面板、AI 的 bash 工具）只在完整版里进包。
// 打包脚本给轻量版传 PHONE_FULL=0；本地开发与不带的构建默认按完整版，方便调功能。
// 运行时一律读 src/core/build-flags.ts，不要在别处直接用 __PHONE_FULL__。
const full = process.env.PHONE_FULL !== '0';

export default defineConfig({
  base: './',
  plugins: [react(), devBridgePlugin()],
  define: { __PHONE_FULL__: JSON.stringify(full) },
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 4096,
  },
});
