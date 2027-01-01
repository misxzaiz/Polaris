/** 设置：数据（存储健康、本机自动安全快照、手动备份导入、AI 热改配置快照回滚、清空会话）与关于。 */
import { useEffect, useRef, useState } from 'react';
import { formatBytes } from '../../core/temp-files.ts';
import { diag, type DiagEntry } from '../../core/diagnostics.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { Button, Icon, relativeTime, Sheet, Toggle } from '../ui.tsx';

export function DataPage(): React.JSX.Element {
  const sessions = useStore(app.store, (s) => s.sessions);
  const snapshots = useStore(app.store, (s) => s.snapshots);
  const artifacts = useStore(app.store, (s) => s.artifacts);
  const storageHealth = useStore(app.store, (s) => s.storageHealth);
  const autoBackups = useStore(app.store, (s) => s.autoBackups);
  const autoBackupBusy = useStore(app.store, (s) => s.autoBackupBusy);
  const bridgeKind = useStore(app.store, (s) => s.bridgeKind);
  const [includeKeys, setIncludeKeys] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void app.refreshStorageHealth();
    void app.refreshAutoBackups();
  }, []);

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
      <div className="pp-card pp-stack">
        <div className="pp-card-title">本地数据与存储健康</div>
        <div className="pp-muted">
          {sessions.length} 个会话 · {totalMessages} 条消息 · {artifacts.length} 个 HTML 应用。全部保存在本机。
        </div>
        {storageHealth && (
          <div className="pp-muted pp-small">
            存储保护：{storageHealth.persisted === true ? '已启用持久存储' : storageHealth.persisted === false ? '非持久存储（系统存储紧张时可能被清理，建议依赖本机快照或定期导出）' : '未知'}
            {storageHealth.usageBytes !== null && storageHealth.quotaBytes !== null
              ? ` · 已用 ${formatBytes(storageHealth.usageBytes)} / ${formatBytes(storageHealth.quotaBytes)}（${Math.round((storageHealth.ratio ?? 0) * 100)}%）`
              : ''}
          </div>
        )}
        {storageHealth?.ratio !== null && storageHealth?.ratio !== undefined && storageHealth.ratio >= 0.75 && (
          <div className="pp-note pp-small">
            本地存储占用较高，建议在画廊或临时文件面板中清理不需要的大图，避免写入失败。
          </div>
        )}
      </div>

      {/* 本机自动安全快照（落盘 Android 私有目录 filesDir/backups，独立于 WebView IndexedDB） */}
      {bridgeKind === 'shell' && (
        <div className="pp-card pp-stack" data-testid="native-auto-backups">
          <div className="pp-row">
            <div className="pp-grow">
              <div className="pp-card-title">本机自动安全快照</div>
              <div className="pp-muted pp-small">独立存放在 App 私有磁盘（滚动保留最近 5 份），WebView 数据库异常时可一键还原会话、桌宠与记忆。</div>
            </div>
            <Button
              small
              variant="soft"
              disabled={autoBackupBusy}
              onClick={() => {
                void app.runAutoBackupNow('manual', { force: true }).then((r) => {
                  if (r.ok) setMessage('已创建一份新的本机安全快照');
                  else setMessage(r.error || r.skipped || '备份未执行');
                });
              }}
            >
              {autoBackupBusy ? '处理中…' : '立即备份'}
            </Button>
          </div>
          {autoBackups.length === 0 ? (
            <div className="pp-muted pp-small">暂无本机自动快照，对话或修改桌宠后将自动创建。</div>
          ) : (
            <div className="pp-stack">
              {autoBackups.map((b, idx) => (
                <div key={b.id} className="pp-row">
                  <div className="pp-grow">
                    <div className="pp-small">
                      {idx === 0 ? '最新快照' : '历史快照'} · {relativeTime(b.at)}
                    </div>
                    <div className="pp-muted pp-small">
                      {b.sessionsCount} 个会话 · {b.memoryCount} 条记忆 · {formatBytes(b.bytes)}
                    </div>
                  </div>
                  <Button small variant="soft" disabled={autoBackupBusy} onClick={() => setConfirmRestoreId(b.id)}>
                    恢复
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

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

      {confirmRestoreId && (
        <Sheet
          title="从本机快照恢复数据？"
          onClose={() => setConfirmRestoreId(null)}
          footer={
            <>
              <Button variant="soft" onClick={() => setConfirmRestoreId(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                disabled={autoBackupBusy}
                onClick={() => {
                  const targetId = confirmRestoreId;
                  setConfirmRestoreId(null);
                  void app.restoreFromNativeBackup(targetId).then((r) => {
                    if (r.ok) setMessage(`已恢复 ${r.sessions ?? 0} 个会话`);
                    else setMessage(`恢复失败：${r.error || '未知错误'}`);
                  });
                }}
              >
                确认恢复
              </Button>
            </>
          }
        >
          <p className="pp-muted pp-small">
            将把该快照中的会话、桌宠配置/资源与结构化记忆合并写回本地数据库；你当前已配置的模型供应商会保持不变。
          </p>
        </Sheet>
      )}

      {confirmClear && (
        <Sheet
          title="删除全部会话？"
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button variant="soft" onClick={() => setConfirmClear(false)} disabled={busy}>
                取消
              </Button>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => {
                  const total = sessions.length;
                  setBusy(true);
                  setMessage(null);
                  app
                    .clearAllSessions()
                    .then(() => {
                      setMessage(`已删除 ${total} 个会话`);
                    })
                    .catch((e) => {
                      // 只有底层真失败才停留提示；已提交但列表刷新失败的情况由 store 对账呈现
                      setMessage(`删除失败：${app.errorText(e)}，请重试`);
                    })
                    .finally(() => {
                      setBusy(false);
                      setConfirmClear(false);
                    });
                }}
              >
                {busy ? '正在删除…' : '全部删除'}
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
  const update = useStore(app.store, (s) => s.appUpdate);
  const busy = update.status === 'checking' || update.status === 'downloading' || update.status === 'installing';
  const [diagOn, setDiagOn] = useState(false);
  const [diagPreview, setDiagPreview] = useState<readonly DiagEntry[] | null>(null);

  useEffect(() => {
    void app.checkAppUpdate();
    setDiagOn(diag.enabled);
  }, []);

  const downloadButton = (
    <Button
      variant="primary"
      disabled={busy || !update.canInstall}
      onClick={() => void app.runAppUpdate()}
    >
      <Icon name="download" size={16} />
      {update.status === 'downloading' ? `下载中 ${update.percent}%` : '下载并安装'}
    </Button>
  );
  const openExternalUrl = (url: string): void => {
    void app.openExternalUrl(url);
  };
  const issueBody = [
    '## 问题描述',
    '',
    '<请描述你遇到的问题、复现步骤和期望结果>',
    '',
    '## 环境',
    `- 版本：${device?.app || '未知'}`,
    `- 运行环境：${bridgeKind}`,
    `- 设备：${device ? [device.brand, device.model, device.os].filter(Boolean).join(' · ') : '未知'}`,
  ].join('\n');
  const issueUrl = `https://github.com/misxzaiz/Polaris/issues/new?title=${encodeURIComponent('[Phone] 问题反馈')}&body=${encodeURIComponent(issueBody)}`;

  return (
    <div className="pp-page" data-testid="settings-about-page">
      <div className="pp-about-logo">
        <Icon name="spark" size={36} />
      </div>
      <h2 className="pp-about-name">Polaris Phone</h2>
      <p className="pp-muted pp-center">纯手机独立运行的自演化 AI 助手——多会话并发、实时交互应用、地图出行与 AI 热部署插件。</p>
      <dl className="pp-kv pp-card" data-testid="about-device-info">
        <dt>版本</dt>
        <dd>{device?.app || '2.1.0'}</dd>
        <dt>运行环境</dt>
        <dd>{bridgeKind === 'shell' ? 'App（本地服务 + 原生能力 + 沙箱插件托管）' : '浏览器（能力以浏览器 API 为限）'}</dd>
        <dt>安装类型</dt>
        <dd data-testid="about-variant">
          {bridgeKind !== 'shell'
            ? '浏览器（无安装包）'
            : device?.variant === 'full'
              ? '完整版（内置 bash 工具箱与终端）'
              : device?.variant === 'light'
                ? '轻量版（无终端）'
                : '未知'}
        </dd>
        <dt>架构</dt>
        <dd data-testid="about-arch">{bridgeKind === 'shell' ? device?.arch || '未知' : '浏览器（不适用）'}</dd>
        <dt>设备</dt>
        <dd>
          {device ? [device.platform, device.brand, device.model, device.os].filter(Boolean).join(' · ') : '未知'}
        </dd>
        <dt>数据</dt>
        <dd>会话、应用架、插件与配置均保存在本机</dd>
      </dl>
      <div className="pp-card pp-stack" data-testid="about-diagnostics">
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">本地诊断</div>
            <div className="pp-muted pp-small">
              默认关闭。开启后仅在内存里记录操作耗时、帧间隔等脱敏指标（不记文字、网址、命令与密钥，不上传、不落盘），用于定位「点了没反应」这类问题；重启后自动清空。
            </div>
          </div>
          <Toggle
            label="本地诊断"
            on={diagOn}
            onChange={(v) => {
              setDiagOn(v);
              void app.setDiagnostics(v);
              if (!v) setDiagPreview(null);
            }}
          />
        </div>
        {diagOn && (
          <>
            <Button
              small
              variant="soft"
              onClick={() => {
                setDiagPreview(app.diagnosticsTimeline().slice(-12).reverse());
              }}
            >
              <Icon name="refresh" size={14} />
              查看最近记录
            </Button>
            {diagPreview && (
              <div className="pp-stack" data-testid="diag-timeline">
                {diagPreview.length === 0 ? (
                  <div className="pp-muted pp-small">暂无记录（试试切一次前后台再刷新）。</div>
                ) : (
                  diagPreview.map((e) => (
                    <div key={e.seq} className="pp-muted pp-small">
                      #{e.seq} · {e.category}
                      {e.ms !== undefined ? ` · ${Math.round(e.ms)}ms` : ''}
                      {e.size !== undefined ? ` · ${e.size}` : ''}
                      {e.phase ? ` · ${e.phase}` : ''}
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}
      </div>
      <div className="pp-card pp-stack">
        <div className="pp-card-title">项目与反馈</div>
        <div className="pp-row pp-wrap-row">
          <Button small variant="soft" onClick={() => openExternalUrl('https://github.com/misxzaiz/Polaris')}>
            GitHub 主页
          </Button>
          <Button small variant="soft" onClick={() => openExternalUrl('https://github.com/misxzaiz/Polaris/issues')}>
            查看反馈
          </Button>
          <Button small variant="primary" onClick={() => openExternalUrl(issueUrl)}>
            提交反馈
          </Button>
        </div>
        <div className="pp-muted pp-small">提交反馈会自动附带版本与设备信息，方便定位问题。</div>
      </div>
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <div className="pp-card-title pp-grow">应用更新</div>
          <Button small variant="soft" disabled={busy} onClick={() => void app.checkAppUpdate()}>
            <Icon name="refresh" size={14} />
            刷新
          </Button>
        </div>
        {update.status === 'checking' && <div className="pp-muted pp-small">正在检查更新…</div>}
        {update.status === 'up-to-date' && <div className="pp-muted pp-small">当前已是最新版本。</div>}
        {update.status === 'error' && <div className="pp-note pp-small">{update.message}</div>}
        {update.available && (
          <div className="pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <strong>v{update.available.version}</strong>
                <div className="pp-muted pp-small">{formatBytes(update.available.size)}</div>
              </div>
            </div>
            {update.available.notes && <div className="pp-muted pp-small">{update.available.notes}</div>}
            {!update.canInstall ? (
              <Button variant="soft" disabled={busy} onClick={() => void app.openAppUpdateSettings()}>
                允许安装未知来源应用
              </Button>
            ) : (
              downloadButton
            )}
          </div>
        )}
        {update.status === 'downloading' && (
          <div className="pp-muted pp-small">{update.message || '正在下载…'}</div>
        )}
        {update.status === 'installing' && (
          <div className="pp-note pp-small">已交给系统安装器，请按系统提示确认安装。</div>
        )}
      </div>
    </div>
  );
}
