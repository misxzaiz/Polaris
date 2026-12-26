/**
 * cloud-sync 插件：KV v2 云同步（自带 Supabase）的设置面板。
 *
 * 职责分工：
 * - server 半边（server.mjs）持有账号、会话与同步引擎——令牌不出服务端，同一 Lite 实例的所有浏览器
 *   共享登录与同步进度；
 * - 本 UI 半边是纯 HTTP 消费者（同源 /api/cloud-sync/*，cookie 认证），无 cap 申请——管理面板形态
 *   与 long-memory / system-prompt 一致；
 * - 唯一的 cap.config 申请用于迁移读取（规格 §8）：account 为空时带入个人空间（personal-hub）
 *   已填的 Supabase 连接参数，省得用户再抄一遍；只读不回写。
 *
 * 规格：desktop/plans/global-memory-kv-sync-spec.md §8（配置）/ §9（安全）。
 */
import type { LitePlugin, SlotHostApi } from '@sdk';
import { setHostApi } from './host';
import { CloudSyncPanel } from './Panel';

export const cloudSyncPlugin: LitePlugin = {
  manifest: {
    id: 'cloud-sync',
    name: '云同步',
    version: '0.1.0',
    capabilities: ['cap.config'],
    provides: [],
    events: [],
    contributes: {
      // title ≤4 字防 panel tab 截断；order 紧邻记忆(45)/定时(46)
      slots: [{ slot: 'panel', component: 'CloudSyncPanel', order: 47, title: '云同步' }],
    },
  },
  setup(api: SlotHostApi) {
    setHostApi(api);
  },
};

export { CloudSyncPanel };
export default cloudSyncPlugin;
