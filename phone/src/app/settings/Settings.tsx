/** 设置页框架：5 组原生分组列表首页 + 二级专注子页 + 逐级返回。 */
import { useEffect, useState } from 'react';
import { app, type Section } from '../controller.ts';
import { useStore } from '../store.ts';
import { capEnabled, resolveActiveModel, type AutonomyMode, type ThemeId, type UiChromePreset } from '../../core/settings.ts';
import { TRANSLATE_NS } from '../../core/translate.ts';
import { AdvancedPage } from './AdvancedPage.tsx';
import { AppearancePage } from './AppearancePage.tsx';
import { BehaviorPage } from './BehaviorPage.tsx';
import { CapabilitiesPage } from './CapabilitiesPage.tsx';
import { ComputerPage } from './ComputerPage.tsx';
import { AboutPage, DataPage } from './MiscPages.tsx';
import { PluginsPage } from './PluginsPage.tsx';
import { PromptsPage } from './PromptsPage.tsx';
import { ProvidersPage } from './Providers.tsx';
import { ServicesPage } from './ServicesPage.tsx';
import { Icon, IconButton, type IconName } from '../ui.tsx';

const SECTION_TITLE: Record<Section, string> = {
  home: '设置',
  models: '模型服务与路由',
  prompts: '提示词、记忆与快捷语',
  behavior: '对话行为与权限',
  capabilities: 'AI 能力开关',
  services: '外部服务与密钥',
  computer: '电脑伴生连接',
  plugins: '插件管理',
  appearance: '界面外观与快捷入口',
  general: '界面外观与快捷入口',
  data: '备份、快照与清理',
  advanced: '高级运行参数',
  about: '关于 Polaris',
};

const AUTONOMY_LABEL: Record<AutonomyMode, string> = {
  strict: '保守',
  balanced: '标准',
  yolo: '自由',
};

const PRESET_LABEL: Record<UiChromePreset, string> = {
  minimal: '极简',
  standard: '均衡',
  full: '完整',
};

const THEME_LABEL: Record<ThemeId, string> = {
  aurora: '极光靛',
  obsidian: '曜石',
  sand: '暖沙',
  forest: '翡翠',
};

interface HomeRow {
  id: Exclude<Section, 'home' | 'general'>;
  icon: IconName;
  title: string;
  desc: string;
  summary: string;
  tone?: 'ok' | 'warn';
}

