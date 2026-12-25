// 编译期开关。值由 vite.config.ts 的 define 注入（PHONE_FULL 环境变量），轻量版里整段终端代码会被摇掉。
declare const __PHONE_FULL__: boolean;

/**
 * 是不是完整版安装包：完整版带内置 bash 环境、AI 的 bash 工具与终端面板。
 * 包了它的分支在构建期就被判定，所以轻量版的产物里不包含终端面板与工具的代码。
 * 直接用 Node 跑测试时没有注入，按完整版处理。
 */
export const PHONE_FULL: boolean = typeof __PHONE_FULL__ !== 'undefined' ? __PHONE_FULL__ : true;
