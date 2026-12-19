/**
 * 语音朗读与外部 TTS 服务配置卡片（挂载于「设置 → 外部服务与密钥」）：
 * 严格遵循 polaris-phone 样式约定（--text / .pp-input-block / Field / Toggle / pp-seg）。
 */
import { useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { TTS_PRESETS, type TtsAudioFormat, type TtsCodeBlockPolicy, type TtsHighlightMode, type TtsOrbMode, type TtsProviderConfig } from '../../core/tts.ts';
import { Button, Field, Toggle } from '../ui.tsx';

interface NativeVoiceItem {
  name: string;
  locale: string;
  network?: boolean;
}

export function VoiceSettingsCard(): React.JSX.Element {
  const tts = useStore(app.store, (s) => s.settings.tts);
  const [editId, setEditId] = useState<string>(() => tts.activeProviderId || tts.providers[0]?.id || 'native');
  const [nativeVoices, setNativeVoices] = useState<NativeVoiceItem[]>([]);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [testing, setTesting] = useState(false);
  const [replDraft, setReplDraft] = useState(() =>
    (tts.customReplacements ?? []).map((r) => `${r.pattern} => ${r.replace}`).join('\n'),
  );

  const patchTts = (patch: Partial<typeof tts>): void => {
    app.updateSettings({ tts: { ...tts, ...patch } });
  };

  const editing = tts.providers.find((p) => p.id === editId) ?? tts.providers[0];

  const patchProvider = (id: string, patch: Partial<TtsProviderConfig>): void => {
    patchTts({
      providers: tts.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });
  };

  const addProvider = (type: 'openai' | 'custom'): void => {
    const id = `${type}-${Date.now().toString(36).slice(-4)}`;
    const item: TtsProviderConfig = type === 'openai'
      ? { id, name: '外部 OpenAI 兼容 TTS', type: 'openai', baseUrl: 'http://192.168.1.100:8880/v1', apiKey: '', model: 'kokoro', voice: 'zf_xiaobei', format: 'mp3' }
      : {
          id,
          name: '自定义 HTTP TTS',
          type: 'custom',
          baseUrl: 'http://192.168.1.100:9000/tts',
          apiKey: '',
          model: '',
          voice: 'default',
          format: 'mp3',
          method: 'POST',
          headers: { Authorization: 'Bearer {{apiKey}}' },
          bodyTemplate: '{"text":"{{text}}","voice":"{{voice}}","speed":{{speed}}}',
          responseType: 'binary',
          responsePath: 'audio',
        };
    patchTts({ providers: [...tts.providers, item] });
    setEditId(id);
  };

  const removeProvider = (id: string): void => {
    if (tts.providers.length <= 1) return;
    const next = tts.providers.filter((p) => p.id !== id);
    patchTts({
      providers: next,
      activeProviderId: tts.activeProviderId === id ? next[0].id : tts.activeProviderId,
    });
    setEditId(next[0].id);
  };

  const loadNativeVoices = async (): Promise<void> => {
    setLoadingVoices(true);
    try {
      const list = await app.listNativeVoices();
      setNativeVoices(list);
      if (list.length === 0) app.toast('未枚举到额外系统音色（将自动跟随系统中文语音）', 'info');
    } catch (e) {
      app.toast(app.errorText(e), 'error');
    } finally {
      setLoadingVoices(false);
    }
  };

  const testCurrent = async (): Promise<void> => {
    if (!editing || testing) return;
    setTesting(true);
    try {
      await app.testVoiceProvider(editing);
      app.toast('试听已开始', 'info');
    } catch (e) {
      app.toast(`试听失败：${app.errorText(e)}`, 'error');
    } finally {
      setTesting(false);
    }
  };

  const saveReplacements = (raw: string): void => {
    setReplDraft(raw);
    const rules = raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [pattern = '', replace = ''] = l.split('=>');
        return { pattern: pattern.trim(), replace: replace.trim() };
      })
      .filter((r) => !!r.pattern);
    patchTts({ customReplacements: rules });
  };

  return (
    <div className="pp-card pp-stack">
      <div className="pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">语音朗读与外部 TTS 服务</div>
          <div className="pp-muted pp-small">支持手机离线系统语音、OpenAI 兼容（含本地 Kokoro/CosyVoice）、小米 MiMo 与自定义 HTTP</div>
        </div>
        <button type="button" className="pp-mini-btn" onClick={() => void app.openBatteryOptSettings()}>
          后台防杀设置
        </button>
      </div>

      <Field label="语音 × 无限模式悬浮球">
        <div className="pp-seg" style={{ width: '100%' }}>
          {([
            ['auto', '播放/无限时显示'],
            ['always', '对话页常驻'],
            ['off', '隐藏'],
          ] as Array<[TtsOrbMode, string]>).map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={tts.orbMode === m ? 'is-on' : ''}
              onClick={() => patchTts({ orbMode: m })}
            >
              {label}
            </button>
          ))}
        </div>
      </Field>

      <Field label="当前主朗读引擎">
        <select
          className="pp-input pp-input-block"
          value={tts.activeProviderId}
          onChange={(e) => patchTts({ activeProviderId: e.target.value })}
        >
          {tts.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.type})
            </option>
          ))}
          <option value="browser">浏览器内置语音（仅网页前台）</option>
        </select>
      </Field>

      <div className="pp-tags-wrap">
        {tts.providers.map((p) => (
          <button key={p.id} type="button" className={`pp-mini-btn${editId === p.id ? ' on' : ''}`} onClick={() => setEditId(p.id)}>
            {p.name}
          </button>
        ))}
        <button type="button" className="pp-mini-btn" onClick={() => addProvider('openai')}>+ OpenAI兼容</button>
        <button type="button" className="pp-mini-btn" onClick={() => addProvider('custom')}>+ 自定义HTTP</button>
      </div>

      {editing && (
        <div className="pp-voice-subcard">
          {editing.type !== 'native' && (
            <div className="pp-tags-wrap">
              {TTS_PRESETS.map((pr) => (
                <button
                  key={pr.name}
                  type="button"
                  className="pp-mini-btn"
                  title={pr.hint}
                  onClick={() => patchProvider(editing.id, { ...pr.patch, name: pr.name })}
                >
                  {pr.name}
                </button>
              ))}
            </div>
          )}

          <Field label="显示名称">
            <input
              className="pp-input pp-input-block"
              value={editing.name}
              onChange={(e) => patchProvider(editing.id, { name: e.target.value })}
            />
          </Field>

          {editing.type === 'native' ? (
            <div className="pp-stack">
              <div className="pp-row">
                <span className="pp-small pp-muted pp-grow">系统音色（留空自动跟随中文/系统默认）</span>
                <button type="button" className="pp-mini-btn" disabled={loadingVoices} onClick={() => void loadNativeVoices()}>
                  {loadingVoices ? '扫描中…' : '获取本机音色'}
                </button>
              </div>
              {nativeVoices.length > 0 && (
                <select
                  className="pp-input pp-input-block"
                  value={editing.voice}
                  onChange={(e) => patchProvider(editing.id, { voice: e.target.value })}
                >
                  <option value="">自动（跟随系统中文语音）</option>
                  {nativeVoices.map((v) => (
                    <option key={v.name} value={v.name}>
                      {v.name} ({v.locale}{v.network ? ' · 在线' : ' · 离线'})
                    </option>
                  ))}
                </select>
              )}
              <input
                className="pp-input pp-input-block"
                value={editing.voice}
                onChange={(e) => patchProvider(editing.id, { voice: e.target.value.trim() })}
                placeholder="或手动填音色名（留空默认）"
              />
            </div>
          ) : (
            <>
              <Field label="接口地址 (baseUrl)" hint="支持直连局域网 http://IP:端口 或公网 https://，手机内置中继免跨域">
                <input
                  className="pp-input pp-input-block"
                  value={editing.baseUrl}
                  onChange={(e) => patchProvider(editing.id, { baseUrl: e.target.value.trim() })}
                  placeholder="https://api.openai.com/v1 或 http://192.168.1.100:8880/v1"
                />
              </Field>
              <Field label="API Key（局域网免密服务可留空）">
                <input
                  className="pp-input pp-input-block"
                  type="password"
                  value={editing.apiKey}
                  onChange={(e) => patchProvider(editing.id, { apiKey: e.target.value.trim() })}
                  placeholder="sk-..."
                />
              </Field>
              <div className="pp-grid2">
                <Field label="模型 (model)">
                  <input
                    className="pp-input pp-input-block"
                    value={editing.model}
                    onChange={(e) => patchProvider(editing.id, { model: e.target.value.trim() })}
                    placeholder="tts-1 / kokoro / mimo-v2.5-tts"
                  />
                </Field>
                <Field label="音色 (voice)">
                  <input
                    className="pp-input pp-input-block"
                    value={editing.voice}
                    onChange={(e) => patchProvider(editing.id, { voice: e.target.value.trim() })}
                    placeholder="nova / 冰糖 / zf_xiaobei"
                  />
                </Field>
              </div>
              <Field label="音频格式">
                <select
                  className="pp-input pp-input-block"
                  value={editing.format}
                  onChange={(e) => patchProvider(editing.id, { format: e.target.value as TtsAudioFormat })}
                >
                  <option value="mp3">mp3（省流量推荐）</option>
                  <option value="opus">opus（极小体积）</option>
                  <option value="wav">wav</option>
                  <option value="aac">aac</option>
                </select>
              </Field>
              {editing.type === 'custom' && (
                <>
                  <div className="pp-grid2">
                    <Field label="响应类型">
                      <select
                        className="pp-input pp-input-block"
                        value={editing.responseType ?? 'binary'}
                        onChange={(e) => patchProvider(editing.id, { responseType: e.target.value as 'binary' | 'json-base64' })}
                      >
                        <option value="binary">直接二进制音频</option>
                        <option value="json-base64">JSON Base64 字段</option>
                      </select>
                    </Field>
                    {editing.responseType === 'json-base64' && (
                      <Field label="Base64 路径">
                        <input
                          className="pp-input pp-input-block"
                          value={editing.responsePath ?? 'audio'}
                          onChange={(e) => patchProvider(editing.id, { responsePath: e.target.value.trim() })}
                          placeholder="如 data.audio"
                        />
                      </Field>
                    )}
                  </div>
                  <Field label="请求 Body 模板（变量：{{text}} {{voice}} {{speed}} {{style}}）">
                    <textarea
                      className="pp-input pp-input-block pp-area"
                      rows={2}
                      value={editing.bodyTemplate ?? ''}
                      onChange={(e) => patchProvider(editing.id, { bodyTemplate: e.target.value })}
                    />
                  </Field>
                </>
              )}
            </>
          )}

          <div className="pp-row" style={{ justifyContent: 'space-between' }}>
            <Button small variant="primary" disabled={testing} onClick={() => void testCurrent()}>
              {testing ? '试听中…' : '试听当前语音源'}
            </Button>
            {!['native', 'openai', 'mimo'].includes(editing.id) && (
              <Button small variant="danger" onClick={() => removeProvider(editing.id)}>
                删除此源
              </Button>
            )}
          </div>
        </div>
      )}

      {/* 播放调校、高亮与文本清洗 */}
      <div className="pp-grid2">
        <Field label={`语速 (${tts.rate}x)`}>
          <input
            className="pp-range"
            type="range"
            min={0.5}
            max={2.5}
            step={0.05}
            value={tts.rate}
            onChange={(e) => app.setVoiceRate(Number(e.target.value))}
          />
        </Field>
        <Field label={`音调 (${tts.pitch})`}>
          <input
            className="pp-range"
            type="range"
            min={0.5}
            max={2.0}
            step={0.05}
            value={tts.pitch}
            onChange={(e) => patchTts({ pitch: Number(e.target.value) })}
          />
        </Field>
      </div>

      <details className="pp-voice-details">
        <summary>
          <span>高级调校：停顿 / 高亮 / 文本过滤 / 发音替换</span>
          <span className="pp-muted pp-small">展开</span>
        </summary>
        <div className="pp-stack">
          <div className="pp-grid2">
            <Field label="句间停顿 (ms)">
              <input
                className="pp-input pp-input-block"
                type="number"
                min={0}
                max={2500}
                step={50}
                value={tts.sentencePauseMs}
                onChange={(e) => patchTts({ sentencePauseMs: Number(e.target.value) || 0 })}
              />
            </Field>
            <Field label="段间停顿 (ms)">
              <input
                className="pp-input pp-input-block"
                type="number"
                min={0}
                max={4000}
                step={50}
                value={tts.paragraphPauseMs}
                onChange={(e) => patchTts({ paragraphPauseMs: Number(e.target.value) || 0 })}
              />
            </Field>
          </div>

          <Field label="朗读风格指令（MiMo / OpenAI instructions，可选）">
            <input
              className="pp-input pp-input-block"
              value={tts.style}
              onChange={(e) => patchTts({ style: e.target.value })}
              placeholder="如：像播客一样自然温和"
            />
          </Field>

          <div className="pp-grid2">
            <Field label="高亮粒度">
              <select
                className="pp-input pp-input-block"
                value={tts.highlightMode}
                onChange={(e) => patchTts({ highlightMode: e.target.value as TtsHighlightMode })}
              >
                <option value="sentence">句子级（原生叠加词级）</option>
                <option value="block">段落柔和底色</option>
                <option value="off">关闭高亮</option>
              </select>
            </Field>
            <Field label="代码块处理">
              <select
                className="pp-input pp-input-block"
                value={tts.codeBlockPolicy}
                onChange={(e) => patchTts({ codeBlockPolicy: e.target.value as TtsCodeBlockPolicy })}
              >
                <option value="announce">略过并语音提示</option>
                <option value="skip">完全静音跳过</option>
                <option value="read">全文朗读代码</option>
              </select>
            </Field>
          </div>

          <div className="pp-row">
            <span className="pp-grow pp-small">朗读时自动跟随滚动</span>
            <Toggle label="朗读自动跟滚" on={tts.autoScroll} onChange={(v) => patchTts({ autoScroll: v })} />
          </div>
          <div className="pp-row">
            <span className="pp-grow pp-small">跨消息连续播放</span>
            <Toggle label="跨消息连播" on={tts.continuous} onChange={(v) => patchTts({ continuous: v })} />
          </div>
          <div className="pp-row">
            <span className="pp-grow pp-small">点读模式（轻点任意段落直接从该句起播）</span>
            <Toggle label="点读模式" on={tts.tapToPlay} onChange={(v) => patchTts({ tapToPlay: v })} />
          </div>
          <div className="pp-row">
            <span className="pp-grow pp-small">新回复完成自动开始朗读</span>
            <Toggle label="新回复自动朗读" on={tts.autoPlayNewTurns} onChange={(v) => patchTts({ autoPlayNewTurns: v })} />
          </div>
          <div className="pp-row">
            <span className="pp-grow pp-small">连播包含用户提问（刷面试题读题推荐）</span>
            <Toggle label="包含用户提问" on={tts.includeUser} onChange={(v) => patchTts({ includeUser: v })} />
          </div>
          {tts.includeUser && (
            <Field label="用户提问专属音色（留空跟随主音色）">
              <input
                className="pp-input pp-input-block"
                value={tts.userVoice}
                onChange={(e) => patchTts({ userVoice: e.target.value.trim() })}
                placeholder="如：苏打 / alloy"
              />
            </Field>
          )}
          <div className="pp-row">
            <span className="pp-grow pp-small">跳过表格 / 过滤 [[场景图]] 标记</span>
            <div className="pp-tags-wrap">
              <button type="button" className={`pp-mini-btn${tts.skipTables ? ' on' : ''}`} onClick={() => patchTts({ skipTables: !tts.skipTables })}>
                {tts.skipTables ? '跳表格' : '读表格'}
              </button>
              <button type="button" className={`pp-mini-btn${tts.skipSceneTags ? ' on' : ''}`} onClick={() => patchTts({ skipSceneTags: !tts.skipSceneTags })}>
                {tts.skipSceneTags ? '滤场景标' : '读场景标'}
              </button>
            </div>
          </div>

          <Field label="发音替换规则（每行：旧词 => 读作词）">
            <textarea
              className="pp-input pp-input-block pp-area"
              rows={2}
              value={replDraft}
              onChange={(e) => saveReplacements(e.target.value)}
              placeholder="如：K8s => Kubernetes"
            />
          </Field>
        </div>
      </details>
    </div>
  );
}
