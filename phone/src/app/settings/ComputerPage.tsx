/** 设置：电脑。把「电脑」作为一项能力接进来。 */
import { useEffect, useState } from 'react';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { validateComputerAddress, type ComputerInfo } from '../../core/computer.ts';
import { Button, Field, IconButton, Icon, Pill, Toggle } from '../ui.tsx';

/** 用一次性配对码连接（电脑上 --pair 启动后打印的 6 位码） */
function PairBox({ onPair }: { onPair: (baseUrl: string, code: string) => Promise<ComputerInfo> }): React.JSX.Element {
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const pair = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const info = await onPair(url, code);
      setMessage({ kind: 'ok', text: `配对成功，已连接「${info.name}」。` });
      setCode('');
    } catch (e) {
      setMessage({ kind: 'bad', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pp-card pp-stack">
      <div className="pp-card-title">用配对码连接</div>
      <p className="pp-muted">电脑上运行 <span className="pp-mono">node computer/companion.mjs --pair</span> 会打印一个 6 位码（10 分钟内有效）。填电脑地址和码，不需要手动复制令牌。</p>
      <Field label="电脑地址" hint="例如 http://192.168.1.8:7797">
        <input className="pp-input pp-input-block" name="pp-pair-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.168.1.8:7797" inputMode="url" autoCapitalize="none" autoCorrect="off" />
      </Field>
      <Field label="配对码">
        <input
          className="pp-input pp-input-block"
          name="pp-pair-code"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          onKeyDown={(e) => e.key === 'Enter' && void pair()}
          placeholder="6 位数字"
          inputMode="numeric"
          autoComplete="one-time-code"
        />
      </Field>
      {message && <div className={`pp-note ${message.kind === 'bad' ? 'pp-note-error' : 'pp-note-ok'}`}>{message.text}</div>}
      <Button variant="primary" onClick={() => void pair()} disabled={busy || !/^\d{6}$/.test(code)}>
        {busy ? '配对中…' : '配对'}
      </Button>
    </div>
  );
}

/** 工作区别名编辑器：一行「别名 → 电脑路径」，可增删、可设默认。 */
function WorkspaceList(): React.JSX.Element {
  const computer = useStore(app.store, (s) => s.settings.computer);
  const rows = Object.entries(computer.workspaces);
  const setWorkspaces = (next: Record<string, string>, nextDefault: string): void => {
    app.updateSettings({ computer: { ...computer, workspaces: next, defaultWorkspace: nextDefault } });
  };
  const remove = (name: string): void => {
    const next = { ...computer.workspaces };
    delete next[name];
    setWorkspaces(next, computer.defaultWorkspace === name ? '' : computer.defaultWorkspace);
  };
  const setDefault = (name: string): void => setWorkspaces(computer.workspaces, computer.defaultWorkspace === name ? '' : name);
  return (
    <div className="pp-stack">
      <div>
        <div className="pp-card-title">工作区</div>
        <div className="pp-muted">给电脑上的目录起别名，AI 用别名定位。配对链接里的 --allow 目录要包含这里填的路径。</div>
      </div>
      {rows.map(([name, path]) => (
        <div key={name} className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">
              {computer.defaultWorkspace === name && <Icon name="check" size={14} />} {name}
              {computer.defaultWorkspace === name && <span className="pp-muted">（默认）</span>}
            </div>
            <div className="pp-muted pp-mono">{path}</div>
          </div>
          <Button small variant="soft" onClick={() => setDefault(name)}>
            {computer.defaultWorkspace === name ? '取消默认' : '设为默认'}
          </Button>
          <IconButton label={`删除工作区 ${name}`} onClick={() => remove(name)}>
            <Icon name="x" size={16} />
          </IconButton>
        </div>
      ))}
      <AddWorkspace existing={rows} onAdd={(name, path) => setWorkspaces({ ...computer.workspaces, [name]: path }, computer.defaultWorkspace || name)} />
    </div>
  );
}

function AddWorkspace({ existing, onAdd }: { existing: [string, string][]; onAdd: (name: string, path: string) => void }): React.JSX.Element {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = (): void => {
    const n = name.trim();
    const p = path.trim();
    const problem = !n ? '请填写别名' : !p ? '请填写电脑上的路径' : existing.some(([k]) => k === n) ? '这个别名已经用了' : null;
    if (problem) {
      setError(problem);
      return;
    }
    onAdd(n, p);
    setName('');
    setPath('');
    setError(null);
  };
  return (
    <div className="pp-card pp-stack">
      <Field label="别名" hint="手机上叫它什么，比如 work、下载">
        <input className="pp-input pp-input-block" name="pp-ws-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="work" autoCapitalize="none" autoCorrect="off" />
      </Field>
      <Field label="电脑上的绝对路径" hint="例如 D:\\work 或 /home/user/work">
        <input className="pp-input pp-input-block" name="pp-ws-path" value={path} onChange={(e) => setPath(e.target.value)} placeholder="D:\\work" autoCapitalize="none" autoCorrect="off" />
      </Field>
      {error && <div className="pp-note pp-note-error">{error}</div>}
      <Button variant="soft" onClick={add}>
        <Icon name="plus" size={16} />
        添加工作区
      </Button>
    </div>
  );
}

export function ComputerPage(): React.JSX.Element {
  const settings = useStore(app.store, (s) => s.settings);
  const computer = useStore(app.store, (s) => s.computerInfo);
  const status = useStore(app.store, (s) => s.capStatus.computer);
  const refreshing = useStore(app.store, (s) => s.capsRefreshing);
  const [baseUrl, setBaseUrl] = useState(settings.computer.baseUrl);
  const [token, setToken] = useState(settings.computer.token);
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState<'save' | 'disconnect' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);

  // 链接配对等外部途径改了配置时，同步到表单
  useEffect(() => {
    setBaseUrl(settings.computer.baseUrl);
    setToken(settings.computer.token);
  }, [settings.computer.baseUrl, settings.computer.token]);

  const saveAndTest = async (): Promise<void> => {
    const problem = validateComputerAddress(baseUrl) || (token.trim() ? null : '请填写令牌');
    if (problem) {
      setMessage({ kind: 'bad', text: problem });
      return;
    }
    app.updateSettings({ computer: { ...settings.computer, baseUrl: baseUrl.trim(), token: token.trim() } });
    setBusy('save');
    setMessage(null);
    try {
      const info = await app.testComputer();
      setMessage({ kind: 'ok', text: `已连接「${info.name}」（${info.os}）。现在可以在对话里让 AI 操作这台电脑了。` });
    } catch (e) {
      setMessage({ kind: 'bad', text: app.errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (): Promise<void> => {
    setBusy('disconnect');
    await app.disconnectComputer();
    setBusy(null);
    setMessage({ kind: 'ok', text: '已断开。App 的其它能力不受影响。' });
  };

  const recheck = (): void => void app.refreshCaps();

  return (
    <div className="pp-page">
      <p className="pp-muted">电脑是这里的一项可选能力：连上以后，AI 可以在电脑上执行命令、读写文件、截屏；不连，App 照常使用。</p>

      {computer && (
        <div className="pp-card">
          <div className="pp-row">
            <span className="pp-cap-ic">
              <Icon name="cpu" size={20} />
            </span>
            <div className="pp-grow">
              <div className="pp-card-title">{computer.name}</div>
              <div className="pp-muted">
                {computer.os} · 默认 shell：{computer.shell} · 伴生服务 v{computer.version}
              </div>
            </div>
            <Pill tone={status?.available ? 'ok' : 'warn'}>{status?.available ? '在线' : '连不上'}</Pill>
          </div>
          <dl className="pp-kv">
            <dt>可执行命令</dt>
            <dd>{computer.caps.exec ? '是' : '否（电脑端已关闭）'}</dd>
            <dt>可读写目录</dt>
            <dd>
              {computer.roots.length ? computer.roots.map((r) => <div key={r} className="pp-mono">{r}</div>) : '（无）'}
            </dd>
            <dt>写入文件</dt>
            <dd>{computer.caps.write ? '是' : '否'}</dd>
            <dt>截屏</dt>
            <dd>{computer.caps.screenshot ? '是' : '否（电脑端启动时加 --screenshot 开启）'}</dd>
          </dl>
          <div className="pp-row">
            <Button variant="soft" onClick={() => void disconnect()} disabled={busy !== null}>
              {busy === 'disconnect' ? '处理中…' : '断开连接'}
            </Button>
            <IconButton label="重新检测" onClick={recheck} disabled={refreshing}>
              <Icon name="refresh" size={18} />
            </IconButton>
          </div>
        </div>
      )}

      {/* 配置了电脑、但还没连上：也必须有状态可看、有按钮可点。不能让用户对着一个什么都不说的表单猜 */}
      {!computer && settings.computer.baseUrl && (
        <div className="pp-card">
          <div className="pp-row">
            <span className="pp-cap-ic">
              <Icon name="cpu" size={20} />
            </span>
            <div className="pp-grow">
              <div className="pp-card-title">{status ? '连不上电脑' : '正在检测电脑…'}</div>
              <div className="pp-muted">{status ? status.reason ?? '请确认电脑开着、伴生服务在运行、手机和电脑在同一个网络。' : '刚打开应用时，第一次检测可能要等几秒'}</div>
            </div>
            {status && <Pill tone={refreshing ? 'neutral' : 'warn'}>{refreshing ? '检测中' : '连不上'}</Pill>}
          </div>
          {status && (
            <div className="pp-row">
              <Button variant="soft" onClick={recheck} disabled={refreshing}>
                <Icon name="refresh" size={16} />
                重新检测
              </Button>
              <Button variant="soft" onClick={() => void disconnect()} disabled={busy !== null}>
                断开连接
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="pp-card pp-stack">
        <Field label="电脑地址" hint="伴生服务启动时打印的「手机可用的地址」，例如 http://192.168.1.8:7797">
          <input className="pp-input pp-input-block" name="pp-computer-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://192.168.1.8:7797" inputMode="url" autoCapitalize="none" autoCorrect="off" />
        </Field>
        <Field label="令牌" hint="伴生服务启动时打印的令牌">
          <div className="pp-inline">
            <input className="pp-input pp-input-block" name="pp-computer-token" type={showToken ? 'text' : 'password'} value={token} onChange={(e) => setToken(e.target.value)} placeholder="令牌" autoCapitalize="none" autoCorrect="off" autoComplete="off" />
            <IconButton label={showToken ? '隐藏' : '显示'} onClick={() => setShowToken((v) => !v)}>
              <Icon name={showToken ? 'eyeOff' : 'eye'} size={18} />
            </IconButton>
          </div>
        </Field>
        <div className="pp-row">
          <div className="pp-grow">
            <div className="pp-card-title">执行前先问我</div>
            <div className="pp-muted">AI 要在电脑上执行命令或写文件时，先弹出确认</div>
          </div>
          <Toggle on={settings.computer.askFirst} onChange={(v) => app.updateSettings({ computer: { ...settings.computer, askFirst: v } })} />
        </div>
        <WorkspaceList />
        {message && <div className={`pp-note ${message.kind === 'bad' ? 'pp-note-error' : 'pp-note-ok'}`}>{message.text}</div>}
        <Button variant="primary" onClick={() => void saveAndTest()} disabled={busy !== null}>
          <Icon name="link" size={18} />
          {busy === 'save' ? '连接中…' : '保存并测试连接'}
        </Button>
      </div>

      <PairBox onPair={(u, c) => app.pairComputer(u, c)} />

      <div className="pp-card">
        <div className="pp-card-title">怎么连</div>
        <ol className="pp-steps">
          <li>
            在电脑上打开终端，进入本项目的 <span className="pp-mono">polaris-phone</span> 目录，运行：
            <pre className="pp-pre">node computer/companion.mjs</pre>
            第一次运行时系统可能询问是否允许网络访问，选允许。
          </li>
          <li>它会打印「配对链接」「手机可用的地址」和「令牌」。手机和电脑在同一个 Wi-Fi 下时，用打印的局域网地址。</li>
          <li>
            最省事的办法：把配对链接（<span className="pp-mono">polaris-phone://computer?…</span>）发到手机上点开，地址和令牌会自动填好。
            也可以手动填到下面，点「保存并测试连接」。
          </li>
        </ol>
        <div className="pp-muted pp-small">
          配对链接和令牌等于这台电脑上被允许目录的钥匙，不要转发给别人。可选开关：<span className="pp-mono">--allow 目录</span> 限定可读写的目录（默认是启动目录）；<span className="pp-mono">--no-exec</span> 关闭远程执行命令；<span className="pp-mono">--no-write</span> 关闭写入；<span className="pp-mono">--screenshot</span> 开启截屏。执行命令意味着完全信任拿着令牌的连接方，只连你自己的电脑。
        </div>
      </div>
    </div>
  );
}
