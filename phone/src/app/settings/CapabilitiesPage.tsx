/** 设置：AI 能力开关与直出/按需(Cap)配置。专注管理交给 AI 使用的各项手机与工具能力。 */
import { useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { capEnabled, type CapExposure } from '../../core/settings.ts';
import { estimateCapSchemaCost, resolveCapExposure } from '../../core/cap-router.ts';
import { formatTokenCount } from '../../core/model-catalog.ts';
import { CAP_ICONS } from '../ToolCard.tsx';
import { Button, Icon, IconButton, Pill, Spinner } from '../ui.tsx';

const EXPOSURE_OPTIONS: Array<{ id: CapExposure; label: string; title: string }> = [
  { id: 'off', label: '关闭', title: '关闭后 AI 不可见且无法调用' },
  { id: 'cap', label: '按需', title: '不占常驻上下文，AI 需要时经 cap_help / cap_call 调用' },
  { id: 'direct', label: '直出', title: '直接集成进每轮工具定义，零发现轮次' },
];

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
  let directToolsCount = 0;
  let directTokens = 0;
  let onDemandToolsCount = 0;
  for (const c of caps) {
    if (status[c.id]?.available === false) continue;
    const mode = resolveCapExposure(settings, c.id, { forSettingsUi: true });
    if (mode === 'direct') {
      directToolsCount += c.tools.length;
      directTokens += estimateCapSchemaCost(c).tokens;
    } else if (mode === 'cap') {
      onDemandToolsCount += c.tools.length;
    }
  }
  const hasCustomExposure = Object.keys(settings.capExposure ?? {}).length > 0;

  return (
    <div className="pp-page pp-stack" data-testid="settings-capabilities-page">
      <div className="pp-row pp-page-head">
        <p className="pp-muted pp-grow">
          支持按能力配置「按需(Cap) / 直出 / 关闭」：按需能力不占常驻工具上下文，AI 经统一 Cap 总线随用随查，大幅加快思考与首字速度。
        </p>
        <IconButton label="刷新状态" onClick={() => void refresh()} disabled={refreshing}>
          {refreshing ? <Spinner size={18} /> : <Icon name="refresh" size={18} />}
        </IconButton>
      </div>

      <div className="pp-card pp-row">
        <span className="pp-cap-ic"><Icon name="spark" size={18} /></span>
        <div className="pp-grow">
          <div className="pp-card-title">
            常驻直出 {directToolsCount} 项工具（约 {formatTokenCount(directTokens)} tok）
          </div>
          <div className="pp-muted pp-small">
            按需 Cap 待命 {onDemandToolsCount} 项工具（0 常驻 Schema 开销，均可通过 cap_call 调用）
          </div>
        </div>
        {hasCustomExposure && (
          <Button small variant="soft" onClick={() => app.updateSettings({ capExposure: {} })}>
            恢复默认
          </Button>
        )}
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
          const mode = resolveCapExposure(settings, c.id, { forSettingsUi: true });
          const cost = estimateCapSchemaCost(c);
          const isComputer = c.id === 'computer';
          return (
            <div key={c.id} className={`pp-card pp-cap${(st && !st.available) || mode === 'off' ? ' is-off' : ''}`}>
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
                <div className="pp-cap-foot pp-row pp-wrap-row">
                  {st ? (
                    <Pill tone={st.available ? 'ok' : isComputer && st.detail === '未连接' ? 'neutral' : 'warn'}>
                      {st.available ? (isComputer ? st.detail : '可用') : st.detail}
                    </Pill>
                  ) : (
                    <Pill tone="neutral">检测中…</Pill>
                  )}
                  {cost.tokens > 0 && (
                    <Pill tone={mode === 'direct' ? 'ok' : 'neutral'}>
                      {mode === 'direct' ? `直出 ~${formatTokenCount(cost.tokens)} tok` : mode === 'cap' ? `按需(省 ~${formatTokenCount(cost.tokens)} tok)` : '已关闭'}
                    </Pill>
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
                <div className="pp-seg" role="radiogroup" aria-label={`${c.title}暴露方式`}>
                  {EXPOSURE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={mode === opt.id}
                      title={opt.title}
                      className={mode === opt.id ? 'is-on' : ''}
                      onClick={() => app.setCapExposure(c.id, opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <p className="pp-muted pp-small">
        当前交给 AI 的手机能力：{capCount} 项{computer ? `；电脑「${computer.name}」已连接` : '；电脑未连接'}。电脑专注模式与演播台会话会自动临时直出对应专属工具。
      </p>
    </div>
  );
}
