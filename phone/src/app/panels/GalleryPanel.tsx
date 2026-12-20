/**
 * 纯本地动态画廊面板（直接调用手机配置的画图模型，无需额外后端服务）：
 * - 生图来源：直接选已配置供应商的画图模型，或填独立 OpenAI Images 兼容接口；
 * - 完整能力：5 停靠位切换、出一张、自动定时生图、隐私蒙版、自动轮播、通用模板/场景池/小说追加模板、本地形象图参考库、图库总览与灯箱放大。
 */
import { useEffect, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { panelRuntime } from '../../core/panel-runtime.ts';
import { getProviderModels, resolveImageGenConfig, type StageDockPos } from '../../core/settings.ts';
import type { ImageRefFieldMode } from '../../core/image-gen.ts';
import { ImageLightbox } from '../ImageLightbox.tsx';
import { Button, Field } from '../ui.tsx';

const POS_BUTTONS: Array<{ pos: StageDockPos; label: string; pin: boolean }> = [
  { pos: 'top', label: '置顶对话顶部', pin: true },
  { pos: 'aboveInput', label: '输入框上方', pin: false },
  { pos: 'floating', label: '悬浮置顶小窗', pin: true },
  { pos: 'background', label: '聊天背景壁纸', pin: false },
  { pos: 'hidden', label: '仅留面板', pin: false },
];

export function GalleryPanel(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const gd = settings.galleryDock;
  const items = useStore(app.store, (s) => s.galleryItems);
  const personas = useStore(app.store, (s) => s.galleryPersonas);
  const busy = useStore(app.store, (s) => s.galleryBusy);
  const pending = useStore(app.store, (s) => s.galleryScenePending);
  const lastErr = useStore(app.store, (s) => s.galleryLastErr);
  const nextIn = useStore(app.store, (s) => s.galleryNextIn);

  const [sourceTab, setSourceTab] = useState<'provider' | 'custom'>(() =>
    gd.imageProviderId || (!gd.imageBaseUrl && settings.providers.length > 0) ? 'provider' : 'custom',
  );
  const [scenesDraft, setScenesDraft] = useState(() => gd.scenes.join('\n'));
  const [quickScene, setQuickScene] = useState('');
  const [zoomIdx, setZoomIdx] = useState<number | null>(null);
  const orderedItems = items.slice().reverse();

  const resolvedImg = resolveImageGenConfig(settings);
  const patchGd = (patch: Partial<typeof gd>): void => {
    app.updateSettings({ galleryDock: { ...gd, ...patch } });
  };

  useEffect(() => {
    panelRuntime.updateSnapshot('gallery', {
      count: items.length,
      busy,
      pending,
      position: gd.position,
      run: gd.run,
      mask: gd.mask,
      model: resolvedImg?.model ?? '',
      scenesCount: gd.scenes.length,
      personasCount: personas.length,
    });
  }, [items.length, busy, pending, gd.position, gd.run, gd.mask, gd.scenes.length, personas.length, resolvedImg?.model]);

  const selectedProvider = settings.providers.find((p) => p.id === gd.imageProviderId) ?? null;
  const providerModels = selectedProvider ? getProviderModels(selectedProvider) : [];

  const uploadPersona = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        void app.galleryAddPersona(f.name.replace(/\.[^.]+$/, ''), reader.result);
        app.toast('形象参考图已保存到本机', 'info');
      }
    };
    reader.readAsDataURL(f);
  };

  const runOnce = async (): Promise<void> => {
    const r = await app.galleryRunOnce(quickScene.trim() || undefined);
    if (!r.ok && r.error) app.toast(r.error, 'error');
    else setQuickScene('');
  };

  return (
    <div className="pp-stack">
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">本地动态画廊（直连画图模型）</div>
            <div className="pp-muted pp-small">
              {busy
                ? `生图中${pending ? `（队列 ${pending}）` : ''}…`
                : gd.run
                  ? `自动生图运行中（下批 ${nextIn}s）`
                  : resolvedImg
                    ? `当前画图模型：${resolvedImg.model} · 共 ${items.length} 张`
                    : '请先在下方选择或填写画图模型（无需电脑服务）'}
            </div>
          </div>
          <Button small variant="primary" disabled={busy} onClick={() => void runOnce()}>
            {busy ? '生图中…' : '出一张'}
          </Button>
        </div>
        {lastErr && <div className="pp-note pp-note-error">{lastErr}</div>}
        <div className="pp-row">
          <input
            className="pp-input pp-grow"
            value={quickScene}
            onChange={(e) => setQuickScene(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void runOnce()}
            placeholder="临时画面描述（可选，留空走通用模板+场景池）"
          />
        </div>
      </div>

      {/* 舞台停靠位置 */}
      <div className="pp-card pp-stack">
        <div className="pp-ss-label">舞台摆放位置</div>
        <div className="pp-dock-pos-row">
          {POS_BUTTONS.map((b) => (
            <button
              key={b.pos}
              type="button"
              className={`pp-mini-btn${gd.position === b.pos ? ' on' : ''}`}
              onClick={() => {
                app.updateSettings({
                  ui: { ...settings.ui, dockPanelId: 'gallery' },
                  galleryDock: { ...gd, position: b.pos, pinned: b.pin, collapsed: false },
                });
                app.toast(`画廊已切至「${b.label}」`, 'info');
              }}
            >
              {b.label}
            </button>
          ))}
        </div>
        <div className="pp-dock-pos-row">
          <button type="button" className={`pp-mini-btn${gd.run ? ' on' : ''}`} onClick={() => patchGd({ run: !gd.run })}>
            {gd.run ? '自动生图：开' : '自动生图：关'}
          </button>
          <button type="button" className={`pp-mini-btn${gd.mask ? ' on' : ''}`} onClick={() => patchGd({ mask: !gd.mask })}>
            隐私蒙版
          </button>
          <button type="button" className={`pp-mini-btn${gd.autoSlide ? ' on' : ''}`} onClick={() => patchGd({ autoSlide: !gd.autoSlide })}>
            自动轮播
          </button>
          <button type="button" className={`pp-mini-btn${gd.usePersona ? ' on' : ''}`} onClick={() => patchGd({ usePersona: !gd.usePersona })}>
            带形象图参考
          </button>
          <button type="button" className={`pp-mini-btn${gd.sceneUsePersona ? ' on' : ''}`} onClick={() => patchGd({ sceneUsePersona: !gd.sceneUsePersona })}>
            小说配图带形象图
          </button>
        </div>
        {gd.position === 'background' && (
          <div className="pp-grid2">
            <Field label={`壁纸透明度 (${Math.round(gd.bgOpacity * 100)}%)`}>
              <input
                type="range"
                min={5}
                max={100}
                value={Math.round(gd.bgOpacity * 100)}
                onChange={(e) => patchGd({ bgOpacity: Number(e.target.value) / 100 })}
              />
            </Field>
            <Field label={`壁纸纵向位置 (${gd.bgPos}%)`}>
              <input
                type="range"
                min={0}
                max={100}
                value={gd.bgPos}
                onChange={(e) => patchGd({ bgPos: Number(e.target.value) })}
              />
            </Field>
          </div>
        )}
      </div>

      {/* 画图模型配置（纯手机直连，零电脑服务） */}
      <div className="pp-card pp-stack">
        <div className="pp-ss-label">画图模型来源（直连上游 /images/generations）</div>
        <div className="pp-seg">
          <button type="button" className={sourceTab === 'provider' ? 'is-on' : ''} onClick={() => setSourceTab('provider')}>
            从已配供应商选模型
          </button>
          <button type="button" className={sourceTab === 'custom' ? 'is-on' : ''} onClick={() => setSourceTab('custom')}>
            独立生图接口
          </button>
        </div>

        {sourceTab === 'provider' ? (
          settings.providers.filter((p) => p.enabled !== false).length === 0 ? (
            <div className="pp-muted pp-small">
              还没有已启用的供应商。你可以切到「独立生图接口」直接填写，或去「设置 → 模型服务」添加/开启。
            </div>
          ) : (
            <div className="pp-stack">
              <Field label="供应商">
                <select
                  className="pp-input pp-input-block"
                  value={gd.imageProviderId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    const p = settings.providers.find((x) => x.id === pid && x.enabled !== false);
                    const imgM = p ? getProviderModels(p).find((m) => m.kind === 'image') ?? getProviderModels(p)[0] : null;
                    patchGd({ imageProviderId: pid, imageModelId: imgM?.id ?? '' });
                  }}
                >
                  <option value="">自动选用标记为「画图」的模型</option>
                  {settings.providers
                    .filter((p) => p.enabled !== false)
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || p.baseUrl}
                      </option>
                    ))}
                </select>
              </Field>
              {selectedProvider && (
                <Field label="画图模型 ID（下拉选或手填）">
                  <input
                    className="pp-input pp-input-block"
                    list="pp-gal-img-models"
                    value={gd.imageModelId}
                    onChange={(e) => patchGd({ imageModelId: e.target.value })}
                    placeholder="如 cogview-4 / dall-e-3 / flux-schnell / gpt-image-1"
                  />
                  <datalist id="pp-gal-img-models">
                    {providerModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.kind === 'image' ? `[画图] ${m.label || m.id}` : m.label || m.id}
                      </option>
                    ))}
                  </datalist>
                </Field>
              )}
            </div>
          )
        ) : (
          <div className="pp-stack">
            <Field label="生图接口地址" hint="兼容 OpenAI /images/generations（支持填写基址或完整端点）">
              <input
                className="pp-input pp-input-block"
                value={gd.imageBaseUrl}
                onChange={(e) => patchGd({ imageBaseUrl: e.target.value, imageProviderId: '' })}
                placeholder="https://api.openai.com/v1"
              />
            </Field>
            <Field label="生图 API Key">
              <input
                className="pp-input pp-input-block"
                type="password"
                value={gd.imageApiKey}
                onChange={(e) => patchGd({ imageApiKey: e.target.value })}
                placeholder="sk-…"
              />
            </Field>
            <Field label="画图模型名">
              <input
                className="pp-input pp-input-block"
                value={gd.imageModel}
                onChange={(e) => patchGd({ imageModel: e.target.value })}
                placeholder="dall-e-3 / cogview-4 / flux"
              />
            </Field>
          </div>
        )}

        <div className="pp-grid2">
          <Field label="出图尺寸">
            <input
              className="pp-input pp-input-block"
              value={gd.imageSize}
              onChange={(e) => patchGd({ imageSize: e.target.value })}
              placeholder="1024x1024"
            />
          </Field>
          <Field label="最多保留张数">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={5}
              max={200}
              value={gd.keep}
              onChange={(e) => patchGd({ keep: Number(e.target.value) || 40 })}
            />
          </Field>
          <Field label="自动生图间隔（秒）">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={5}
              max={600}
              value={gd.gap}
              onChange={(e) => patchGd({ gap: Number(e.target.value) || 25 })}
            />
          </Field>
          <Field label="每批张数（1-4）">
            <input
              className="pp-input pp-input-block"
              type="number"
              min={1}
              max={4}
              value={gd.n}
              onChange={(e) => patchGd({ n: Number(e.target.value) || 1 })}
            />
          </Field>
        </div>
      </div>

      {/* 提示词模板与场景池 */}
      <div className="pp-card pp-stack">
        <div className="pp-ss-label">提示词模板与场景池（零内置，完全自定义）</div>
        <Field label="通用提示词模板" hint="支持 {scene} 占位符，自动与场景池组合">
          <textarea
            className="pp-input pp-input-block pp-area"
            rows={2}
            value={gd.prompt}
            onChange={(e) => patchGd({ prompt: e.target.value })}
            placeholder="例如：电影感柔和光线，{scene}"
          />
        </Field>
        <Field label="场景池（每行一个场景）">
          <textarea
            className="pp-input pp-input-block pp-area"
            rows={3}
            value={scenesDraft}
            onChange={(e) => {
              setScenesDraft(e.target.value);
              patchGd({
                scenes: e.target.value
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
              });
            }}
            placeholder={'雨夜霓虹街道\n海边日落咖啡馆'}
          />
        </Field>
        <Field label="小说/排图追加模板（支持 {scene}）">
          <textarea
            className="pp-input pp-input-block pp-area"
            rows={2}
            value={gd.sceneAppend}
            onChange={(e) => patchGd({ sceneAppend: e.target.value })}
            placeholder="可选，用于消息「排图」与小说 [[场景图:...]]"
          />
        </Field>
      </div>

      {/* 本地形象图参考库 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <span className="pp-ss-label pp-grow">形象图参考库（{personas.length} 张）</span>
          <label className="pp-mini-btn on" style={{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }}>
            + 添加形象图
            <input type="file" accept="image/*" hidden onChange={uploadPersona} />
          </label>
        </div>
        <Field label="参考图字段" hint="兼容聚合网关建议选 reference_image；原生图生图接口可选 image">
          <div className="pp-dock-pos-row">
            {(
              [
                ['reference_image', 'reference_image（推荐）'],
                ['image', '仅 image'],
                ['both', '同时发送'],
              ] as Array<[ImageRefFieldMode, string]>
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`pp-mini-btn${gd.refImageField === mode ? ' on' : ''}`}
                onClick={() => patchGd({ refImageField: mode })}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
        {personas.length === 0 ? (
          <div className="pp-muted pp-small">上传角色/风格参考图后，开启「带形象图参考」生图时将自动携带。</div>
        ) : (
          <div className="pp-gal-personas">
            {personas.map((p) => (
              <div key={p.id} className="pp-gal-pers">
                <img src={p.dataUrl} alt={p.name} />
                <button type="button" className="pp-gal-x" onClick={() => void app.galleryRemovePersona(p.id)}>
                  删
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 本地图库总览 */}
      <div className={`pp-card pp-stack${busy ? ' pp-gal-busy-card' : ''}`}>
        <div className="pp-ss-label">本地图库（{items.length} 张{busy ? ' · 生图中…' : ''}）</div>
        {items.length === 0 ? (
          <div className="pp-muted pp-small">
            {busy ? '正在生成第一张图片，完成后自动展示…' : '暂无图片。配好画图模型后点「出一张」，或在聊天里让 AI 调用 draw 画图。'}
          </div>
        ) : (
          <div className="pp-gal-grid">
            {orderedItems.map((it, idx) => (
              <div key={it.id} className="pp-gal-cell">
                <img src={it.dataUrl} alt={it.scene} loading="lazy" onClick={() => setZoomIdx(idx)} />
                <button type="button" className="pp-gal-x" onClick={() => void app.galleryRemoveItem(it.id)}>
                  删
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {zoomIdx !== null && (
        <ImageLightbox
          images={orderedItems.map((it) => ({ id: it.id, url: it.dataUrl, title: it.scene, prompt: it.prompt, model: it.model }))}
          initialIndex={zoomIdx}
          onClose={() => setZoomIdx(null)}
          onDelete={(img) => img.id && void app.galleryRemoveItem(img.id)}
        />
      )}
    </div>
  );
}
