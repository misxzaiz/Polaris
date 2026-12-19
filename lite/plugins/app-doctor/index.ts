/**
 * app-doctor 插件：App 端排障与自验证。
 *
 * 目标（2026-12-07 /goal）：让 AI 能自己「看到 App 问题 → 复现 → 修复 → 前后对比取证」。
 *
 * 分层：
 * - 网页层（本文件 + collector.ts）：全局错误/未处理拒绝/SSE 断连/生命周期/性能采样
 *   → 环形缓冲 → 批量上报 /api/app-doctor/report。
 * - 服务端（server.mjs）：落盘 JSON Lines + 查询/统计/清空端点。
 * - 面板（Panel.tsx）：日志流、级别过滤、自检、统计。
 * - 原生层（二期，安卓壳）：崩溃与 WebChromeClient 控制台错误经
 *   window.__appDoctorPush 注入同一缓冲（原生不直接发 HTTP，网络归网页层）。
 *
 * 边界：只收 App 自身运行信息（错误/性能/生命周期），不收聊天内容；
 * 全部 fail-open，采集系统故障不影响主应用；PLITE_APP_DOCTOR=0 可整体禁用。
 */
import type { LitePlugin, SlotHostApi } from '@sdk';
import { installAppDoctor } from './collector';
import { AppDoctorPanel } from './Panel';

export const appDoctorPlugin: LitePlugin = {
  manifest: {
    id: 'app-doctor',
    name: 'App医生',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      slots: [{ slot: 'panel', component: 'AppDoctorPanel', order: 30, title: 'App医生' }],
    },
  },
  setup(_api: SlotHostApi) {
    // 浏览器端安装采集钩子（手机/桌面都装；手机上才有真问题，桌面也有用）
    installAppDoctor();
  },
};

export { AppDoctorPanel };

export default appDoctorPlugin;
