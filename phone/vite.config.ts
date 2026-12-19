import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { devBridgePlugin } from './dev/bridge-plugin.mjs';

// 产物以相对路径引用资源：同一份构建既能由 Android 壳的本地服务提供，也能放到任意静态目录。
export default defineConfig({
  base: './',
  plugins: [react(), devBridgePlugin()],
  build: {
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 4096,
  },
});
