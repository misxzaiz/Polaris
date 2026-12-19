/**
 * 个人空间面板（PersonalHubPanel）：
 * 支持离线本地书签/待办/笔记管理 + 可选配置 Supabase 项目直连拉取云端链接。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { app } from '../controller.ts';
import { Button, Field } from '../ui.tsx';

const HUB_NS = 'personal-hub';

interface HubItem {
  id: string;
  kind: 'link' | 'todo' | 'note';
  title: string;
  url?: string;
  content?: string;
  done?: boolean;
  at: number;
}

interface SupabaseCfg {
  url: string;
  anonKey: string;
  table: string;
}

export function PersonalHubPanel(): React.JSX.Element {
  const kv = useMemo(
    () => ({
      get: (k: string) => app.pluginKvGet(HUB_NS, k),
      set: (k: string, v: unknown) => app.pluginKvSet(HUB_NS, k, v),
    }),
    [],
  );

  const [tab, setTab] = useState<'link' | 'todo' | 'note' | 'sync'>('link');
  const [items, setItems] = useState<HubItem[]>([]);
  const [title, setTitle] = useState('');
  const [extra, setExtra] = useState('');
  const [sbUrl, setSbUrl] = useState('');
  const [sbKey, setSbKey] = useState('');
  const [sbTable, setSbTable] = useState('links');
  const [syncing, setSyncing] = useState(false);

  const reload = useCallback(async () => {
    const [raw, cfg] = await Promise.all([kv.get('items'), kv.get('supabaseConfig')]);
    setItems(Array.isArray(raw) ? (raw as HubItem[]) : []);
    const c = cfg as Partial<SupabaseCfg> | undefined;
    setSbUrl(c?.url ?? '');
    setSbKey(c?.anonKey ?? '');
    setSbTable(c?.table || 'links');
  }, [kv]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const persist = async (next: HubItem[]): Promise<void> => {
    setItems(next);
    await kv.set('items', next);
  };

  const addItem = async (): Promise<void> => {
    const t = title.trim();
    if (!t || tab === 'sync') return;
    const item: HubItem = {
      id: `ph_${Date.now().toString(36)}`,
      kind: tab,
      title: t,
      ...(tab === 'link' ? { url: extra.trim() } : tab === 'note' ? { content: extra.trim() } : { done: false }),
      at: Date.now(),
    };
    await persist([item, ...items]);
    setTitle('');
    setExtra('');
    app.toast('已保存到个人空间', 'info');
  };

  const syncFromSupabase = async (): Promise<void> => {
    const cleanUrl = sbUrl.trim().replace(/\/+$/, '');
    if (!cleanUrl || !sbKey.trim()) {
      app.toast('请先填写 Supabase URL 和 Anon Key', 'error');
      return;
    }
    setSyncing(true);
    try {
      await kv.set('supabaseConfig', { url: cleanUrl, anonKey: sbKey.trim(), table: sbTable.trim() || 'links' });
      const res = await app.relay({
        url: `${cleanUrl}/rest/v1/${encodeURIComponent(sbTable.trim() || 'links')}?select=*&limit=100`,
        method: 'GET',
        headers: {
          apikey: sbKey.trim(),
          Authorization: `Bearer ${sbKey.trim()}`,
          Accept: 'application/json',
        },
        timeoutMs: 15_000,
      });
      if (!res.ok) throw new Error(`Supabase 返回 HTTP ${res.status}`);
      const rows = (await res.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows)) throw new Error('返回数据不是数组');
      const remote: HubItem[] = rows
        .map((r, i) => ({
          id: `sb_${String(r.id ?? i)}`,
          kind: (r.url ? 'link' : 'note') as 'link' | 'note',
          title: String(r.title ?? r.name ?? r.url ?? '未命名'),
          url: typeof r.url === 'string' ? r.url : undefined,
          content: typeof r.description === 'string' ? r.description : typeof r.content === 'string' ? r.content : undefined,
          at: Date.now() - i,
        }))
        .filter((x) => !!x.title);
      const localOnly = items.filter((x) => !x.id.startsWith('sb_'));
      await persist([...remote, ...localOnly]);
      app.toast(`已从 Supabase 同步 ${remote.length} 条记录`, 'info');
      setTab('link');
    } catch (e) {
      app.toast(`同步失败：${app.errorText(e)}`, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const filtered = items.filter((x) => x.kind === tab);

  return (
    <div className="pp-stack" data-testid="personal-hub-panel">
      <div className="pp-seg">
        {([
          ['link', '书签'],
          ['todo', '待办'],
          ['note', '笔记'],
          ['sync', '云同步'],
        ] as const).map(([id, label]) => (
          <button key={id} type="button" className={tab === id ? 'is-on' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'sync' ? (
        <div className="pp-card pp-stack">
          <div className="pp-row">
            <div className="pp-muted pp-small pp-grow">配置你的 Supabase 项目地址与 Anon Key，可把云端书签同步到手机离线查看。</div>
            <button type="button" className="pp-mini-btn" onClick={() => app.openSettings('services')}>
              全部密钥
            </button>
          </div>
          <Field label="Supabase Project URL">
            <input className="pp-input pp-input-block" value={sbUrl} onChange={(e) => setSbUrl(e.target.value)} placeholder="https://xxxx.supabase.co" />
          </Field>
          <Field label="Anon Key">
            <input className="pp-input pp-input-block" type="password" value={sbKey} onChange={(e) => setSbKey(e.target.value)} placeholder="eyJ..." />
          </Field>
          <Field label="表名">
            <input className="pp-input pp-input-block" value={sbTable} onChange={(e) => setSbTable(e.target.value)} placeholder="links" />
          </Field>
          <Button variant="primary" disabled={syncing} onClick={() => void syncFromSupabase()}>
            {syncing ? '同步中…' : '保存并拉取云端书签'}
          </Button>
        </div>
      ) : (
        <>
          <div className="pp-card pp-stack">
            <input
              className="pp-input pp-input-block"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={tab === 'link' ? '书签名称…' : tab === 'todo' ? '待办事项…' : '笔记标题…'}
            />
            {tab !== 'todo' && (
              <input
                className="pp-input pp-input-block"
                value={extra}
                onChange={(e) => setExtra(e.target.value)}
                placeholder={tab === 'link' ? 'https://...' : '笔记正文…'}
              />
            )}
            <Button small variant="primary" disabled={!title.trim()} onClick={() => void addItem()}>
              添加到{tab === 'link' ? '书签' : tab === 'todo' ? '待办' : '笔记'}
            </Button>
          </div>

          {filtered.length === 0 ? (
            <div className="pp-card pp-muted">暂无内容，在上方直接添加。</div>
          ) : (
            filtered.map((it) => (
              <div key={it.id} className="pp-card pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title" style={it.done ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}>
                    {it.title}
                  </div>
                  {(it.url || it.content) && <div className="pp-muted pp-small pp-ellipsis">{it.url || it.content}</div>}
                </div>
                {it.kind === 'link' && it.url && (
                  <a className="pp-mini-btn" href={it.url} target="_blank" rel="noreferrer">打开</a>
                )}
                {it.kind === 'todo' && (
                  <button
                    type="button"
                    className={`pp-mini-btn${it.done ? ' on' : ''}`}
                    onClick={() => void persist(items.map((x) => (x.id === it.id ? { ...x, done: !x.done } : x)))}
                  >
                    {it.done ? '已完成' : '完成'}
                  </button>
                )}
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={() => void persist(items.filter((x) => x.id !== it.id))}
                >
                  删
                </button>
              </div>
            ))
          )}
        </>
      )}
    </div>
  );
}
