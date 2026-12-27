/**
 * 内置工作台面板统一注册表（单一真理源）：
 * 工作台分类宫格（PanelHub）、蓝球功能菜单（FloatingOrbs）、斜杠命令与 AI panel_list 共用此表。
 */
import { PHONE_FULL } from '../../core/build-flags.ts';
import type { IconName } from '../ui.tsx';

export type PanelCategory = 'daily' | 'creative' | 'device' | 'system';

export interface BuiltinPanelMeta {
  id: string;
  title: string;
  shortTitle: string;
  desc: string;
  category: PanelCategory;
  icon: IconName;
  capabilityId?: string;
  dockable?: boolean;
  /** true 表示归入「应用设置」，不出现在工作台宫格首页，但保留直达与 AI panel_open 兼容 */
  hiddenInHub?: boolean;
}

export const PANEL_CATEGORIES: Array<{ id: Exclude<PanelCategory, 'system'>; label: string }> = [
  { id: 'daily', label: '日常工具' },
  { id: 'creative', label: '创作与互动' },
  { id: 'device', label: '设备与文件' },
];

export const BUILTIN_PANELS: BuiltinPanelMeta[] = [
  { id: 'map', title: '地图·地铁', shortTitle: '地图', desc: '地点搜索、地铁换乘、路线与天气', category: 'daily', icon: 'map', capabilityId: 'map', dockable: true },
  { id: 'ledger', title: '日常记账', shortTitle: '记账', desc: '收支明细、预算统计与导出', category: 'daily', icon: 'clipboard', capabilityId: 'ledger', dockable: false },
  { id: 'translate', title: '多语翻译', shortTitle: '翻译', desc: '大模型/百度双引擎互译', category: 'daily', icon: 'globe', capabilityId: 'translate', dockable: false },
  { id: 'browser', title: '轻浏览器', shortTitle: '浏览器', desc: '应用内看网页与流畅播视频', category: 'daily', icon: 'monitor', capabilityId: 'browser', dockable: false },
  { id: 'personal-hub', title: '个人空间', shortTitle: '空间', desc: '书签、待办与笔记同步', category: 'daily', icon: 'folder', dockable: false },
  { id: 'memory', title: '记忆中心', shortTitle: '记忆', desc: '画像总览、结构化记忆与注入体检', category: 'daily', icon: 'spark', dockable: false },
  { id: 'gallery', title: '本地画廊', shortTitle: '画廊', desc: '直连生图、形象参考与壁纸', category: 'creative', icon: 'image', capabilityId: 'gallery', dockable: true },
  { id: 'apps', title: 'HTML 应用架', shortTitle: '应用架', desc: 'AI 生成的交互小工具与升级', category: 'creative', icon: 'code', capabilityId: 'html_preview', dockable: false },
  { id: 'pet', title: '桌宠工坊', shortTitle: '桌宠', desc: '角色拼装、动作帧与事件规则', category: 'creative', icon: 'spark', capabilityId: 'pet', dockable: false },
  { id: 'recorder', title: '录屏演播', shortTitle: '录屏', desc: '跨应用录屏、字幕与剪辑', category: 'creative', icon: 'play', capabilityId: 'recorder', dockable: false },
  { id: 'phone', title: '手机中枢', shortTitle: '手机', desc: '硬件遥控、传感器、定时与通知', category: 'device', icon: 'phone', capabilityId: 'phone_control', dockable: false },
  { id: 'files', title: '临时文件箱', shortTitle: '文件箱', desc: '上传附件、临时文件与一键识图', category: 'device', icon: 'file', capabilityId: 'temp_files', dockable: false },
  // 完整版专属：轻量版构建时被编译开关裁掉，面板列表里不会出现
  ...(PHONE_FULL
    ? [{ id: 'terminal', title: '终端', shortTitle: '终端', desc: '本机 bash：会话、后台任务与发行版环境', category: 'device' as PanelCategory, icon: 'code' as IconName, capabilityId: 'terminal', dockable: false }]
    : []),
  { id: 'token-ledger', title: 'Token 台账', shortTitle: '台账', desc: 'Token 用量、缓存命中与模型分布', category: 'system', icon: 'sliders', dockable: false, hiddenInHub: true },
  { id: 'suggestions', title: '开场建议', shortTitle: '开场白', desc: '管理新会话空态推荐提问池', category: 'system', icon: 'message', capabilityId: 'suggestions', dockable: false, hiddenInHub: true },
];

export const HUB_BUILTIN_PANELS: BuiltinPanelMeta[] = BUILTIN_PANELS.filter((p) => !p.hiddenInHub);
