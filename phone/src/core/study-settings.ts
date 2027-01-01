/**
 * 带学设置的独立轻量类型模块（P3 首包拆分）：
 * settings.ts 只需要这几个定义；以前从 study.ts 拿会把整条
 * study → study-presets → panel-templates 的重模板链拖进首屏分块。
 * study.ts 从这里重导出以保持既有导入路径兼容。
 */
export type StudyStyle = 'sim' | 'explore' | 'socratic' | 'story';

export interface StudySettings {
  style: StudyStyle;
  /** 上半区演播台默认占屏比例（0.35 ~ 0.75，默认 0.56） */
  splitRatio: number;
}

export const DEFAULT_STUDY_SETTINGS: StudySettings = {
  style: 'explore',
  splitRatio: 0.56,
};
