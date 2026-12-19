/**
 * house 前端 API 层：/api/house/* 的唯一 HTTP 出处（对齐 chat-lite serverApi 纪律）。
 *
 * - 同源 cookie 鉴权（与 chat-lite 面板同口径）；house 插件禁用 → fetch 404/失败 →
 *   调用方降级（Tab 隐藏/提示），不抛到 UI 外。
 * - 类型即 house server.mjs 的响应契约（见各端点）。
 */

export const SRV_HOUSE = '/api/house';

export interface HouseModelRef {
  engineId?: string;
  providerId?: string;
  modelId?: string;
  option?: string;
}

export interface HouseCharacter {
  id: string;
  name: string;
  role?: string;
  persona?: string;
  modelRef?: HouseModelRef;
  /** 能力徽标（服务端注册表权威；缺省按 ['memory'] 展示） */
  caps?: string[];
  active?: boolean;
  guest?: boolean;
  checkoutAt?: number | null;
}

export interface HouseRules {
  level: 'L1' | 'L2' | 'L3';
  dailyLimit: number;
  quietFrom: number;
  quietTo: number;
  maxPerTrigger: number;
}

/** 会话绑定表行：sessionId → { enabled, boundAt } */
export interface HouseBinding {
  sessionId: string;
  enabled: boolean;
  /** 置顶小屋（v5）：置顶的聊天室会话=常驻小屋——AI 可自主随机发消息；不置顶=临时聊天室，只有用户发消息才回。 */
  pinned?: boolean;
  boundAt?: number;
}

/** fetch 封装：非 2xx 抛错；JSON 解析失败抛错；调用方 catch 降级 */
export async function houseFetch<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!resp.ok) throw new Error(`house api ${resp.status}`);
  const text = await resp.text();
  try { return (text ? JSON.parse(text) : {}) as T; } catch { throw new Error('house api bad json'); }
}
