/**
 * 极简状态仓库：一个对象 + 订阅。配合 React 的 useSyncExternalStore 使用，
 * 不引入任何状态管理依赖。
 */
import { useSyncExternalStore } from 'react';

export interface Store<T extends object> {
  get(): T;
  set(patch: Partial<T> | ((s: T) => Partial<T>)): void;
  subscribe(fn: () => void): () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set(patch) {
      const p = (typeof patch === 'function' ? (patch as (s: T) => Partial<T>)(state) : patch) as Record<string, unknown>;
      const cur = state as Record<string, unknown>;
      let changed = false;
      for (const k of Object.keys(p)) {
        if (p[k] !== cur[k]) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...p } as T;
      for (const fn of subs) fn();
    },
    subscribe(fn) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
}

/** 选择器必须返回稳定引用（基本值，或 state 里本来就存在的对象），否则会反复重渲染。 */
export function useStore<T extends object, U>(store: Store<T>, selector: (s: T) => U): U {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.get()),
    () => selector(store.get()),
  );
}
