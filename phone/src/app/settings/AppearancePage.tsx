/** 设置：界面外观与快捷入口（繁简预设、主题色、深浅色、字号、全屏、壁纸毛玻璃、自定义 CSS、双悬浮球）。 */
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import {
  chromeForPreset,
  type ColorSchemeMode,
  type FontSizeMode,
  type ThemeId,
  type UiChromePreset,
} from '../../core/settings.ts';
import { Button, Field, Toggle } from '../ui.tsx';

export function AppearancePage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);

  const patchUi = (patch: Partial<typeof settings.ui>): void => {
    app.updateSettings({ ui: { ...settings.ui, ...patch } });
  };
  const patchAppearance = (patch: Partial<typeof settings.appearance>): void => {
    app.updateSettings({ appearance: { ...settings.appearance, ...patch } });
  };

  return (
    <div className="pp-page pp-stack" data-testid="settings-appearance-page">
      {/* 界面繁简预设 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">界面繁简与降噪（也可让 AI 一句话热调整）</div>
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
          <span className="pp-grow pp-small">显示工具间过程文本（仅折叠工具，保留中间回复）</span>
          <Toggle
            label="显示工具间过程文本"
            on={settings.ui.chrome.showIntermediateText}
            onChange={(v) => patchUi({ chrome: { ...settings.ui.chrome, showIntermediateText: v } })}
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
        <div className="pp-row">
          <span className="pp-grow pp-small">顶栏标题下方显示当前模型名</span>
          <Toggle
            label="顶栏模型副标"
            on={settings.ui.chrome.showTopbarModel}
            onChange={(v) => patchUi({ chrome: { ...settings.ui.chrome, showTopbarModel: v } })}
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
      </div>

      {/* 主题、明暗与字号 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">主题、明暗与排版</div>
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
                <button
                  key={sc}
                  type="button"
                  className={settings.appearance.scheme === sc ? 'is-on' : ''}
                  onClick={() => patchAppearance({ scheme: sc })}
                >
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
                <button
                  key={fs}
                  type="button"
                  className={settings.appearance.fontSize === fs ? 'is-on' : ''}
                  onClick={() => patchAppearance({ fontSize: fs })}
                >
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
          <Toggle label="壁纸毛玻璃" on={settings.appearance.bubbleGlass} onChange={(v) => patchAppearance({ bubbleGlass: v })} />
        </div>
      </div>

      {/* 交互面板呈现形态 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">交互面板呈现</div>
        <div className="pp-muted pp-small">AI 生成的可交互页面（表格、看板、仿真等）默认以什么形态打开；每张面板卡上也可随时手动切换。</div>
        <Field label="默认形态">
          <div className="pp-seg">
            {([
              ['floating', '悬浮窗'],
              ['inline', '内嵌消息流'],
              ['studio', '演播室'],
            ] as Array<[typeof settings.ui.interactivePanelMode, string]>).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={settings.ui.interactivePanelMode === mode ? 'is-on' : ''}
                onClick={() => patchUi({ interactivePanelMode: mode })}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
      </div>

      {/* 快捷悬浮球 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">工具工作区</div>
        <div className="pp-muted pp-small">从工作台选择面板后，可以固定在右侧栏，或转为可自由移动的悬浮窗；默认跟随屏幕可用宽度自动决定，折叠后实例持续保活。</div>
        <Field label="工作区宿主">
          <div className="pp-seg">
            {([
              ['auto', '自动（跟随宽度）'],
              ['floating', '可移动悬浮窗'],
              ['right', '固定右侧栏'],
            ] as Array<[typeof settings.ui.workspaceMode, string]>).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={settings.ui.workspaceMode === mode ? 'is-on' : ''}
                onClick={() => patchUi({ workspaceMode: mode })}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
        <div className="pp-row">
          <span className="pp-grow pp-small">右侧栏宽度</span>
          <span className="pp-muted pp-small">{Math.round(settings.ui.workspaceRatio * 100)}%</span>
        </div>
        <input
          type="range"
          min={30}
          max={70}
          step={1}
          value={Math.round(settings.ui.workspaceRatio * 100)}
          aria-label="右侧栏宽度百分比"
          onChange={(e) => patchUi({ workspaceRatio: Number(e.target.value) / 100 })}
        />
      </div>

      {/* 快捷悬浮球 */}
      <div className="pp-card pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">双悬浮球（对话球 + 功能球）</div>
          <div className="pp-muted pp-small">绿球快切会话，蓝球直达全部面板，贴边 2 秒自动半隐藏。</div>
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
    </div>
  );
}
