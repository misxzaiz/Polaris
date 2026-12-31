/** 设置：对话行为与权限（AI 自主自由度、长任务模式、回车发送、继续对话建议、默认上下文压缩策略）。 */
import { useEffect, useState } from 'react';
import { PHONE_FULL } from '../../core/build-flags.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { getProviderModels, type AutonomyMode, type PromptMode } from '../../core/settings.ts';
import { DEFAULT_FOLLOWUP_TEMPLATE } from '../../core/followup.ts';
import { environmentLabel } from '../../core/terminal-capability.ts';
import type { TermStatus } from '../../core/terminal.ts';
import { Toggle } from '../ui.tsx';

const PROMPT_MODES: Array<{ id: PromptMode; label: string; desc: string }> = [
  { id: 'full', label: '标准', desc: '完整能力与系统提示' },
  { id: 'compact', label: '精简', desc: '精简提示词与记忆' },
  { id: 'bare', label: '极简', desc: '零内置提示与工具' },
];

export function BehaviorPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const [followupAdvOpen, setFollowupAdvOpen] = useState(false);
  const [termStatus, setTermStatus] = useState<TermStatus | null>(null);

  // 终端段落的环境状态与面板/AI 侧同一口径（environmentLabel），只读不轮询
  useEffect(() => {
    const term = app.getTerminal();
    if (!PHONE_FULL || !term) return;
    let alive = true;
    void term
      .ensureReady()
      .then((st) => {
        if (alive) setTermStatus(st);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const patchFollowup = (patch: Partial<typeof settings.followup>): void => {
    app.updateSettings((s) => ({ ...s, followup: { ...s.followup, ...patch } }));
  };

  const patchCtxPolicy = (patch: Partial<typeof settings.ctxPolicy>): void => {
    app.updateSettings({ ctxPolicy: { ...settings.ctxPolicy, ...patch } });
  };

  const enabledProviders = settings.providers.filter((p) => p.enabled !== false && !!p.baseUrl.trim());
  const followupModelDesc =
    settings.followup.providerId && settings.followup.modelId
      ? `专用模型：${settings.followup.modelId}`
      : '随回复同出（零额外等待）';

  return (
    <div className="pp-page pp-stack" data-testid="settings-behavior-page">
      {/* AI 自主操作自由度 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">AI 自主操作自由度</div>
        <div className="pp-muted pp-small">控制 AI 热改配置、热部署插件与电脑写操作时是否需要逐条审批。</div>
        <div className="pp-seg">
          {([
            ['strict', '保守'],
            ['balanced', '标准'],
            ['yolo', '自由'],
          ] as Array<[AutonomyMode, string]>).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={settings.autonomyMode === mode ? 'is-on' : ''}
              onClick={() => app.updateSettings({ autonomyMode: mode })}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="pp-muted pp-small">
          {settings.autonomyMode === 'strict'
            ? '保守：改配置、热部署插件、电脑写操作均逐条确认'
            : settings.autonomyMode === 'yolo'
              ? '自由：AI 自主改配置、热部署插件与操控面板全自动放行'
              : '标准：记忆/预览/面板直通，关键写操作确认'}
        </div>
      </div>

      {/* 默认提示词档位 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">默认提示词档位</div>
        <div className="pp-ss-grid3">
          {PROMPT_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`pp-ss-cardbtn${settings.promptMode === m.id ? ' on' : ''}`}
              onClick={() => app.updateSettings({ promptMode: m.id })}
            >
              <strong>{m.label}</strong>
              <span>{m.desc}</span>
            </button>
          ))}
        </div>
      </div>

      {/* 手机终端（仅完整版） */}
      {PHONE_FULL && (
        <div className="pp-card pp-stack">
          <div className="pp-card-title">手机终端</div>
          <div className="pp-muted pp-small">
            AI 的 bash 工具在本机执行命令。默认免审批，只有破坏性命令（删家目录、格式化一类）会请求确认。
          </div>
          <div className="pp-muted pp-small" data-testid="terminal-env-status">
            当前环境：{termStatus ? environmentLabel(termStatus) : '检测中…'}
            {termStatus?.backend === 'toolbox' && termStatus.shell ? ` · ${termStatus.shell}` : ''}
            {termStatus && termStatus.distro.installed.length ? ` · 已装 ${termStatus.distro.installed.join('、')}` : ''}
          </div>
          <Toggle
            label="执行命令前先询问"
            on={settings.terminal.askFirst}
            onChange={(v) => app.updateSettings({ terminal: { ...settings.terminal, askFirst: v } })}
          />
          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-card-title" style={{ fontSize: 13 }}>
                默认超时
              </div>
              <div className="pp-muted pp-small">单条命令超过这个时长自动终止（0 = 不限时，上限 15 分钟）。</div>
            </div>
            <input
              className="pp-input"
              style={{ width: 90 }}
              type="number"
              min={0}
              max={900000}
              step={1000}
              value={Math.round((settings.terminal.execDefaultMs || 0) / 1000)}
              onChange={(e) => {
                const sec = Math.max(0, Math.min(900, Number(e.target.value) || 0));
                app.updateSettings({ terminal: { ...settings.terminal, execDefaultMs: sec * 1000 } });
              }}
            />
            <span className="pp-muted pp-small">秒</span>
          </div>
          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-card-title" style={{ fontSize: 13 }}>
                默认运行环境
              </div>
              <div className="pp-muted pp-small">
                {settings.terminal.defaultEnv === 'linux'
                  ? `在 ${settings.terminal.defaultDistro} 里执行（apt/apk 可用）`
                  : '随包工具箱（bash、git、curl、jq 等，无语言运行时）'}
              </div>
            </div>
            <button
              type="button"
              className="pp-btn"
              onClick={() =>
                app.updateSettings({
                  terminal: {
                    ...settings.terminal,
                    defaultEnv: settings.terminal.defaultEnv === 'linux' ? 'toolbox' : 'linux',
                  },
                })
              }
            >
              {settings.terminal.defaultEnv === 'linux' ? '切到工具箱' : '切到发行版'}
            </button>
          </div>
        </div>
      )}

      {/* 长任务 & 回车发送 */}
      <div className="pp-card pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">长任务模式</div>
          <div className="pp-muted pp-small">工具轮数至少提至 {settings.runtime.longRunMinSteps} 步，操作免逐条确认。</div>
        </div>
        <Toggle label="长任务模式" on={settings.longRun} onChange={(v) => app.updateSettings({ longRun: v })} />
      </div>

      <div className="pp-card pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">回车直接发送</div>
          <div className="pp-muted pp-small">关闭后回车换行，Ctrl/Cmd+Enter 发送。</div>
        </div>
        <Toggle label="回车直接发送" on={settings.enterToSend} onChange={(v) => app.updateSettings({ enterToSend: v })} />
      </div>

      {/* 继续对话建议 */}
      <div className="pp-card pp-stack" data-testid="followup-settings-card">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">继续对话建议</div>
            <div className="pp-muted pp-small">回复后生成下一步提示词（点字填入，点箭头直发）。</div>
          </div>
          <Toggle
            label="继续对话建议"
            on={settings.followup.enabled}
            onChange={(v) => patchFollowup({ enabled: v })}
          />
        </div>

        {settings.followup.enabled && (
          <>
            <div className="pp-row">
              <span className="pp-muted pp-small pp-grow">
                模型：{followupModelDesc}
                {settings.followup.template.trim() ? ' · 已自定义模板' : ''}
              </span>
              <button
                type="button"
                className="pp-mini-btn"
                data-testid="followup-adv-toggle"
                onClick={() => setFollowupAdvOpen((v) => !v)}
              >
                {followupAdvOpen ? '收起' : '模型与模板'}
              </button>
            </div>

            {followupAdvOpen && (
              <div className="pp-stack" data-testid="followup-adv-box">
                <div className="pp-ss-label">生成方式与模型（默认随主回复顺带同出，0 等待秒出）</div>
                <select
                  className="pp-input pp-input-block"
                  data-testid="followup-model-select"
                  value={
                    settings.followup.providerId && settings.followup.modelId
                      ? `${settings.followup.providerId}::${settings.followup.modelId}`
                      : ''
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    if (!v) return patchFollowup({ providerId: '', modelId: '' });
                    const [pid, mid] = v.split('::');
                    patchFollowup({ providerId: pid, modelId: mid });
                  }}
                >
                  <option value="">随主回复顺带同出（最快 · 零额外等待）</option>
                  {enabledProviders.flatMap((p) =>
                    getProviderModels(p)
                      .filter((m) => m.kind !== 'image')
                      .map((m) => (
                        <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                          {p.name || p.id} / {m.label || m.id}
                        </option>
                      )),
                  )}
                </select>

                <div className="pp-row">
                  <span className="pp-ss-label pp-grow">生成要求模板（支持 {'{{context}}'} / {'{{persona}}'}）</span>
                  {settings.followup.template.trim() && (
                    <button
                      type="button"
                      className="pp-mini-btn"
                      onClick={() => patchFollowup({ template: '' })}
                    >
                      恢复默认
                    </button>
                  )}
                </div>
                <textarea
                  className="pp-input pp-input-block pp-area"
                  data-testid="followup-template-input"
                  rows={4}
                  value={settings.followup.template}
                  onChange={(e) => patchFollowup({ template: e.target.value })}
                  placeholder={DEFAULT_FOLLOWUP_TEMPLATE}
                />
              </div>
            )}
          </>
        )}
      </div>

      {/* 默认上下文压缩策略（与 ContextMeter 统一口径） */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">默认上下文自动压缩</div>
            <div className="pp-muted pp-small">按当前模型窗口上限自动生成交接摘要，界面原历史完整保留；单条会话可在输入栏圆圈单独覆盖。</div>
          </div>
          <Toggle
            label="自动压缩"
            on={settings.ctxPolicy.autoCompact}
            onChange={(v) => patchCtxPolicy({ autoCompact: v })}
          />
        </div>
        <label className="pp-ctx-policy-row">
          <span>触发阈值</span>
          <input
            type="range"
            min={50}
            max={95}
            step={5}
            disabled={!settings.ctxPolicy.autoCompact}
            value={Math.round(settings.ctxPolicy.threshold * 100)}
            onChange={(e) => patchCtxPolicy({ threshold: Number(e.target.value) / 100 })}
          />
          <span className="pp-ctx-val">{Math.round(settings.ctxPolicy.threshold * 100)}%</span>
        </label>
        <label className="pp-ctx-policy-row">
          <span>保留最近</span>
          <input
            type="range"
            min={2}
            max={20}
            step={1}
            disabled={!settings.ctxPolicy.autoCompact}
            value={settings.ctxPolicy.keepRecent}
            onChange={(e) => patchCtxPolicy({ keepRecent: Number(e.target.value) })}
          />
          <span className="pp-ctx-val">{settings.ctxPolicy.keepRecent} 条</span>
        </label>
      </div>
    </div>
  );
}
