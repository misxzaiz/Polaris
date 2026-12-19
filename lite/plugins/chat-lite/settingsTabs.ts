/**
 * 会话设置的 tab 分组模型：面板内底部 tab 条（2026-12-02 定稿方案）。
 *
 * 分组原则：内置分区收敛为四组（模型 / 执行 / 记忆·队列 / 分享），插件经
 * chat-settings-tab 容器契约各自挂一个 tab（多插件并列，排在内置组后面、
 * order 决定相对顺序）。tab 显隐沿用 settingsPrefs 的 per-device localStorage
 * 纪律（手机想收起分享、桌面想全开，跨端同步反而互相干扰）。
 *
 * 本文件零 UI、零 React：只出分组结构与偏好读写，浮层（SessionSettingsPanel）
 * 与右栏（ChatSettingsPanel）共用同一出处——防两份实现漂移（settingsModel 同款纪律）。
 */
import { CHANNEL_CHAT_SETTINGS_TABS } from '@sdk';
import {
  SETTINGS_SECTION_LIST, onPrefsChanged, readSectionPrefs, writeSectionPrefs,
  type SettingsSectionPrefs,
} from './settingsPrefs';

/** 内置 tab：id 稳定（localStorage 偏好键），label 为 tab 显示名 */
export interface SettingsTabMeta {
  id: string;
  label: string;
  /** 本组包含的分区 id（对应 settingsPrefs 的 SettingsSectionId） */
  sections: readonly (keyof SettingsSectionPrefs)[];
}

/** 内置分组（固定顺序；sections 与 settingsPrefs 分区一一映射，显隐沿用分区配置） */
export const BUILTIN_TABS: SettingsTabMeta[] = [
  { id: 'model', label: '模型', sections: ['model'] },
  { id: 'execute', label: '执行', sections: ['execute'] },
  { id: 'memory', label: '记忆·队列', sections: ['memory', 'queue', 'notify'] },
  { id: 'share', label: '分享', sections: ['share'] },
];

/** 插件 tab（chat-settings-tab 容器贡献经宿主 window 桥取复数清单） */
export interface PluginSettingsTab {
  /** 稳定 tab 键：pluginId.component（兼作显隐偏好键与组件解析入参） */
  key: string;
  pluginId: string;
  component: string;
  label: string;
  order: number;
}

interface ContainerLike {
  pluginId?: unknown;
  component?: unknown;
  tab?: unknown;
  order?: unknown;
}

/** 读插件 tab 清单（宿主桥缺失/无插件贡献 → 空数组，面板回退纯内置组） */
export function readPluginSettingsTabs(): PluginSettingsTab[] {
  if (typeof window === 'undefined') return [];
  const get = (window as unknown as Record<string, unknown>)[CHANNEL_CHAT_SETTINGS_TABS];
  if (typeof get !== 'function') return [];
  let raw: unknown;
  try { raw = (get as () => unknown)(); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const out: PluginSettingsTab[] = [];
  for (const e of raw as ContainerLike[]) {
    const pluginId = typeof e.pluginId === 'string' ? e.pluginId : null;
    const component = typeof e.component === 'string' ? e.component : null;
    if (!pluginId || !component) continue;
    const order = typeof e.order === 'number' && Number.isFinite(e.order) ? e.order : 100;
    out.push({
      key: `${pluginId}.${component}`,
      pluginId,
      component,
      label: typeof e.tab === 'string' && e.tab.trim() ? e.tab.trim() : pluginId,
      order,
    });
  }
  return out.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
}

/** tab 显隐偏好（per-device localStorage）：只记「隐藏的 tab 键」集合——
 *  与 sectionPrefs 同语义（隐藏 ≠ 不可逆：右栏全量视图永远找得回）。
 *  内置 tab 键 = tab id；插件 tab 键 = pluginId.component。 */
const HIDDEN_TABS_KEY = 'plite.chat-settings.hiddenTabs.v1';
const PREFS_EVENT = 'plite-chat-settings-prefs';

export type HiddenTabPrefs = Record<string, boolean>;

export function readHiddenTabs(): HiddenTabPrefs {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(HIDDEN_TABS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: HiddenTabPrefs = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeHiddenTabs(next: HiddenTabPrefs): void {
  try {
    window.localStorage.setItem(HIDDEN_TABS_KEY, JSON.stringify(next));
  } catch { /* 持久化失败不阻断（会话内仍生效） */
  }
  window.dispatchEvent(new CustomEvent(PREFS_EVENT));
}

/** 订阅 tab 偏好变更（与 settingsPrefs 共用同一广播事件，双通道收口） */
export { onPrefsChanged, readSectionPrefs, writeSectionPrefs, SETTINGS_SECTION_LIST };
export type { SettingsSectionPrefs };
