/**
 * Token 用量台账面板（TokenLedgerPanel）：展示每月/每日/按模型的输入输出与缓存命中统计。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { app } from '../controller.ts';
import { currentMonth, shiftMonth } from '../../core/ledger.ts';
import { TOKEN_LEDGER_NS, fmtTokens, loadMonthTokenSummary, type TokenSummary } from '../../core/token-ledger.ts';

export function TokenLedgerPanel(): React.JSX.Element {
  const kv = useMemo(
    () => ({
      get: (k: string) => app.pluginKvGet(TOKEN_LEDGER_NS, k),
      set: (k: string, v: unknown) => app.pluginKvSet(TOKEN_LEDGER_NS, k, v),
      keys: () => app.pluginKvKeys(TOKEN_LEDGER_NS),
    }),
    [],
  );
  const [month, setMonth] = useState(() => currentMonth());
  const [summary, setSummary] = useState<TokenSummary | null>(null);

  const reload = useCallback(async () => {
    setSummary(await loadMonthTokenSummary(kv, month));
  }, [kv, month]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <div className="pp-stack" data-testid="token-ledger-panel">
      <div className="pp-row">
        <button type="button" className="pp-mini-btn" onClick={() => setMonth((m) => shiftMonth(m, -1))}>上月</button>
        <strong className="pp-grow" style={{ textAlign: 'center' }}>{month} 用量台账</strong>
        <button type="button" className="pp-mini-btn" onClick={() => setMonth((m) => shiftMonth(m, 1))}>下月</button>
        <button type="button" className="pp-mini-btn" onClick={() => void reload()}>刷新</button>
      </div>

      {summary && (
        <>
          <div className="pp-stat-grid">
            <div className="pp-stat-box">
              <span className="pp-stat-lbl">总 Token</span>
              <span className="pp-stat-val">{fmtTokens(summary.totalTokens)}</span>
            </div>
            <div className="pp-stat-box">
              <span className="pp-stat-lbl">请求轮次</span>
              <span className="pp-stat-val">{summary.calls}</span>
            </div>
            <div className="pp-stat-box">
              <span className="pp-stat-lbl">缓存命中</span>
              <span className="pp-stat-val is-in">{summary.cacheHitRate}%</span>
            </div>
          </div>

          <div className="pp-card pp-row">
            <span className="pp-small">输入：{fmtTokens(summary.inputTokens)}</span>
            <span className="pp-small">输出：{fmtTokens(summary.outputTokens)}</span>
            <span className="pp-small">缓存：{fmtTokens(summary.cachedTokens)}</span>
          </div>

          <div className="pp-card-title">按模型分布</div>
          {summary.models.length === 0 ? (
            <div className="pp-card pp-muted">本月暂无对话用量记录（每轮回复后自动记账）。</div>
          ) : (
            summary.models.map((m) => {
              const pct = summary.totalTokens > 0 ? Math.round((m.total / summary.totalTokens) * 100) : 0;
              return (
                <div key={m.model} className="pp-card pp-stack">
                  <div className="pp-row">
                    <strong className="pp-ellipsis pp-grow">{m.model}</strong>
                    <span className="pp-muted pp-small">{m.calls} 次</span>
                    <strong>{fmtTokens(m.total)}</strong>
                  </div>
                  <div className="pp-bar-track">
                    <div className="pp-bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })
          )}

          {summary.days.length > 0 && (
            <>
              <div className="pp-card-title">按日明细</div>
              {summary.days.map((d) => (
                <div key={d.day} className="pp-card pp-row">
                  <strong>{d.day}</strong>
                  <span className="pp-muted pp-small pp-grow">{d.calls} 轮 · 缓存 {fmtTokens(d.cachedTokens)}</span>
                  <span className="pp-mono pp-small">{fmtTokens(d.inputTokens + d.outputTokens)}</span>
                </div>
              ))}
            </>
          )}
        </>
      )}
    </div>
  );
}
