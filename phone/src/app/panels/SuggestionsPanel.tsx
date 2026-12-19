/**
 * 开场建议池管理面板（SuggestionsPanel）：自定义新会话空态推荐提问。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { app } from '../controller.ts';
import {
  SUGGESTIONS_NS,
  loadSuggestionPool,
  saveSuggestionPool,
  type SuggestionItem,
} from '../../core/suggestions.ts';
import { Button } from '../ui.tsx';

export function SuggestionsPanel(): React.JSX.Element {
  const kv = useMemo(
    () => ({
      get: (k: string) => app.pluginKvGet(SUGGESTIONS_NS, k),
      set: (k: string, v: unknown) => app.pluginKvSet(SUGGESTIONS_NS, k, v),
      keys: () => app.pluginKvKeys(SUGGESTIONS_NS),
    }),
    [],
  );
  const [pool, setPool] = useState<SuggestionItem[]>([]);
  const [text, setText] = useState('');
  const [cat, setCat] = useState('常用');

  const reload = useCallback(async () => {
    setPool(await loadSuggestionPool(kv));
  }, [kv]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const persist = async (next: SuggestionItem[]): Promise<void> => {
    setPool(await saveSuggestionPool(kv, next));
    window.dispatchEvent(new CustomEvent('polaris:suggestions-changed'));
  };

  const add = async (): Promise<void> => {
    const clean = text.trim();
    if (!clean) return;
    await persist([{ id: `sg_${Date.now().toString(36)}`, text: clean, category: cat.trim() || '常用', enabled: true }, ...pool]);
    setText('');
    app.toast('已添加到开场建议池', 'info');
  };

  return (
    <div className="pp-stack" data-testid="suggestions-panel">
      <div className="pp-card pp-stack">
        <div className="pp-row">
          <input className="pp-input pp-input-block pp-grow" value={text} onChange={(e) => setText(e.target.value)} placeholder="新增一条开场推荐提问…" />
          <input className="pp-input pp-input-block" style={{ width: 68 }} value={cat} onChange={(e) => setCat(e.target.value)} placeholder="分类" />
          <Button small variant="primary" disabled={!text.trim()} onClick={() => void add()}>添加</Button>
        </div>
      </div>

      {pool.map((item) => (
        <div key={item.id} className="pp-card pp-row">
          <button
            type="button"
            className="pp-app-main pp-grow"
            onClick={() => {
              app.closePanelHub();
              app.closeSettings();
              void app.send(item.text);
            }}
          >
            <div className="pp-small">{item.text}</div>
            <div className="pp-muted pp-small">{item.category} · {item.enabled ? '显示中' : '已隐藏'}</div>
          </button>
          <button
            type="button"
            className={`pp-mini-btn${item.enabled ? ' on' : ''}`}
            onClick={() => void persist(pool.map((x) => (x.id === item.id ? { ...x, enabled: !x.enabled } : x)))}
          >
            {item.enabled ? '开' : '关'}
          </button>
          <button
            type="button"
            className="pp-mini-btn danger"
            onClick={() => void persist(pool.filter((x) => x.id !== item.id))}
          >
            删
          </button>
        </div>
      ))}
    </div>
  );
}
