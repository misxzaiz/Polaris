/** 设置：AI 能力开关。专注管理交给 AI 使用的各项手机与工具能力。 */
import { useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { capEnabled } from '../../core/settings.ts';
import { CAP_ICONS } from '../ToolCard.tsx';
import { Button, Icon, IconButton, Pill, Spinner, Toggle } from '../ui.tsx';

export function CapabilitiesPage(): React.JSX.Element {
  const caps = useStore(app.store, (s) => s.caps);
  const status = useStore(app.store, (s) => s.capStatus);
  const settings = useStore(app.store, (s) => s.settings);
  const computer = useStore(app.store, (s) => s.computerInfo);
  const [refreshing, setRefreshing] = useState(false);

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
    <div className="pp-page pp-stack" data-testid="settings-capabilities-page">
      <div className="pp-row pp-page-head">
        <p className="pp-muted pp-grow">每一项能力都可以交给 AI 使用。关掉后 AI 无法调用，App 其它部分不受影响。</p>
        <IconButton label="刷新状态" onClick={() => void refresh()} disabled={refreshing}>
          {refreshing ? <Spinner size={18} /> : <Icon name="refresh" size={18} />}
        </IconButton>
      </div>

      <div className="pp-card pp-row">
        <span className="pp-cap-ic"><Icon name="link" size={18} /></span>
        <div className="pp-grow">
          <div className="pp-card-title">联网搜索、语音、高德与翻译密钥</div>
          <div className="pp-muted pp-small">所有第三方服务 Key 均已集中至「外部服务与密钥」统一管理</div>
        </div>
        <Button small variant="soft" onClick={() => app.setSection('services')}>
          去配置
        </Button>
      </div>

      <div className="pp-cap-list">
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
                  <button type="button" className="pp-link" onClick={() => app.setSection('computer')}>
                    {computer ? '管理' : '连接'}
                  </button>
                ) : c.id === 'map' ? (
                  <button type="button" className="pp-link" onClick={() => app.setSection('services')}>
                    {settings.map?.amapWebKey ? '已配' : '配高德'}
                  </button>
                ) : c.id === 'web' ? (
                  <button type="button" className="pp-link" onClick={() => app.setSection('services')}>
                    搜索源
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
