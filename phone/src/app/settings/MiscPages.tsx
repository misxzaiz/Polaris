/** 设置：数据（备份导入、AI 热改配置快照回滚、清空会话）与关于。 */
import { useRef, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { Button, Icon, relativeTime, Sheet, Toggle } from '../ui.tsx';

export function DataPage(): React.JSX.Element {
  const sessions = useStore(app.store, (s) => s.sessions);
  const snapshots = useStore(app.store, (s) => s.snapshots);
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const [includeKeys, setIncludeKeys] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const exportAll = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const json = await app.exportData(includeKeys);
      const name = `polaris-phone-${new Date().toISOString().slice(0, 10)}.json`;
      if (await app.saveTextFile(name, 'application/json', json)) {
        setMessage(`已导出 ${sessions.length} 个会话与 ${artifacts.length} 个应用`);
        return;
      }
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      setMessage(`已导出 ${sessions.length} 个会话与 ${artifacts.length} 个应用`);
    } catch (e) {
      setMessage(`导出失败：${app.errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setBusy(true);
    setMessage(null);
    try {
      const n = await app.importData(await file.text());
      setMessage(`已导入 ${n} 个会话`);
    } catch (e) {
      setMessage(`导入失败：${app.errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const totalMessages = sessions.reduce((a, s) => a + s.count, 0);

  return (
    <div className="pp-page pp-stack" data-testid="settings-data-page">
      <div className="pp-card">
        <div className="pp-card-title">本地数据</div>
        <div className="pp-muted">
          {sessions.length} 个会话 · {totalMessages} 条消息 · {artifacts.length} 个 HTML 应用。全部保存在本机。
        </div>
      </div>

      {/* 配置与插件快照（AI 热改安全回滚） */}
      <div className="pp-card pp-stack">
        <div className="pp-card-title">配置与插件快照（一键回滚）</div>
        <div className="pp-muted pp-small">每次 AI 热改配置或热部署插件前自动留存快照，改坏可随时秒回退。</div>
        {snapshots.length === 0 ? (
          <div className="pp-muted pp-small">暂无快照记录。</div>
        ) : (
          <div className="pp-stack">
            {snapshots.slice(0, 8).map((snap) => (
              <div key={snap.id} className="pp-row">
                <div className="pp-grow">
                  <div className="pp-small">{snap.reason}</div>
                  <div className="pp-muted pp-small">{relativeTime(snap.at)}</div>
                </div>
                <Button small variant="soft" onClick={() => app.rollbackSnapshot(snap.id)}>
                  回滚
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">备份与恢复</div>
        <div className="pp-row">
          <div className="pp-grow">
            <div>包含密钥（API Key、电脑令牌、高德 Key、插件密钥）</div>
            <div className="pp-muted pp-small">不勾选时自动脱敏，换机后需重新填写</div>
          </div>
          <Toggle on={includeKeys} onChange={setIncludeKeys} />
        </div>
        <Button variant="soft" onClick={() => void exportAll()} disabled={busy}>
          <Icon name="download" size={18} />
          导出全部数据
        </Button>
        <Button variant="soft" onClick={() => fileRef.current?.click()} disabled={busy}>
          <Icon name="upload" size={18} />
          从备份导入
        </Button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void importFile(e.target.files?.[0])} />
        {message && <div className="pp-note">{message}</div>}
      </div>

      <div className="pp-card pp-stack">
        <div className="pp-card-title">清空会话</div>
        <div className="pp-muted">删除全部会话。模型服务、外部服务密钥、插件和电脑的配置会保留。</div>
        <div>
          <Button variant="danger" onClick={() => setConfirmClear(true)}>
            <Icon name="trash" size={18} />
            删除全部会话
          </Button>
        </div>
      </div>

      {confirmClear && (
        <Sheet
          title="删除全部会话？"
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button variant="soft" onClick={() => setConfirmClear(false)}>
                取消
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  void app.clearAllSessions();
                  setConfirmClear(false);
                  setMessage(`已删除 ${sessions.length} 个会话`);
                }}
              >
                全部删除
              </Button>
            </>
          }
        >
          <p className="pp-muted">{sessions.length} 个会话、{totalMessages} 条消息会被永久删除，无法恢复。</p>
        </Sheet>
      )}
    </div>
  );
}

export function AboutPage(): React.JSX.Element {
  const device = useStore(app.store, (s) => s.device);
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  return (
    <div className="pp-page" data-testid="settings-about-page">
      <div className="pp-about-logo">
        <Icon name="spark" size={36} />
      </div>
      <h2 className="pp-about-name">Polaris Phone</h2>
      <p className="pp-muted pp-center">纯手机独立运行的自演化 AI 助手——多会话并发、实时交互应用、地图出行与 AI 热部署插件。</p>
      <dl className="pp-kv pp-card">
        <dt>版本</dt>
        <dd>{device?.app || '2.1.0'}</dd>
        <dt>运行环境</dt>
        <dd>{bridgeKind === 'shell' ? 'App（本地服务 + 原生能力 + 沙箱插件托管）' : '浏览器（能力以浏览器 API 为限）'}</dd>
        <dt>设备</dt>
        <dd>
          {device ? [device.platform, device.brand, device.model, device.os].filter(Boolean).join(' · ') : '未知'}
        </dd>
        <dt>数据</dt>
        <dd>会话、应用架、插件与配置均保存在本机</dd>
      </dl>
    </div>
  );
}
