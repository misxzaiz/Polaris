/** 设置：高级运行参数（步数、超时、全量可配置魔法值，普通用户无需打扰）。 */
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import {
  DEFAULT_ATTACHMENTS,
  DEFAULT_RUNTIME,
  DEFAULT_TIMEOUTS,
  DEFAULT_UI,
} from '../../core/settings.ts';
import { Button, Field } from '../ui.tsx';

export function AdvancedPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);

  const patchRuntime = (patch: Partial<typeof settings.runtime>): void => {
    app.updateSettings({ runtime: { ...settings.runtime, ...patch } });
  };
  const patchTimeouts = (patch: Partial<typeof settings.timeouts>): void => {
    app.updateSettings({ timeouts: { ...settings.timeouts, ...patch } });
  };
  const patchAttachments = (patch: Partial<typeof settings.attachments>): void => {
    app.updateSettings({ attachments: { ...settings.attachments, ...patch } });
  };
  const patchUi = (patch: Partial<typeof settings.ui>): void => {
    app.updateSettings({ ui: { ...settings.ui, ...patch } });
  };

  return (
    <div className="pp-page pp-stack" data-testid="settings-advanced-page">
      <p className="pp-muted pp-small">
        默认参数已针对手机端调优；如需精细微调循环、超时、附件压缩或流式节流可在此调整，AI 也可通过 config_patch 热改。
      </p>

      {/* 基础运行限额 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">请求与循环上限</div>
        <div className="pp-grid2">
          <Field label="工具调用最大轮数" hint="1 ~ 60">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={1}
              max={60}
              value={settings.maxSteps}
              onChange={(e) => app.updateSettings({ maxSteps: Number(e.target.value) || 1 })}
            />
          </Field>
          <Field label="兜底字符预算" hint="未配模型窗口时生效">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={8000}
              max={1000000}
              step={8000}
              value={settings.contextChars}
              onChange={(e) => app.updateSettings({ contextChars: Number(e.target.value) || 80_000 })}
            />
          </Field>
        </div>

        <Field label="请求超时（秒，0 = 不限制）" hint="默认 0（不限制），适合本地小模型长推理与深度思考">
          <div className="pp-stack">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={0}
              max={86400}
              value={settings.requestTimeoutSec}
              onChange={(e) => app.updateSettings({ requestTimeoutSec: Math.max(0, Number(e.target.value) || 0) })}
            />
            <div className="pp-dock-pos-row">
              {([
                [0, '不限制'],
                [60, '60 秒'],
                [300, '5 分钟'],
              ] as const).map(([sec, label]) => (
                <button
                  key={sec}
                  type="button"
                  className={`pp-mini-btn${settings.requestTimeoutSec === sec ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ requestTimeoutSec: sec })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </Field>
      </div>

      {/* 循环与上下文 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">循环与上下文截断</div>
        <div className="pp-grid2">
          <Field label="长任务最少轮数">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.longRunMinSteps} onChange={(e) => patchRuntime({ longRunMinSteps: Number(e.target.value) || 40 })} />
          </Field>
          <Field label="工具结果截断字数">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.maxResultChars} onChange={(e) => patchRuntime({ maxResultChars: Number(e.target.value) || 20_000 })} />
          </Field>
          <Field label="极简模式上下文上限">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.bareContextChars} onChange={(e) => patchRuntime({ bareContextChars: Number(e.target.value) || 24_000 })} />
          </Field>
          <Field label="精简模式上下文上限">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.compactContextChars} onChange={(e) => patchRuntime({ compactContextChars: Number(e.target.value) || 40_000 })} />
          </Field>
          <Field label="阶梯裁剪触发比例">
            <input className="pp-input pp-input-block" type="number" step="0.05" value={settings.runtime.steppedTrimTriggerRatio} onChange={(e) => patchRuntime({ steppedTrimTriggerRatio: Number(e.target.value) || 0.55 })} />
          </Field>
          <Field label="阶梯裁剪目标比例">
            <input className="pp-input pp-input-block" type="number" step="0.05" value={settings.runtime.steppedTrimTargetRatio} onChange={(e) => patchRuntime({ steppedTrimTargetRatio: Number(e.target.value) || 0.25 })} />
          </Field>
          <Field label="保留最近带图轮数">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.imageTurns} onChange={(e) => patchRuntime({ imageTurns: Number(e.target.value) || 0 })} />
          </Field>
          <Field label="文本附件单文件截断">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.fileTextLimit} onChange={(e) => patchRuntime({ fileTextLimit: Number(e.target.value) || 8000 })} />
          </Field>
          <Field label="流式落盘间隔 (ms)">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.streamDraftPersistMs} onChange={(e) => patchRuntime({ streamDraftPersistMs: Number(e.target.value) || 4000 })} />
          </Field>
          <Field label="流式渲染节流 (ms)">
            <input className="pp-input pp-input-block" type="number" value={settings.runtime.renderThrottleMs} onChange={(e) => patchRuntime({ renderThrottleMs: Number(e.target.value) || 90 })} />
          </Field>
        </div>
      </div>

      {/* 工具与网络超时 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">工具与网络超时</div>
        <div className="pp-grid2">
          <Field label="网页抓取超时 (ms)">
            <input className="pp-input pp-input-block" type="number" value={settings.timeouts.webFetchMs} onChange={(e) => patchTimeouts({ webFetchMs: Number(e.target.value) || 30_000 })} />
          </Field>
          <Field label="网页正文最大字数">
            <input className="pp-input pp-input-block" type="number" value={settings.timeouts.webFetchMaxChars} onChange={(e) => patchTimeouts({ webFetchMaxChars: Number(e.target.value) || 12_000 })} />
          </Field>
          <Field label="剪贴板读取上限字数">
            <input className="pp-input pp-input-block" type="number" value={settings.timeouts.clipboardMaxChars} onChange={(e) => patchTimeouts({ clipboardMaxChars: Number(e.target.value) || 4000 })} />
          </Field>
          <Field label="画廊轮询间隔 (ms)">
            <input className="pp-input pp-input-block" type="number" value={settings.timeouts.galleryPollMs} onChange={(e) => patchTimeouts({ galleryPollMs: Number(e.target.value) || 10_000 })} />
          </Field>
        </div>
      </div>

      {/* 附件与界面限额 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">附件压缩与界面限额</div>
        <div className="pp-grid2">
          <Field label="图片最大边长 (px)">
            <input className="pp-input pp-input-block" type="number" value={settings.attachments.maxImageSide} onChange={(e) => patchAttachments({ maxImageSide: Number(e.target.value) || 1280 })} />
          </Field>
          <Field label="JPEG 压缩质量">
            <input className="pp-input pp-input-block" type="number" step="0.02" value={settings.attachments.imageQuality} onChange={(e) => patchAttachments({ imageQuality: Number(e.target.value) || 0.86 })} />
          </Field>
          <Field label="原图大小上限 (MB)">
            <input className="pp-input pp-input-block" type="number" value={settings.attachments.maxImageMB} onChange={(e) => patchAttachments({ maxImageMB: Number(e.target.value) || 12 })} />
          </Field>
          <Field label="文本附件上限 (KB)">
            <input className="pp-input pp-input-block" type="number" value={settings.attachments.maxTextKB} onChange={(e) => patchAttachments({ maxTextKB: Number(e.target.value) || 200 })} />
          </Field>
          <Field label="输入框最小高度 (px)">
            <input className="pp-input pp-input-block" type="number" value={settings.ui.composerMinPx} onChange={(e) => patchUi({ composerMinPx: Number(e.target.value) || 68 })} />
          </Field>
          <Field label="输入框最大高度 (px)">
            <input className="pp-input pp-input-block" type="number" value={settings.ui.composerMaxPx} onChange={(e) => patchUi({ composerMaxPx: Number(e.target.value) || 220 })} />
          </Field>
          <Field label="卡片默认高度 (px)">
            <input className="pp-input pp-input-block" type="number" value={settings.ui.defaultCardHeight} onChange={(e) => patchUi({ defaultCardHeight: Number(e.target.value) || 280 })} />
          </Field>
          <Field label="应用架最大保留数">
            <input className="pp-input pp-input-block" type="number" value={settings.ui.maxArtifacts} onChange={(e) => patchUi({ maxArtifacts: Number(e.target.value) || 100 })} />
          </Field>
        </div>
      </div>

      <div>
        <Button
          small
          variant="soft"
          onClick={() => {
            app.updateSettings({
              maxSteps: 15,
              contextChars: 80_000,
              requestTimeoutSec: 0,
              runtime: { ...DEFAULT_RUNTIME },
              timeouts: { ...DEFAULT_TIMEOUTS },
              attachments: { ...DEFAULT_ATTACHMENTS },
              ui: {
                ...settings.ui,
                composerMinPx: DEFAULT_UI.composerMinPx,
                composerMaxPx: DEFAULT_UI.composerMaxPx,
                defaultCardHeight: DEFAULT_UI.defaultCardHeight,
                maxArtifacts: DEFAULT_UI.maxArtifacts,
              },
            });
            app.toast('高级运行参数已恢复默认', 'info');
          }}
        >
          恢复全部高级参数默认
        </Button>
      </div>
    </div>
  );
}
