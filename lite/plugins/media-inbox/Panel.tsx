/**
 * MediaInboxPanel：临时文件（附件收件箱）管理面板。
 *
 * 数据面直连本插件 server 半边（/api/media-inbox/*，cookie 同源门禁），不经模型。
 * 移动端适配（用户手机端为主）：卡片单列、按钮 44px 触达、预览走 popover top layer
 * （CSS 不用 position:fixed——插件 CSS 禁全局 fixed，见 tests/arch.test.mjs）。
 * 图标统一 SVG 细线（项目纪律：不用 emoji/符号字符）。
 *
 * 分页 + 批量（2026-11-30 定稿）：
 * - 页码式分页：服务端返回 totalPages，前端页码导航（上一页/下一页/页码/跳转）。
 * - 排序切换：时间/大小/名称 × 升/降（服务端排序，翻页拿全局有序切片）。
 * - 页容量：50/100/200 档位（切换即回到第 1 页）。
 * - 批量选择：多选复选框 + 全选当前页/反选 + 跨页保留选择（选中集合独立于 files 列表）
 *   + 底部批量删除条（选中数/总大小/删除）。
 * - 删除同步：单删/批量删后自动重算当前页边界；当前页删空自动回退上一页。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface InboxFile {
  rel: string;
  name: string;
  size: number;
  mtime: number;
}

type SortKey = 'mtime' | 'size' | 'name';
type SortDir = 'asc' | 'desc';
const PAGE_SIZES = [10, 50, 100, 200] as const;

const fmtBytes = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)}MB` : n > 1024 ? `${Math.round(n / 1024)}KB` : `${n}B`);
const fmtTime = (ms: number) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const clampPage = (p: number, total: number) => Math.min(Math.max(1, p), Math.max(1, total));

function isImage(name: string): boolean {
  return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(name);
}
function isTextish(name: string): boolean {
  return /\.(txt|log|md|json|csv|tsv)$/i.test(name);
}

/** 文件类型细线图标（24 viewBox，stroke 风） */
function TypeIcon({ name }: { name: string }) {
  const kind = isImage(name) ? 'image' : isTextish(name) ? 'text' : 'other';
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {kind === 'image' && (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="M3 17l5-5 4 4 3-3 6 6" />
        </>
      )}
      {kind === 'text' && (
        <>
          <path d="M6 2h8l4 4v16H6z" />
          <path d="M14 2v4h4" />
          <path d="M9 12h6M9 16h6" />
        </>
      )}
      {kind === 'other' && (
        <>
          <path d="M6 2h8l4 4v16H6z" />
          <path d="M14 2v4h4" />
        </>
      )}
    </svg>
  );
}

// ---- 缩略图并发闸（模块级，跨面板共享）----
// 目的：首屏/翻页时避免 50+ 张缩略图瞬时并发请求 + sharp 处理打满。
// 用 IntersectionObserver 只在图片进入视口附近才加载，且全局并发上限 4。
let thumbInflight = 0;
const THUMB_MAX_CONCURRENT = 4;
const thumbWaiters: Array<() => void> = [];
function acquireThumb(): Promise<void> {
  if (thumbInflight < THUMB_MAX_CONCURRENT) { thumbInflight += 1; return Promise.resolve(); }
  return new Promise((res) => { thumbWaiters.push(res); });
}
function releaseThumb() {
  thumbInflight -= 1;
  const next = thumbWaiters.shift();
  if (next) { thumbInflight += 1; next(); }
}

/** 受控缩略图：视口附近才预取（rootMargin 300px），并发上限 4。
 *  进入视口 → 排队 → new Image() 预载完成 → 才把 src 挂到 <img>（命中 HTTP 缓存）。
 *  占位期间 .mi-thumb 的 CSS 背景兜底（不用骨架动画，保持轻量）。 */
function ThumbImg({ rel, name }: { rel: string; name: string }) {
  const ref = useRef<HTMLImageElement | null>(null);
  const [show, setShow] = useState(false);
  const url = `/api/media-inbox/file?thumb=1&path=${encodeURIComponent(rel)}`;
  useEffect(() => {
    const el = ref.current;
    if (!el) { setShow(true); return; }
    if (typeof IntersectionObserver === 'undefined') { setShow(true); return; }
    let cancelled = false;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      void acquireThumb().then(() => {
        if (cancelled) { releaseThumb(); return; }
        const img = new Image();
        img.onload = () => { releaseThumb(); if (!cancelled) setShow(true); };
        img.onerror = () => { releaseThumb(); if (!cancelled) setShow(true); };
        img.src = url;
      });
    }, { rootMargin: '300px' });
    io.observe(el);
    return () => { cancelled = true; io.disconnect(); };
  }, [url]);
  return <img ref={ref} className="mi-thumb" src={show ? url : undefined} alt={name} loading="lazy" decoding="async" />;
}

