/** 设置：模型服务（一供应商多模型 + 区分对话/画图模型 + 单模型独立能力 + 全受控表单防丢输入）。 */
import { useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import {
  getProviderModels,
  newProvider,
  resolveActiveModel,
  resolveImageGenConfig,
  validateProvider,
  type Provider,
  type ProviderProtocol,
} from '../../core/settings.ts';
import { describeActiveVisionModel } from '../../core/vision.ts';
import {
  formatTokenCount,
  inferModelCapabilities,
  inferModelKind,
  parseTokenCount,
  type ModelCapabilities,
  type ModelConfig,
  type ModelKind,
} from '../../core/model-catalog.ts';
import { chatUrl } from '../../core/providers/openai.ts';
import type { ThinkingEffort } from '../../core/types.ts';
import { TokenLedgerPanel } from '../panels/TokenLedgerPanel.tsx';
import { Button, Field, IconButton, Icon, Sheet, Toggle } from '../ui.tsx';

const PRESETS: Array<{ name: string; url: string; protocol?: ProviderProtocol; chatPath?: string }> = [
  { name: '智谱 GLM', url: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'openai' },
  { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', protocol: 'openai' },
  { name: 'OpenAI', url: 'https://api.openai.com/v1', protocol: 'openai' },
  { name: 'Claude', url: 'https://api.anthropic.com', protocol: 'anthropic', chatPath: '/v1/messages' },
  { name: 'Moonshot', url: 'https://api.moonshot.cn/v1', protocol: 'openai' },
  { name: '硅基流动', url: 'https://api.siliconflow.cn/v1', protocol: 'openai' },
  { name: '本地 Ollama', url: 'http://127.0.0.1:11434/v1', protocol: 'openai' },
];

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export function ProvidersPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const [editing, setEditing] = useState<{ provider: Provider; isNew: boolean } | null>(null);

  const selectModel = (providerId: string, model: ModelConfig): void => {
    if (model.kind === 'image') {
      app.updateSettings((s) => ({
        ...s,
        galleryDock: { ...s.galleryDock, imageProviderId: providerId, imageModelId: model.id },
      }));
      app.toast(`已将画廊/画图模型设为 ${model.label || model.id}`, 'info');
      return;
    }
    app.updateSettings((s) => ({
      ...s,
      activeProvider: providerId,
      activeModelRef: { providerId, modelId: model.id },
      providers: s.providers.map((p) => (p.id === providerId ? { ...p, activeModel: model.id, model: model.id } : p)),
    }));
  };

  const resolvedChat = resolveActiveModel(settings);
  const resolvedImg = resolveImageGenConfig(settings);
  const visionLabel = describeActiveVisionModel(settings);
  const [visionCfgOpen, setVisionCfgOpen] = useState(false);
  const [followupCfgOpen, setFollowupCfgOpen] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);

  const visionProviders = settings.providers.filter((p) => p.enabled !== false && !!p.baseUrl.trim());
  const patchVision = (patch: Partial<typeof settings.vision>): void => {
    app.updateSettings((s) => ({ ...s, vision: { ...s.vision, ...patch } }));
  };
  const patchFollowup = (patch: Partial<typeof settings.followup>): void => {
    app.updateSettings((s) => ({ ...s, followup: { ...s.followup, ...patch } }));
  };
  const followupLabel = !settings.followup.enabled
    ? '已关闭'
    : settings.followup.providerId && settings.followup.modelId
      ? settings.followup.modelId
      : '随回复同出（秒出）';

  return (
    <div className="pp-page">
      <div className="pp-card pp-model-overview">
        <div className="pp-model-ov-item">
          <span className="pp-muted pp-small">默认对话模型</span>
          <strong>{resolvedChat ? resolvedChat.model.label || resolvedChat.model.id : '未配置'}</strong>
        </div>
        <div className="pp-model-ov-item">
          <span className="pp-muted pp-small">画廊/画图模型</span>
          <strong>{resolvedImg ? resolvedImg.model : '未配置'}</strong>
        </div>
        <div className="pp-model-ov-item">
          <span className="pp-muted pp-small">图片识别 (look)</span>
          <button
            type="button"
            className="pp-mini-btn"
            data-testid="vision-model-config-btn"
            style={{ alignSelf: 'flex-start', marginTop: 2 }}
            onClick={() => setVisionCfgOpen((v) => !v)}
          >
            {visionLabel}
          </button>
        </div>
        <div className="pp-model-ov-item">
          <span className="pp-muted pp-small">继续对话建议</span>
          <button
            type="button"
            className="pp-mini-btn"
            data-testid="followup-model-config-btn"
            style={{ alignSelf: 'flex-start', marginTop: 2 }}
            onClick={() => setFollowupCfgOpen((v) => !v)}
          >
            {followupLabel}
          </button>
        </div>
      </div>

      {followupCfgOpen && (
        <div className="pp-card pp-stack" data-testid="followup-model-config-box">
          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-card-title">继续对话建议生成方式</div>
              <div className="pp-muted pp-small">默认随主回复顺带同出（零额外等待）；也可指定单独的极速模型异步生成</div>
            </div>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => patchFollowup({ providerId: '', modelId: '' })}
            >
              恢复秒出
            </button>
          </div>
          <Field label="生成模型">
            <select
              className="pp-input pp-input-block"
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
              {visionProviders.flatMap((p) =>
                getProviderModels(p)
                  .filter((m) => m.kind !== 'image')
                  .map((m) => (
                    <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                      {p.name || p.id} / {m.label || m.id}
                    </option>
                  )),
              )}
            </select>
          </Field>
        </div>
      )}

      {visionCfgOpen && (
        <div className="pp-card pp-stack" data-testid="vision-config-box">
          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-card-title">独立图片识别模型配置（look 工具）</div>
              <div className="pp-muted pp-small">当前对话模型不支持看图时，AI 自动通过此模型识别上传图片与截屏</div>
            </div>
            <button
              type="button"
              className="pp-mini-btn"
              onClick={() => patchVision({ providerId: '', modelId: '', baseUrl: '', apiKey: '', model: '' })}
            >
              自动优选
            </button>
          </div>

          <Field label="方式一：从已有模型中选择（优先）">
            <select
              className="pp-input pp-input-block"
              value={settings.vision.providerId && settings.vision.modelId ? `${settings.vision.providerId}::${settings.vision.modelId}` : ''}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return patchVision({ providerId: '', modelId: '' });
                const [pid, mid] = v.split('::');
                patchVision({ providerId: pid, modelId: mid });
              }}
            >
              <option value="">自动优选全部带「看图」能力的模型</option>
              {visionProviders.flatMap((p) =>
                getProviderModels(p)
                  .filter((m) => m.kind !== 'image')
                  .map((m) => (
                    <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                      {p.name || p.id} / {m.label || m.id}{m.capabilities.vision ? ' [看图]' : ''}
                    </option>
                  )),
              )}
            </select>
          </Field>

          <Field label="方式二：独立视觉 API（可选，OpenAI 兼容）">
            <div className="pp-stack">
              <input
                className="pp-input pp-input-block"
                value={settings.vision.baseUrl}
                onChange={(e) => patchVision({ baseUrl: e.target.value })}
                placeholder="独立 Base URL（如 https://api.openai.com/v1）"
              />
              <input
                className="pp-input pp-input-block"
                type="password"
                value={settings.vision.apiKey}
                onChange={(e) => patchVision({ apiKey: e.target.value })}
                placeholder="API Key（留空则仅用方式一）"
              />
              <input
                className="pp-input pp-input-block"
                value={settings.vision.model}
                onChange={(e) => patchVision({ model: e.target.value })}
                placeholder="视觉模型名（如 glm-4v-flash / gpt-4o-mini / qwen-vl-max）"
              />
            </div>
          </Field>
        </div>
      )}

      <p className="pp-muted">
        每个供应商下可管理多个模型（支持「对话模型」与「画图模型」），分别设置看图、工具、深度思考与上下文窗口。Key 仅保存在本机。
      </p>

      <div className="pp-stack">
        {settings.providers.map((p) => {
          const models = getProviderModels(p);
          const isCurProvider = (settings.activeModelRef?.providerId ?? settings.activeProvider) === p.id;
          const invalid = validateProvider(p);
          return (
            <div key={p.id} className={`pp-card pp-provider-card${isCurProvider ? ' is-active' : ''}`}>
              <div className="pp-row">
                <button
                  type="button"
                  className="pp-provider-main"
                  onClick={() => {
                    const firstChat = models.find((m) => m.kind !== 'image') ?? models[0];
                    if (firstChat) selectModel(p.id, firstChat);
                  }}
                >
                  <span className="pp-radio" />
                  <span className="pp-provider-text">
                    <span className="pp-card-title">{p.name || p.model || '未命名'}</span>
                    <span className="pp-muted">
                      {hostOf(p.baseUrl) || '未填地址'} · {p.protocol === 'anthropic' ? 'Anthropic' : p.protocol === 'openai' ? 'OpenAI' : '自动协议'} · {models.length} 个模型
                    </span>
                    {invalid && <span className="pp-field-error">{invalid}</span>}
                  </span>
                </button>
                <IconButton label="编辑" onClick={() => setEditing({ provider: p, isNew: false })}>
                  <Icon name="edit" size={18} />
                </IconButton>
              </div>
              {models.length > 0 && (
                <div className="pp-provider-models">
                  {models.map((m) => {
                    const isImage = m.kind === 'image';
                    const isCur = isImage
                      ? settings.galleryDock.imageProviderId === p.id && settings.galleryDock.imageModelId === m.id
                      : isCurProvider && (settings.activeModelRef?.modelId ?? p.activeModel) === m.id;
                    const c = m.capabilities;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={`pp-model-pill${isCur ? ' on' : ''}`}
                        onClick={() => selectModel(p.id, m)}
                      >
                        <span>{m.label || m.id}</span>
                        <span className="pp-cap-badges">
                          {isImage ? (
                            <span className="pp-cap-badge accent">画图</span>
                          ) : (
                            <>
                              {c.vision && <span className="pp-cap-badge">图</span>}
                              {c.tools && <span className="pp-cap-badge">工</span>}
                              {c.thinking && <span className="pp-cap-badge">思</span>}
                              <span className="pp-cap-badge muted">{formatTokenCount(c.maxInputTokens)}</span>
                            </>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {settings.providers.length === 0 && <div className="pp-card pp-muted">还没有模型服务。点下面的按钮添加一个。</div>}
      </div>

      <Button variant="primary" onClick={() => setEditing({ provider: newProvider(), isNew: true })}>
        <Icon name="plus" size={18} />
        添加模型服务
      </Button>

      <div className="pp-card pp-stack" style={{ marginTop: 12 }}>
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">Token 用量台账</div>
            <div className="pp-muted pp-small">查看每日/每月输入输出用量、缓存命中率与模型分布</div>
          </div>
          <Button small variant="soft" onClick={() => setLedgerOpen((v) => !v)}>
            {ledgerOpen ? '收起' : '查看用量'}
          </Button>
        </div>
        {ledgerOpen && <TokenLedgerPanel />}
      </div>

      {editing && (
        <ProviderSheet
          key={editing.provider.id}
          provider={editing.provider}
          isNew={editing.isNew}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function ProviderSheet({ provider, isNew, onClose }: { provider: Provider; isNew: boolean; onClose: () => void }): React.JSX.Element {
  const [draft, setDraft] = useState<Provider>(() => {
    const models = getProviderModels(provider);
    return {
      ...provider,
      models: models.map((m) => m.id),
      modelConfigs: models.map((m) => ({ ...m, capabilities: { ...m.capabilities } })),
      headers: { ...(provider.headers ?? {}) },
    };
  });
  /** 受控文本草稿：彻底解决 onBlur 前直接点保存导致 maxInputTokens / maxOutputTokens 丢失的问题 */
  const [tokenText, setTokenText] = useState<Record<string, { in: string; out: string }>>(() => {
    const map: Record<string, { in: string; out: string }> = {};
    for (const m of getProviderModels(provider)) {
      map[m.id] = { in: String(m.capabilities.maxInputTokens), out: String(m.capabilities.maxOutputTokens) };
    }
    return map;
  });

  const [newModelId, setNewModelId] = useState('');
  const [expandedModel, setExpandedModel] = useState<string | null>(provider.activeModel || provider.model || null);
  const [extraBody, setExtraBody] = useState(() => (Object.keys(provider.extraBody).length ? JSON.stringify(provider.extraBody) : ''));
  const [headersJson, setHeadersJson] = useState(() => (Object.keys(provider.headers ?? {}).length ? JSON.stringify(provider.headers) : ''));
  const [showKey, setShowKey] = useState(false);
  const [advanced, setAdvanced] = useState(() => provider.chatPath !== '/chat/completions' || !!extraBody || !!headersJson);
  const [busy, setBusy] = useState<'test' | 'models' | string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);

  const set = (patch: Partial<Provider>): void => setDraft((d) => ({ ...d, ...patch }));

  const addModel = (idRaw?: string): void => {
    const id = (idRaw ?? newModelId).trim();
    if (!id) return;
    if (draft.modelConfigs.some((m) => m.id === id)) {
      setExpandedModel(id);
      setNewModelId('');
      return;
    }
    const inferred = inferModelCapabilities(id);
    const kind = inferModelKind(id);
    const nextCfg: ModelConfig = { id, kind, protocol: 'inherit', capabilities: inferred };
    setTokenText((prev) => ({
      ...prev,
      [id]: { in: String(inferred.maxInputTokens), out: String(inferred.maxOutputTokens) },
    }));
    setDraft((d) => {
      const nextList = [...d.modelConfigs, nextCfg];
      const active = d.activeModel || (kind !== 'image' ? id : d.activeModel || id);
      return {
        ...d,
        activeModel: active,
        model: active,
        models: nextList.map((x) => x.id),
        modelConfigs: nextList,
        vision: nextList.find((x) => x.id === active)?.capabilities.vision ?? d.vision,
      };
    });
    setExpandedModel(id);
    setNewModelId('');
  };

  const removeModel = (id: string): void => {
    setDraft((d) => {
      const nextList = d.modelConfigs.filter((m) => m.id !== id);
      const active = d.activeModel === id ? (nextList.find((m) => m.kind !== 'image')?.id ?? nextList[0]?.id ?? '') : d.activeModel;
      return {
        ...d,
        activeModel: active,
        model: active,
        models: nextList.map((x) => x.id),
        modelConfigs: nextList,
        vision: nextList.find((x) => x.id === active)?.capabilities.vision ?? false,
      };
    });
  };

  const updateModel = (id: string, patch: Partial<ModelConfig>, capPatch?: Partial<ModelCapabilities>): void => {
    setDraft((d) => {
      const nextList = d.modelConfigs.map((m) =>
        m.id === id
          ? {
              ...m,
              ...patch,
              capabilities: capPatch ? { ...m.capabilities, ...capPatch, detected: capPatch.detected ?? 'manual' } : m.capabilities,
            }
          : m,
      );
      const active = d.activeModel || nextList[0]?.id || '';
      return {
        ...d,
        modelConfigs: nextList,
        vision: nextList.find((x) => x.id === active)?.capabilities.vision ?? d.vision,
      };
    });
  };

  const onTokenFieldChange = (id: string, field: 'in' | 'out', value: string): void => {
    setTokenText((prev) => ({
      ...prev,
      [id]: { in: prev[id]?.in ?? '', out: prev[id]?.out ?? '', [field]: value },
    }));
    const parsed = parseTokenCount(value);
    if (parsed) {
      updateModel(id, {}, field === 'in' ? { maxInputTokens: parsed } : { maxOutputTokens: parsed });
    }
  };

  const save = (): void => {
    let parsedBody: Record<string, unknown> = {};
    if (extraBody.trim()) {
      try {
        const v = JSON.parse(extraBody) as unknown;
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
        parsedBody = v as Record<string, unknown>;
      } catch {
        setMessage({ kind: 'bad', text: '「附加请求体」不是合法的 JSON 对象' });
        return;
      }
    }
    let parsedHeaders: Record<string, string> = {};
    if (headersJson.trim()) {
      try {
        const v = JSON.parse(headersJson) as unknown;
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (k.trim() && typeof val === 'string') parsedHeaders[k.trim()] = val;
        }
      } catch {
        setMessage({ kind: 'bad', text: '「自定义请求头」不是合法的 JSON 对象' });
        return;
      }
    }

    // 兜底把输入框里未点添加的模型与最新 tokenText 全部同步进最终列表
    let list = draft.modelConfigs.map((m) => {
      const td = tokenText[m.id];
      const maxIn = td ? parseTokenCount(td.in) : undefined;
      const maxOut = td ? parseTokenCount(td.out) : undefined;
      return {
        ...m,
        capabilities: {
          ...m.capabilities,
          ...(maxIn ? { maxInputTokens: maxIn } : {}),
          ...(maxOut ? { maxOutputTokens: maxOut } : {}),
        },
      };
    });
    if (newModelId.trim() && !list.some((m) => m.id === newModelId.trim())) {
      const id = newModelId.trim();
      list = [...list, { id, kind: inferModelKind(id), protocol: 'inherit', capabilities: inferModelCapabilities(id) }];
    }
    const active = (draft.activeModel || draft.model || list.find((m) => m.kind !== 'image')?.id || list[0]?.id || '').trim();
    const activeCfg = list.find((m) => m.id === active) ?? list[0];
    const final: Provider = {
      ...draft,
      baseUrl: draft.baseUrl.trim(),
      activeModel: active,
      model: active,
      models: list.map((m) => m.id),
      modelConfigs: list,
      vision: activeCfg?.capabilities.vision ?? draft.vision,
      headers: parsedHeaders,
      extraBody: parsedBody,
    };
    const problem = validateProvider(final);
    if (problem) {
      setMessage({ kind: 'bad', text: problem });
      return;
    }
    app.updateSettings((s) => ({
      ...s,
      providers: s.providers.some((p) => p.id === final.id) ? s.providers.map((p) => (p.id === final.id ? final : p)) : [...s.providers, final],
      activeProvider: s.activeProvider ?? final.id,
      activeModelRef: s.activeModelRef ?? (active ? { providerId: final.id, modelId: active } : null),
    }));
    if (!isNew) void app.refreshCaps();
    onClose();
  };

  const remove = (): void => {
    app.updateSettings((s) => {
      const providers = s.providers.filter((p) => p.id !== provider.id);
      const nextP = providers[0] ?? null;
      return {
        ...s,
        providers,
        activeProvider: s.activeProvider === provider.id ? (nextP?.id ?? null) : s.activeProvider,
        activeModelRef:
          s.activeModelRef?.providerId === provider.id
            ? nextP
              ? { providerId: nextP.id, modelId: nextP.activeModel || nextP.model }
              : null
            : s.activeModelRef,
      };
    });
    onClose();
  };

  const test = async (): Promise<void> => {
    setBusy('test');
    setMessage(null);
    try {
      const activeCfg = draft.modelConfigs.find((m) => m.id === draft.activeModel) ?? draft.modelConfigs[0];
      const text = await app.testProvider(draft, activeCfg);
      setMessage({ kind: 'ok', text });
    } catch (e) {
      setMessage({ kind: 'bad', text: app.errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  const fetchModels = async (): Promise<void> => {
    setBusy('models');
    setMessage(null);
    try {
      if (!/^https?:\/\//i.test(draft.baseUrl.trim())) throw new Error('先填写接口地址');
      const ids = await app.fetchModelsByUrl(draft);
      setDraft((d) => {
        const existing = new Map(d.modelConfigs.map((m) => [m.id, m] as const));
        const newTokens: Record<string, { in: string; out: string }> = {};
        for (const id of ids) {
          if (!existing.has(id)) {
            const caps = inferModelCapabilities(id);
            existing.set(id, { id, kind: inferModelKind(id), protocol: 'inherit', capabilities: caps });
            newTokens[id] = { in: String(caps.maxInputTokens), out: String(caps.maxOutputTokens) };
          }
        }
        if (Object.keys(newTokens).length) setTokenText((prev) => ({ ...prev, ...newTokens }));
        const nextList = [...existing.values()];
        const active = d.activeModel || nextList.find((m) => m.kind !== 'image')?.id || ids[0] || '';
        return { ...d, activeModel: active, model: active, models: nextList.map((x) => x.id), modelConfigs: nextList };
      });
      setMessage({ kind: 'ok', text: `已导入 ${ids.length} 个模型并自动区分对话/画图能力` });
    } catch (e) {
      setMessage({ kind: 'bad', text: `${app.errorText(e)}（可在下方手动添加模型名）` });
    } finally {
      setBusy(null);
    }
  };

  const testSingleModel = async (m: ModelConfig): Promise<void> => {
    setBusy(`test:${m.id}`);
    setMessage(null);
    try {
      const text = await app.testProvider(draft, m);
      setMessage({ kind: 'ok', text: `[${m.id}] ${text}` });
    } catch (e) {
      setMessage({ kind: 'bad', text: `[${m.id}] ${app.errorText(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const probeModel = async (m: ModelConfig): Promise<void> => {
    setBusy(`probe:${m.id}`);
    setMessage(null);
    try {
      const patch = await app.probeModelCapabilities(draft, m);
      updateModel(m.id, {}, patch);
      setMessage({
        kind: 'ok',
        text: `探测完成（${m.id}）：看图=${patch.vision ? '支持' : '否'} · 工具=${patch.tools ? '支持' : '否'} · 思考=${patch.thinking ? '是' : '未知/否'}`,
      });
    } catch (e) {
      setMessage({ kind: 'bad', text: `探测失败：${app.errorText(e)}` });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet
      title={isNew ? '添加模型服务' : '编辑模型服务'}
      onClose={onClose}
      footer={
        <>
          {!isNew && (
            <Button variant="danger" onClick={remove}>
              删除
            </Button>
          )}
          <Button variant="soft" onClick={() => void test()} disabled={busy !== null}>
            {busy === 'test' ? '测试中…' : '测试连接'}
          </Button>
          <Button variant="primary" onClick={save}>
            保存
          </Button>
        </>
      }
    >
      <div className="pp-stack">
        <div className="pp-presets">
          <span className="pp-muted">常用：</span>
          {PRESETS.map((p) => (
            <button
              key={p.url}
              type="button"
              className="pp-chip-btn"
              onClick={() => {
                set({
                  baseUrl: p.url,
                  protocol: p.protocol ?? 'auto',
                  ...(p.chatPath ? { chatPath: p.chatPath } : { chatPath: '/chat/completions' }),
                  ...(!draft.name ? { name: p.name } : {}),
                });
              }}
            >
              {p.name}
            </button>
          ))}
        </div>

        <Field label="名称">
          <input className="pp-input pp-input-block" name="pp-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="例如 我的中转站 / 智谱" />
        </Field>

        <Field label="协议类型">
          <div className="pp-seg">
            {([
              ['auto', '自动识别'],
              ['openai', 'OpenAI 兼容'],
              ['anthropic', 'Anthropic 原生'],
            ] as Array<[ProviderProtocol, string]>).map(([proto, label]) => (
              <button
                key={proto}
                type="button"
                className={draft.protocol === proto ? 'is-on' : ''}
                onClick={() =>
                  set({
                    protocol: proto,
                    ...(proto === 'anthropic' && draft.chatPath === '/chat/completions' ? { chatPath: '/v1/messages' } : {}),
                    ...(proto === 'openai' && draft.chatPath === '/v1/messages' ? { chatPath: '/chat/completions' } : {}),
                  })
                }
              >
                {label}
              </button>
            ))}
          </div>
        </Field>

        <Field label="接口地址" hint={`实际请求：${chatUrl(draft.baseUrl, draft.chatPath) || '—'}`}>
          <input className="pp-input pp-input-block" name="pp-baseurl" value={draft.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="https://…" inputMode="url" autoCapitalize="none" autoCorrect="off" />
        </Field>

        <Field label="API Key">
          <div className="pp-inline">
            <input className="pp-input pp-input-block" name="pp-apikey" type={showKey ? 'text' : 'password'} value={draft.apiKey} onChange={(e) => set({ apiKey: e.target.value })} placeholder="sk-…" autoCapitalize="none" autoCorrect="off" autoComplete="off" />
            <IconButton label={showKey ? '隐藏' : '显示'} onClick={() => setShowKey((v) => !v)}>
              <Icon name={showKey ? 'eyeOff' : 'eye'} size={18} />
            </IconButton>
          </div>
        </Field>

        <div className="pp-ss-block">
          <div className="pp-row">
            <span className="pp-field-label pp-grow">模型列表（{draft.modelConfigs.length} 个）</span>
            <Button small variant="soft" disabled={busy !== null} onClick={() => void fetchModels()}>
              {busy === 'models' ? '拉取中…' : '拉取 /models'}
            </Button>
          </div>
          <div className="pp-inline">
            <input
              className="pp-input pp-input-block"
              name="pp-model"
              value={newModelId}
              onChange={(e) => setNewModelId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addModel();
                }
              }}
              placeholder="输入模型 ID（对话模型或画图模型如 cogview-4 / dall-e-3）"
              autoCapitalize="none"
              autoCorrect="off"
            />
            <Button small variant="primary" disabled={!newModelId.trim()} onClick={() => addModel()}>
              添加
            </Button>
          </div>

          <div className="pp-stack" style={{ marginTop: 8 }}>
            {draft.modelConfigs.map((m) => {
              const open = expandedModel === m.id;
              const isDef = draft.activeModel === m.id;
              const isImg = m.kind === 'image';
              const c = m.capabilities;
              const td = tokenText[m.id] ?? { in: String(c.maxInputTokens), out: String(c.maxOutputTokens) };
              return (
                <div key={m.id} className={`pp-model-cfg-card${isDef ? ' is-def' : ''}`}>
                  <div className="pp-row">
                    <button type="button" className="pp-model-cfg-head pp-grow" onClick={() => setExpandedModel(open ? null : m.id)}>
                      <strong>{m.label || m.id}</strong>
                      <span className="pp-cap-badges">
                        {isImg ? (
                          <span className="pp-cap-badge accent">画图</span>
                        ) : (
                          <>
                            {isDef && <span className="pp-cap-badge accent">默认</span>}
                            {c.vision && <span className="pp-cap-badge">图</span>}
                            {c.tools && <span className="pp-cap-badge">工</span>}
                            {c.thinking && <span className="pp-cap-badge">思</span>}
                            <span className="pp-cap-badge muted">{formatTokenCount(c.maxInputTokens)}</span>
                          </>
                        )}
                      </span>
                    </button>
                    {!isDef && !isImg && (
                      <button type="button" className="pp-mini-btn" onClick={() => set({ activeModel: m.id, model: m.id, vision: c.vision })}>
                        设默认
                      </button>
                    )}
                    <button type="button" className="pp-mini-btn danger" onClick={() => removeModel(m.id)}>
                      删
                    </button>
                  </div>

                  {open && (
                    <div className="pp-model-cfg-body pp-stack">
                      <div className="pp-seg">
                        {([
                          ['chat', '对话模型'],
                          ['image', '画图模型'],
                        ] as Array<[ModelKind, string]>).map(([k, label]) => (
                          <button key={k} type="button" className={(m.kind ?? 'chat') === k ? 'is-on' : ''} onClick={() => updateModel(m.id, { kind: k })}>
                            {label}
                          </button>
                        ))}
                      </div>
                      {!isImg && (
                        <div className="pp-row" style={{ gap: 6 }}>
                          <Button small variant="soft" disabled={busy !== null} onClick={() => void testSingleModel(m)}>
                            {busy === `test:${m.id}` ? '测连…' : '测此模型'}
                          </Button>
                          <Button small variant="soft" disabled={busy !== null} onClick={() => void probeModel(m)}>
                            {busy === `probe:${m.id}` ? '探测…' : '探测能力'}
                          </Button>
                        </div>
                      )}

                      <Field label="显示别名（可选）">
                        <input className="pp-input pp-input-block" value={m.label ?? ''} onChange={(e) => updateModel(m.id, { label: e.target.value })} placeholder={m.id} />
                      </Field>

                      {!isImg && (
                        <>
                          <div className="pp-row">
                            <span className="pp-grow">支持看图（Vision）</span>
                            <Toggle on={c.vision} onChange={(v) => updateModel(m.id, {}, { vision: v })} />
                          </div>
                          <div className="pp-row">
                            <span className="pp-grow">支持工具调用（Tools）</span>
                            <Toggle on={c.tools} onChange={(v) => updateModel(m.id, {}, { tools: v })} />
                          </div>
                          <div className="pp-row">
                            <span className="pp-grow">支持深度思考（Thinking）</span>
                            <Toggle on={c.thinking} onChange={(v) => updateModel(m.id, {}, { thinking: v })} />
                          </div>

                          {c.thinking && (
                            <Field label="默认思考强度">
                              <div className="pp-dock-pos-row">
                                {(['', 'off', 'minimal', 'low', 'medium', 'high', 'max'] as const).map((eff) => (
                                  <button
                                    key={eff || 'none'}
                                    type="button"
                                    className={`pp-mini-btn${(c.effort ?? '') === eff ? ' on' : ''}`}
                                    onClick={() => updateModel(m.id, {}, { effort: (eff || null) as ThinkingEffort | null })}
                                  >
                                    {eff === '' ? '跟随上游' : eff === 'off' ? '关闭' : eff}
                                  </button>
                                ))}
                              </div>
                            </Field>
                          )}

                          <div className="pp-grid2">
                            <Field label="上下文窗口（支持 128k / 1m）">
                              <input
                                className="pp-input pp-input-block"
                                name={`pp-maxin-${m.id}`}
                                value={td.in}
                                onChange={(e) => onTokenFieldChange(m.id, 'in', e.target.value)}
                                placeholder="如 128k / 200k"
                              />
                            </Field>
                            <Field label="最大输出（tokens）">
                              <input
                                className="pp-input pp-input-block"
                                name={`pp-maxout-${m.id}`}
                                value={td.out}
                                onChange={(e) => onTokenFieldChange(m.id, 'out', e.target.value)}
                                placeholder="如 8192 / 16k"
                              />
                            </Field>
                          </div>

                          <div className="pp-grid2">
                            <Field label="温度（留空默认）">
                              <input
                                className="pp-input pp-input-block"
                                type="number"
                                step="0.1"
                                min={0}
                                max={2}
                                value={c.temperature ?? ''}
                                onChange={(e) => updateModel(m.id, {}, { temperature: e.target.value === '' ? undefined : Number(e.target.value) })}
                                placeholder="0 ~ 2"
                              />
                            </Field>
                            <Field label="单模型协议">
                              <select
                                className="pp-input pp-input-block"
                                value={m.protocol ?? 'inherit'}
                                onChange={(e) => updateModel(m.id, { protocol: e.target.value as ModelConfig['protocol'] })}
                              >
                                <option value="inherit">继承供应商</option>
                                <option value="openai">OpenAI</option>
                                <option value="anthropic">Anthropic</option>
                              </select>
                            </Field>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <button type="button" className="pp-link" onClick={() => setAdvanced((v) => !v)}>
          {advanced ? '收起高级选项' : '高级选项（路径 / 自定义请求头 / 附加请求体）'}
        </button>
        {advanced && (
          <>
            <Field label="接口路径" hint="OpenAI 一般 /chat/completions；Anthropic 一般 /v1/messages">
              <input className="pp-input pp-input-block" name="pp-chatpath" value={draft.chatPath} onChange={(e) => set({ chatPath: e.target.value })} />
            </Field>
            <Field label="自定义请求头（JSON 对象）" hint='例如 {"anthropic-version":"2023-06-01"}'>
              <textarea className="pp-input pp-input-block pp-area" rows={2} value={headersJson} onChange={(e) => setHeadersJson(e.target.value)} placeholder='{}' />
            </Field>
            <Field label="附加请求体（JSON 对象）" hint="合并进该供应商所有模型的请求体">
              <textarea className="pp-input pp-input-block pp-area" rows={3} value={extraBody} onChange={(e) => setExtraBody(e.target.value)} placeholder='{"stream": true}' />
            </Field>
          </>
        )}
        {message && <div className={`pp-note ${message.kind === 'bad' ? 'pp-note-error' : 'pp-note-ok'}`}>{message.text}</div>}
      </div>
    </Sheet>
  );
}
