/**
 * 通用可配置学习主题包管理视图（StudyPacksView）：
 * - 供工作台「交互面板/应用架」、悬浮交互面板抽屉、演播室抽屉三处共享，单一真理源；
 * - 100% 领域无关：支持选 JSON 文件 / 粘贴 JSON 导入、导出、AI 资料生成、薄弱/到期优先排序、盲区消除与一键开练。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StudyPresetKind } from '../core/study-presets.ts';
import {
  computePackStats,
  pickPrioritizedUnits,
  type StudyPack,
  type StudyUnit,
} from '../core/study-packs.ts';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { Button } from './ui.tsx';

export const UNIT_STATUS_META: Record<StudyUnit['status'], { label: string; cls: string }> = {
  weak: { label: '薄弱', cls: 'is-weak' },
  learning: { label: '巩固中', cls: 'is-learning' },
  new: { label: '未开始', cls: 'is-new' },
  mastered: { label: '已掌握', cls: 'is-mastered' },
};

const QUICK_SIM_BTNS: Array<{ id: StudyPresetKind; label: string }> = [
  { id: 'blueprint_sim', label: '蓝图压测' },
  { id: 'case_desk', label: '现场排查' },
  { id: 'flow_sim', label: '动态流' },
  { id: 'roleplay_arena', label: '语音对戏' },
];

export interface StudyPacksViewProps {
  /** 指定启动单元时的默认打开目标：floating=悬浮窗，studio=演播室，auto=按设置与当前状态 */
  launchTarget?: 'auto' | 'floating' | 'studio';
  /** 启动某单元或点“让 AI 生成”后关闭父抽屉/工作台回调 */
  onCloseHost?: () => void;
}

