/** 设置：外部服务与密钥一站中心（联网搜索、语音 STT、高德地图、百度翻译、Supabase 同步）。 */
import { useEffect, useState } from 'react';
import { app, type SpeechEngineInfo } from '../controller.ts';
import { useStore } from '../store.ts';
import { DEFAULT_STT, type SttConfig, type TranslateEngineMode, type TranslatePageMode, type WebSearchProvider } from '../../core/settings.ts';
import { STT_PRESETS } from '../../core/stt.ts';
import { testAmapKey } from '../../core/self-ops.ts';
import { TRANSLATE_LANGS, TRANSLATE_NS, type BaiduTranslateConfig } from '../../core/translate.ts';
import { Button, Field, Icon, Pill, Toggle } from '../ui.tsx';
import { VoiceSettingsCard } from './VoiceSettingsCard.tsx';

const PERSONAL_HUB_NS = 'personal-hub';

interface SupabaseCfg {
  url: string;
  anonKey: string;
  table: string;
}

export function ServicesPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const ws = settings.webSearch;
  const mapCfg = settings.map;

  const [searchTesting, setSearchTesting] = useState(false);
  const [searchTestMsg, setSearchTestMsg] = useState('');
  const [speechInfo, setSpeechInfo] = useState<SpeechEngineInfo | null>(null);
  const [amapTesting, setAmapTesting] = useState(false);
  const [amapTest, setAmapTest] = useState<{ ok: boolean; text: string } | null>(null);

  const [baiduAppId, setBaiduAppId] = useState('');
  const [baiduSecret, setBaiduSecret] = useState('');
  const [sbUrl, setSbUrl] = useState('');
  const [sbKey, setSbKey] = useState('');
  const [sbTable, setSbTable] = useState('links');

  useEffect(() => {
    void app.getSpeechInfo().then((info) => {
      if (info) setSpeechInfo(info);
    });
    void app.pluginKvGet(TRANSLATE_NS, 'baiduConfig').then((raw) => {
      const c = raw as Partial<BaiduTranslateConfig> | undefined;
      if (c) {
        setBaiduAppId(c.appId ?? '');
        setBaiduSecret(c.secretKey ?? '');
      }
    });
    void app.pluginKvGet(PERSONAL_HUB_NS, 'supabaseConfig').then((raw) => {
      const c = raw as Partial<SupabaseCfg> | undefined;
      if (c) {
        setSbUrl(c.url ?? '');
        setSbKey(c.anonKey ?? '');
        setSbTable(c.table || 'links');
      }
    });
  }, []);

  const needSearchKey = ws.provider === 'tavily' || ws.provider === 'bocha' || ws.provider === 'serper';
  const needSearchUrl = ws.provider === 'searxng';

  const runSearchTest = async (): Promise<void> => {
    setSearchTesting(true);
    setSearchTestMsg('');
    try {
      const r = await app.testWebSearchConfig();
      if (r.ok) {
        setSearchTestMsg(
          r.items.length
            ? `搜索正常（命中 ${r.items.length} 条）：${r.items[0].title}`
            : '请求成功但未解析到结果，可切换搜索源或填写 API Key',
        );
      } else {
        setSearchTestMsg(`测试失败：${r.error || '未知错误'}`);
      }
    } finally {
      setSearchTesting(false);
    }
  };

  const runAmapTest = async (): Promise<void> => {
    if (!mapCfg.amapWebKey.trim() || amapTesting) return;
    setAmapTesting(true);
    setAmapTest(null);
    try {
      const hostProxy = {
        bridge: { relay: (req: Parameters<typeof app.relay>[0]) => app.relay(req) },
        getSettings: () => app.state.settings,
      };
      const r = await testAmapKey(hostProxy, mapCfg.amapWebKey);
      setAmapTest({ ok: r.ok, text: r.message });
      app.toast(r.message, r.ok ? 'info' : 'error');
    } finally {
      setAmapTesting(false);
    }
  };

  const saveBaidu = async (): Promise<void> => {
    await app.pluginKvSet(TRANSLATE_NS, 'baiduConfig', {
      appId: baiduAppId.trim(),
      secretKey: baiduSecret.trim(),
    });
    app.toast('百度翻译配置已保存（留空则走当前大模型翻译）', 'info');
  };

  const saveSupabase = async (): Promise<void> => {
    await app.pluginKvSet(PERSONAL_HUB_NS, 'supabaseConfig', {
      url: sbUrl.trim().replace(/\/+$/, ''),
      anonKey: sbKey.trim(),
      table: sbTable.trim() || 'links',
    });
    app.toast('Supabase 同步配置已保存', 'info');
  };

  return (
    <div className="pp-page pp-stack" data-testid="settings-services-page">
      <p className="pp-muted pp-small">
        所有第三方服务与 API Key 集中在此管理，仅保存在本机且导出备份默认脱敏；在对应面板内修改也会实时同步。
      </p>

      {/* 1. 联网搜索引擎 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <span className="pp-cap-ic"><Icon name="search" size={18} /></span>
          <div className="pp-grow">
            <div className="pp-card-title">联网搜索引擎</div>
            <div className="pp-muted pp-small">web_search 与聊天室逛网共用；内置免 Key 可直接用</div>
          </div>
          <Pill tone="ok">{needSearchKey && !ws.apiKey ? '待填 Key' : '就绪'}</Pill>
        </div>
        <select
          className="pp-input pp-input-block"
          aria-label="联网搜索引擎"
          value={ws.provider}
          onChange={(e) => app.updateSettings({ webSearch: { ...ws, provider: e.target.value as WebSearchProvider } })}
        >
          <option value="builtin_so">内置 360 中文搜索（免 Key · 推荐）</option>
          <option value="builtin_bing">内置 Bing CN（免 Key）</option>
          <option value="builtin_baidu">内置百度网页（免 Key）</option>
          <option value="bocha">博查 Bocha API（中文强）</option>
          <option value="tavily">Tavily Search API</option>
          <option value="serper">Serper (Google) API</option>
          <option value="searxng">自建 SearXNG</option>
        </select>
        {(needSearchKey || ws.provider === 'searxng') && (
          <input
            className="pp-input pp-input-block"
            type="password"
            placeholder={needSearchKey ? 'API Key（必填）' : '可选 Bearer Token'}
            value={ws.apiKey}
            onChange={(e) => app.updateSettings({ webSearch: { ...ws, apiKey: e.target.value.trim() } })}
          />
        )}
        {(needSearchUrl || needSearchKey) && (
          <input
            className="pp-input pp-input-block"
            placeholder={needSearchUrl ? 'SearXNG 地址，如 https://search.example.com' : '可选自定义接口地址（留空用官方）'}
            value={ws.baseUrl}
            onChange={(e) => app.updateSettings({ webSearch: { ...ws, baseUrl: e.target.value.trim() } })}
          />
        )}
        <div className="pp-row">
          <Button small variant="soft" onClick={() => void runSearchTest()} disabled={searchTesting}>
            {searchTesting ? '测试中…' : '测试搜索'}
          </Button>
          {searchTestMsg && <span className="pp-muted pp-small pp-grow">{searchTestMsg}</span>}
        </div>
      </div>

      {/* 2. 语音输入 STT */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <span className="pp-cap-ic"><Icon name="mic" size={18} /></span>
          <div className="pp-grow">
            <div className="pp-card-title">语音输入（STT 音频转写）</div>
            <div className="pp-muted pp-small">配置 STT 接口后使用自带录音直连转写，可彻底绕开国产系统语音引擎报错</div>
          </div>
          <Pill tone={settings.stt.baseUrl ? 'ok' : 'neutral'}>{settings.stt.baseUrl ? '接口转写' : '系统识别'}</Pill>
        </div>
        {speechInfo && (
          <div className="pp-note pp-small pp-stack" style={{ gap: 6 }}>
            <div>
              麦克风：{speechInfo.micPermission ? '已授权' : '未授权'} · 端侧离线：{speechInfo.onDeviceAvailable ? '可用' : '不可用'} · 系统引擎：{speechInfo.defaultActivityPackage || '无'}
              {speechInfo.isXiaomiEngine && '（检测到小米语音引擎限制，建议配置下方免费 SenseVoice STT）'}
            </div>
            <div className="pp-dock-pos-row">
              <button type="button" className="pp-mini-btn" onClick={() => void app.openSpeechEngineSettings('engine_app')}>
                系统语音权限页
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => void app.openSpeechEngineSettings('voice_input')}>
                切换系统引擎
              </button>
              <button type="button" className="pp-mini-btn" onClick={() => void app.getSpeechInfo().then((i) => i && setSpeechInfo(i))}>
                刷新诊断
              </button>
            </div>
          </div>
        )}
        <div className="pp-seg">
          {([
            ['auto', '自动（优先接口）'],
            ['api', '仅 STT 接口'],
            ['system', '仅系统识别'],
          ] as Array<[SttConfig['mode'], string]>).map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={settings.stt.mode === m ? 'is-on' : ''}
              onClick={() => app.updateSettings({ stt: { ...settings.stt, mode: m } })}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="pp-tags-wrap">
          {STT_PRESETS.map((p) => (
            <button
              key={p.name}
              type="button"
              className="pp-mini-btn"
              title={p.hint}
              onClick={() => app.updateSettings({ stt: { ...settings.stt, baseUrl: p.baseUrl, model: p.model } })}
            >
              {p.name}
            </button>
          ))}
        </div>
        <Field label="STT 接口地址（baseUrl）" hint="如 https://api.siliconflow.cn/v1 或本地 Whisper">
          <input
            className="pp-input pp-input-block"
            value={settings.stt.baseUrl}
            onChange={(e) => app.updateSettings({ stt: { ...settings.stt, baseUrl: e.target.value.trim() } })}
            placeholder="留空则回退系统语音识别"
          />
        </Field>
        <div className="pp-grid2">
          <Field label="转写模型">
            <input
              className="pp-input pp-input-block"
              value={settings.stt.model}
              onChange={(e) => app.updateSettings({ stt: { ...settings.stt, model: e.target.value.trim() || DEFAULT_STT.model } })}
              placeholder="FunAudioLLM/SenseVoiceSmall"
            />
          </Field>
          <Field label="语言代码">
            <input
              className="pp-input pp-input-block"
              value={settings.stt.language}
              onChange={(e) => app.updateSettings({ stt: { ...settings.stt, language: e.target.value.trim() || 'zh' } })}
              placeholder="zh"
            />
          </Field>
        </div>
        <Field label="STT API Key（本地 Whisper 可留空）">
          <input
            className="pp-input pp-input-block"
            type="password"
            value={settings.stt.apiKey}
            onChange={(e) => app.updateSettings({ stt: { ...settings.stt, apiKey: e.target.value.trim() } })}
            placeholder="sk-..."
          />
        </Field>
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-small"><strong>录音时实时预览文字</strong></div>
            <div className="pp-muted pp-small">长按或录音说话时边录边显示转写内容（按需切片，静音自动跳过）</div>
          </div>
          <Toggle
            label="录音实时预览文字"
            on={settings.stt.livePreview}
            onChange={(v) => app.updateSettings({ stt: { ...settings.stt, livePreview: v } })}
          />
        </div>
      </div>

      {/* 2.5 语音朗读与外部 TTS 服务 */}
      <VoiceSettingsCard />

      {/* 3. 高德地图 Web 服务 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <span className="pp-cap-ic"><Icon name="map" size={18} /></span>
          <div className="pp-grow">
            <div className="pp-card-title">高德地图 Web 服务</div>
            <div className="pp-muted pp-small">国内精准地点搜索、地铁换乘与实况天气（需申请 Web 服务 Key）</div>
          </div>
          <Pill tone={mapCfg.amapWebKey ? 'ok' : 'neutral'}>{mapCfg.amapWebKey ? '已配置' : '未配置'}</Pill>
        </div>
        <div className="pp-grid2">
          <Field label="默认城市">
            <input
              className="pp-input pp-input-block"
              value={mapCfg.transitCity}
              onChange={(e) => app.updateSettings({ map: { ...mapCfg, transitCity: e.target.value } })}
              placeholder="深圳 / 上海 / 北京"
            />
          </Field>
          <Field label="高德 Web 服务 Key">
            <input
              className="pp-input pp-input-block"
              type="password"
              value={mapCfg.amapWebKey}
              onChange={(e) => {
                setAmapTest(null);
                app.updateSettings({
                  map: {
                    ...mapCfg,
                    amapWebKey: e.target.value.trim(),
                    provider: mapCfg.provider === 'osm' ? 'amap' : mapCfg.provider,
                  },
                });
              }}
              placeholder="32 位 Key"
            />
          </Field>
        </div>
        <div className="pp-row">
          <Button small variant="soft" disabled={amapTesting || !mapCfg.amapWebKey.trim()} onClick={() => void runAmapTest()}>
            {amapTesting ? '测试中…' : '测试高德 Key'}
          </Button>
          <button type="button" className="pp-mini-btn" onClick={() => { app.closeSettings(); app.openPanelHub('map'); }}>
            打开地图面板
          </button>
        </div>
        {amapTest && <div className={`pp-note ${amapTest.ok ? 'pp-note-ok' : 'pp-note-error'}`}>{amapTest.text}</div>}
      </div>

      {/* 4. 多语翻译偏好与百度翻译 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <span className="pp-cap-ic"><Icon name="globe" size={18} /></span>
          <div className="pp-grow">
            <div className="pp-card-title">多语翻译与百度 API</div>
            <div className="pp-muted pp-small">默认目标语、划词翻译、整页模式与可选百度 Key（留空走大模型直译）</div>
          </div>
          <Pill tone={baiduAppId && baiduSecret ? 'ok' : 'neutral'}>{baiduAppId && baiduSecret ? '百度已配' : '走大模型'}</Pill>
        </div>
        <div className="pp-grid2">
          <Field label="默认目标语言">
            <select
              className="pp-input pp-input-block"
              value={settings.translate.defaultTarget}
              onChange={(e) => app.updateSettings({ translate: { ...settings.translate, defaultTarget: e.target.value } })}
            >
              {TRANSLATE_LANGS.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.code === 'auto' ? '自动中英互译' : l.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="翻译引擎">
            <select
              className="pp-input pp-input-block"
              value={settings.translate.engine}
              onChange={(e) =>
                app.updateSettings({ translate: { ...settings.translate, engine: e.target.value as TranslateEngineMode } })
              }
            >
              <option value="auto">自动（优先百度）</option>
              <option value="llm">仅大模型</option>
              <option value="baidu">仅百度 API</option>
            </select>
          </Field>
        </div>
        <Field label="整页翻译展示方式">
          <div className="pp-seg">
            {([
              ['bilingual', '双语对照'],
              ['replace', '替换为译文'],
            ] as Array<[TranslatePageMode, string]>).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={settings.translate.pageMode === id ? 'is-on' : ''}
                onClick={() => app.updateSettings({ translate: { ...settings.translate, pageMode: id } })}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
        <div className="pp-row">
          <span className="pp-grow pp-small">应用内划词自动浮出「译」胶囊</span>
          <Toggle
            label="划词浮标"
            on={settings.translate.selectionPopup}
            onChange={(v) => app.updateSettings({ translate: { ...settings.translate, selectionPopup: v } })}
          />
        </div>
        <div className="pp-grid2">
          <Field label="百度 AppID">
            <input
              className="pp-input pp-input-block"
              value={baiduAppId}
              onChange={(e) => setBaiduAppId(e.target.value)}
              placeholder="留空走大模型"
            />
          </Field>
          <Field label="百度密钥">
            <input
              className="pp-input pp-input-block"
              type="password"
              value={baiduSecret}
              onChange={(e) => setBaiduSecret(e.target.value)}
              placeholder="Secret Key"
            />
          </Field>
        </div>
        <div className="pp-row">
          <Button small variant="soft" onClick={() => void saveBaidu()}>
            保存百度配置
          </Button>
          <button type="button" className="pp-mini-btn" onClick={() => { app.closeSettings(); app.openPanelHub('translate'); }}>
            打开翻译面板
          </button>
        </div>
      </div>

      {/* 5. 个人空间 Supabase 同步 */}
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <span className="pp-cap-ic"><Icon name="folder" size={18} /></span>
          <div className="pp-grow">
            <div className="pp-card-title">个人空间 Supabase 同步（可选）</div>
            <div className="pp-muted pp-small">把云端书签同步到手机「个人空间」离线查看</div>
          </div>
          <Pill tone={sbUrl && sbKey ? 'ok' : 'neutral'}>{sbUrl && sbKey ? '已配置' : '纯本地'}</Pill>
        </div>
        <Field label="Supabase URL">
          <input
            className="pp-input pp-input-block"
            value={sbUrl}
            onChange={(e) => setSbUrl(e.target.value)}
            placeholder="https://xxxx.supabase.co"
          />
        </Field>
        <div className="pp-grid2">
          <Field label="Anon Key">
            <input
              className="pp-input pp-input-block"
              type="password"
              value={sbKey}
              onChange={(e) => setSbKey(e.target.value)}
              placeholder="eyJ..."
            />
          </Field>
          <Field label="表名">
            <input
              className="pp-input pp-input-block"
              value={sbTable}
              onChange={(e) => setSbTable(e.target.value)}
              placeholder="links"
            />
          </Field>
        </div>
        <div className="pp-row">
          <Button small variant="soft" onClick={() => void saveSupabase()}>
            保存同步配置
          </Button>
        </div>
      </div>

      {/* 其他密钥直达 */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">其他独立凭据</div>
        <div className="pp-dock-pos-row">
          <button type="button" className="pp-mini-btn" onClick={() => app.setSection('models')}>
            对话 / 识图 / 画图模型
          </button>
          <button type="button" className="pp-mini-btn" onClick={() => app.setSection('plugins')}>
            插件密钥托管
          </button>
          <button type="button" className="pp-mini-btn" onClick={() => app.setSection('computer')}>
            电脑伴生令牌
          </button>
        </div>
      </div>
    </div>
  );
}
