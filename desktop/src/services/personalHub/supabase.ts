/**
 * Supabase 客户端单例（按配置懒加载）
 *
 * 与 personal-hub 不同：URL/key 不再来自 env，而是来自 Polaris Config（personalHub 字段）。
 * 当用户在设置页变更 url/key 后，下次调用会自动重建客户端。
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { useConfigStore } from '@/stores/configStore'
import type { PersonalHubConfig } from '@/types'

/**
 * 读取生效的 personalHub 配置（从 configStore；W0-X1：不再内置默认 Supabase 凭据，由用户自行填写）。
 */
export function getPersonalHubConfig(): PersonalHubConfig {
  const cfg = useConfigStore.getState().config?.personalHub
  return {
    supabaseUrl: cfg?.supabaseUrl?.trim() ?? '',
    supabaseAnonKey: cfg?.supabaseAnonKey?.trim() ?? '',
    encryptionKey: cfg?.encryptionKey ?? '',
  }
}

/**
 * 读取原始配置（用于设置页回显）。
 */
export function getRawPersonalHubConfig(): PersonalHubConfig {
  const cfg = useConfigStore.getState().config?.personalHub
  return {
    supabaseUrl: cfg?.supabaseUrl ?? '',
    supabaseAnonKey: cfg?.supabaseAnonKey ?? '',
    encryptionKey: cfg?.encryptionKey ?? '',
  }
}

/** 是否已完成 Supabase 配置（URL 与 anon key 均非空） */
export function isSupabaseConfigured(): boolean {
  const { supabaseUrl, supabaseAnonKey } = getPersonalHubConfig()
  return supabaseUrl.trim().length > 0 && supabaseAnonKey.trim().length > 0
}

let client: SupabaseClient | null = null
let cachedKey = ''

/** 获取 Supabase 客户端，配置变更时自动重建 */
export function getSupabase(): SupabaseClient {
  const { supabaseUrl, supabaseAnonKey } = getPersonalHubConfig()
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Supabase 未配置，请先在设置 → 个人空间中填写 URL 与 anon key')
  }
  const key = `${supabaseUrl}::${supabaseAnonKey}`
  if (!client || key !== cachedKey) {
    client = createClient(supabaseUrl, supabaseAnonKey)
    cachedKey = key
  }
  return client
}
