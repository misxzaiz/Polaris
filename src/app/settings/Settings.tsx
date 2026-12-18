/** 设置页框架：顶栏返回 + 分区切换。 */
import { useEffect, useRef } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import type { Section } from '../controller.ts';
import { CapabilitiesPage } from './CapabilitiesPage.tsx';
import { ComputerPage } from './ComputerPage.tsx';
import { AboutPage, DataPage, GeneralPage } from './MiscPages.tsx';
import { PluginsPage } from './PluginsPage.tsx';
import { ProvidersPage } from './Providers.tsx';
import { Icon, IconButton } from '../ui.tsx';

const SECTIONS: Array<{ id: Section; title: string }> = [
  { id: 'models', title: '模型服务' },
  { id: 'capabilities', title: '能力' },
  { id: 'plugins', title: '插件' },
  { id: 'computer', title: '电脑' },
  { id: 'general', title: '通用' },
  { id: 'data', title: '数据' },
  { id: 'about', title: '关于' },
];

export function SettingsPage(): React.JSX.Element {
  const section = useStore(app.store, (s) => s.section);
  const tabsRef = useRef<HTMLDivElement>(null);

  // 当前分区的标签滚到可见位置
  useEffect(() => {
    const el = tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [section]);

  const back = (): void => {
    if (history.state?.ppOverlay) history.back();
    else app.closeSettings();
  };

  return (
    <div className="pp-screen">
      <header className="pp-topbar">
        <IconButton label="返回" onClick={back}>
          <Icon name="back" />
        </IconButton>
        <span className="pp-title">设置</span>
      </header>
      <div className="pp-tabs" ref={tabsRef} role="tablist" aria-label="设置分区">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            className={`pp-tab${section === s.id ? ' is-active' : ''}`}
            onClick={() => app.setSection(s.id)}
          >
            {s.title}
          </button>
        ))}
      </div>
      <div className="pp-settings-body" role="tabpanel">
        {section === 'models' && <ProvidersPage />}
        {section === 'capabilities' && <CapabilitiesPage />}
        {section === 'plugins' && <PluginsPage />}
        {section === 'computer' && <ComputerPage />}
        {section === 'general' && <GeneralPage />}
        {section === 'data' && <DataPage />}
        {section === 'about' && <AboutPage />}
      </div>
    </div>
  );
}
