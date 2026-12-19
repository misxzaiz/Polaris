/**
 * media-inbox：临时文件（附件收件箱）管理面板。
 *
 * 背景：对话附件由 agent-runner 落盘 dataDir/media/inbox/年-月/日/（永不自动清理），
 * 本插件提供面板：查看清单（图片缩略图/文本预览）、删除单文件、按天数批量清理。
 *
 * - server.mjs：/api/media-inbox/*（list/preview/file 直出/删除/清理）
 * - Panel.tsx：面板 UI（移动端适配：卡片列表 + 点开预览 + 滑动删除按钮）
 */
import type { LitePlugin, SlotHostApi } from '@sdk';
import { MediaInboxPanel } from './Panel';
import './panel.css';

export const mediaInboxPlugin: LitePlugin = {
  manifest: {
    id: 'media-inbox',
    name: '收件箱文件',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      slots: [{ slot: 'panel', component: 'MediaInboxPanel', order: 51, title: '收件箱' }],
    },
  },
  setup(api: SlotHostApi) {
    void api;
  },
};

export { MediaInboxPanel };

export default mediaInboxPlugin;
