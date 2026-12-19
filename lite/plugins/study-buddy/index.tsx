/**
 * study-buddy 插件 UI 半边：陪读知识库。
 *
 * - panel 槽：StudyPanel（列表/详情/语音/小测/统计）；
 * - artifact 渲染器：lesson_get send=true 发的课程卡（rendererType='study-buddy'），
 *   对话里点开直接进面板详情；
 * - 服务端半边在 server.mjs（4 个 AI 工具 + /api/study/*）。
 */
import { CHANNEL_ARTIFACT_RENDERERS, CHANNEL_ARTIFACT_TOOL_NAMES, CHANNEL_PANEL_INTENT, type LitePlugin, type SlotHostApi } from '@sdk';
import { StudyPanel } from './StudyPanel';
import './study-buddy.css';
import './artifact.css';

/** 对话内课程卡：点击经面板直达意图事件切到「陪读」tab 并打开对应课 */
function LessonArtifactCard({ data }: { data: { lessonId?: string; title?: string } }) {
  const go = () => {
    try {
      window.dispatchEvent(new CustomEvent(CHANNEL_PANEL_INTENT, { detail: { slot: 'panel', title: '陪读' } }));
    } catch { /* 宿主未就绪时静默 */ }
  };
  return (
    <button type="button" className="sb-artifact" onClick={go}>
      <span className="sb-artifact__icon">课</span>
      <span className="sb-artifact__text">
        <span className="sb-artifact__t">{data?.title ?? '课程卡'}</span>
        <span className="sb-artifact__s">点击进入陪读面板学习</span>
      </span>
      <span className="sb-artifact__go">→</span>
    </button>
  );
}

export const studyBuddyPlugin: LitePlugin = {
  manifest: {
    id: 'study-buddy',
    name: '陪读知识库',
    version: '0.1.0',
    capabilities: [],
    provides: [],
    events: [],
    contributes: {
      slots: [{ slot: 'panel', component: 'StudyPanel', order: 61, title: '陪读' }],
    },
  },
  setup(api: SlotHostApi) {
    void api;
    const w = window as unknown as Record<string, unknown>;
    const registry = (w[CHANNEL_ARTIFACT_RENDERERS] ?? {}) as Record<string, unknown>;
    registry['study-buddy'] = LessonArtifactCard;
    w[CHANNEL_ARTIFACT_RENDERERS] = registry;
    const names = (w[CHANNEL_ARTIFACT_TOOL_NAMES] instanceof Set ? w[CHANNEL_ARTIFACT_TOOL_NAMES] : new Set()) as Set<string>;
    names.add('lesson_get');
    w[CHANNEL_ARTIFACT_TOOL_NAMES] = names;
  },
};

export { StudyPanel, LessonArtifactCard };
export default studyBuddyPlugin;
