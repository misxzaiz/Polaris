/**
 * locate-map 插件 UI 半边：
 * - 渲染器登记：CHANNEL_ARTIFACT_RENDERERS(@sdk)['locate-map'] = LocateMapCard
 *   （locate_map 工具产生的 artifact 卡；key 未配置时降级纯坐标卡）；
 * - 产物型工具名登记：locate_map 产生的 artifact 让过程块组保持平铺；
 * - panel 槽：LocatePanel（高德 Web key 配置）。
 *
 * 服务端半边在 server.mjs（locate_map 工具 + /api/locate/* 端点，key 走 kv-store）。
 * 合规声明：地图数据一律走高德官方接口（用户自己的 key），不用非公开瓦片通道。
 */
import { CHANNEL_ARTIFACT_RENDERERS, CHANNEL_ARTIFACT_TOOL_NAMES, type LitePlugin, type SlotHostApi } from '@sdk';
import { LocateMapCard } from './LocateMapCard';
import { LocatePanel } from './LocatePanel';
import './locate-map.css';

export const locateMapPlugin: LitePlugin = {
  manifest: {
    id: 'locate-map',
    name: '定位地图',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      slots: [{ slot: 'panel', component: 'LocatePanel', order: 70, title: '定位地图' }],
    },
  },
  setup(api: SlotHostApi) {
    void api;
    const w = window as unknown as Record<string, unknown>;
    const registry = (w[CHANNEL_ARTIFACT_RENDERERS] ?? {}) as Record<string, unknown>;
    registry['locate-map'] = LocateMapCard;
    w[CHANNEL_ARTIFACT_RENDERERS] = registry;
    const names = (w[CHANNEL_ARTIFACT_TOOL_NAMES] instanceof Set ? w[CHANNEL_ARTIFACT_TOOL_NAMES] : new Set()) as Set<string>;
    names.add('locate_map');
    w[CHANNEL_ARTIFACT_TOOL_NAMES] = names;
  },
};

export { LocateMapCard, LocatePanel };

export default locateMapPlugin;
