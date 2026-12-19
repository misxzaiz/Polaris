/**
 * 连接中蒙板组件
 *
 * 连接中时显示增强动画（双圈 spinner + 动态文字轮播 + 消息条 + 进度条），
 * 鉴权时显示 Token 输入界面。
 * 引擎不可用不再阻塞界面，用户可进入 App 后在设置中配置。
 */

import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfigStore } from '@/stores';
import { Button } from './index';

export function ConnectingOverlay() {
  const { t } = useTranslation('common');
  const connectionState = useConfigStore((s) => s.connectionState);
  const submitToken = useConfigStore((s) => s.submitToken);
  const initPhase = useConfigStore((s) => s.initPhase);
  const loading = useConfigStore((s) => s.loading);
  const authError = useConfigStore((s) => s.error);
  const [tokenInput, setTokenInput] = useState('');
  // 前向进度条（只增不减）：进度条提供环境动效，真实进度由 initPhase 文案承载
  const [progress, setProgress] = useState(8);

  // 连接中时启动文字轮播
  const isConnecting = connectionState === 'connecting';

  useEffect(() => {
    if (!isConnecting) {
      return;
    }

    // 前向进度条：每 800ms 推进，增量递减
    const progressTimer = setInterval(() => {
      setProgress((prev) => {
        const maxProgress = 95;
        const remaining = maxProgress - prev;
        if (remaining < 0.5) return prev;
        const step = Math.max(0.5, remaining * 0.12);
        return Math.min(maxProgress, prev + step);
      });
    }, 800);

    return () => {
      clearInterval(progressTimer);
    };
  }, [isConnecting]);

  const handleTokenSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (loading || !tokenInput.trim()) return;
    await submitToken(tokenInput.trim());
  };

  // ========== 连接中：增强动画 ==========
  if (isConnecting) {
    return (
      <div className="fixed inset-0 bg-background-base flex items-center justify-center z-modal">
        <div className="w-[360px] flex flex-col items-center gap-7">

          {/* 增强 spinner：双圈反向旋转 + 中心光晕 */}
          <div className="relative w-[72px] h-[72px]">
            {/* 背景圈 */}
            <div className="absolute inset-0 border-[3px] border-border-subtle rounded-full" />
            {/* 主旋转弧（蓝紫渐变） */}
            <div className="absolute inset-0 border-[3px] border-transparent border-t-primary border-r-accent-ai rounded-full"
              style={{ animation: 'polaris-spin 1.2s cubic-bezier(0.4, 0, 0.2, 1) infinite' }} />
            {/* 内圈反向旋转 */}
            <div className="absolute inset-[4px] border-[2px] border-transparent border-b-primary/30 border-l-accent-ai/30 rounded-full"
              style={{ animation: 'polaris-spin-rev 2s linear infinite' }} />
            {/* 中心光晕 */}
            <div className="absolute top-1/2 left-1/2 w-2 h-2 -mt-1 -ml-1 rounded-full bg-primary"
              style={{ animation: 'polaris-glow 1.5s ease-in-out infinite' }} />
          </div>

          {/* 动态标题 */}
          <div className="text-center">
            <h2 className="text-lg font-semibold text-text-primary min-h-[28px]">
              {t('connection.connectingTitle')}
            </h2>
            <div className="flex items-center justify-center gap-1 mt-2 text-sm text-text-secondary min-h-[20px]">
              <span>{initPhase}</span>
              <span className="inline-flex gap-0.5">
                <span className="w-1 h-1 rounded-full bg-primary/60" style={{ animation: 'polaris-blink 1.2s infinite' }} />
                <span className="w-1 h-1 rounded-full bg-primary/60" style={{ animation: 'polaris-blink 1.2s infinite 0.2s' }} />
                <span className="w-1 h-1 rounded-full bg-primary/60" style={{ animation: 'polaris-blink 1.2s infinite 0.4s' }} />
              </span>
            </div>
          </div>

          {/* 消息条：显示真实阶段 */}
          <div className="w-full h-9 bg-background-surface/50 border border-border-subtle rounded-lg flex items-center justify-center">
            <span className="text-xs text-text-muted">
              · {initPhase}
            </span>
          </div>

          {/* 前向进度条：只增不减 */}
          <div className="w-full flex items-center gap-2">
            <div className="flex-1 h-[2px] bg-border-subtle rounded-full overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-primary to-accent-ai"
                style={{ width: `${progress}%`, transition: 'width 0.6s cubic-bezier(0.25, 0.46, 0.45, 0.94)' }}
              />
            </div>
            <span className="text-[11px] text-text-muted flex-shrink-0">{t('connection.connectingHint')}</span>
          </div>
        </div>
      </div>
    );
  }

  // ========== Token 鉴权（Web 模式） ==========

  return (
    <div className="fixed inset-0 bg-background-base flex items-center justify-center z-modal">
      <div className="text-center space-y-6">
        {/* 文字提示 */}
        <div className="space-y-2">
          <h2 className="text-xl font-semibold text-text-primary">
            {t('connection.tokenRequired')}
          </h2>
          <p className="text-sm text-text-secondary">
            {t('connection.tokenRequiredHint')}
          </p>
        </div>

        {/* Token 输入界面（form 原生回车提交 + 明确错误反馈） */}
        <form onSubmit={handleTokenSubmit} className="space-y-3 w-full max-w-sm px-4">
          <div className="bg-background-surface p-4 rounded-lg space-y-3">
            <p className="text-sm text-text-secondary">{t('connection.tokenPrompt')}</p>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleTokenSubmit();
                }
              }}
              placeholder={t('connection.tokenPlaceholder')}
              className="w-full px-3 py-2 bg-background-base border border-border-subtle rounded-lg text-sm text-text-primary focus:outline-none focus:border-primary"
              autoFocus
            />
            {authError && (
              <p className="text-xs text-danger text-left">{authError}</p>
            )}
          </div>
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            disabled={loading || !tokenInput.trim()}
          >
            {t('connection.tokenSubmit')}
          </Button>
        </form>
      </div>
    </div>
  );
}