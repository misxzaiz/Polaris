/**
 * 悬浮交互面板的模板选择 Sheet（P3 首包拆分）：
 * 原在 FloatingInteractiveHost 内联，因静态引用模板注册表
 * （study-presets / panel-templates → 约 160KB 渲染引擎）把整条链拉进首屏；
 * 拆出后仅用户点开「模板」时按需加载。
 */
import { app } from './controller.ts';
import { Sheet } from './ui.tsx';
import { BUILTIN_SIM_TEMPLATES } from '../core/study-presets.ts';
import { ALL_BUILTIN_TEMPLATES } from '../core/panel-templates.ts';

export function TemplatePickerSheet({ onClose }: { onClose: () => void }): React.JSX.Element {
  return (
    <Sheet title="实战仿真与交互模板（秒开悬浮）" onClose={onClose}>
      <div className="pp-stack">
        <div className="pp-ss-label">高仿真实战引擎（{BUILTIN_SIM_TEMPLATES.length} 套）</div>
        {BUILTIN_SIM_TEMPLATES.map((t) => (
          <div key={t.id} className="pp-card pp-row">
            <div className="pp-grow">
              <div className="pp-small">
                <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
              </div>
              <div className="pp-muted pp-small">{t.desc}</div>
            </div>
            <button
              type="button"
              className="pp-mini-btn on"
              onClick={async () => {
                onClose();
                await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData, { target: 'floating' });
              }}
            >
              秒开
            </button>
          </div>
        ))}
        <div className="pp-ss-label">全部内置模板（{ALL_BUILTIN_TEMPLATES.length} 套）</div>
        {ALL_BUILTIN_TEMPLATES.filter((x) => !BUILTIN_SIM_TEMPLATES.some((s) => s.id === x.id)).map((t) => (
          <div key={t.id} className="pp-card pp-row">
            <div className="pp-grow">
              <div className="pp-small">
                <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
              </div>
              <div className="pp-muted pp-small">{t.desc}</div>
            </div>
            <button
              type="button"
              className="pp-mini-btn on"
              onClick={async () => {
                onClose();
                await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData, { target: 'floating' });
              }}
            >
              秒开
            </button>
          </div>
        ))}
      </div>
    </Sheet>
  );
}
