/** 设置：能力。手机各项能力与「电脑」并列在这里，每项可开关。 */
import { useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { capEnabled, type WebSearchProvider } from '../../core/settings.ts';
import { CAP_ICONS } from '../ToolCard.tsx';
import { Button, Icon, IconButton, Pill, Spinner, Toggle } from '../ui.tsx';

export function CapabilitiesPage(): React.JSX.Element {
  const caps = useStore(app.store, (s) => s.caps);
  const status = useStore(app.store, (s) => s.capStatus);
  const settings = useStore(app.store, (s) => s.settings);
  const computer = useStore(app.store, (s) => s.computerInfo);
  const [refreshing, setRefreshing] = useState(false);
  const [searchTesting, setSearchTesting] = useState(false);
  const [searchTestMsg, setSearchTestMsg] = useState('');

  const ws = settings.webSearch;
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

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await app.refreshCaps();
    } finally {
      setRefreshing(false);
    }
  };

  const capCount = caps.filter((c) => c.id !== 'computer' && capEnabled(settings, c.id) && status[c.id]?.available !== false).length;

  return (
    <div className="pp-page">
      <div className="pp-row pp-page-head">
        <p className="pp-muted pp-grow">每一项能力都可以交给 AI 使用。关掉后 AI 用不了，App 的其它部分不受影响。</p>
        <IconButton label="刷新状态" onClick={() => void refresh()} disabled={refreshing}>
          {refreshing ? <Spinner size={18} /> : <Icon name="refresh" size={18} />}
        </IconButton>
      </div>

      <div className="pp-cap-list">
        <div className="pp-card pp-cap">
          <span className="pp-cap-ic">
            <Icon name="message" size={20} />
          </span>
          <div className="pp-cap-body">
            <span className="pp-card-title">对话模型</span>
            <span className="pp-muted">AI 的「大脑」，由你配置的模型服务提供</span>
            <div className="pp-cap-foot">
              <Pill tone={settings.providers.some((p) => p.id === settings.activeProvider) ? 'ok' : 'bad'}>
                {settings.providers.some((p) => p.id === settings.activeProvider) ? `使用中 · ${settings.providers.find((p) => p.id === settings.activeProvider)?.model ?? ''}` : '未配置'}
              </Pill>
            </div>
          </div>
          <button type="button" className="pp-link" onClick={() => app.openSettings('models')}>
            配置
          </button>
        </div>

        <div className="pp-card pp-cr-search-cfg">
          <div className="pp-row" style={{ marginBottom: 6 }}>
            <span className="pp-cap-ic">
              <Icon name="search" size={18} />
            </span>
            <div className="pp-grow">
              <div className="pp-card-title">联网搜索引擎（web_search & 聊天室逛网）</div>
              <div className="pp-muted pp-small">显式选择搜索源；内置免 Key 可直接用，填专业搜索 API 更稳更及时</div>
            </div>
          </div>
          <div className="pp-cr-search-grid">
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
            <div className="pp-row" style={{ gap: 8 }}>
              <Button variant="soft" onClick={() => void runSearchTest()} disabled={searchTesting}>
                {searchTesting ? '测试中…' : '测试搜索'}
              </Button>
              <Button variant="soft" onClick={() => { app.closeSettings(); app.openChatRoom(); }}>
                打开聊天室
              </Button>
            </div>
            {searchTestMsg && <div className="pp-muted pp-small">{searchTestMsg}</div>}
          </div>
        </div>

        {caps.map((c) => {
          const st = status[c.id];
          const on = capEnabled(settings, c.id);
          const isComputer = c.id === 'computer';
          return (
            <div key={c.id} className={`pp-card pp-cap${st && !st.available ? ' is-off' : ''}`}>
              <span className="pp-cap-ic">
                <Icon name={CAP_ICONS[c.id] ?? 'spark'} size={20} />
              </span>
              <div className="pp-cap-body">
                <span className="pp-card-title">{c.title}</span>
                <span className="pp-muted">{c.desc}</span>
                <div className="pp-tools-chips">
                  {c.tools.map((t) => (
                    <span key={t.name} className="pp-chip">
                      {t.label}
                    </span>
                  ))}
                </div>
                <div className="pp-cap-foot">
                  {st ? (
                    <Pill tone={st.available ? 'ok' : isComputer && st.detail === '未连接' ? 'neutral' : 'warn'}>
                      {st.available ? (isComputer ? st.detail : '可用') : st.detail}
                    </Pill>
                  ) : (
                    <Pill tone="neutral">检测中…</Pill>
                  )}
                </div>
              </div>
              <div className="pp-cap-side">
                {isComputer ? (
                  <button type="button" className="pp-link" onClick={() => app.openSettings('computer')}>
                    {computer ? '管理' : '连接'}
                  </button>
                ) : c.id === 'map' ? (
                  <button type="button" className="pp-link" onClick={() => { app.closeSettings(); app.openPanelHub('map'); }}>
                    {settings.map?.amapWebKey ? '地图' : '配高德'}
                  </button>
                ) : null}
                <Toggle on={on} onChange={(v) => app.updateSettings({ caps: { ...settings.caps, [c.id]: v } })} />
              </div>
            </div>
          );
        })}
      </div>
      <p className="pp-muted pp-small">
        当前交给 AI 的手机能力：{capCount} 项{computer ? `；电脑「${computer.name}」已连接` : '；电脑未连接'}。电脑只是其中一项——连不上时其它一切照常。
      </p>
    </div>
  );
}
