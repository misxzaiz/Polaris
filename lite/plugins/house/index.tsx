/**
 * house 插件前端（v5）：独立面板已删——小屋统一到 AI 对话的聊天室模式（会话设置 tab）。
 * 只导出 chat-settings-tab 容器的 ChatRoomTab；数据全在服务端 kv。
 */
import type { LitePlugin, SlotHostApi } from '@sdk';
import './panel.css';

// v3 聊天室模式：会话设置面板的「聊天室」tab（chat-settings-tab 容器渲染，
// 经宿主组件解析桥按 pluginId.component 查表；导出名须与 manifest containers 声明一致）
export { HouseChatRoomTab } from './ChatRoomTab';

/* ---------------- 类型 ---------------- */
/* ---------------- 插件声明 ---------------- */

export const housePlugin: LitePlugin = {
  manifest: {
    id: 'house',
    name: '小屋',
    version: '0.2.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      // v5（2026-12-04 用户定稿）：独立小屋面板删除——小屋统一到 AI 对话的聊天室模式，
      // 入口只剩会话设置的「聊天室」tab。服务端半边（消息流/角色/规则）保留。
      containers: [{ container: 'chat-settings-tab', component: 'HouseChatRoomTab', tab: '聊天室', order: 50 }],
    },
  },
  setup(_a: SlotHostApi) {
    /* 纯 HTTP 消费者：数据全在服务端 kv，面板不申请 cap */
  },
};

export default housePlugin;
