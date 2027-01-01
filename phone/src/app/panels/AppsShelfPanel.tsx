/**
 * HTML 应用架、共享模板与学习主题包面板（默认悬浮打开，支持一键进入演播室）。
 * P3 首包拆分：从 PanelContent 拆出——它静态依赖模板注册表（panel-templates → study-presets
 * → study-sim-presets 约 160KB 重渲染引擎），此前随 PanelContent 被工作区宿主静态回引进首屏。
 */
import { useEffect, useMemo, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { HtmlPreviewCard } from '../HtmlPreviewCard.tsx';
import { StudyPacksView } from '../StudyPacksView.tsx';
import type { ArtifactDoc } from '../../core/types.ts';
import {
  ALL_BUILTIN_TEMPLATES,
  BUILTIN_PANEL_TEMPLATES,
  type UnifiedBuiltinTemplateMeta,
} from '../../core/panel-templates.ts';
import type { StudyTemplate } from '../../core/study.ts';
import { Button, Icon, IconButton, relativeTime } from '../ui.tsx';

/** HTML 应用架、共享模板与学习主题包面板（默认悬浮打开，支持一键进入演播室） */
export function AppsShelfPanel(): React.JSX.Element {
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const [tab, setTab] = useState<'apps' | 'templates' | 'packs'>('apps');
  const [q, setQ] = useState('');
  const [activeApp, setActiveApp] = useState<ArtifactDoc | null>(null);
  const [customTemplates, setCustomTemplates] = useState<StudyTemplate[]>([]);
  const [previewTpl, setPreviewTpl] = useState<{
    templateId: string;
    title: string;
    html: string;
    initialData: Record<string, unknown>;
    challenge?: string;
  } | null>(null);

  useEffect(() => {
    if (tab !== 'templates') return;
    let alive = true;
    void app.listStudyTemplates().then((list) => {
      if (alive) setCustomTemplates(list);
    });
    return () => {
      alive = false;
    };
  }, [tab]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s
      ? artifacts.filter((a) => a.title.toLowerCase().includes(s) || (a.templateId ?? '').toLowerCase().includes(s))
      : artifacts;
  }, [artifacts, q]);

  const filteredBuiltins = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return ALL_BUILTIN_TEMPLATES;
    return ALL_BUILTIN_TEMPLATES.filter(
      (t) => t.name.toLowerCase().includes(s) || t.id.toLowerCase().includes(s) || t.desc.toLowerCase().includes(s),
    );
  }, [q]);

  const filteredCustoms = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return customTemplates;
    return customTemplates.filter(
      (t) => t.name.toLowerCase().includes(s) || t.id.toLowerCase().includes(s) || (t.desc || '').toLowerCase().includes(s),
    );
  }, [customTemplates, q]);

  const tryTemplate = async (
    templateId: string,
    title: string,
    sampleData: Record<string, unknown>,
    challenge?: string,
  ): Promise<void> => {
    try {
      const res = await app.instantiatePanelTemplate(templateId, title, sampleData, { challenge, saveToShelf: false });
      setPreviewTpl({ templateId: res.templateId, title, html: res.html, initialData: res.initialData, challenge });
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  if (activeApp) {
    return (
      <div className="pp-stack">
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => setActiveApp(null)}>
            <Icon name="back" size={14} /> 返回列表
          </Button>
          <span className="pp-grow pp-card-title pp-ellipsis">{activeApp.title}</span>
          <Button small variant="soft" onClick={() => void app.upgradeArtifactToPlugin(activeApp.id)}>
            升为插件
          </Button>
          <Button
            small
            variant="primary"
            onClick={() => {
              app.closePanelHub();
              void app.openFloatingInteractivePanel({
                title: activeApp.title,
                html: activeApp.html,
                appId: activeApp.id,
                templateId: activeApp.templateId,
                initialData: activeApp.templateData,
              });
            }}
          >
            悬浮打开
          </Button>
        </div>
        <HtmlPreviewCard
          title={activeApp.title}
          html={activeApp.html}
          height={420}
          appId={activeApp.id}
          templateId={activeApp.templateId}
          initialData={activeApp.templateData}
          forceInline
        />
      </div>
    );
  }

  if (previewTpl) {
    return (
      <div className="pp-stack">
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => setPreviewTpl(null)}>
            <Icon name="back" size={14} /> 返回模板库
          </Button>
          <span className="pp-grow pp-card-title pp-ellipsis">{previewTpl.title}</span>
          <Button
            small
            variant="soft"
            onClick={async () => {
              const saved = await app.instantiatePanelTemplate(
                previewTpl.templateId,
                previewTpl.title,
                previewTpl.initialData,
                { challenge: previewTpl.challenge, saveToShelf: true },
              );
              if (saved.artifact) {
                setPreviewTpl(null);
                setTab('apps');
                setActiveApp(saved.artifact);
              }
            }}
          >
            存到应用架
          </Button>
          <Button
            small
            variant="primary"
            onClick={() => {
              const tid = previewTpl.templateId;
              app.closePanelHub();
              window.dispatchEvent(
                new CustomEvent('polaris:ask', {
                  detail: `请用 render_html 的模板 templateId="${tid}" 帮我生成一个交互面板：`,
                }),
              );
            }}
          >
            让 AI 套用
          </Button>
        </div>
        <HtmlPreviewCard
          title={previewTpl.title}
          html={previewTpl.html}
          height={420}
          templateId={previewTpl.templateId}
          initialData={previewTpl.initialData}
          forceInline
        />
      </div>
    );
  }

  const panelBuiltins = filteredBuiltins.filter((t) => t.category === 'panel');
  const studyBuiltins = filteredBuiltins.filter((t) => t.category === 'study');

  const renderBuiltinRow = (t: UnifiedBuiltinTemplateMeta): React.JSX.Element => (
    <div key={t.id} className="pp-card pp-row">
      <div className="pp-grow">
        <div className="pp-small">
          <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
        </div>
        <div className="pp-muted pp-small">{t.desc}</div>
        {t.capabilities.length > 0 && (
          <div className="pp-row" style={{ marginTop: 4, gap: 4 }}>
            {t.capabilities.map((c) => (
              <span key={c} className="pp-chip">
                <span className="pp-chip-text pp-mono">{c}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="pp-row" style={{ gap: 4, flexShrink: 0 }}>
        <button
          type="button"
          className="pp-mini-btn on"
          data-testid={`apps-tpl-float-${t.id}`}
          onClick={async () => {
            app.closePanelHub();
            await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData, { target: 'floating' });
          }}
        >
          悬浮开
        </button>
        <button
          type="button"
          className="pp-mini-btn"
          data-testid={`apps-tpl-try-${t.id}`}
          onClick={() => void tryTemplate(t.id, t.sampleTitle, t.sampleData, t.sampleChallenge)}
        >
          预览
        </button>
      </div>
    </div>
  );

  return (
    <div className="pp-stack">
      <div className="pp-row">
        <button
          type="button"
          className={`pp-mini-btn${tab === 'apps' ? ' on' : ''}`}
          onClick={() => setTab('apps')}
        >
          应用（{artifacts.length}）
        </button>
        <button
          type="button"
          className={`pp-mini-btn${tab === 'templates' ? ' on' : ''}`}
          data-testid="apps-templates-tab"
          onClick={() => setTab('templates')}
        >
          模板与仿真（{ALL_BUILTIN_TEMPLATES.length + customTemplates.length}）
        </button>
        <button
          type="button"
          className={`pp-mini-btn${tab === 'packs' ? ' on' : ''}`}
          data-testid="apps-packs-tab"
          onClick={() => setTab('packs')}
        >
          学习主题包
        </button>
        <span className="pp-grow" />
        <button
          type="button"
          className="pp-mini-btn on"
          data-testid="apps-open-studio-btn"
          onClick={() => {
            app.closePanelHub();
            app.toggleStudyMode(true);
          }}
        >
          打开演播室
        </button>
      </div>
      {tab !== 'packs' && (
        <div className="pp-row">
          <input
            className="pp-input pp-input-block pp-grow"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tab === 'apps' ? '搜索已保存的交互应用…' : '搜索内置或自定义模板…'}
          />
          <Button
            small
            variant="primary"
            onClick={() => {
              app.closePanelHub();
              window.dispatchEvent(new CustomEvent('polaris:ask', { detail: '请帮我用 render_html 做一个实用的手机交互面板：' }));
            }}
          >
            让 AI 做
          </Button>
        </div>
      )}

      {tab === 'packs' ? (
        <StudyPacksView launchTarget="floating" onCloseHost={() => app.closePanelHub()} />
      ) : tab === 'apps' ? (
        filtered.length === 0 ? (
          <div className="pp-card pp-muted">
            应用架目前为空。对 AI 说「帮我做一个表格/清单/看板/计算器交互面板」，或切到「模板库」一键秒开体验。
          </div>
        ) : (
          <div className="pp-stack">
            {filtered.map((a) => (
              <div key={a.id} className="pp-card pp-row">
                <button type="button" className="pp-app-main pp-grow" onClick={() => setActiveApp(a)}>
                  <div className="pp-card-title">
                    {a.pinned ? '📌 ' : ''}
                    {a.title}
                  </div>
                  <div className="pp-muted pp-small">
                    v{a.version}
                    {a.templateId ? ` · 模板:${a.templateId}` : ''} · {relativeTime(a.updatedAt)} · {(a.html.length / 1024).toFixed(1)} KB
                  </div>
                </button>
                <IconButton label={a.pinned ? '取消置顶' : '置顶'} onClick={() => void app.togglePinArtifact(a.id)}>
                  <Icon name="pin" size={16} />
                </IconButton>
                <IconButton label="删除应用" onClick={() => void app.deleteArtifact(a.id)}>
                  <Icon name="trash" size={16} />
                </IconButton>
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="pp-stack" data-testid="apps-templates-list">
          <div className="pp-muted pp-small">
            与演播台完全互通：AI 传纯 JSON 数据即可毫秒级渲染，且交互面板享有与插件相同的全部内置能力（存储/文件/表格/网络/地图/AI/硬件）。
          </div>

          {panelBuiltins.length > 0 && (
            <>
              <div className="pp-ss-label">内置日常交互模板（{BUILTIN_PANEL_TEMPLATES.length} 套 · 原生内置能力）</div>
              <div className="pp-stack">{panelBuiltins.map(renderBuiltinRow)}</div>
            </>
          )}

          {studyBuiltins.length > 0 && (
            <>
              <div className="pp-ss-label">内置可视化可玩模板（与演播台互通）</div>
              <div className="pp-stack">{studyBuiltins.map(renderBuiltinRow)}</div>
            </>
          )}

          <div className="pp-ss-label">共享自定义模板（{filteredCustoms.length}）</div>
          {filteredCustoms.length === 0 ? (
            <div className="pp-card pp-muted pp-small">
              暂无自定义模板。在任意对话交互卡片的「更多」菜单点「存为模板」，或让 AI 调 panel_template 注册新模板即可反复秒用。
            </div>
          ) : (
            <div className="pp-stack">
              {filteredCustoms.map((t) => (
                <div key={t.id} className="pp-card pp-row">
                  <div className="pp-grow">
                    <div className="pp-small">
                      <strong>{t.name}</strong> <span className="pp-muted pp-mono">({t.id})</span>
                    </div>
                    <div className="pp-muted pp-small">{t.desc || t.dataHint}</div>
                  </div>
                  <button
                    type="button"
                    className="pp-mini-btn on"
                    onClick={() => void tryTemplate(t.id, t.name, t.sampleData ?? {})}
                  >
                    试玩
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn danger"
                    onClick={async () => {
                      await app.deleteStudyTemplate(t.id);
                      setCustomTemplates(await app.listStudyTemplates());
                    }}
                  >
                    删
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
