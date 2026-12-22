/**
 * 插件 React 模块动态加载器（共享）
 *
 * 读取插件磁盘上的 JS 文件 → 将 `react` / `react/jsx-runtime` 的 import 重写为
 * 指向宿主 React 的 shim → Blob URL 动态 import。面板（panelRegistry）与聊天卡片
 * （chatCardRegistry）共用此加载器，保证外部插件组件与宿主共享同一份 React 实例。
 */

import { readFileBinaryText } from '@/services/tauri/fileService'
import { rewriteReactImports } from './reactImportRewrite'

let shimUrl: string | null = null
let reactDomShimUrl: string | null = null

async function ensureReactShim(): Promise<string> {
  if (shimUrl) return shimUrl

  // W4-DP1：补齐 useReducer / useContext / createContext / useLayoutEffect / useId /
  // useSyncExternalStore / useTransition / useDeferredValue / useImperativeHandle / Suspense 等全量常用 API，
  // 根治外部插件使用 useReducer / createContext 时因 shim 缺导出而崩溃的痛点。
  const shimCode = `
    const R = window.__POLARIS_HOST_REACT__;
    const J = window.__POLARIS_HOST_REACT_JSX__;
    if (!R) throw new Error('Host React not found on window.__POLARIS_HOST_REACT__');
    export const useState = R.useState;
    export const useEffect = R.useEffect;
    export const useLayoutEffect = R.useLayoutEffect;
    export const useCallback = R.useCallback;
    export const useMemo = R.useMemo;
    export const useRef = R.useRef;
    export const useReducer = R.useReducer;
    export const useContext = R.useContext;
    export const createContext = R.createContext;
    export const useId = R.useId;
    export const useSyncExternalStore = R.useSyncExternalStore;
    export const useTransition = R.useTransition;
    export const useDeferredValue = R.useDeferredValue;
    export const useImperativeHandle = R.useImperativeHandle;
    export const memo = R.memo;
    export const lazy = R.lazy;
    export const Suspense = R.Suspense;
    export const createElement = R.createElement;
    export const cloneElement = R.cloneElement;
    export const isValidElement = R.isValidElement;
    export const Children = R.Children;
    export const Fragment = R.Fragment;
    export const Component = R.Component;
    export const PureComponent = R.PureComponent;
    export const forwardRef = R.forwardRef;
    export default R;
    export const jsx = J.jsx;
    export const jsxs = J.jsxs;
    export const jsx_Fragment = J.Fragment;
  `
  const blob = new Blob([shimCode], { type: 'application/javascript' })
  shimUrl = URL.createObjectURL(blob)
  return shimUrl
}

async function ensureReactDomShim(): Promise<string> {
  if (reactDomShimUrl) return reactDomShimUrl

  const domShimCode = `
    const D = window.__POLARIS_HOST_REACT_DOM__ || {};
    const C = window.__POLARIS_HOST_REACT_DOM_CLIENT__ || {};
    export const createPortal = D.createPortal;
    export const flushSync = D.flushSync;
    export const createRoot = C.createRoot;
    export const hydrateRoot = C.hydrateRoot;
    export default Object.assign({}, D, C);
  `
  const blob = new Blob([domShimCode], { type: 'application/javascript' })
  reactDomShimUrl = URL.createObjectURL(blob)
  return reactDomShimUrl
}

/**
 * 从磁盘文件加载一个 ES module。宿主 React / ReactDOM import 会被重写为 shim。
 */
export async function loadModuleFromFile(filePath: string): Promise<Record<string, unknown>> {
  const code = await readFileBinaryText(filePath)
  const [reactShim, domShim] = await Promise.all([ensureReactShim(), ensureReactDomShim()])

  // 上下文感知重写：字符串/模板字面量里的代码模板不能被改写
  const patchedCode = rewriteReactImports(code, reactShim, domShim)

  const blob = new Blob([patchedCode], { type: 'application/javascript' })
  const blobUrl = URL.createObjectURL(blob)

  try {
    const mod = await import(/* @vite-ignore */ blobUrl)
    return mod
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

/**
 * 由 installPath + 相对 entry 构造完整文件路径。
 */
export function resolvePluginEntryPath(pluginInstallPath: string, entry: string): string {
  const basePath = pluginInstallPath.replace(/\\/g, '/')
  const entryPath = entry.startsWith('./') ? entry.slice(2) : entry
  return `${basePath}/${entryPath}`
}
