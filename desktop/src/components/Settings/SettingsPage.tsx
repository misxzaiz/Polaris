/**
 * 设置全页面 - 重构自 SettingsModal
 * 支持：
 * - 左侧导航分组
 * - 右侧内容区域
 * - 分组保存按钮
 * - Toast 提示
 */

import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfigStore, useToastStore } from '@/stores';
import { Button } from '../Common';
import { SettingsSidebar, type SettingsTabId } from './SettingsSidebar';
import { AIEngineTab } from './tabs/AIEngineTab';
import { ModelProviderTab } from './tabs/ModelProviderTab';
import { GeneralTab } from './tabs/GeneralTab';
import { ThemeTab } from './tabs/ThemeTab';
import { PromptSnippetTab, type PromptSnippetTabRef } from './tabs/PromptSnippetTab';
import { SpeechTab } from './tabs/SpeechTab';
import { AdvancedTab } from './tabs/AdvancedTab';
import { AppUpdateTab } from './tabs/AppUpdateTab';
import { LspTab } from './tabs/LspTab';
import { WebTab } from './tabs/WebTab';
import { PluginTab } from './tabs/PluginTab';
import { PersonalHubTab } from './tabs/PersonalHubTab';
import { AccountSyncTab } from './tabs/AccountSyncTab';
import { PerformanceTab } from './tabs/PerformanceTab';
import { TokenStatsTab } from './tabs/TokenStatsTab';
import { createLogger } from '@/utils/logger';
import { applyWebServer, getConfig } from '@/services/tauri/configService';
import { currentMode } from '@/services/transport';
import type { Config, ConfigPatch } from '@/types';

const log = createLogger('SettingsPage');

interface SettingsPageProps {
  onClose: () => void;
  /** 初始显示的标签页 */
  initialTab?: SettingsTabId;
}

// Tab 标题映射 - 使用 i18n key
const TAB_TITLE_KEYS: Record<SettingsTabId, string> = {
  'general': 'nav.general',
  'theme': 'nav.theme',
  'plugins': 'nav.plugins',
  'prompt-snippet': 'nav.promptSnippet',
  'ai-engine': 'nav.aiEngine',
  'model-provider': 'nav.modelProvider',
  'speech': 'nav.speech',
  'lsp': 'nav.lsp',
  'app-update': 'nav.appUpdate',
  'advanced': 'nav.advanced',
  'web': 'nav.web',
  'personal-hub': 'nav.personalHub',
  'account-sync': 'nav.accountSync',
  'token-stats': 'nav.tokenStats',
  'performance': 'nav.performance',
};