export function StudyPacksView({ launchTarget = 'auto', onCloseHost }: StudyPacksViewProps): React.JSX.Element {
  const studyState = useStore(app.store, (s) => s.studyState);
  const [packs, setPacks] = useState<StudyPack[]>([]);
  const [activePackId, setActivePackId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const reload = useCallback(async () => {
    const res = await app.listStudyPacks().catch(() => ({ packs: [] as StudyPack[], activePackId: null }));
    setPacks(res.packs);
    setActivePackId(res.activePackId);
  }, []);

  useEffect(() => {
    void reload();
    const onUpd = (): void => {
      void reload();
    };
    window.addEventListener('polaris:study-packs-updated', onUpd);
    return () => window.removeEventListener('polaris:study-packs-updated', onUpd);
  }, [reload]);

  const activePack = useMemo(() => {
    if (!packs.length) return null;
    const bySession = studyState?.packId ? packs.find((p) => p.id === studyState.packId) : null;
    if (bySession) return bySession;
    return packs.find((p) => p.id === activePackId) ?? packs[0] ?? null;
  }, [packs, activePackId, studyState?.packId]);

  const activeStats = useMemo(() => (activePack ? computePackStats(activePack) : null), [activePack]);
  const prioritizedUnits = useMemo(() => (activePack ? pickPrioritizedUnits(activePack) : []), [activePack]);

  const handleImportSubmit = async (): Promise<void> => {
    try {
      await app.importStudyPackJson(importText);
      setImportText('');
      setImportOpen(false);
      await reload();
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await app.importStudyPackJson(text);
      setImportOpen(false);
      await reload();
    } catch (err) {
      app.toast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleExportPack = async (pack: StudyPack): Promise<void> => {
    try {
      const json = await app.exportStudyPackJson(pack.id);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
        app.toast(`已复制「${pack.title}」配置 JSON 到剪贴板`, 'info');
      } else {
        setImportOpen(true);
        setImportText(json);
        app.toast('已在输入框展开导出 JSON', 'info');
      }
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  const askAiBuildPack = (): void => {
    onCloseHost?.();
    const prompt = '我想新建或更新一个学习主题包：请先问我要学的主题或让我发你资料/电脑目录路径，拿到资料后拆成带核对要点和仿真关卡的主题包并保存。';
    window.dispatchEvent(new CustomEvent('polaris:ask', { detail: prompt }));
    app.toast('已填入引导语，补充你的资料或目录后发送即可', 'info');
  };

  return (
    <div className="pp-stack" data-testid="study-packs-sheet">
      <div className="pp-muted pp-small">
        不限定任何领域：导入 JSON 配置包，或让 AI 从你的笔记、文章、电脑目录一键拆出知识单元与仿真关卡；默认以可折叠悬浮窗打开，随时可切进演播室。
      </div>

      <div className="pp-row">
        <Button small variant="primary" onClick={() => setImportOpen((v) => !v)} data-testid="study-pack-import-toggle">
          {importOpen ? '收起导入' : '导入 JSON 包'}
        </Button>
        <Button small onClick={() => fileInputRef.current?.click()}>
          选 JSON 文件
        </Button>
        <Button small onClick={askAiBuildPack}>
          让 AI 从资料生成
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => void handleImportFile(e)}
        />
      </div>

      {importOpen && (
        <div className="pp-card pp-stack">
          <div className="pp-small">
            <strong>粘贴主题包 JSON（同 ID 重复导入自动保留历史进度与盲区）</strong>
          </div>
          <textarea
            className="pp-input pp-input-block pp-area pp-mono"
            rows={6}
            data-testid="study-pack-import-input"
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder='{"format":"polaris-study-pack","version":1,"pack":{"id":"my_pack","title":"...","units":[...]}}'
          />
          <div className="pp-row">
            <Button small variant="primary" data-testid="study-pack-import-submit" onClick={() => void handleImportSubmit()}>
              确认导入
            </Button>
            <Button small variant="ghost" onClick={() => setImportText('')}>
              清空
            </Button>
          </div>
        </div>
      )}

      {packs.length > 0 && (
        <div className="pp-row">
          {packs.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`pp-mini-btn${activePack?.id === p.id ? ' on' : ''}`}
              onClick={() => void app.setActiveStudyPackId(p.id)}
            >
              {p.title}
            </button>
          ))}
        </div>
      )}

      {!activePack ? (
        <div className="pp-card pp-muted pp-small">
          暂无学习主题包。点击上方「导入 JSON 包 / 选 JSON 文件」载入外部配置，或点击「让 AI 从资料生成」把任意文档变成仿真关卡。
        </div>
      ) : (
        <>
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">{activePack.title}</div>
                {activePack.goal && <div className="pp-muted pp-small">{activePack.goal}</div>}
              </div>
              <button type="button" className="pp-mini-btn" onClick={() => void handleExportPack(activePack)}>
                导出
              </button>
              <button
                type="button"
                className="pp-mini-btn danger"
                onClick={() => void app.removeStudyPack(activePack.id)}
              >
                删包
              </button>
            </div>
            {activeStats && (
              <div className="pp-pack-stats">
                <span>共 {activeStats.total} 单元</span>
                <span className={activeStats.weak > 0 ? 'is-weak' : ''}>薄弱 {activeStats.weak}</span>
                <span>到期 {activeStats.due}</span>
                <span className="is-mastered">已掌握 {activeStats.mastered}</span>
              </div>
            )}
            <div className="pp-muted pp-small">
              追问深度：{activePack.coachConfig.drillDepth} 层 · 评分维度：{activePack.coachConfig.rubric.join(' / ')}
            </div>
          </div>

          <div className="pp-stack">
            {prioritizedUnits.map((u) => {
              const openWeaks = u.weakNotes.filter((w) => !w.resolved);
              return (
                <div key={u.id} className="pp-card pp-stack" data-testid={`study-unit-${u.id}`}>
                  <div className="pp-row">
                    <span className={`pp-unit-badge ${UNIT_STATUS_META[u.status].cls}`}>
                      {UNIT_STATUS_META[u.status].label}
                    </span>
                    <strong className="pp-small pp-grow">{u.title}</strong>
                    <button
                      type="button"
                      className="pp-mini-btn on"
                      data-testid={`study-unit-run-${u.id}`}
                      onClick={() => {
                        onCloseHost?.();
                        void app.launchStudyUnit(activePack, u, undefined, { target: launchTarget });
                      }}
                    >
                      {u.simPresetData ? '⚡ 秒开仿真' : '开始演练'}
                    </button>
                  </div>
                  {u.summary && <div className="pp-muted pp-small">{u.summary}</div>}
                  {openWeaks.length > 0 && (
                    <div className="pp-weak-list">
                      {openWeaks.map((w) => (
                        <button
                          key={w.id}
                          type="button"
                          className="pp-weak-chip"
                          title="点击标记此盲区已攻克"
                          onClick={() => void app.resolveStudyWeakness(activePack.id, u.id, w.id, true)}
                        >
                          ⚠ {w.point} ×
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="pp-row">
                    <span className="pp-muted pp-small">换一种仿真：</span>
                    {QUICK_SIM_BTNS.map((sb) => (
                      <button
                        key={sb.id}
                        type="button"
                        className="pp-mini-btn"
                        onClick={() => {
                          onCloseHost?.();
                          void app.launchStudyUnit(activePack, u, sb.id, { target: launchTarget });
                        }}
                      >
                        {sb.label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
