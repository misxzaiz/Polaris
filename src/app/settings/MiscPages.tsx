/** 设置：通用（系统提示词、AI 自主权限、全量魔法值高级参数、长期记忆）、数据（含配置快照回滚）、关于。 */
import { useEffect, useRef, useState } from 'react';
import { app, type SpeechEngineInfo } from '../controller.ts';
import { useStore } from '../store.ts';
import {
  DEFAULT_ATTACHMENTS,
  DEFAULT_RUNTIME,
  DEFAULT_STT,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_TIMEOUTS,
  DEFAULT_UI,
  chromeForPreset,
  type AutonomyMode,
  type ColorSchemeMode,
  type FontSizeMode,
  type SttConfig,
  type ThemeId,
  type UiChromePreset,
} from '../../core/settings.ts';
import { STT_PRESETS } from '../../core/stt.ts';
import { Button, Field, IconButton, Icon, relativeTime, Sheet, Toggle } from '../ui.tsx';

export function GeneralPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const memory = useStore(app.store, (s) => s.memory);
  const [note, setNote] = useState('');
  const [memQuery, setMemQuery] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [speechInfo, setSpeechInfo] = useState<SpeechEngineInfo | null>(null);
  const dirty = settings.systemPrompt.trim() !== DEFAULT_SYSTEM_PROMPT.trim();

  useEffect(() => {
    void app.getSpeechInfo().then((info) => {
      if (info) setSpeechInfo(info);
    });
  }, []);

  const addNote = (): void => {
    const t = note.trim();
    if (!t) return;
    app.saveMemory([...memory.filter((m) => m !== t), t]);
    setNote('');
  };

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
  const patchAppearance = (patch: Partial<typeof settings.appearance>): void => {
    app.updateSettings({ appearance: { ...settings.appearance, ...patch } });
  };

  return (
    <div className="pp-page pp-stack">
      {/* 界面繁简与 AI 热控外观 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">界面繁简与外观（也可直接让 AI 一句话热调整）</div>
        <Field label="界面风格预设">
          <div className="pp-seg">
            {([
              ['minimal', '极简纯净'],
              ['standard', '均衡'],
              ['full', '完整'],
            ] as Array<[UiChromePreset, string]>).map(([p, label]) => (
              <button
                key={p}
                type="button"
                className={settings.ui.chrome.preset === p ? 'is-on' : ''}
                onClick={() => {
                  const cfg = chromeForPreset(p);
                  patchUi({
                    chrome: cfg.chrome,
                    orbs: { ...settings.ui.orbs, enabled: cfg.orbsEnabled },
                    visiblePanels: cfg.visiblePanels,
                  });
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
        <div className="pp-row">
          <span className="pp-grow pp-small">沉浸全屏（隐藏状态栏与导航栏，下拉临时显示）</span>
          <Toggle
            label="沉浸全屏"
            on={settings.ui.chrome.fullscreen}
            onChange={(v) => patchUi({ chrome: { ...settings.ui.chrome, fullscreen: v } })}
          />
        </div>
        <div className="pp-row">
          <span className="pp-grow pp-small">空态页显示 2×2 能力大卡片</span>
          <Toggle
            label="空态能力卡片"
            on={settings.ui.chrome.showEmptyCards}
            onChange={(v) => patchUi({ chrome: { ...settings.ui.chrome, showEmptyCards: v } })}
          />
        </div>
        <div className="pp-row">
          <span className="pp-grow pp-small">紧凑消息底栏（低频按钮收进 ⋯ 菜单）</span>
          <Toggle
            label="紧凑消息底栏"
            on={settings.ui.chrome.compactMessages}
            onChange={(v) => patchUi({ chrome: { ...settings.ui.chrome, compactMessages: v } })}
          />
        </div>
        <div className="pp-row">
          <span className="pp-grow pp-small">减少装饰闪烁与扫光动效</span>
          <Toggle
            label="减少装饰动效"
            on={settings.ui.chrome.reduceMotion}
            onChange={(v) => patchUi({ chrome: { ...settings.ui.chrome, reduceMotion: v } })}
          />
        </div>
        {settings.ui.customCss.trim() && (
          <div className="pp-row">
            <span className="pp-grow pp-muted pp-small">当前已启用自定义 CSS（{settings.ui.customCss.length} 字符）</span>
            <Button small variant="soft" onClick={() => patchUi({ customCss: '' })}>
              清空样式
            </Button>
          </div>
        )}
        <div className="pp-theme-grid">
          {([
            ['aurora', '极光靛', '#4f5bff', '#7b86ff'],
            ['obsidian', '曜石极简', '#18181b', '#e4e4e7'],
            ['sand', '暖沙阅读', '#b45309', '#f59e0b'],
            ['forest', '翡翠森林', '#0f766e', '#2dd4bf'],
          ] as Array<[ThemeId, string, string, string]>).map(([id, label, c1, c2]) => (
            <button
              key={id}
              type="button"
              className={`pp-theme-swatch${settings.appearance.theme === id ? ' is-on' : ''}`}
              onClick={() => patchAppearance({ theme: id })}
            >
              <span className="pp-swatch-dot" style={{ background: `linear-gradient(135deg, ${c1}, ${c2})` }} />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <div className="pp-grid2">
          <Field label="明暗模式">
            <div className="pp-seg">
              {([
                ['system', '自动'],
                ['light', '浅色'],
                ['dark', '深色'],
              ] as Array<[ColorSchemeMode, string]>).map(([sc, label]) => (
                <button key={sc} type="button" className={settings.appearance.scheme === sc ? 'is-on' : ''} onClick={() => patchAppearance({ scheme: sc })}>
                  {label}
                </button>
              ))}
            </div>
          </Field>
          <Field label="字体大小">
            <div className="pp-seg">
              {([
                ['sm', '小'],
                ['md', '标准'],
                ['lg', '大'],
              ] as Array<[FontSizeMode, string]>).map(([fs, label]) => (
                <button key={fs} type="button" className={settings.appearance.fontSize === fs ? 'is-on' : ''} onClick={() => patchAppearance({ fontSize: fs })}>
                  {label}
                </button>
              ))}
            </div>
          </Field>
        </div>
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-small"><strong>壁纸文字毛玻璃背板</strong></div>
            <div className="pp-muted pp-small">画廊设为聊天背景时自动给消息加磨砂底托，文字更清晰</div>
          </div>
          <Toggle on={settings.appearance.bubbleGlass} onChange={(v) => patchAppearance({ bubbleGlass: v })} />
        </div>
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">AI 自主操作自由度</div>
        <div className="pp-muted pp-small">控制 AI 调用热改配置、热部署插件与电脑写操作时是否需要逐条审批。</div>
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

      <Field label="系统提示词" hint="告诉 AI 你希望它怎么回答。运行环境（时间、设备、可用能力、电脑连接状态）会在每次发送时自动附加在后面。">
        <textarea className="pp-input pp-input-block pp-area" rows={8} value={settings.systemPrompt} onChange={(e) => app.updateSettings({ systemPrompt: e.target.value })} />
      </Field>
      {dirty && (
        <div>
          <Button variant="ghost" onClick={() => app.updateSettings({ systemPrompt: DEFAULT_SYSTEM_PROMPT })}>
            恢复默认提示词
          </Button>
        </div>
      )}

      <div className="pp-grid2">
        <Field label="工具调用最大轮数" hint="1 ~ 60">
          <input className="pp-input pp-input-block" type="number" min={1} max={60} value={settings.maxSteps} onChange={(e) => app.updateSettings({ maxSteps: Number(e.target.value) || 1 })} />
        </Field>
        <Field label="上下文字符预算" hint="默认 80000">
          <input className="pp-input pp-input-block" type="number" min={8000} max={1000000} step={8000} value={settings.contextChars} onChange={(e) => app.updateSettings({ contextChars: Number(e.target.value) || 80_000 })} />
        </Field>
      </div>

      <Field label="请求超时（秒，0 = 不限制）" hint="默认 0（不限制），适合本地小模型长推理与深度思考。">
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

      <div className="pp-card pp-stack">
        <div className="pp-card-title">语音输入（STT 音频转写）</div>
        <div className="pp-muted pp-small">
          小米等国产 ROM 的「系统语音引擎（mibrain）」常拒绝第三方调用并报错误(2)，即使本应用已授权麦克风也无法绕过。配置下方 STT 接口后将改用本应用自带录音直连转写，彻底不经过系统语音引擎。
        </div>
        {speechInfo && (
          <div className="pp-note pp-small pp-stack" style={{ gap: 6 }}>
            <div>
              麦克风权限：{speechInfo.micPermission ? '已授权' : '未授权'} · 端侧离线识别：{speechInfo.onDeviceAvailable ? '可用' : '不可用'} · 默认系统引擎：{speechInfo.defaultActivityPackage || '无'}
              {speechInfo.isXiaomiEngine && '（检测到小米语音引擎限制，强烈建议配置下方免费 SenseVoice STT）'}
            </div>
            <div className="pp-dock-pos-row">
              <button type="button" className="pp-mini-btn" onClick={() => void app.openSpeechEngineSettings('engine_app')}>
                打开系统语音引擎权限页
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => void app.openSpeechEngineSettings('voice_input')}>
                切换系统语音引擎
              </button>
              <button
                type="button"
                className="pp-mini-btn"
                onClick={() => void app.getSpeechInfo().then((i) => i && setSpeechInfo(i))}
              >
                刷新诊断
              </button>
            </div>
          </div>
        )}
        <div className="pp-seg">
          {([
            ['auto', '自动（优先接口）'],
            ['api', '仅 STT 接口'],
            ['system', '仅系统识别'],
          ] as Array<[SttConfig['mode'], string]>).map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={settings.stt.mode === m ? 'is-on' : ''}
              onClick={() => app.updateSettings({ stt: { ...settings.stt, mode: m } })}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="pp-tags-wrap">
          {STT_PRESETS.map((p) => (
            <button
              key={p.name}
              type="button"
              className="pp-mini-btn"
              title={p.hint}
              onClick={() => app.updateSettings({ stt: { ...settings.stt, baseUrl: p.baseUrl, model: p.model } })}
            >
              {p.name}
            </button>
          ))}
        </div>
        <Field label="STT 接口地址（baseUrl）" hint="例如 https://api.siliconflow.cn/v1 或本地 http://192.168.1.10:8000/v1">
          <input
            className="pp-input pp-input-block"
            value={settings.stt.baseUrl}
            onChange={(e) => app.updateSettings({ stt: { ...settings.stt, baseUrl: e.target.value.trim() } })}
            placeholder="留空则回退系统语音识别"
          />
        </Field>
        <div className="pp-grid2">
          <Field label="转写模型">
            <input
              className="pp-input pp-input-block"
              value={settings.stt.model}
              onChange={(e) => app.updateSettings({ stt: { ...settings.stt, model: e.target.value.trim() || DEFAULT_STT.model } })}
              placeholder="FunAudioLLM/SenseVoiceSmall"
            />
          </Field>
          <Field label="语言代码">
            <input
              className="pp-input pp-input-block"
              value={settings.stt.language}
              onChange={(e) => app.updateSettings({ stt: { ...settings.stt, language: e.target.value.trim() || 'zh' } })}
              placeholder="zh"
            />
          </Field>
        </div>
        <Field label="STT API Key（本地 Whisper 可留空）">
          <input
            className="pp-input pp-input-block"
            type="password"
            value={settings.stt.apiKey}
            onChange={(e) => app.updateSettings({ stt: { ...settings.stt, apiKey: e.target.value.trim() } })}
            placeholder="sk-..."
          />
        </Field>
      </div>

      <div className="pp-card pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">双悬浮球（对话球 + 功能球）</div>
          <div className="pp-muted">绿球快速搜/切对话，蓝球一键打开记账、地图、翻译、画廊与全部插件，贴边 2 秒自动半隐藏。</div>
        </div>
        <Button
          small
          variant="soft"
          onClick={() => patchUi({ orbs: { ...settings.ui.orbs, dirPos: undefined, actPos: undefined } })}
        >
          重置位置
        </Button>
        <Toggle
          label="双悬浮球"
          on={settings.ui.orbs.enabled}
          onChange={(v) => patchUi({ orbs: { ...settings.ui.orbs, enabled: v } })}
        />
      </div>

      <div className="pp-card pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">长任务模式</div>
          <div className="pp-muted">工具轮数至少提至 {settings.runtime.longRunMinSteps}，操作免逐条确认。</div>
        </div>
        <Toggle label="长任务模式" on={settings.longRun} onChange={(v) => app.updateSettings({ longRun: v })} />
      </div>

      {/* 全量魔法值配置化面板 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">高级运行参数（全量可配置，无写死魔法值）</div>
            <div className="pp-muted pp-small">上下文裁剪、超时、附件压缩、渲染节流、面板限额均可调整，AI 也可通过 config_patch 热改。</div>
          </div>
          <Button small variant="soft" onClick={() => setShowAdvanced((v) => !v)}>
            {showAdvanced ? '收起' : '展开'}
          </Button>
        </div>

        {showAdvanced && (
          <div className="pp-stack">
            <div className="pp-ss-label">循环与上下文</div>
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

            <div className="pp-ss-label">工具与网络超时</div>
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

            <div className="pp-ss-label">附件压缩与限额</div>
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
            </div>

            <div className="pp-ss-label">界面与面板</div>
            <div className="pp-grid2">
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

            <Button
              small
              variant="ghost"
              onClick={() => {
                app.updateSettings({
                  runtime: { ...DEFAULT_RUNTIME },
                  timeouts: { ...DEFAULT_TIMEOUTS },
                  attachments: { ...DEFAULT_ATTACHMENTS },
                  ui: { ...DEFAULT_UI },
                });
                app.toast('高级参数已恢复默认', 'info');
              }}
            >
              恢复全部高级参数默认
            </Button>
          </div>
        )}
      </div>

      <div className="pp-card-title">让 AI 记住的事</div>
      <p className="pp-muted">每次对话都会带给 AI，AI 也可通过 memory_add 自主记录你的偏好。</p>
      {memory.length > 6 && (
        <input className="pp-input pp-input-block" value={memQuery} onChange={(e) => setMemQuery(e.target.value)} placeholder="搜索记忆" aria-label="搜索记忆" />
      )}
      {(memQuery ? memory.filter((m) => m.toLowerCase().includes(memQuery.toLowerCase())) : memory).map((m) => (
        <div key={m} className="pp-row pp-memory">
          <span className="pp-grow">{m}</span>
          <IconButton label="删除" onClick={() => app.saveMemory(memory.filter((x) => x !== m))}>
            <Icon name="x" size={16} />
          </IconButton>
        </div>
      ))}
      <div className="pp-inline">
        <input className="pp-input pp-input-block" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addNote()} placeholder="添加一条" />
        <IconButton label="添加" onClick={addNote} disabled={!note.trim()}>
          <Icon name="plus" size={18} />
        </IconButton>
      </div>
    </div>
  );
}

export function DataPage(): React.JSX.Element {
  const sessions = useStore(app.store, (s) => s.sessions);
  const snapshots = useStore(app.store, (s) => s.snapshots);
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const [includeKeys, setIncludeKeys] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const exportAll = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const json = await app.exportData(includeKeys);
      const name = `polaris-phone-${new Date().toISOString().slice(0, 10)}.json`;
      if (await app.saveTextFile(name, 'application/json', json)) {
        setMessage(`已导出 ${sessions.length} 个会话与 ${artifacts.length} 个应用`);
        return;
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      setMessage(`已导出 ${sessions.length} 个会话与 ${artifacts.length} 个应用`);
    } catch (e) {
      setMessage(`导出失败：${app.errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setBusy(true);
    setMessage(null);
    try {
      const n = await app.importData(await file.text());
      setMessage(`已导入 ${n} 个会话`);
    } catch (e) {
      setMessage(`导入失败：${app.errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const totalMessages = sessions.reduce((a, s) => a + s.count, 0);

  return (
    <div className="pp-page pp-stack">
      <div className="pp-card">
        <div className="pp-card-title">本地数据</div>
        <div className="pp-muted">
          {sessions.length} 个会话 · {totalMessages} 条消息 · {artifacts.length} 个 HTML 应用。全部保存在本机。
        </div>
      </div>

      {/* 配置与插件快照（AI 热改安全回滚） */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">配置与插件快照（一键回滚）</div>
        <div className="pp-muted pp-small">每次 AI 热改配置或热部署插件前自动留存快照，改坏可随时秒回退。</div>
        {snapshots.length === 0 ? (
          <div className="pp-muted pp-small">暂无快照记录。</div>
        ) : (
          <div className="pp-stack">
            {snapshots.slice(0, 8).map((snap) => (
              <div key={snap.id} className="pp-row">
                <div className="pp-grow">
                  <div className="pp-small">{snap.reason}</div>
                  <div className="pp-muted pp-small">{relativeTime(snap.at)}</div>
                </div>
                <Button small variant="soft" onClick={() => app.rollbackSnapshot(snap.id)}>
                  回滚
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">备份</div>
        <div className="pp-row">
          <div className="pp-grow">
            <div>包含密钥（API Key、电脑令牌、高德 Key、插件密钥）</div>
            <div className="pp-muted pp-small">不勾选时自动脱敏，换机后需重新填写</div>
          </div>
          <Toggle on={includeKeys} onChange={setIncludeKeys} />
        </div>
        <Button variant="soft" onClick={() => void exportAll()} disabled={busy}>
          <Icon name="download" size={18} />
          导出全部数据
        </Button>
        <Button variant="soft" onClick={() => fileRef.current?.click()} disabled={busy}>
          <Icon name="upload" size={18} />
          从备份导入
        </Button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void importFile(e.target.files?.[0])} />
        {message && <div className="pp-note">{message}</div>}
      </div>

      <div className="pp-card">
        <div className="pp-card-title">清空</div>
        <div className="pp-muted">删除全部会话。模型服务、插件和电脑的配置会保留。</div>
        <div>
          <Button variant="danger" onClick={() => setConfirmClear(true)}>
            <Icon name="trash" size={18} />
            删除全部会话
          </Button>
        </div>
      </div>

      {confirmClear && (
        <Sheet
          title="删除全部会话？"
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button variant="soft" onClick={() => setConfirmClear(false)}>
                取消
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  void app.clearAllSessions();
                  setConfirmClear(false);
                  setMessage(`已删除 ${sessions.length} 个会话`);
                }}
              >
                全部删除
              </Button>
            </>
          }
        >
          <p className="pp-muted">{sessions.length} 个会话、{totalMessages} 条消息会被永久删除，无法恢复。</p>
        </Sheet>
      )}
    </div>
  );
}

export function AboutPage(): React.JSX.Element {
  const device = useStore(app.store, (s) => s.device);
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  return (
    <div className="pp-page">
      <div className="pp-about-logo">
        <Icon name="spark" size={36} />
      </div>
      <h2 className="pp-about-name">Polaris Phone</h2>
      <p className="pp-muted pp-center">纯手机独立运行的自演化 AI 助手——多会话并发、实时交互应用、地图出行与 AI 热部署插件。</p>
      <dl className="pp-kv pp-card">
        <dt>版本</dt>
        <dd>{device?.app || '2.1.0'}</dd>
        <dt>运行环境</dt>
        <dd>{bridgeKind === 'shell' ? 'App（本地服务 + 原生能力 + 沙箱插件托管）' : '浏览器（能力以浏览器 API 为限）'}</dd>
        <dt>设备</dt>
        <dd>
          {device ? [device.platform, device.brand, device.model, device.os].filter(Boolean).join(' · ') : '未知'}
        </dd>
        <dt>数据</dt>
        <dd>会话、应用架、插件与配置均保存在本机</dd>
      </dl>
    </div>
  );
}
