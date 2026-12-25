/**
 * ContextMeter（上下文窗口与缓存用量仪表）：
 * - 单一真理窗口分母：当前选中模型的 capabilities.maxInputTokens（绝不被 contextChars 硬锁死）；
 * - 24px SVG 进度环嵌入输入栏，达压缩阈值变警告色、>=90% 变危险色，压缩中显示旋转外弧；
 * - 点击在圆圈上方浮出详情面板（portal 到 body）：窗口占比、工具 Schema 占用、输出速率 tok/s、
 *   缓存命中率与进度条、最近轮次明细表、压缩历史折叠回看、手动「立即压缩」、自动压缩策略滑块。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { app, type SessionCtxInsight } from './controller.ts';
import { useStore } from './store.ts';
import { resolveActiveModel } from '../core/settings.ts';
import { DEFAULT_CTX_POLICY } from '../core/context-compact.ts';
import { formatTokenCount } from '../core/model-catalog.ts';
import { Button } from './ui.tsx';

const RING_R = 10;
const RING_C = 2 * Math.PI * RING_R;

function fmtPct(p: number): string {
  return `${Math.min(100, Math.max(0, Math.round(p * 100)))}%`;
}

export function ContextMeter(): React.JSX.Element {
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const sessions = useStore(app.store, (s) => s.sessions);
  const settings = useStore(app.store, (s) => s.settings);
  const ctxMap = useStore(app.store, (s) => s.ctxBySession);
  const isStreaming = useStore(app.store, (s) => (s.sessionId ? Object.prototype.hasOwnProperty.call(s.turnActivity, s.sessionId) : false));
  // 根因修复：把流式增量量化为原始数字（按 512 字符步进或真实 usage），避免每个 token 驱动 SVG 圆环重渲染
  const liveUsageTotal = useStore(app.store, (s) => {
    const t = s.sessionId ? s.turns[s.sessionId] : undefined;
    return t?.usage?.promptTokens ? t.usage.promptTokens + (t.usage.completionTokens ?? 0) : 0;
  });
  const liveEstCharsBucket = useStore(app.store, (s) => {
    const t = s.sessionId ? s.turns[s.sessionId] : undefined;
    if (!t || t.usage?.promptTokens) return 0;
    return Math.floor((t.text.length + t.reasoning.length) / 512) * 512;
  });

  const storeOpen = useStore(app.store, (s) => s.contextMeterOpen);
  const orbRef = useRef<HTMLButtonElement>(null);
  const [drawerPos, setDrawerPos] = useState<{ left: number; bottom: number; width: number; maxHeight: number } | null>(null);

  const curMeta = sessions.find((s) => s.id === sessionId);
  const resolved = useMemo(
    () => resolveActiveModel(settings, curMeta?.modelRef, curMeta?.providerId),
    [settings, curMeta?.modelRef, curMeta?.providerId],
  );

  const ctx: SessionCtxInsight = useMemo(() => {
    const stored = sessionId ? ctxMap[sessionId] : undefined;
    const windowTokens = resolved?.model.capabilities.maxInputTokens ?? stored?.window ?? 64_000;
    const policy = stored?.policy ?? settings.ctxPolicy ?? DEFAULT_CTX_POLICY;
    const baseUsed = stored?.usedTokens ?? 0;
    const liveDelta = isStreaming
      ? liveUsageTotal > 0
        ? Math.max(0, liveUsageTotal - baseUsed)
        : Math.ceil(liveEstCharsBucket * 0.45)
      : 0;
    const usedTokens = baseUsed + liveDelta;
    return {
      usedTokens,
      window: windowTokens,
      percent: windowTokens > 0 ? Math.min(1, usedTokens / windowTokens) : 0,
      toolTokens: stored?.toolTokens ?? 0,
      messages: stored?.messages ?? 0,
      compacting: stored?.compacting ?? false,
      compacted: stored?.compacted ?? false,
      exhausted: stored?.exhausted ?? false,
      compactFailed: stored?.compactFailed,
      lastUsage: stored?.lastUsage,
      history: stored?.history ?? [],
      compacts: stored?.compacts ?? [],
      cacheTotal: stored?.cacheTotal,
      lastCacheHitRate: stored?.lastCacheHitRate,
      policy,
    };
  }, [sessionId, ctxMap, resolved, settings.ctxPolicy, isStreaming, liveUsageTotal, liveEstCharsBucket]);

  const computePos = useCallback(() => {
    const el = orbRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const gap = 8;
    const width = Math.min(406, Math.max(300, window.innerWidth - 20));
    return {
      left: Math.max(10, Math.min(r.right - width + 24, window.innerWidth - width - 10)),
      bottom: Math.max(gap, window.innerHeight - r.top + gap),
      width,
      maxHeight: Math.max(240, Math.min(500, r.top - gap * 2)),
    };
  }, []);

  const openDrawer = useCallback(() => {
    setDrawerPos(computePos());
    app.setContextMeterOpen(true);
  }, [computePos]);
  const closeDrawer = useCallback(() => {
    setDrawerPos(null);
    app.setContextMeterOpen(false);
  }, []);

  useEffect(() => {
    if (storeOpen && !drawerPos) setDrawerPos(computePos());
    else if (!storeOpen && drawerPos) setDrawerPos(null);
  }, [storeOpen, drawerPos, computePos]);

  useEffect(() => {
    if (!drawerPos) return;
    const onResize = () => {
      const next = computePos();
      if (next) setDrawerPos(next);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeDrawer();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
    };
  }, [drawerPos, computePos, closeDrawer]);

  const pctNum = Math.min(100, Math.max(0, Math.round(ctx.percent * 100)));
  const tone = ctx.percent >= 0.9 ? 'danger' : ctx.percent >= ctx.policy.threshold ? 'warn' : 'ok';
  const historyRows = [...ctx.history].reverse().slice(0, 8);

  return (
    <>
      <button
        ref={orbRef}
        type="button"
        className={`pp-ctx-btn tone-${tone}${ctx.compacting ? ' is-compacting' : ''}${isStreaming ? ' is-live' : ''}`}
        aria-label={`上下文用量 ${pctNum}%`}
        title={`上下文 ${formatTokenCount(ctx.usedTokens)} / ${formatTokenCount(ctx.window)}（${pctNum}%）`}
        data-testid="context-meter"
        onClick={() => (drawerPos ? closeDrawer() : openDrawer())}
      >
        <svg className="pp-ctx-orb" width={26} height={26} viewBox="0 0 24 24" aria-hidden="true">
          <circle className="pp-ctx-track" cx="12" cy="12" r={RING_R} fill="none" strokeWidth="2.4" />
          <circle
            className="pp-ctx-ring"
            cx="12"
            cy="12"
            r={RING_R}
            fill="none"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeDasharray={RING_C}
            strokeDashoffset={RING_C * (1 - ctx.percent)}
            transform="rotate(-90 12 12)"
          />
          {ctx.compacting && (
            <circle
              cx="12"
              cy="12"
              r={RING_R}
              fill="none"
              stroke="var(--warn)"
              strokeWidth="1.6"
              strokeDasharray={`${RING_C * 0.22} ${RING_C * 0.78}`}
              strokeLinecap="round"
              className="pp-ctx-spin"
              transform="rotate(-90 12 12)"
            />
          )}
        </svg>
        <span className="pp-ctx-pct">{pctNum}</span>
      </button>

      {drawerPos &&
        createPortal(
          <>
            <div className="pp-ctx-mask" onClick={closeDrawer} aria-hidden="true" />
            <div
              className="pp-ctx-popover"
              role="dialog"
              aria-label="上下文用量详情"
              style={{
                left: drawerPos.left,
                bottom: drawerPos.bottom,
                width: drawerPos.width,
                maxHeight: drawerPos.maxHeight,
              }}
            >
              <div className="pp-ctx-pop-head">
                <strong>上下文详情</strong>
                <button type="button" className="pp-mini-btn" aria-label="关闭" onClick={closeDrawer}>
                  关闭
                </button>
              </div>

              <div className="pp-ctx-pop-body pp-stack">
                <div className="pp-ctx-summary">
                  <div className="pp-ctx-big">
                    <strong className={`tone-${tone}`}>{fmtPct(ctx.percent)}</strong>
                    <span className="pp-muted">
                      {formatTokenCount(ctx.usedTokens)} / {formatTokenCount(ctx.window)} tokens
                    </span>
                  </div>
                  <div className="pp-ctx-bar">
                    <div className={`pp-ctx-bar-fill tone-${tone}`} style={{ width: `${Math.min(100, pctNum)}%` }} />
                  </div>
                  <div className="pp-ctx-kv">
                    <div className="pp-ctx-row">
                      <span>窗口来源</span>
                      <span>{resolved ? `${resolved.model.label || resolved.model.id}（${formatTokenCount(ctx.window)}）` : '默认 64K'}</span>
                    </div>
                    <div className="pp-ctx-row">
                      <span>活跃消息 / 工具 Schema</span>
                      <span>
                        {ctx.messages} 条 · 工具 ~{formatTokenCount(ctx.toolTokens)}
                      </span>
                    </div>
                    <div className="pp-ctx-row">
                      <span>最近输出速率</span>
                      <span>{ctx.lastUsage && ctx.lastUsage.tps > 0 ? `${ctx.lastUsage.tps.toFixed(1)} tok/s` : '—'}</span>
                    </div>
                    {ctx.cacheTotal && ctx.cacheTotal.rounds > 0 && (() => {
                      const totalIn = ctx.cacheTotal.totalInput ?? (ctx.cacheTotal.cached + ctx.cacheTotal.inputWithCache);
                      const avgRate = totalIn > 0 ? Math.min(1, ctx.cacheTotal.cached / totalIn) : 0;
                      const recentRate = ctx.lastCacheHitRate !== undefined ? Math.min(1, Math.max(0, ctx.lastCacheHitRate)) : avgRate;
                      return (
                        <>
                          <div className="pp-ctx-row">
                            <span>缓存命中（最近 / 累计）</span>
                            <span>
                              {Math.round(recentRate * 100)}% / {Math.round(avgRate * 100)}% ·{' '}
                              {formatTokenCount(ctx.cacheTotal.cached)}/{formatTokenCount(totalIn)}
                            </span>
                          </div>
                          <div className="pp-ctx-cache-bar">
                            <span
                              style={{
                                width: `${Math.min(100, Math.round(avgRate * 100))}%`,
                              }}
                            />
                          </div>
                        </>
                      );
                    })()}
                    {ctx.exhausted && (
                      <div className="pp-ctx-row">
                        <span>自动压缩</span>
                        <span className="pp-field-error">已熔断（压缩无效）</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* 操作按钮：真正的摘要压缩 + 新建会话 */}
                <div className="pp-row">
                  <Button
                    small
                    variant="primary"
                    disabled={!sessionId || ctx.compacting || isStreaming}
                    onClick={() => sessionId && void app.compactSession(sessionId)}
                  >
                    {ctx.compacting ? '正在摘要压缩…' : '立即压缩上下文'}
                  </Button>
                  <Button
                    small
                    variant="soft"
                    onClick={() => {
                      closeDrawer();
                      app.newSession();
                    }}
                  >
                    新会话
                  </Button>
                </div>

                {ctx.compactFailed && <div className="pp-note pp-note-error">上次压缩失败：{ctx.compactFailed}（原历史完整保留）</div>}

                {/* 最近轮次明细表 */}
                {historyRows.length > 0 && (
                  <div className="pp-ctx-sec">
                    <div className="pp-ss-label">最近轮次</div>
                    <div className="pp-ctx-table-wrap">
                      <table className="pp-ctx-table">
                        <thead>
                          <tr>
                            <th>输入</th>
                            <th>缓存</th>
                            <th>输出</th>
                            <th>命中</th>
                            <th>速率</th>
                          </tr>
                        </thead>
                        <tbody>
                          {historyRows.map((h, i) => (
                            <tr key={`${h.at}-${i}`}>
                              <td>{formatTokenCount(h.inputTokens)}</td>
                              <td>{h.cachedTokens ? formatTokenCount(h.cachedTokens) : '—'}</td>
                              <td>{formatTokenCount(h.outputTokens)}</td>
                              <td>{h.cachedTokens && h.inputTokens > 0 ? `${Math.min(100, Math.round((h.cachedTokens / h.inputTokens) * 100))}%` : h.inputTokens > 0 ? '0%' : '—'}</td>
                              <td>{h.outputTokens > 0 ? `${h.tps.toFixed(1)}/s` : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* 压缩历史回看 */}
                {ctx.compacts.length > 0 && (
                  <div className="pp-ctx-sec">
                    <div className="pp-ss-label">压缩记录（界面历史未删，发模型时以摘要替代）</div>
                    {ctx.compacts.map((c, i) => (
                      <details key={`${c.at}-${i}`} className="pp-ctx-compact-item">
                        <summary>
                          {new Date(c.at).toLocaleTimeString()} · 压 {c.removedMessages} 条（{formatTokenCount(c.tokensBefore)} → {formatTokenCount(c.tokensAfter)}）
                        </summary>
                        <pre className="pp-pre">{c.summary}</pre>
                      </details>
                    ))}
                  </div>
                )}

                {/* 会话级自动压缩策略滑块 */}
                <div className="pp-ctx-sec">
                  <div className="pp-ss-label">压缩策略</div>
                  <label className="pp-ctx-policy-row">
                    <input
                      type="checkbox"
                      checked={ctx.policy.autoCompact}
                      onChange={(e) => void app.setSessionCtxPolicy(sessionId, { autoCompact: e.target.checked })}
                    />
                    <span>自动压缩（达阈值时自动生成交接摘要）</span>
                  </label>
                  <label className="pp-ctx-policy-row">
                    <span>触发阈值</span>
                    <input
                      type="range"
                      min={50}
                      max={95}
                      step={5}
                      disabled={!ctx.policy.autoCompact}
                      value={Math.round(ctx.policy.threshold * 100)}
                      onChange={(e) => void app.setSessionCtxPolicy(sessionId, { threshold: Number(e.target.value) / 100 })}
                    />
                    <span className="pp-ctx-val">{Math.round(ctx.policy.threshold * 100)}%</span>
                  </label>
                  <label className="pp-ctx-policy-row">
                    <span>保留最近</span>
                    <input
                      type="range"
                      min={2}
                      max={20}
                      step={1}
                      disabled={!ctx.policy.autoCompact}
                      value={ctx.policy.keepRecent}
                      onChange={(e) => void app.setSessionCtxPolicy(sessionId, { keepRecent: Number(e.target.value) })}
                    />
                    <span className="pp-ctx-val">{ctx.policy.keepRecent} 条</span>
                  </label>
                </div>
              </div>
            </div>
          </>,
          document.body,
        )}
    </>
  );
}