function SettingsHome(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const memory = useStore(app.store, (s) => s.memory);
  const caps = useStore(app.store, (s) => s.caps);
  const capStatus = useStore(app.store, (s) => s.capStatus);
  const computer = useStore(app.store, (s) => s.computerInfo);
  const plugins = useStore(app.store, (s) => s.plugins);
  const sessions = useStore(app.store, (s) => s.sessions);
  const snapshots = useStore(app.store, (s) => s.snapshots);
  const device = useStore(app.store, (s) => s.device);

  const [extraServiceCount, setExtraServiceCount] = useState(0);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      app.pluginKvGet(TRANSLATE_NS, 'baiduConfig'),
      app.pluginKvGet('personal-hub', 'supabaseConfig'),
    ]).then(([baidu, sb]) => {
      if (!alive) return;
      let n = 0;
      const b = baidu as { appId?: string; secretKey?: string } | null;
      if (b?.appId && b?.secretKey) n += 1;
      const s = sb as { url?: string; anonKey?: string } | null;
      if (s?.url && s?.anonKey) n += 1;
      setExtraServiceCount(n);
    });
    return () => {
      alive = false;
    };
  }, []);

  const resolvedChat = resolveActiveModel(settings);
  const enabledCapCount = caps.filter((c) => c.id !== 'computer' && capEnabled(settings, c.id) && capStatus[c.id]?.available !== false).length;
  const hasExternalTts = settings.tts.providers.some((p) => p.type !== 'native' && (!!p.baseUrl || !!p.apiKey));
  const baseServiceCount =
    (settings.webSearch.provider.startsWith('builtin_') || !!settings.webSearch.apiKey || !!settings.webSearch.baseUrl ? 1 : 0) +
    (settings.stt.baseUrl ? 1 : 0) +
    (hasExternalTts ? 1 : 0) +
    (settings.map.amapWebKey ? 1 : 0);
  const configuredServices = baseServiceCount + extraServiceCount;

  const groups: Array<{ title: string; rows: HomeRow[] }> = [
    {
      title: 'AI 与对话',
      rows: [
        {
          id: 'models',
          icon: 'spark',
          title: '模型服务与路由',
          desc: '供应商、对话/画图/识图模型与 Token 台账',
          summary: resolvedChat ? resolvedChat.model.label || resolvedChat.model.id : '未配置',
          tone: resolvedChat ? 'ok' : 'warn',
        },
        {
          id: 'prompts',
          icon: 'edit',
          title: '提示词、记忆与快捷语',
          desc: '系统提示词、标签、长期记忆、短语与开场建议',
          summary: `${memory.length} 记忆 · ${settings.promptTags.length} 标签`,
        },
        {
          id: 'behavior',
          icon: 'sliders',
          title: '对话行为与权限',
          desc: 'AI 自由度、长任务、回车发送、追问建议与压缩',
          summary: `${AUTONOMY_LABEL[settings.autonomyMode]}${settings.longRun ? ' · 长任务' : ''}`,
        },
      ],
    },
    {
      title: '能力、连接与扩展',
      rows: [
        {
          id: 'capabilities',
          icon: 'apps',
          title: 'AI 能力开关',
          desc: '决定哪些手机与工具能力可以交给 AI 使用',
          summary: `已开 ${enabledCapCount} 项`,
        },
        {
          id: 'services',
          icon: 'link',
          title: '外部服务与密钥',
          desc: '联网搜索、语音 STT、高德地图、百度翻译与同步',
          summary: `已配 ${configuredServices}/5`,
        },
        {
          id: 'computer',
          icon: 'cpu',
          title: '电脑伴生连接',
          desc: '配对电脑、工作区别名与远程执行确认',
          summary: computer && capStatus.computer?.available ? `在线 · ${computer.name}` : computer ? '离线' : '未连接',
          tone: computer && capStatus.computer?.available ? 'ok' : undefined,
        },
        {
          id: 'plugins',
          icon: 'code',
          title: '插件管理',
          desc: '热部署插件、导入安装、局域网白名单与密钥',
          summary: plugins.length ? `已装 ${plugins.length} 个` : '无外部插件',
        },
      ],
    },
    {
      title: '外观与交互',
      rows: [
        {
          id: 'appearance',
          icon: 'image',
          title: '界面外观与快捷入口',
          desc: '繁简预设、主题色、深浅色、字号、全屏与悬浮球',
          summary: `${PRESET_LABEL[settings.ui.chrome.preset]} · ${THEME_LABEL[settings.appearance.theme]}`,
        },
      ],
    },
    {
      title: '数据与安全',
      rows: [
        {
          id: 'data',
          icon: 'download',
          title: '备份、快照与清理',
          desc: '导出导入、AI 热改配置快照回滚与清空会话',
          summary: `${sessions.length} 会话 · ${snapshots.length} 快照`,
        },
      ],
    },
    {
      title: '高级与关于',
      rows: [
        {
          id: 'advanced',
          icon: 'settings',
          title: '高级运行参数',
          desc: '最大轮数、超时、上下文截断、附件与流式节流',
          summary: settings.requestTimeoutSec ? `${settings.requestTimeoutSec}s 超时` : '默认调优',
        },
        {
          id: 'about',
          icon: 'alert',
          title: '关于 Polaris',
          desc: '版本号、运行环境与设备信息',
          summary: `v${device?.app || '2.1.0'}`,
        },
      ],
    },
  ];

  return (
    <div className="pp-page pp-stack" data-testid="settings-home">
      {groups.map((g) => (
        <section key={g.title} className="pp-settings-group">
          <div className="pp-settings-group-title">{g.title}</div>
          <div className="pp-settings-card">
            {g.rows.map((r) => (
              <button
                key={r.id}
                type="button"
                className="pp-settings-row"
                data-testid={`settings-entry-${r.id}`}
                onClick={() => app.setSection(r.id)}
              >
                <span className="pp-settings-ic">
                  <Icon name={r.icon} size={18} />
                </span>
                <span className="pp-settings-main">
                  <span className="pp-settings-title">{r.title}</span>
                  <span className="pp-settings-desc">{r.desc}</span>
                </span>
                <span className={`pp-settings-val${r.tone ? ` is-${r.tone}` : ''}`}>{r.summary}</span>
                <Icon name="chevron" size={16} className="pp-settings-chev" />
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function SettingsPage(): React.JSX.Element {
  const section = useStore(app.store, (s) => s.section);
  const settingsDirect = useStore(app.store, (s) => s.settingsDirect);

  const isSub = section !== 'home';

  const back = (): void => {
    if (isSub) {
      if (settingsDirect) {
        if (history.state?.ppOverlay) history.back();
        else app.closeSettings();
      } else {
        app.setSection('home');
      }
      return;
    }
    if (history.state?.ppOverlay) history.back();
    else app.closeSettings();
  };

  return (
    <div className="pp-screen" data-testid="settings-screen">
      <header className="pp-topbar">
        <IconButton label={isSub && !settingsDirect ? '返回设置首页' : '返回'} onClick={back}>
          <Icon name="back" />
        </IconButton>
        <span className="pp-title">{SECTION_TITLE[section] ?? '设置'}</span>
        {isSub && settingsDirect && (
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => app.setSection('home')}
          >
            全部设置
          </button>
        )}
      </header>
      <div className="pp-settings-body" role="tabpanel">
        <SettingsBody section={section} />
      </div>
    </div>
  );
}

export function SettingsBody({ section }: { section: Section }): React.JSX.Element {
  return (
    <>
      {section === 'home' && <SettingsHome />}
      {section === 'models' && <ProvidersPage />}
      {section === 'prompts' && <PromptsPage />}
      {section === 'behavior' && <BehaviorPage />}
      {section === 'capabilities' && <CapabilitiesPage />}
      {section === 'services' && <ServicesPage />}
      {section === 'computer' && <ComputerPage />}
      {section === 'plugins' && <PluginsPage />}
      {(section === 'appearance' || section === 'general') && <AppearancePage />}
      {section === 'data' && <DataPage />}
      {section === 'advanced' && <AdvancedPage />}
      {section === 'about' && <AboutPage />}
    </>
  );
}

export function SettingsPanelBody(): React.JSX.Element {
  const section = useStore(app.store, (s) => s.section);
  return <SettingsBody section={section} />;
}
