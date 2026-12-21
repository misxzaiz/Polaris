/**
 * 共视可玩演播台（StudyStudio）：
 * - 置于 .pp-topbar 正下方，绝不遮挡顶部导航与状态栏；
 * - 唯一主角画布区：支持内置 6 套零延迟模板 + 自定义已注册模板（纯数据秒开，通过 initialData 注入）+ 自定义 HTML 流式生长；
 * - 内置轻巧「模板」管理抽屉：查看全部内置/自定义模板、一键 0.1 秒秒试玩样例、一键将当前自定义画布注册保存为可复用模板。
 */
import { useEffect, useRef, useState } from 'react';
import { STUDY_PANEL_ID, STUDY_STYLE_META, type StudyStyle, type StudyTemplate } from '../core/study.ts';
import { BUILTIN_STUDY_TEMPLATES } from '../core/study-presets.ts';
import { BUILTIN_PANEL_TEMPLATES } from '../core/panel-templates.ts';
import { extractJsonStringField } from '../core/htmltext.ts';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import { SandboxedAppFrame } from './SandboxedAppFrame.tsx';
import { HtmlPreviewCard } from './HtmlPreviewCard.tsx';
import { Button, Icon, IconButton, Sheet, Spinner } from './ui.tsx';

const STARTER_TOPICS = [
  '复利为什么后期会突然暴涨',
  '快速排序是怎么一步步分堆的',
  '贝叶斯定理如何颠覆直觉',
  '正弦波叠加是怎么合成声音的',
];