export function SettingsPage({ onClose, initialTab }: SettingsPageProps) {
  const { t } = useTranslation('settings');
  const { t: tCommon } = useTranslation('common');

  const config = useConfigStore((s) => s.config);
  const loading = useConfigStore((s) => s.loading);
  const error = useConfigStore((s) => s.error);
  const updateConfigPatch = useConfigStore((s) => s.updateConfigPatch);
  const success = useToastStore((s) => s.success);
  const toastError = useToastStore((s) => s.error);

  const [localConfig, setLocalConfig] = useState<Config | null>(config);
  const baseConfigRef = useRef<Config | null>(config);
  const [saving, setSaving] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab || 'general');
  const [searchQuery, setSearchQuery] = useState('');
  const [webStatusRefreshKey, setWebStatusRefreshKey] = useState(0);
  const snippetTabRef = useRef<PromptSnippetTabRef>(null);

  // 同步远程配置到本地（v11.3.0 增量合并）：
  // 首次加载全量初始化；此后后端 config 若因外部写入（ThemeTab / AppUpdateTab /
  // PersonalHub 登录 / cap.config）更新，仅覆盖用户未在本地改动的字段，
  // 防止过期 baseConfigRef 反向覆盖并发保存的字段。
  const initialLoadDone = useRef(false);
  useEffect(() => {
    if (!config) return;
    if (!initialLoadDone.current) {
      setLocalConfig(config);
      baseConfigRef.current = config;
      initialLoadDone.current = true;
      return;
    }
    const prevBase = baseConfigRef.current;
    setLocalConfig((prevLocal) => {
      if (!prevLocal || !prevBase) return config;
      const merged = { ...config };
      for (const key of Object.keys(prevLocal) as (keyof Config)[]) {
        if (JSON.stringify(prevLocal[key] ?? null) !== JSON.stringify(prevBase[key] ?? null)) {
          (merged as Record<string, unknown>)[key] = prevLocal[key];
        }
      }
      return merged;
    });
    baseConfigRef.current = config;
  }, [config]);

  const topLevelKeysByTab: Partial<Record<SettingsTabId, (keyof Config)[]>> = {
    general: ['language', 'baiduTranslate', 'uiControlEnabled', 'autoLaunch'],
    speech: ['speech', 'tts', 'wakeWord', 'voiceNotification', 'voiceCommands'],
    advanced: ['gitBinPath', 'sessionDir'],
    web: ['web'],
    'personal-hub': ['personalHub'],
    'ai-engine': ['defaultEngine', 'claudeCode'],
    'model-provider': ['modelProfiles', 'activeModelProfileId'],
    performance: ['performance', 'perfMigrationDismissed'],
  };

  /** 当前 Tab 是否需要底部「保存分组」栏（即时生效型 Tab 隐藏无效保存按钮，避免误导） */
  const hasGroupSaveBar = Boolean(topLevelKeysByTab[activeTab]?.length) || activeTab === 'prompt-snippet';

  const hasChanged = (a: unknown, b: unknown) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);

  const buildPatch = (local: Config, keys?: (keyof Config)[]): ConfigPatch => {
    const base = baseConfigRef.current;
    if (!base) return local;

    const targetKeys = keys ?? (Object.keys(local) as (keyof Config)[]);
    return targetKeys.reduce((patch, key) => {
      if (hasChanged(local[key], base[key])) {
        return { ...patch, [key]: local[key] === undefined ? null : local[key] };
      }
      return patch;
    }, {} as ConfigPatch);
  };

  const preserveUnsavedLocalChanges = (
    savedConfig: Config,
    local: Config,
    savedKeys: (keyof Config)[],
  ): Config => {
    const base = baseConfigRef.current;
    if (!base) return savedConfig;

    const savedKeySet = new Set(savedKeys);
    return (Object.keys(local) as (keyof Config)[]).reduce((next, key) => {
      if (!savedKeySet.has(key) && hasChanged(local[key], base[key])) {
        return { ...next, [key]: local[key] };
      }
      return next;
    }, savedConfig);
  };

  const applyWebServerIfNeeded = async (shouldApply: boolean) => {
    if (!shouldApply || currentMode !== 'tauri') return;
    await applyWebServer();
    setWebStatusRefreshKey((key) => key + 1);
  };

  // 保存当前分组配置
  const handleSaveCurrentTab = async () => {
    // 快捷片段：表单打开时转发到表单保存，而非保存 Config
    if (activeTab === 'prompt-snippet' && snippetTabRef.current?.isFormOpen) {
      await snippetTabRef.current.saveForm();
      return;
    }

    if (!localConfig) return;

    try {
      setSaving(true);
      const keys = topLevelKeysByTab[activeTab] ?? [];
      const patch = buildPatch(localConfig, keys);
      const savedConfig = Object.keys(patch).length > 0
        ? await updateConfigPatch(patch)
        : await getConfig();
      await applyWebServerIfNeeded(activeTab === 'web');
      if (savedConfig) {
        const nextLocal = preserveUnsavedLocalChanges(savedConfig, localConfig, keys);
        baseConfigRef.current = savedConfig;
        setLocalConfig(nextLocal);
      }
      success(t('messages.saved'), t('messages.configSavedDesc'));
    } catch (err) {
      log.error('Failed to save config:', err instanceof Error ? err : new Error(String(err)));
      toastError(t('messages.saveFailed'), err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  // 取消关闭设置页：将 modelProfileStore 回滚到已持久化的后端快照，避免取消后残留未保存草稿
  const handleCancel = () => {
    const persisted = useConfigStore.getState().config;
    if (persisted) {
      void import('@/stores/modelProfileStore').then(({ useModelProfileStore }) => {
        const s = useModelProfileStore.getState();
        s.setProfiles(persisted.modelProfiles ?? []);
        s.setActiveProfileId(persisted.activeModelProfileId ?? null);
      });
    }
    onClose();
  };

  // 保存所有配置并关闭
  const handleSaveAndClose = async () => {
    // 快捷片段表单打开时，先保存片段；校验失败时不继续关闭设置页
    if (activeTab === 'prompt-snippet' && snippetTabRef.current?.isFormOpen) {
      try {
        await snippetTabRef.current.saveForm();
      } catch (err) {
        toastError(t('messages.saveFailed'), err instanceof Error ? err.message : String(err));
        return;
      }
    }

    if (!localConfig) return;

    try {
      setSaving(true);
      const patch = buildPatch(localConfig);
      if (Object.keys(patch).length > 0) {
        await updateConfigPatch(patch);
      }
      await applyWebServerIfNeeded(Object.prototype.hasOwnProperty.call(patch, 'web'));
      success(t('messages.saved'), t('messages.configSavedDesc'));
      onClose();
    } catch (err) {
      log.error('保存配置失败', err instanceof Error ? err : new Error(String(err)));
      toastError(t('messages.saveFailed'), err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (!localConfig) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="text-center text-text-muted">{tCommon('status.loading')}</div>
      </div>
    );
  }

  return (
    <div data-theme-panel className="flex-1 min-h-0 flex flex-col overflow-hidden bg-background-elevated">
      {/* 顶部标题栏 */}
      <div className="flex items-center justify-between px-3 sm:px-6 py-3 sm:py-4 border-b border-border-subtle">
        <h2 className="text-lg font-semibold text-text-primary">{t('title')}</h2>
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            onClick={handleCancel}
            disabled={saving}
          >
            {tCommon('actions.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={handleSaveAndClose}
            disabled={saving || loading}
          >
            {saving ? tCommon('status.saving') : tCommon('actions.saveAndClose')}
          </Button>
        </div>
      </div>

      {/* 主体内容 */}
      <div className="flex min-h-0 flex-col sm:flex-row flex-1 overflow-hidden">
        {/* 左侧导航 */}
        <SettingsSidebar
          activeTab={activeTab}
          onTabChange={setActiveTab}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
        />

        {/* 右侧内容区域 */}
        <div className="min-h-0 flex-1 flex flex-col overflow-hidden">
          {/* 错误提示 */}
          {error && (
            <div className="mx-4 mt-4 p-3 bg-danger-faint border border-danger/30 rounded-lg text-danger text-sm">
              {error}
            </div>
          )}

          {/* Tab 内容 */}
          <div className="flex-1 overflow-y-auto p-3 sm:p-6">
            <h3 className="text-base font-medium text-text-primary mb-4">
              {t(TAB_TITLE_KEYS[activeTab])}
            </h3>

            {activeTab === 'plugins' && (
              <PluginTab />
            )}

            {activeTab === 'ai-engine' && (
              <AIEngineTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            {activeTab === 'model-provider' && (
              <ModelProviderTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            {activeTab === 'theme' && <ThemeTab />}

            {activeTab === 'general' && (
              <GeneralTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            {activeTab === 'prompt-snippet' && (
              <PromptSnippetTab ref={snippetTabRef} />
            )}

            {activeTab === 'speech' && (
              <SpeechTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            {activeTab === 'advanced' && (
              <AdvancedTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            {activeTab === 'lsp' && (
              <LspTab />
            )}

            {activeTab === 'app-update' && (
              <AppUpdateTab />
            )}

            {activeTab === 'web' && (
              <WebTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
                statusRefreshKey={webStatusRefreshKey}
              />
            )}

            {activeTab === 'personal-hub' && (
              <PersonalHubTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            {activeTab === 'account-sync' && (
              <AccountSyncTab
                config={localConfig}
                onConfigChange={setLocalConfig}
              />
            )}

            {activeTab === 'token-stats' && (
              <TokenStatsTab />
            )}

            {activeTab === 'performance' && (
              <PerformanceTab
                config={localConfig}
                onConfigChange={setLocalConfig}
                loading={loading}
              />
            )}

            </div>

          {/* 底部保存按钮 - 仅对需要手动保存的分组显示 */}
          {hasGroupSaveBar && (
            <div className="px-3 sm:px-6 py-3 sm:py-4 border-t border-border-subtle">
              <div className="flex items-center justify-between">
                <span className="text-xs text-text-tertiary">
                  {t('currentGroup', '当前分组：{{name}}', { name: t(TAB_TITLE_KEYS[activeTab]) })}
                </span>
                <Button
                  variant="secondary"
                  onClick={handleSaveCurrentTab}
                  disabled={saving || loading}
                >
                  {saving ? tCommon('status.saving') : t('saveTab', '保存{{name}}', { name: t(TAB_TITLE_KEYS[activeTab]) })}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