/** 批量删除/清理用确认图标（细线） */
function TrashIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <path d="M4 7h16" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

export function MediaInboxPanel() {
  const [files, setFiles] = useState<InboxFile[]>([]);
  const [totalBytes, setTotalBytes] = useState(0);
  const [count, setCount] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [pageSize, setPageSize] = useState<number>(10);
  const [sortKey, setSortKey] = useState<SortKey>('mtime');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'' | 'image' | 'text' | 'other'>('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [preview, setPreview] = useState<{ rel: string; kind: 'image' | 'text'; text?: string; truncated?: boolean } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [confirmBatchDel, setConfirmBatchDel] = useState(false);
  const [busy, setBusy] = useState(false);
  // 搜索防抖计时器（280ms）
  const searchTimer = useRef<number | null>(null);
  // 搜索提交计数：防抖到期后 +1，驱动 loadPage 以最新 search 重新创建（修复竞态）
  const [searchCommit, setSearchCommit] = useState(0);
  // 选中集合（跨页保留；key=rel）。不依赖 files 列表，翻页/排序不清空选择。
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectedTotal = useMemo(() => {
    let bytes = 0;
    for (const rel of selected) {
      const f = files.find((x) => x.rel === rel);
      if (f) bytes += f.size;
    }
    return { count: selected.size, bytes };
  }, [selected, files]);

  // 预览 popover（top layer；Esc/Android 返回键收口）
  const previewPopRef = useRef<HTMLDivElement | null>(null);
  const poppedByBack = useRef(false);
  const closePreview = useCallback(() => {
    const el = previewPopRef.current;
    if (el) {
      try { el.hidePopover(); } catch { /* 幂等 */ }
      el.removeAttribute('popover');
    }
    if (!poppedByBack.current && history.state?.pliteInboxFs) history.back();
    poppedByBack.current = false;
    setPreview(null);
    setConfirmPurge(false);
    setConfirmBatchDel(false);
  }, []);
  const openPreviewPop = useCallback(() => {
    const el = previewPopRef.current;
    if (!el) return;
    try {
      el.setAttribute('popover', 'manual');
      el.showPopover();
      history.pushState({ pliteInboxFs: true }, '');
    } catch { /* 老 UA 无 popover，退化为无弹出 */ }
  }, []);
  useEffect(() => {
    const onPop = () => { poppedByBack.current = true; closePreview(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePreview(); };
    window.addEventListener('popstate', onPop);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('keydown', onKey); };
  }, [closePreview]);

  // 加载指定页（服务端排序+分页，一次拉全页）
  const loadPage = useCallback(async (targetPage: number, opts?: { keepSelection?: boolean }) => {
    setLoading(true);
    setErr('');
    try {
      const offset = (targetPage - 1) * pageSize;
      const qs = new URLSearchParams({ offset: String(offset), limit: String(pageSize), sort: sortKey, dir: sortDir });
      if (search) qs.set('q', search);
      if (typeFilter) qs.set('type', typeFilter);
      const r = await fetch(`/api/media-inbox/list?${qs}`, { credentials: 'include' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      setFiles(Array.isArray(j.files) ? j.files : []);
      setTotalBytes(Number(j.totalBytes) || 0);
      setCount(Number(j.count) || 0);
      setPage(Number(j.page) || targetPage);
      setTotalPages(Number(j.totalPages) || 1);
      if (!opts?.keepSelection) setSelected(new Set());
    } catch (e) {
      setErr(`加载失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
    // searchCommit 入依赖：搜索防抖到期后以最新 search 重建 loadPage → effect 自动按第 1 页刷新
  }, [pageSize, sortKey, sortDir, search, typeFilter, searchCommit]);

  // 首次加载 + 依赖变化（页容量/排序/搜索/类型）时回第 1 页
  useEffect(() => {
    void loadPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadPage]);

  // 刷新当前页（保留当前页码与选择）
  const refresh = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const offset = (page - 1) * pageSize;
      const qs = new URLSearchParams({ offset: String(offset), limit: String(pageSize), sort: sortKey, dir: sortDir });
      if (search) qs.set('q', search);
      if (typeFilter) qs.set('type', typeFilter);
      const r = await fetch(`/api/media-inbox/list?${qs}`, { credentials: 'include' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      setFiles(Array.isArray(j.files) ? j.files : []);
      setTotalBytes(Number(j.totalBytes) || 0);
      setCount(Number(j.count) || 0);
      setPage(Number(j.page) || page);
      setTotalPages(Number(j.totalPages) || 1);
      // 当前页删空且非第一页 → 回退上一页
      if (j.files?.length === 0 && (Number(j.page) || page) > 1) {
        await loadPage((Number(j.page) || page) - 1, { keepSelection: true });
        return;
      }
    } catch (e) {
      setErr(`加载失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, sortKey, sortDir, search, typeFilter, loadPage]);

  // 单个删除
  const del = useCallback(async (rel: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/media-inbox/file?path=${encodeURIComponent(rel)}`, {
        method: 'DELETE', credentials: 'include',
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setFiles((fs) => fs.filter((f) => f.rel !== rel));
      setCount((c) => Math.max(0, c - 1));
      setSelected((prev) => { const n = new Set(prev); n.delete(rel); return n; });
      closePreview();
      // 同步剩余（当前页删空回退）
      await refresh();
    } catch (e) {
      setErr(`删除失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [busy, closePreview, refresh]);

  // 批量删除
  const deleteBatch = useCallback(async (rels: string[]) => {
    if (busy || rels.length === 0) return;
    setBusy(true);
    try {
      const r = await fetch('/api/media-inbox/delete-batch', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: rels }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error ?? 'batch delete failed');
      setSelected(new Set());
      closePreview();
      await refresh();
    } catch (e) {
      setErr(`批量删除失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [busy, closePreview, refresh]);

  // 清理（按时间）
  const purge = useCallback(async (days: number) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch('/api/media-inbox/purge', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setSelected(new Set());
      closePreview();
      await loadPage(1);
    } catch (e) {
      setErr(`清理失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [busy, closePreview, loadPage]);

  // 预览
  const openPreview = useCallback(async (f: InboxFile) => {
    if (isImage(f.name)) {
      setPreview({ rel: f.rel, kind: 'image' });
      openPreviewPop();
      return;
    }
    if (isTextish(f.name)) {
      try {
        const r = await fetch(`/api/media-inbox/preview?path=${encodeURIComponent(f.rel)}`, { credentials: 'include' });
        const j = await r.json();
        if (!j.ok) throw new Error(j.error ?? 'preview failed');
        setPreview({ rel: f.rel, kind: 'text', text: String(j.text ?? ''), truncated: !!j.truncated });
        openPreviewPop();
      } catch (e) {
        setErr(`预览失败：${(e as Error).message}`);
      }
      return;
    }
    // 其他类型：直接下载
    window.open(`/api/media-inbox/file?path=${encodeURIComponent(f.rel)}`, '_blank');
  }, [openPreviewPop]);

  // 批量选择操作
  const toggleSelect = useCallback((rel: string) => {
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(rel)) n.delete(rel); else n.add(rel);
      return n;
    });
  }, []);
  const selectAllPage = useCallback(() => {
    setSelected((prev) => {
      const n = new Set(prev);
      const allOnPage = files.every((f) => n.has(f.rel));
      if (allOnPage) { for (const f of files) n.delete(f.rel); }
      else { for (const f of files) n.add(f.rel); }
      return n;
    });
  }, [files]);
  const invertSelection = useCallback(() => {
    setSelected((prev) => {
      const n = new Set(prev);
      for (const f of files) {
        if (n.has(f.rel)) n.delete(f.rel); else n.add(f.rel);
      }
      return n;
    });
  }, [files]);
  const clearSelection = useCallback(() => setSelected(new Set()), []);

  // 页码导航
  const goPage = useCallback((p: number) => {
    const tp = clampPage(p, totalPages);
    void loadPage(tp);
  }, [totalPages, loadPage]);
  // 页容量切换：只改 state，加载由 useEffect([loadPage]) 驱动回第 1 页
  const setPageSizeAndReset = useCallback((s: number) => {
    setPageSize(s);
  }, []);
  const toggleSort = useCallback((k: SortKey) => {
    setSortKey((prevKey) => {
      if (prevKey === k) {
        setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
        return prevKey;
      }
      setSortDir('desc');
      return k;
    });
  }, []);

  // 类型筛选：点同类型取消，点其他切换（选择清空；加载由 useEffect 驱动回第 1 页）
  const toggleTypeFilter = useCallback((t: 'image' | 'text' | 'other') => {
    setTypeFilter((prev) => (prev === t ? '' : t));
    setSelected(new Set());
  }, []);

  // 页码列表（首/尾 + 当前±1，移动端友好）
  const pageNums = useMemo(() => {
    const nums: number[] = [];
    const tp = totalPages;
    const add = (n: number) => { if (n >= 1 && n <= tp && !nums.includes(n)) nums.push(n); };
    add(1);
    add(tp);
    for (let i = page - 1; i <= page + 1; i++) add(i);
    return nums.sort((a, b) => a - b);
  }, [page, totalPages]);

  const allOnPageSelected = files.length > 0 && files.every((f) => selected.has(f.rel));

  return (
    <div className="mi-panel" data-testid="media-inbox">
      <div className="mi-head">
        <div className="mi-stats">
          <span>{count} 个文件</span>
          <span className="mi-dot">·</span>
          <span>{fmtBytes(totalBytes)}</span>
          <span className="mi-dot">·</span>
          <span>第 {page}/{totalPages} 页</span>
        </div>
        <div className="mi-actions">
          <button className="mi-btn" onClick={() => void refresh()} disabled={loading || busy}>刷新</button>
          <button className="mi-btn danger" onClick={() => { setConfirmPurge(true); openPreviewPop(); }} disabled={loading || busy || files.length === 0}>清理</button>
        </div>
      </div>

      {/* 搜索 + 类型筛选 + 排序 + 页容量工具行 */}
      <div className="mi-toolbar">
        <div className="mi-search">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.3-4.3" />
          </svg>
          <input
            className="mi-search-input"
            value={search}
            placeholder="搜索文件名…"
            onChange={(e) => {
            setSearch(e.target.value);
            setSelected(new Set());
            // 只改 state；加载由 useEffect([loadPage]) 统一驱动（防抖 280ms 在下方 effect）。
            // 旧写法在这里手动 loadPage(1)，闭包捕获旧 search，会晚于 effect 的正确请求
            // 返回并覆盖列表（打字越快越明显）——竞态已修。
            clearTimeout((searchTimer.current ?? 0) as number);
            searchTimer.current = window.setTimeout(() => { setSearchCommit((c) => c + 1); }, 280);
          }}
            disabled={loading || busy}
          />
        </div>
        <div className="mi-type-filter">
          <button className={`mi-chip ${typeFilter === 'image' ? 'on' : ''}`} onClick={() => toggleTypeFilter('image')} disabled={loading || busy}>图片</button>
          <button className={`mi-chip ${typeFilter === 'text' ? 'on' : ''}`} onClick={() => toggleTypeFilter('text')} disabled={loading || busy}>文本</button>
          <button className={`mi-chip ${typeFilter === 'other' ? 'on' : ''}`} onClick={() => toggleTypeFilter('other')} disabled={loading || busy}>其他</button>
        </div>
        <div className="mi-sort">
          <button className={`mi-chip ${sortKey === 'mtime' ? 'on' : ''}`} onClick={() => toggleSort('mtime')}>
            时间{sortKey === 'mtime' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
          </button>
          <button className={`mi-chip ${sortKey === 'size' ? 'on' : ''}`} onClick={() => toggleSort('size')}>
            大小{sortKey === 'size' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
          </button>
          <button className={`mi-chip ${sortKey === 'name' ? 'on' : ''}`} onClick={() => toggleSort('name')}>
            名称{sortKey === 'name' ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ''}
          </button>
        </div>
        <div className="mi-page-size">
          <label className="mi-lbl">每页</label>
          <select className="mi-select" value={pageSize} onChange={(e) => setPageSizeAndReset(Number(e.target.value))} disabled={loading || busy}>
            {PAGE_SIZES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
      </div>

      {err && <div className="mi-err">{err}</div>}

      {loading ? (
        <div className="mi-empty">加载中…</div>
      ) : files.length === 0 ? (
        <div className="mi-empty">收件箱空空的，还没有对话附件</div>
      ) : (
        <div className="mi-list">
          {files.map((f) => (
            <div key={f.rel} className={`mi-card ${selected.has(f.rel) ? 'sel' : ''}`}>
              <button
                className={`mi-check ${selected.has(f.rel) ? 'on' : ''}`}
                onClick={() => toggleSelect(f.rel)}
                aria-label={selected.has(f.rel) ? `取消选择 ${f.name}` : `选择 ${f.name}`}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="4" />
                  {selected.has(f.rel) && <path d="M8 12l3 3 5-6" />}
                </svg>
              </button>
              <button className="mi-card-main" onClick={() => void openPreview(f)}>
                {isImage(f.name) ? (
                  <ThumbImg rel={f.rel} name={f.name} />
                ) : (
                  <span className="mi-icon"><TypeIcon name={f.name} /></span>
                )}
                <span className="mi-meta">
                  <span className="mi-name">{f.name}</span>
                  <span className="mi-sub">{fmtBytes(f.size)} · {fmtTime(f.mtime)}</span>
                </span>
              </button>
              <button className="mi-del" onClick={() => void del(f.rel)} disabled={busy} aria-label={`删除 ${f.name}`}>
                <TrashIcon />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 页码导航 */}
      {!loading && totalPages > 1 && (
        <div className="mi-pager">
          <button className="mi-btn mi-page-btn" onClick={() => goPage(page - 1)} disabled={page <= 1 || loading}>‹ 上一页</button>
          {pageNums.map((n, i) => (
            <span key={n} className="mi-page-wrap">
              {i > 0 && pageNums[i - 1] !== n - 1 && <span className="mi-page-ellipsis">…</span>}
              <button className={`mi-page-num ${n === page ? 'on' : ''}`} onClick={() => goPage(n)} disabled={loading}>{n}</button>
            </span>
          ))}
          <button className="mi-btn mi-page-btn" onClick={() => goPage(page + 1)} disabled={page >= totalPages || loading}>下一页 ›</button>
        </div>
      )}

      {/* 批量操作条（有选择时浮现） */}
      {selected.size > 0 && (
        <div className="mi-batchbar">
          <span className="mi-batch-info">已选 {selectedTotal.count} 个 · {fmtBytes(selectedTotal.bytes)}</span>
          <button className="mi-btn" onClick={selectAllPage} disabled={loading || busy}>{allOnPageSelected ? '取消本页全选' : '全选本页'}</button>
          <button className="mi-btn" onClick={invertSelection} disabled={loading || busy}>反选</button>
          <button className="mi-btn" onClick={clearSelection} disabled={loading || busy}>清空</button>
          <button className="mi-btn danger" onClick={() => { setConfirmBatchDel(true); openPreviewPop(); }} disabled={busy}>
            <span className="mi-btn-icon"><TrashIcon size={13} /></span> 删除
          </button>
        </div>
      )}

      {/* 预览/清理/批量删除 popover（top layer；点击背景收口） */}
      <div ref={previewPopRef} className="mi-pop" onClick={() => closePreview()}>
        <div className="mi-pop-body" onClick={(e) => e.stopPropagation()}>
          {confirmPurge ? (
            <>
              <div className="mi-pop-title">按时间清理收件箱</div>
              <div className="mi-purge-btns">
                <button className="mi-btn" onClick={() => void purge(7)} disabled={busy}>7 天前</button>
                <button className="mi-btn" onClick={() => void purge(30)} disabled={busy}>30 天前</button>
                <button className="mi-btn danger" onClick={() => void purge(0)} disabled={busy}>全部</button>
              </div>
              <div className="mi-purge-note">删除不可恢复，谨慎操作</div>
            </>
          ) : confirmBatchDel ? (
            <>
              <div className="mi-pop-title">删除选中的 {selectedTotal.count} 个文件？</div>
              <div className="mi-purge-note">共 {fmtBytes(selectedTotal.bytes)}，删除不可恢复。此操作会移除当前已选中的全部文件（含跨页选择）。</div>
              <div className="mi-purge-btns">
                <button className="mi-btn" onClick={closePreview} disabled={busy}>取消</button>
                <button className="mi-btn danger" onClick={() => void deleteBatch([...selected])} disabled={busy}>确认删除</button>
              </div>
            </>
          ) : preview && (
            <>
              <div className="mi-pop-head">
                <span className="mi-pop-name">{preview.rel.split('/').pop()}</span>
                <button className="mi-btn danger" onClick={() => void del(preview.rel)} disabled={busy}>删除</button>
                <button className="mi-btn" onClick={() => closePreview()}>关闭</button>
              </div>
              {preview.kind === 'image' ? (
                <img className="mi-pop-img" src={`/api/media-inbox/file?path=${encodeURIComponent(preview.rel)}`} alt="" />
              ) : (
                <pre className="mi-pop-text">{preview.text}{preview.truncated ? '\n\n…（已截断，仅前 4KB）' : ''}</pre>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