export function StudyStudio(): React.JSX.Element {
  const studyState = useStore(app.store, (s) => s.studyState);
  const settings = useStore(app.store, (s) => s.settings);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const activeTurn = useStore(app.store, (s) => (s.sessionId ? s.turns[s.sessionId] ?? null : null));

  const [ratio, setRatio] = useState<number>(() => settings.study.splitRatio || 0.56);
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;
  const [dragging, setDragging] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [tplOpen, setTplOpen] = useState(false);
  const [customTemplates, setCustomTemplates] = useState<StudyTemplate[]>([]);
  const [saveId, setSaveId] = useState('');
  const [saveName, setSaveName] = useState('');
  const [saveHint, setSaveHint] = useState('');
  const dragRef = useRef<{ startY: number; startRatio: number } | null>(null);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent): void => {
      if (!dragRef.current) return;
      const vh = Math.max(480, window.innerHeight - 96);
      const delta = (e.clientY - dragRef.current.startY) / vh;
      const next = Math.max(0.32, Math.min(0.76, dragRef.current.startRatio + delta));
      ratioRef.current = next;
      setRatio(next);
    };
    const onEnd = (): void => {
      if (!dragRef.current) return;
      dragRef.current = null;
      setDragging(false);
      const curSettings = app.state.settings;
      app.updateSettings({ study: { ...curSettings.study, splitRatio: Number(ratioRef.current.toFixed(2)) } });
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [dragging]);

  useEffect(() => {
    const onFs = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ on?: boolean }>).detail;
      if (typeof detail?.on === 'boolean') setFullscreen(detail.on);
    };
    window.addEventListener('polaris:study-fullscreen', onFs);
    return () => window.removeEventListener('polaris:study-fullscreen', onFs);
  }, []);

  const openTemplates = async (): Promise<void> => {
    setTplOpen(true);
    setCustomTemplates(await app.listStudyTemplates());
  };

  // 流式阶段：若 AI 正在调用 study_stage 生成自定义 HTML，原地实时流式生长
  const streamingTrace = activeTurn?.tools.find((t) => t.name === 'study_stage' && t.status === 'running') ?? null;
  const streamingHtml = streamingTrace?.argsText ? extractJsonStringField(streamingTrace.argsText, 'html') : '';
  const streamingTitle =
    (streamingTrace?.argsText ? extractJsonStringField(streamingTrace.argsText, 'title') : '') || '正在搭建互动演播台…';

  const stages = studyState?.stages ?? [];
  const activeIdx = studyState ? Math.min(Math.max(0, studyState.activeIndex), Math.max(0, stages.length - 1)) : 0;
  const currentStage = stages[activeIdx] ?? null;
  const dotCount = Math.max(stages.length, studyState?.totalSteps ?? 0);

  const onDragStart = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    dragRef.current = { startY: e.clientY, startRatio: ratioRef.current };
    setDragging(true);
  };

  const launchTopic = (t: string): void => {
    const clean = t.trim();
    if (!clean) return;
    if (!sessionId) {
      void app.startStudySession(clean, settings.study.style);
    } else {
      void app.send(`我想直观搞懂「${clean}」`);
    }
  };

  const goNextStage = (): void => {
    if (activeIdx < stages.length - 1) {
      void app.selectStudyStageIndex(activeIdx + 1);
      return;
    }
    if (activeTurn) {
      app.enqueueText('这一幕我看懂了，进入下一幕吧');
      app.toast('已排入下一幕切换', 'info');
      return;
    }
    void app.send('这一幕我看懂了，请带我进入下一幕');
  };

  const saveCurrentAsTemplate = async (): Promise<void> => {
    if (!currentStage?.html) return;
    try {
      await app.registerStudyTemplate({
        id: saveId.trim() || `tpl_${Date.now().toString(36).slice(-4)}`,
        name: saveName.trim() || currentStage.title,
        desc: `从「${currentStage.title}」沉淀的可复用模板`,
        dataHint: saveHint.trim() || '通过 window.polaris.getData() 读入纯数据 JSON',
        html: currentStage.html,
        sampleData: currentStage.stageData,
      });
      setSaveId('');
      setSaveName('');
      setSaveHint('');
      setCustomTemplates(await app.listStudyTemplates());
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  // 放在 .pp-topbar（52px）下方，绝不遮挡顶部状态栏与导航栏
  const stageHeightStyle = fullscreen ? 'calc(100dvh - 56px)' : `calc((100dvh - 108px) * ${ratio.toFixed(3)})`;

  return (
    <section
      className={`pp-studio${fullscreen ? ' is-full' : ''}${dragging ? ' is-dragging' : ''}`}
      data-testid="study-studio"
      style={{ height: stageHeightStyle }}
    >
      {/* 极简演播台控制条：主题 + 步进圆点 + 模板/下一幕/全屏/收起 */}
      <div className="pp-studio-bar">
        <span className="pp-studio-topic" title={currentStage?.title || studyState?.topic || '共视演播台'}>
          <Icon name="spark" size={14} />
          <span className="pp-ellipsis">{currentStage?.title || studyState?.topic || '共视演播台'}</span>
        </span>

        {dotCount > 0 && (
          <div className="pp-studio-dots" aria-label="学习幕进度">
            {Array.from({ length: Math.min(8, dotCount) }).map((_, i) => {
              const hasStage = i < stages.length;
              const isCur = i === activeIdx && hasStage;
              return (
                <button
                  key={i}
                  type="button"
                  disabled={!hasStage}
                  className={`pp-studio-dot${isCur ? ' is-cur' : hasStage ? ' is-past' : ''}`}
                  title={hasStage ? `第 ${i + 1} 幕：${stages[i].title}` : `第 ${i + 1} 幕`}
                  onClick={() => hasStage && void app.selectStudyStageIndex(i)}
                />
              );
            })}
          </div>
        )}

        <div className="pp-studio-acts">
          <button
            type="button"
            className="pp-mini-btn"
            data-testid="study-templates-btn"
            onClick={() => void openTemplates()}
          >
            模板
          </button>
          {currentStage && (
            <button
              type="button"
              className="pp-studio-next"
              data-testid="study-next-stage-btn"
              onClick={goNextStage}
            >
              下一幕 →
            </button>
          )}
          <IconButton
            label={fullscreen ? '还原分屏' : '全屏演播台'}
            onClick={() => setFullscreen((v) => !v)}
          >
            <Icon name={fullscreen ? 'minimize' : 'maximize'} size={15} />
          </IconButton>
          <IconButton
            label="收起演播台"
            onClick={() => {
              setFullscreen(false);
              app.toggleStudyMode(false);
            }}
          >
            <Icon name="x" size={15} />
          </IconButton>
        </div>
      </div>

      {/* 唯一主角画布区 */}
      <div className="pp-studio-canvas" data-testid="study-stage-canvas">
        {streamingTrace && streamingHtml ? (
          <HtmlPreviewCard title={streamingTitle} html={streamingHtml} streaming height={320} />
        ) : streamingTrace ? (
          <div className="pp-studio-loading">
            <Spinner size={18} />
            <span>正在为你搭建「{streamingTitle}」互动画面…</span>
          </div>
        ) : currentStage ? (
          <SandboxedAppFrame
            key={currentStage.id}
            title={currentStage.title}
            html={currentStage.html}
            initialData={currentStage.stageData}
            panelId={STUDY_PANEL_ID}
            height="100%"
            className="pp-studio-iframe"
          />
        ) : (
          <div className="pp-studio-empty">
            <div className="pp-studio-empty-title">选一个直接动手玩，或点右上角「模板」秒开可视化样例</div>
            <div className="pp-studio-style-row">
              {(['explore', 'socratic', 'story'] as StudyStyle[]).map((st) => (
                <button
                  key={st}
                  type="button"
                  className={`pp-mini-btn${settings.study.style === st ? ' on' : ''}`}
                  onClick={() => app.updateSettings({ study: { ...settings.study, style: st } })}
                >
                  {STUDY_STYLE_META[st].label}
                </button>
              ))}
            </div>
            <div className="pp-studio-starters">
              {STARTER_TOPICS.map((t) => (
                <button key={t} type="button" className="pp-studio-starter" disabled={!!activeTurn} onClick={() => launchTopic(t)}>
                  {t}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 中缝拖拽调节把手（非全屏显示） */}
      {!fullscreen && (
        <div
          className="pp-studio-splitter"
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖动调节演播台高度"
          onPointerDown={onDragStart}
          onDoubleClick={() => {
            ratioRef.current = 0.56;
            setRatio(0.56);
            app.updateSettings({ study: { ...settings.study, splitRatio: 0.56 } });
          }}
        >
          <span className="pp-studio-grip" />
        </div>
      )}

      {/* 极速可视化模板库抽屉 */}
      {tplOpen && (
        <Sheet title="教学可视化模板库（纯数据秒开）" onClose={() => setTplOpen(false)}>
          <div className="pp-stack" data-testid="study-template-sheet">
            <div className="pp-muted pp-small">
              AI 只需传入少量 JSON 数据即可秒级渲染，无需每次手写几百行 HTML 苦等。也可把喜欢的自定义画布存为模板反复复用。
            </div>

            {currentStage && !currentStage.presetKind && (
              <div className="pp-card pp-stack">
                <div className="pp-card-title">将当前自定义画布存为可复用模板</div>
                <div className="pp-row">
                  <input className="pp-input pp-grow" value={saveId} onChange={(e) => setSaveId(e.target.value)} placeholder="模板 ID（如 circuit_sim）" />
                  <input className="pp-input pp-grow" value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="中文名" />
                </div>
                <div className="pp-row">
                  <input className="pp-input pp-grow" value={saveHint} onChange={(e) => setSaveHint(e.target.value)} placeholder="数据格式说明（给 AI 看，可选）" />
                  <Button small variant="primary" onClick={() => void saveCurrentAsTemplate()}>
                    保存模板
                  </Button>
                </div>
              </div>
            )}

            <div className="pp-ss-label">内置 6 套可视化教学模板</div>
            <div className="pp-stack">
              {BUILTIN_STUDY_TEMPLATES.map((t) => (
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
                    data-testid={`study-tpl-try-${t.id}`}
                    onClick={async () => {
                      setTplOpen(false);
                      await app.previewStudyTemplate(t.id, t.sampleTitle, t.sampleChallenge, t.sampleData);
                    }}
                  >
                    秒试玩
                  </button>
                </div>
              ))}
            </div>

            <div className="pp-ss-label">内置 5 套日常交互模板（与对话交互面板互通）</div>
            <div className="pp-stack">
              {BUILTIN_PANEL_TEMPLATES.map((t) => (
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
                    data-testid={`study-tpl-try-${t.id}`}
                    onClick={async () => {
                      setTplOpen(false);
                      await app.previewStudyTemplate(t.id, t.sampleTitle, undefined, t.sampleData);
                    }}
                  >
                    秒试玩
                  </button>
                </div>
              ))}
            </div>

            <div className="pp-ss-label">已注册自定义模板（{customTemplates.length}，对话与演播台共享）</div>
            {customTemplates.length === 0 ? (
              <div className="pp-card pp-muted pp-small">
                暂无自定义模板。可以让 AI 调 study_template 帮你注册新模板，或把满意的自定义画布一键存进来。
              </div>
            ) : (
              <div className="pp-stack">
                {customTemplates.map((t) => (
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
                      onClick={async () => {
                        setTplOpen(false);
                        await app.previewStudyTemplate(t.id, t.name, undefined, t.sampleData ?? {});
                      }}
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
        </Sheet>
      )}
    </section>
  );
}
