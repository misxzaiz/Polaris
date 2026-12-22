/**
 * Phone AppController 模块化宿主上下文（W5-P1）：
 * 为逐步从 11,400+ 行单体 `controller.ts` 拆出的领域子控制器（hostLink / sync / plugin / backup）
 * 提供强类型最小接口，保持外部 `export const app` 与 `Store<AppState>` 零破坏。
 */
import type { Settings } from '../../core/settings.ts';
import type { RelayRequest } from '../../core/bridge.ts';

export interface ControllerHostContext {
  getSettings(): Settings;
  updateSettings(patch: Partial<Settings>): void;
  relay(req: RelayRequest): Promise<Response>;
  toast(message: string, kind?: 'info' | 'error'): void;
  refreshCaps(): Promise<void>;
}
