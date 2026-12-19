/**
 * video-player 插件 UI 半边：通用视频直链播放。
 *
 * 职责（对齐 bilibili-player / media-push 的产物插件分工）：
 * - 渲染器登记：CHANNEL_ARTIFACT_RENDERERS(@sdk)['video-player'] = VideoPlayerCard
 *   （chat-lite 块渲染查表，本插件不进 chat-lite 源码）；
 * - 产物型工具名登记：video_play 产生的 artifact 让过程块组保持平铺；
 * - panel 槽：VideoPanel（贴链接解析播放）。
 *
 * 服务端半边在 server.mjs（video_play 工具 + /api/video/resolve）。
 * 零媒体转发：native/hls 由浏览器直接拉媒体直链；B站走官方 iframe。
 */
import { CHANNEL_ARTIFACT_RENDERERS, CHANNEL_ARTIFACT_TOOL_NAMES, type LitePlugin, type SlotHostApi } from '@sdk';
import { VideoPlayerCard } from './VideoPlayerCard';
import { VideoPanel } from './VideoPanel';
import './video-player.css';

export const videoPlayerPlugin: LitePlugin = {
  manifest: {
    id: 'video-player',
    name: '视频播放',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      slots: [{ slot: 'panel', component: 'VideoPanel', order: 60, title: '视频' }],
    },
  },
  setup(api: SlotHostApi) {
    void api;
    // artifact 渲染器登记（chat-lite BlockGroup 查表渲染）
    const w = window as unknown as Record<string, unknown>;
    const registry = (w[CHANNEL_ARTIFACT_RENDERERS] ?? {}) as Record<string, unknown>;
    registry['video-player'] = VideoPlayerCard;
    w[CHANNEL_ARTIFACT_RENDERERS] = registry;
    // 产物型工具名登记：video_play 产生的 artifact 让过程块组保持平铺
    const names = (w[CHANNEL_ARTIFACT_TOOL_NAMES] instanceof Set ? w[CHANNEL_ARTIFACT_TOOL_NAMES] : new Set()) as Set<string>;
    names.add('video_play');
    w[CHANNEL_ARTIFACT_TOOL_NAMES] = names;
  },
};

export { VideoPlayerCard, VideoPanel };

export default videoPlayerPlugin;
