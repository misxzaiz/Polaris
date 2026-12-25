/**
 * 设置：插件（声明式 HTTP 工具 + 同源 UI 面板插件 + AI 现场热部署）。
 */
import { useRef, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { Button, IconButton, Icon, Pill } from '../ui.tsx';
import { BUILTIN_CAP_IDS } from '../../core/capabilities.ts';
import { estimateCapSchemaCost, resolveCapExposure } from '../../core/cap-router.ts';
import { formatTokenCount } from '../../core/model-catalog.ts';

export const SAMPLE_PLUGINS: Array<{ manifest: unknown; desc: string }> = [
  {
    desc: '查两种货币之间的汇率（免费汇率 API）',
    manifest: {
      id: 'rate',
      name: '汇率',
      version: '1.0.0',
      tools: [
        {
          name: 'query',
          label: '查汇率',
          description: '查询两种货币之间的当前汇率，例如 100 美元等于多少人民币。返回 {rate: 数值}。',
          parameters: {
            type: 'object',
            properties: {
              from: { type: 'string', description: '源货币代码，如 USD、CNY' },
              to: { type: 'string', description: '目标货币代码，如 CNY、USD' },
            },
            required: ['from', 'to'],
          },
          http: {
            url: 'https://open.er-api.com/v6/latest/{from}',
            method: 'GET',
            pick: 'rates.{to}',
          },
        },
      ],
    },
  },
  {
    desc: '把一个金额按最新汇率换算成另一种货币',
    manifest: {
      id: 'convert',
      name: '货币换算',
      version: '1.0.0',
      tools: [
        {
          name: 'convert',
          label: '货币换算',
          description: '把一个金额从一种货币换算成另一种（先查汇率再乘金额）。amount 是数字。',
          parameters: {
            type: 'object',
            properties: {
              amount: { type: 'number', description: '金额' },
              from: { type: 'string', description: '源货币代码' },
              to: { type: 'string', description: '目标货币代码' },
            },
            required: ['amount', 'from', 'to'],
          },
          summaryArg: 'amount',
          http: {
            url: 'https://open.er-api.com/v6/latest/{from}',
            method: 'GET',
            pick: 'rates.{to}',
          },
        },
      ],
    },
  },
];

export function PluginsPage(): React.JSX.Element {
  const caps = useStore(app.store, (s) => s.caps);
  const capStatus = useStore(app.store, (s) => s.capStatus);
  const plugins = useStore(app.store, (s) => s.plugins);
  const settings = useStore(app.store, (s) => s.settings);
  const [paste, setPaste] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [urlBusy, setUrlBusy] = useState(false);
  const [hostInput, setHostInput] = useState('');
  const [secKey, setSecKey] = useState('');
  const [secVal, setSecVal] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const pluginCaps = caps.filter((c) => !BUILTIN_CAP_IDS.has(c.id));
  const pluginById = new Map(plugins.map((p) => [p.id, p] as const));

  const install = (m: unknown): void => {
    const rawStr = typeof m === 'string' ? m : JSON.stringify(m);
    const parsed = typeof m === 'string' ? (() => { try { return JSON.parse(m); } catch { return null; } })() : m;
    if (parsed && typeof parsed === 'object' && (parsed as { format?: string }).format === 'polaris-phone-plugin-bundle') {
      void app.importPluginBundle(rawStr).then((r) => {
        setMsg(r.ok ? { kind: 'ok', text: `已导入插件包「${r.manifest?.name}」v${r.manifest?.version}` } : { kind: 'bad', text: r.error ?? '导入失败' });
        if (r.ok) setPaste('');
      });
      return;
    }
    const r = app.installPlugin(m);
    setMsg(r.ok ? { kind: 'ok', text: `已安装「${r.manifest?.name}」v${r.manifest?.version}` } : { kind: 'bad', text: r.error ?? '安装失败' });
    if (r.ok) setPaste('');
  };

  const exportOne = async (id: string, includeData = false): Promise<void> => {
    try {
      const bundleText = await app.exportPluginBundle(id, { includeData });
      const blob = new Blob([bundleText], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${id}${includeData ? '-with-data' : ''}.polaris-plugin.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMsg({ kind: 'ok', text: `已导出插件包 ${id}${includeData ? '（含数据备份）' : ''}` });
    } catch (e) {
      setMsg({ kind: 'bad', text: app.errorText(e) });
    }
  };

  const installUrl = async (): Promise<void> => {
    if (!urlInput.trim() || urlBusy) return;
    setUrlBusy(true);
    try {
      const r = await app.installPluginFromUrl(urlInput.trim());
      if (r.ok) {
        setMsg({ kind: 'ok', text: `已从 URL 安装 ${r.count} 个插件：${(r.names ?? []).join('、')}` });
        setUrlInput('');
      } else {
        setMsg({ kind: 'bad', text: r.error ?? 'URL 安装失败' });
      }
    } finally {
      setUrlBusy(false);
    }
  };

  const onImportFile = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    void f.text().then((txt) => install(txt)).catch(() => setMsg({ kind: 'bad', text: '读取插件文件失败' }));
  };

  const addTrustedHost = (): void => {
    const h = hostInput.trim().toLowerCase();
    if (!h) return;
    if (!settings.trustedLocalHosts.includes(h)) {
      app.updateSettings({ trustedLocalHosts: [...settings.trustedLocalHosts, h] });
    }
    setHostInput('');
  };

  const saveSecret = (): void => {
    const k = secKey.trim();
    if (!k) return;
    app.updateSettings({ pluginSecrets: { ...settings.pluginSecrets, [k]: secVal } });
    setSecKey('');
    setSecVal('');
    setMsg({ kind: 'ok', text: `已保存插件密钥「${k}」（工具模板中用 {secret.${k}} 引用）` });
  };

  return (
    <div className="pp-page pp-stack">
      <div className="pp-card pp-row">
        <div className="pp-grow">
          <div className="pp-card-title">AI 现场热部署插件</div>
          <div className="pp-muted pp-small">
            直接对 AI 说「帮我热部署一个记账/待办/天气插件」，AI 可调用 plugin_deploy 写入工具与交互面板，免重启即用。
          </div>
        </div>
        <Button
          small
          variant="primary"
          onClick={() => {
            app.closeSettings();
            window.dispatchEvent(new CustomEvent('polaris:ask', { detail: '请帮我用 plugin_deploy 热部署一个带独立交互面板的插件：' }));
          }}
        >
          让 AI 开发
        </Button>
      </div>

      {msg && <div className={`pp-note ${msg.kind === 'bad' ? 'pp-note-error' : 'pp-note-ok'}`}>{msg.text}</div>}

      {pluginCaps.length === 0 && <div className="pp-card pp-muted">还没有安装外部插件。地图与 HTML 预览已升级为内建工作台面板，点主屏右上角即可打开。</div>}
      {pluginCaps.map((c) => {
        const man = pluginById.get(c.id);
        const disabled = man?.enabled === false;
        const exposure = resolveCapExposure(settings, c.id, { forSettingsUi: true });
        const cost = estimateCapSchemaCost(c);
        return (
          <div key={c.id} className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow pp-min0">
                <div className="pp-card-title pp-ellipsis">
                  {man?.emoji ? `${man.emoji} ` : ''}
                  {c.title}
                </div>
                <div className="pp-muted pp-small">
                  {c.desc}
                  {man?.source === 'import' ? ' · 外部导入' : ''}
                  {cost.tokens > 0 ? ` · ~${formatTokenCount(cost.tokens)} tok` : ''}
                </div>
              </div>
              <Pill tone={disabled || capStatus[c.id]?.available === false ? 'warn' : 'ok'}>
                {disabled ? '已停用' : capStatus[c.id]?.available === false ? '不可用' : exposure === 'direct' ? '直出' : '按需 Cap'}
              </Pill>
            </div>
            <div className="pp-row pp-wrap-row">
              {man?.uiPath && (
                <Button small variant="soft" onClick={() => { app.closeSettings(); app.openPanelHub(`plugin:${c.id}`); }}>
                  打开面板
                </Button>
              )}
              <Button small variant="soft" onClick={() => app.setPluginEnabled(c.id, disabled)}>
                {disabled ? '启用' : '停用'}
              </Button>
              {!disabled && c.tools.length > 0 && (
                <div className="pp-seg" role="radiogroup" aria-label={`插件 ${c.title} 工具集成方式`}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={exposure !== 'direct'}
                    title="按需经 Cap 总线调用，不占常驻上下文"
                    className={exposure !== 'direct' ? 'is-on' : ''}
                    onClick={() => app.setCapExposure(c.id, 'cap')}
                  >
                    按需
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={exposure === 'direct'}
                    title="直接集成进每轮工具定义"
                    className={exposure === 'direct' ? 'is-on' : ''}
                    onClick={() => app.setCapExposure(c.id, 'direct')}
                  >
                    直出
                  </button>
                </div>
              )}
              <Button small variant="soft" onClick={() => void exportOne(c.id, false)}>
                导出包
              </Button>
              <Button small variant="soft" onClick={() => void exportOne(c.id, true)}>
                含数据备份
              </Button>
              <span className="pp-grow" />
              <IconButton
                label={`卸载插件 ${c.title}`}
                onClick={async () => {
                  const ok = await app.openSandboxConfirm({
                    title: `卸载插件「${c.title}」？`,
                    message: '卸载将移除插件界面与工具，本地数据默认保留（重装同 ID 可恢复）。',
                    confirmLabel: '卸载',
                  });
                  if (ok) app.uninstallPlugin(c.id);
                }}
              >
                <Icon name="trash" size={16} />
              </IconButton>
            </div>
            {man?.permissions && man.permissions.length > 0 && (
              <div className="pp-tools-chips">
                {man.permissions.map((perm) => (
                  <span key={perm} className="pp-chip">
                    <span className="pp-chip-text">权限:{perm}</span>
                  </span>
                ))}
              </div>
            )}
            {(man?.tools?.length ?? 0) > 0 && (
              <div className="pp-tools-chips">
                {(man?.tools ?? []).map((t) => {
                  const kindTag = t.storage ? '数据' : t.panelAction ? '面板' : t.openView ? '视图' : 'HTTP';
                  return (
                    <span key={t.name} className="pp-chip">
                      <span className="pp-chip-text">
                        [{kindTag}] {t.label}
                      </span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      <div className="pp-card pp-stack">
        <div className="pp-card-title">从 URL / 本地文件安装</div>
        <div className="pp-row">
          <input className="pp-input pp-grow" value={urlInput} onChange={(e) => setUrlInput(e.target.value)} placeholder="https://... 或 http://192.168.1.10:8080/..." />
          <Button small variant="primary" disabled={!urlInput.trim() || urlBusy} onClick={() => void installUrl()}>
            {urlBusy ? '拉取中…' : '拉取安装'}
          </Button>
        </div>
        <div className="pp-row">
          <Button small variant="soft" onClick={() => fileRef.current?.click()}>
            导入本地 JSON 插件文件
          </Button>
          <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={onImportFile} />
        </div>
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">受信任局域网白名单（接入局域网自建 / 家庭服务）</div>
        <p className="pp-muted">默认禁止插件访问内网以防 SSRF；把你的电脑 IP 或网段（如 192.168.1.*）加入这里即可放行。</p>
        <div className="pp-row">
          <input className="pp-input pp-grow" value={hostInput} onChange={(e) => setHostInput(e.target.value)} placeholder="例：192.168.1.*" />
          <Button small variant="soft" disabled={!hostInput.trim()} onClick={addTrustedHost}>
            添加
          </Button>
        </div>
        {settings.trustedLocalHosts.length > 0 && (
          <div className="pp-tools-chips">
            {settings.trustedLocalHosts.map((h) => (
              <span key={h} className="pp-chip">
                <span className="pp-chip-text">{h}</span>
                <button
                  type="button"
                  className="pp-tag-del"
                  onClick={() => app.updateSettings({ trustedLocalHosts: settings.trustedLocalHosts.filter((x) => x !== h) })}
                >
                  删
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">插件密钥独立托管</div>
        <p className="pp-muted">密钥不写进插件 JSON，在模板中写 {'{secret.名称}'} 自动注入，备份默认脱敏。</p>
        <div className="pp-row">
          <input className="pp-input pp-grow" value={secKey} onChange={(e) => setSecKey(e.target.value)} placeholder="密钥名" />
          <input className="pp-input pp-grow" type="password" value={secVal} onChange={(e) => setSecVal(e.target.value)} placeholder="密钥值" />
          <Button small variant="soft" disabled={!secKey.trim()} onClick={saveSecret}>
            保存
          </Button>
        </div>
        {Object.keys(settings.pluginSecrets).length > 0 && (
          <div className="pp-tools-chips">
            {Object.keys(settings.pluginSecrets).map((k) => (
              <span key={k} className="pp-chip">
                <span className="pp-chip-text">{k}</span>
                <button
                  type="button"
                  className="pp-tag-del"
                  onClick={() => {
                    const next = { ...settings.pluginSecrets };
                    delete next[k];
                    app.updateSettings({ pluginSecrets: next });
                  }}
                >
                  删
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">示例插件</div>
        {SAMPLE_PLUGINS.map((s) => (
          <div key={(s.manifest as { id: string }).id} className="pp-row">
            <div className="pp-grow">
              <div className="pp-card-title">{(s.manifest as { name: string }).name}</div>
              <div className="pp-muted">{s.desc}</div>
            </div>
            <Button small variant="soft" onClick={() => install(s.manifest)}>
              安装
            </Button>
          </div>
        ))}
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">从 JSON 安装</div>
        <textarea
          className="pp-input pp-input-block pp-area"
          rows={5}
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          placeholder='{"id":"mytool","name":"我的工具","version":"1.0.0","tools":[…]}'
          aria-label="插件 JSON"
        />
        <Button variant="primary" disabled={!paste.trim()} onClick={() => install(paste)}>
          安装插件
        </Button>
      </div>
    </div>
  );
}
