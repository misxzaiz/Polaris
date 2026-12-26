/**
 * 宿主 SlotHostApi 的模块级持有处（index.ts 的 setup 注入，Panel.tsx 消费）。
 * 单独成文件是为了避免 Panel 与入口模块循环引用（对齐 personal-hub 的 store.ts 做法）。
 */
import type { SlotHostApi } from '@sdk';

let api: SlotHostApi | null = null;

export function setHostApi(next: SlotHostApi | null): void {
  api = next;
}

export function getHostApi(): SlotHostApi | null {
  return api;
}
