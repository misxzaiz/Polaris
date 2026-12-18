/**
 * 内置工作台面板统一注册表（单一真理源）：
 * 工作台 Tab（PanelHub）、蓝球功能菜单（FloatingOrbs）、斜杠命令与 AI panel_list 共用此表。
 */

export interface BuiltinPanelMeta {
  id: string;
  title: string;
  shortTitle: string;
  desc: string;
  capabilityId?: string;
  dockable?: boolean;
}

export const BUILTIN_PANELS: BuiltinPanelMeta[] = [
  { id: 'pet', title: '桌宠工坊', shortTitle: '桌宠', desc: '可定义骨骼白模、全部位自由拼装、动作与事件行为规则工坊', capabilityId: 'pet', dockable: false },
  { id: 'browser', title: '轻浏览器', shortTitle: '浏览器', desc: '应用内轻浏览器与无黑屏 B 站/直链视频播放器，支持 AI 操控', capabilityId: 'browser', dockable: false },
  { id: 'recorder', title: '录屏演播', shortTitle: '录屏', desc: '跨应用宣传录屏、AI 触控波纹与安全区步骤字幕、SRT 导出及无损掐头去尾', capabilityId: 'recorder', dockable: false },
  { id: 'files', title: '临时文件', shortTitle: '文件箱', desc: '管理上传的图片/文档附件与 AI 临时文件(temp:)，支持一键 AI 识图', capabilityId: 'temp_files', dockable: false },
  { id: 'phone', title: '手机中枢', shortTitle: '手机', desc: '遥控手电/音量/亮度/震动、传感器声学仪、定时文件、Phone Use 与通知自动记账', capabilityId: 'phone_control', dockable: false },
  { id: 'ledger', title: '日常记账', shortTitle: '记账', desc: '收支明细、月度统计、分类预算与 CSV 导出', capabilityId: 'ledger', dockable: false },
  { id: 'map', title: '地图·地铁', shortTitle: '地图', desc: '高德地点搜索、周边地铁、路线规划与实况天气', capabilityId: 'map', dockable: true },
  { id: 'gallery', title: '本地画廊', shortTitle: '画廊', desc: '文生图/图生图、形象参考库与停靠壁纸', capabilityId: 'gallery', dockable: true },
  { id: 'translate', title: '多语翻译', shortTitle: '翻译', desc: '大模型/百度双引擎互译与历史记录', capabilityId: 'translate', dockable: false },
  { id: 'token-ledger', title: 'Token台账', shortTitle: '台账', desc: '每日/每月 Token 用量、缓存命中与模型分布', dockable: false },
  { id: 'suggestions', title: '开场建议', shortTitle: '开场白', desc: '管理新会话空态推荐提问池', capabilityId: 'suggestions', dockable: false },
  { id: 'personal-hub', title: '个人空间', shortTitle: '空间', desc: '书签导航、待办与加密笔记（支持 Supabase 同步）', dockable: false },
  { id: 'apps', title: 'HTML应用架', shortTitle: '应用架', desc: 'AI 生成并收藏的交互小工具与热部署升级', capabilityId: 'html_preview', dockable: false },
];
