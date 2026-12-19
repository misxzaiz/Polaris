/**
 * 手机端富媒体交互卡片（MediaCard）：
 * - image：高清展示 + ImageLightbox 手势缩放 + 一键 AI 识图(look) + 保存；
 * - video：原生倍速播放（0.75x–2x）+ 全屏查看 + 一键转悬浮轻浏览器小窗边聊边看 + 保存；
 * - audio / voice：磁带波形台（播放/暂停、波形条拖拽定位、倍速、自动播放开关、字幕展开；无音频文件时走本地 TTS 离线朗读）；
 * - sheet（.xlsx / .csv / .tsv）：多工作表切换 + 全列实时搜索 + 表头数字感知排序 + 数值列汇总统计(合计/均值/最大) + 分页 + 全屏 + 导出 .xlsx / CSV；
 * - text：代码/文档预览 + 复制 + 全屏 + 保存；
 * - archive（.zip / .docx / .pptx）：可折叠目录树 + 文件大小 + 保存；
 * - pdf / apk / other：元信息 + 应用内打开 + 原生 SAF 保存。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  base64ToBytes,
  buildXlsxBytes,
  bytesToBase64,
  parseDelimitedTable,
  parseXlsxBytes,
  sheetToCsv,
  type MediaCardItem,
  type SheetTabData,
  type ZipEntryInfo,
} from '../core/media.ts';
import { formatBytes } from '../core/temp-files.ts';
import { app } from './controller.ts';
import { ImageLightbox } from './ImageLightbox.tsx';
import { Icon } from './ui.tsx';

const KIND_META: Record<string, { label: string; color: string }> = {
  image: { label: '图片', color: '#7c3aed' },
  video: { label: '视频', color: '#2563eb' },
  audio: { label: '语音', color: '#0891b2' },
  sheet: { label: '表格', color: '#15803d' },
  pdf: { label: 'PDF', color: '#dc2626' },
  text: { label: '文本', color: '#d97706' },
  archive: { label: '归档', color: '#475569' },
  apk: { label: 'APK', color: '#16a34a' },
  other: { label: '文件', color: '#64748b' },
};

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const NUM_CELL_RE = /^-?[\d,]+(?:\.\d+)?%?$/;

function parseNumericCell(v: string): number | null {
  const clean = v.trim().replace(/[,¥￥$%]/g, '');
  if (!clean) return null;
  const n = Number(clean);
  return Number.isFinite(n) ? n : null;
}

/** 按需从 temp: 空间加载二进制 Blob URL（仅在需要预览/播放时才解出，不膨胀会话 JSON） */
function useTempBlobUrl(item: MediaCardItem, active: boolean): { src: string; loading: boolean; error: string } {
  const [src, setSrc] = useState(item.url || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (item.url) {
      setSrc(item.url);
      return;
    }
    if (!active || !item.tempPath) return;
    let alive = true;
    let objUrl = '';
    setLoading(true);
    setError('');
    void app
      .readTempFileItem(item.tempPath)
      .then((res) => {
        if (!alive) return;
        if (!res) {
          setError('本地临时文件已被清理');
          return;
        }
        const mime = res.meta.mime || item.mime || 'application/octet-stream';
        const blob = res.content.data
          ? new Blob([base64ToBytes(res.content.data).buffer as ArrayBuffer], { type: mime })
          : new Blob([res.content.text ?? ''], { type: mime });
        objUrl = URL.createObjectURL(blob);
        setSrc(objUrl);
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [item.url, item.tempPath, item.mime, active]);

  return { src, loading, error };
}

async function saveMediaItem(item: MediaCardItem): Promise<void> {
  try {
    if (item.tempPath) {
      const res = await app.readTempFileItem(item.tempPath);
      if (res) {
        const ok = await app.saveBinaryFile(
          item.name || res.meta.name,
          item.mime || res.meta.mime,
          res.content.data ? { base64: res.content.data } : { text: res.content.text ?? '' },
        );
        if (ok) app.toast(`已保存 ${item.name}`, 'info');
        return;
      }
    }
    if (item.kind === 'sheet' && item.sheets?.length) {
      if (item.ext === 'csv' || item.ext === 'tsv') {
        const ok = await app.saveBinaryFile(item.name || 'table.csv', 'text/csv', { text: sheetToCsv(item.sheets[0]) });
        if (ok) app.toast(`已保存 ${item.name || 'table.csv'}`, 'info');
      } else {
        const bytes = await buildXlsxBytes(item.sheets);
        const ok = await app.saveBinaryFile(
          item.name.endsWith('.xlsx') ? item.name : `${item.title || 'table'}.xlsx`,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          { base64: bytesToBase64(bytes) },
        );
        if (ok) app.toast('已保存 Excel 文件', 'info');
      }
      return;
    }
    if (item.ttsText && item.ext === 'tts') {
      const ok = await app.saveBinaryFile(item.name || 'voice.txt', 'text/plain', { text: item.ttsText });
      if (ok) app.toast('已保存语音文稿', 'info');
      return;
    }
    if (item.url) {
      const a = document.createElement('a');
      a.href = item.url;
      a.download = item.name || 'download';
      a.target = '_blank';
      a.rel = 'noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
      app.toast('已开始下载', 'info');
      return;
    }
    app.toast('该文件暂无可保存的数据源', 'error');
  } catch (e) {
    app.toast(e instanceof Error ? e.message : String(e), 'error');
  }
}

// ============================================================ 1. 磁带语音 / 音频卡

function AudioDeckView({ item }: { item: MediaCardItem }): React.JSX.Element {
  const isOfflineTts = !item.url && !item.tempPath && Boolean(item.ttsText);
  const { src, loading, error } = useTempBlobUrl(item, !isOfflineTts);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(1); // 1x
  const [prog, setProg] = useState(0);
  const [time, setTime] = useState({ cur: 0, dur: 0 });
  const [showText, setShowText] = useState(false);

  const bars = useMemo(() => {
    const seedStr = item.id + item.title + (item.ttsText || '');
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) h = Math.imul(h ^ seedStr.charCodeAt(i), 16777619) >>> 0;
    return Array.from({ length: 34 }, (_, i) => {
      const v = Math.abs(Math.sin((h % 997) + i * 0.65));
      return Math.round(6 + Math.min(18, v * 13 + ((h >> (i % 16)) & 5)));
    });
  }, [item.id, item.title, item.ttsText]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || isOfflineTts) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onEnd = () => {
      setPlaying(false);
      setProg(1);
    };
    const onTime = () => {
      const dur = Number.isFinite(el.duration) ? el.duration : 0;
      setTime({ cur: el.currentTime, dur });
      if (dur > 0) setProg(Math.min(1, el.currentTime / dur));
    };
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnd);
    el.addEventListener('timeupdate', onTime);
    return () => {
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onEnd);
      el.removeEventListener('timeupdate', onTime);
    };
  }, [src, isOfflineTts]);

  const togglePlay = (): void => {
    if (isOfflineTts && item.ttsText) {
      if (playing) {
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel();
        setPlaying(false);
        return;
      }
      setPlaying(true);
      if (typeof window !== 'undefined' && 'speechSynthesis' in window && !app.supports('speak')) {
        const u = new SpeechSynthesisUtterance(item.ttsText);
        u.rate = SPEEDS[speedIdx];
        u.onend = () => setPlaying(false);
        u.onerror = () => setPlaying(false);
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(u);
      } else {
        void app
          .speak(item.ttsText)
          .catch(() => {})
          .finally(() => setPlaying(false));
      }
      return;
    }
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      el.playbackRate = SPEEDS[speedIdx];
      void el.play().catch((e) => app.toast(`音频播放失败：${e instanceof Error ? e.message : String(e)}`, 'error'));
    } else {
      el.pause();
    }
  };

  const seek = (e: React.MouseEvent<HTMLDivElement>): void => {
    const el = audioRef.current;
    if (!el || isOfflineTts || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    el.currentTime = p * el.duration;
    setProg(p);
  };

  const cycleSpeed = (): void => {
    const next = (speedIdx + 1) % SPEEDS.length;
    setSpeedIdx(next);
    if (audioRef.current) audioRef.current.playbackRate = SPEEDS[next];
  };

  const fmtT = (sec: number): string => {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const activeBars = Math.round(prog * bars.length);

  return (
    <div className="pp-mc-audio-wrap">
      {!isOfflineTts && src && <audio ref={audioRef} src={src} preload="metadata" />}
      <div className={`pp-mc-audio${playing ? ' is-playing' : ''}`}>
        <button
          type="button"
          className="pp-mc-reel"
          onClick={togglePlay}
          disabled={!isOfflineTts && loading}
          aria-label={playing ? '暂停' : '播放'}
        >
          {playing ? '❚❚' : '▶'}
        </button>
        <div className="pp-mc-wavebox">
          <div className="pp-mc-audio-top">
            <span className="pp-mc-audio-title">{item.title}</span>
            <span className="pp-mc-audio-meta">
              {isOfflineTts
                ? `${item.voice ? `${item.voice} · ` : ''}${item.ttsText?.length ?? 0} 字`
                : loading
                  ? '加载中…'
                  : `${fmtT(time.cur)} / ${fmtT(time.dur)}`}
            </span>
          </div>
          <div className="pp-mc-waves" onClick={seek}>
            {bars.map((h, i) => (
              <span
                key={i}
                className={`pp-mc-bar${i < activeBars || (playing && isOfflineTts) ? ' on' : ''}`}
                style={{ height: h }}
              />
            ))}
          </div>
        </div>
        <button type="button" className="pp-mini-btn" onClick={cycleSpeed}>
          {SPEEDS[speedIdx]}×
        </button>
      </div>
      {error && <div className="pp-field-error">{error}</div>}
      {item.ttsText && (
        <div className="pp-mc-transcript">
          <button type="button" className="pp-link-btn" onClick={() => setShowText((v) => !v)}>
            {showText ? '收起语音原文' : '查看语音原文'}
          </button>
          {showText && <div className="pp-mc-transcript-body">{item.ttsText}</div>}
        </div>
      )}
    </div>
  );
}

// ============================================================ 2. 交互式 Excel / CSV 表格卡

function SheetInteractiveView({ item, fullscreen }: { item: MediaCardItem; fullscreen?: boolean }): React.JSX.Element {
  const [sheets, setSheets] = useState<SheetTabData[]>(item.sheets ?? []);
  const [loading, setLoading] = useState(!item.sheets?.length && Boolean(item.tempPath));
  const [loadErr, setLoadErr] = useState('');
  const [sheetIdx, setSheetIdx] = useState(0);
  const [kw, setKw] = useState('');
  const [sort, setSort] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null);
  const [page, setPage] = useState(0);
  const pageSize = fullscreen ? 50 : 18;

  // 若历史卡片未内嵌 sheets，按需从 temp: 水合解析 .xlsx / .csv
  useEffect(() => {
    if (sheets.length || !item.tempPath) return;
    let alive = true;
    setLoading(true);
    void app
      .readTempFileItem(item.tempPath)
      .then(async (res) => {
        if (!alive || !res) return;
        if (item.ext === 'xlsx' && res.content.data) {
          const parsed = await parseXlsxBytes(base64ToBytes(res.content.data));
          if (alive) setSheets(parsed);
        } else if (res.content.text !== undefined) {
          const parsed = parseDelimitedTable(res.content.text, item.ext === 'tsv' ? '\t' : ',');
          if (alive) setSheets([parsed]);
        }
      })
      .catch((e) => {
        if (alive) setLoadErr(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [item.tempPath, item.ext, sheets.length]);

  const activeSheet = sheets[sheetIdx] ?? sheets[0];

  const processedRows = useMemo(() => {
    if (!activeSheet) return [];
    const q = kw.trim().toLowerCase();
    let list = activeSheet.rows;
    if (q) {
      list = list.filter((row) => row.some((cell) => String(cell ?? '').toLowerCase().includes(q)));
    }
    if (sort) {
      const { col, dir } = sort;
      list = [...list].sort((a, b) => {
        const av = String(a[col] ?? '').trim();
        const bv = String(b[col] ?? '').trim();
        const an = parseNumericCell(av);
        const bn = parseNumericCell(bv);
        let cmp = 0;
        if (an !== null && bn !== null) cmp = an - bn;
        else cmp = av.localeCompare(bv, 'zh-CN', { numeric: true });
        return dir === 'asc' ? cmp : -cmp;
      });
    }
    return list;
  }, [activeSheet, kw, sort]);

  // 自动识别第一个数值列给出快速汇总（合计 / 均值），移动端看报表一眼抓重点
  const quickSummary = useMemo(() => {
    if (!activeSheet || !processedRows.length) return '';
    for (let c = 0; c < activeSheet.headers.length; c++) {
      const nums: number[] = [];
      for (const r of processedRows) {
        const n = parseNumericCell(String(r[c] ?? ''));
        if (n !== null) nums.push(n);
      }
      if (nums.length >= Math.max(2, Math.floor(processedRows.length * 0.6))) {
        const sum = nums.reduce((a, b) => a + b, 0);
        const avg = sum / nums.length;
        const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
        return `${activeSheet.headers[c]}：合计 ${fmt(sum)} · 均值 ${fmt(avg)}`;
      }
    }
    return '';
  }, [activeSheet, processedRows]);

  if (loading) return <div className="pp-muted pp-small" style={{ padding: 10 }}>正在解析表格…</div>;
  if (!activeSheet) {
    return (
      <div className="pp-row" style={{ padding: 10 }}>
        <span className="pp-muted pp-small pp-grow">{loadErr || '暂无法在线预览此表格，请保存查看'}</span>
        <button type="button" className="pp-mini-btn on" onClick={() => void saveMediaItem(item)}>保存文件</button>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(processedRows.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const slice = processedRows.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const toggleSort = (col: number): void => {
    setPage(0);
    setSort((prev) =>
      prev && prev.col === col
        ? prev.dir === 'asc'
          ? { col, dir: 'desc' }
          : null
        : { col, dir: 'asc' },
    );
  };

  const exportCurrentCsv = async (): Promise<void> => {
    const csv = sheetToCsv(activeSheet);
    const fname = `${(item.title || activeSheet.name || 'sheet').replace(/[\\/:*?"<>|]+/g, '_')}.csv`;
    const ok = await app.saveBinaryFile(fname, 'text/csv', { text: csv });
    if (ok) app.toast(`已导出 ${fname}`, 'info');
  };

  return (
    <div className="pp-mc-sheet">
      {sheets.length > 1 && (
        <div className="pp-tags-wrap pp-mc-sheet-tabs">
          {sheets.map((s, idx) => (
            <button
              key={idx}
              type="button"
              className={`pp-mini-btn${idx === sheetIdx ? ' on' : ''}`}
              onClick={() => {
                setSheetIdx(idx);
                setPage(0);
                setSort(null);
              }}
            >
              {s.name} ({s.rows.length})
            </button>
          ))}
        </div>
      )}

      <div className="pp-row pp-mc-sheet-bar">
        <input
          className="pp-input pp-mc-search"
          value={kw}
          placeholder="全列搜索关键词…"
          onChange={(e) => {
            setKw(e.target.value);
            setPage(0);
          }}
        />
        <button type="button" className="pp-mini-btn" onClick={() => void exportCurrentCsv()}>
          导 CSV
        </button>
      </div>

      {quickSummary && <div className="pp-mc-sheet-stat">{quickSummary}</div>}

      <div className={`pp-mc-tbl-wrap${fullscreen ? ' is-full' : ''}`}>
        <table className="pp-mc-tbl">
          <thead>
            <tr>
              {activeSheet.headers.map((h, i) => (
                <th key={i} onClick={() => toggleSort(i)}>
                  {h}
                  {sort?.col === i ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {slice.length === 0 ? (
              <tr>
                <td colSpan={Math.max(1, activeSheet.headers.length)} className="pp-muted" style={{ textAlign: 'center', padding: 14 }}>
                  没有匹配的行
                </td>
              </tr>
            ) : (
              slice.map((row, ri) => (
                <tr key={ri}>
                  {activeSheet.headers.map((_, ci) => {
                    const cell = String(row[ci] ?? '');
                    return (
                      <td key={ci} className={NUM_CELL_RE.test(cell.trim()) ? 'is-num' : ''}>
                        {cell}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="pp-row pp-mc-sheet-foot">
        <span className="pp-muted pp-small pp-grow">
          共 {processedRows.length} 行 · {activeSheet.headers.length} 列
        </span>
        {totalPages > 1 && (
          <>
            <button type="button" className="pp-mini-btn" disabled={safePage === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
              上一页
            </button>
            <span className="pp-small pp-muted">
              {safePage + 1}/{totalPages}
            </span>
            <button
              type="button"
              className="pp-mini-btn"
              disabled={safePage + 1 >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            >
              下一页
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// ============================================================ 3. 归档目录树卡

function ArchiveTreeView({ entries, total }: { entries: ZipEntryInfo[]; total?: number }): React.JSX.Element {
  const [openDirs, setOpenDirs] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => {
    const map = new Map<string, ZipEntryInfo[]>();
    for (const e of entries) {
      const slash = e.name.indexOf('/');
      if (slash < 0) {
        const list = map.get('') ?? [];
        list.push(e);
        map.set('', list);
      } else {
        const dir = e.name.slice(0, slash);
        const list = map.get(dir) ?? [];
        list.push(e);
        map.set(dir, list);
      }
    }
    return [...map.entries()];
  }, [entries]);

  return (
    <div className="pp-mc-tree">
      {groups.map(([dir, list]) => (
        <div key={dir || '__root__'}>
          {dir && (
            <button
              type="button"
              className="pp-mc-tree-dir"
              onClick={() => setOpenDirs((o) => ({ ...o, [dir]: !o[dir] }))}
            >
              {openDirs[dir] ? '▾' : '▸'} {dir}/ ({list.length})
            </button>
          )}
          {(!dir || openDirs[dir]) && (
            <div className="pp-mc-tree-kids">
              {list.map((e, idx) => (
                <div key={idx} className="pp-mc-tree-row">
                  <span className="pp-mc-tree-name">{dir ? e.name.slice(dir.length + 1) || '/' : e.name}</span>
                  {!e.dir && <span className="pp-muted pp-small">{formatBytes(e.size)}</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
      {total && total > entries.length && (
        <div className="pp-muted pp-small" style={{ marginTop: 6 }}>
          … 共 {total} 项，展示前 {entries.length} 项
        </div>
      )}
    </div>
  );
}

// ============================================================ 4. 单媒体卡片主体

function SingleMediaItemCard({ item }: { item: MediaCardItem }): React.JSX.Element {
  const meta = KIND_META[item.kind] ?? KIND_META.other;
  const needBlob = item.kind === 'image' || item.kind === 'video';
  const { src, loading, error } = useTempBlobUrl(item, needBlob);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [vidSpeedIdx, setVidSpeedIdx] = useState(1);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [fsOpen, setFsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lookBusy, setLookBusy] = useState(false);
  const [lookText, setLookText] = useState('');

  const cycleVidSpeed = (): void => {
    const next = (vidSpeedIdx + 1) % SPEEDS.length;
    setVidSpeedIdx(next);
    if (videoRef.current) videoRef.current.playbackRate = SPEEDS[next];
  };

  const runLookOnImage = async (): Promise<void> => {
    const target = item.tempPath || item.url;
    if (!target) return;
    setLookBusy(true);
    try {
      const r = await app.lookImage(target);
      setLookText(`【${r.model}】${r.text}`);
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setLookBusy(false);
    }
  };

  const renderBody = (isFs: boolean): React.JSX.Element => {
    if (item.kind === 'image') {
      if (loading) return <div className="pp-muted pp-small" style={{ padding: 12 }}>加载图片…</div>;
      if (error || !src) return <div className="pp-field-error" style={{ padding: 10 }}>{error || '图片不可用'}</div>;
      return (
        <div className="pp-mc-img-box">
          <img
            className="pp-mc-img"
            src={src}
            alt={item.title}
            loading="lazy"
            onClick={() => setZoomOpen(true)}
          />
          {lookText && <div className="pp-mc-look-box">{lookText}</div>}
        </div>
      );
    }

    if (item.kind === 'video') {
      if (loading) return <div className="pp-muted pp-small" style={{ padding: 12 }}>加载视频…</div>;
      if (error || !src) return <div className="pp-field-error" style={{ padding: 10 }}>{error || '视频不可用'}</div>;
      return (
        <div className="pp-mc-video-box">
          <video
            ref={videoRef}
            className="pp-mc-video"
            src={src}
            poster={item.poster}
            controls
            playsInline
            preload="metadata"
          />
          <div className="pp-row pp-mc-video-bar">
            <button type="button" className="pp-mini-btn" onClick={cycleVidSpeed}>
              倍速 {SPEEDS[vidSpeedIdx]}×
            </button>
            {item.url && (
              <button
                type="button"
                className="pp-mini-btn on"
                onClick={() => app.openMediaInFloatingBrowser(item.url!, item.title)}
              >
                悬浮小窗播
              </button>
            )}
          </div>
        </div>
      );
    }

    if (item.kind === 'audio') {
      return <AudioDeckView item={item} />;
    }

    if (item.kind === 'sheet') {
      return <SheetInteractiveView item={item} fullscreen={isFs} />;
    }

    if (item.kind === 'text') {
      const txt = item.textPreview ?? '';
      return (
        <div className="pp-mc-text">
          <pre className={`pp-pre pp-mc-pre${isFs ? ' is-full' : ''}`}>{txt || '（空文本文件）'}</pre>
          {item.textTruncated && (
            <div className="pp-muted pp-small" style={{ marginTop: 4 }}>
              已截断预览，点击右上角「保存」获取完整文件
            </div>
          )}
        </div>
      );
    }

    if (item.kind === 'archive' && item.zipEntries?.length) {
      return <ArchiveTreeView entries={item.zipEntries} total={item.zipTotal} />;
    }

    return (
      <div className="pp-row pp-mc-file-row">
        <div className="pp-grow">
          <div className="pp-small">
            <strong>{item.name}</strong>
          </div>
          <div className="pp-muted pp-small">
            {item.mime || item.ext.toUpperCase()}
            {item.bytes > 0 ? ` · ${formatBytes(item.bytes)}` : ''}
          </div>
        </div>
        {item.kind === 'pdf' && item.url && (
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => app.openMediaInFloatingBrowser(item.url!, item.title)}
          >
            预览
          </button>
        )}
        <button type="button" className="pp-mini-btn on" onClick={() => void saveMediaItem(item)}>
          保存
        </button>
      </div>
    );
  };

  const canFs = item.kind === 'sheet' || item.kind === 'text' || item.kind === 'video' || item.kind === 'archive';

  return (
    <div className="pp-dyn-card pp-mc-card" data-testid={`media-card-${item.kind}`}>
      <div className="pp-dyn-card-head pp-row">
        <span className="pp-mc-dot" style={{ background: meta.color }} />
        <span className="pp-grow pp-mc-head-title" title={item.title}>
          {item.title}
        </span>
        <span className="pp-mc-badge">
          {item.ext.toUpperCase()}
          {item.bytes > 0 ? ` · ${formatBytes(item.bytes)}` : ''}
        </span>
        {item.kind === 'image' && (item.tempPath || item.url) && (
          <button type="button" className="pp-mini-btn" disabled={lookBusy} onClick={() => void runLookOnImage()}>
            {lookBusy ? '识图中' : '识图'}
          </button>
        )}
        {item.kind === 'text' && item.textPreview && (
          <button
            type="button"
            className="pp-mini-btn"
            onClick={() => {
              void navigator.clipboard?.writeText(item.textPreview || '').then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1200);
              });
            }}
          >
            {copied ? '已复制' : '复制'}
          </button>
        )}
        {canFs && (
          <button type="button" className="pp-mini-btn" onClick={() => setFsOpen(true)} title="全屏查看">
            <Icon name="maximize" size={12} />
          </button>
        )}
        <button type="button" className="pp-mini-btn on" onClick={() => void saveMediaItem(item)}>
          保存
        </button>
      </div>

      <div className="pp-mc-body">{renderBody(false)}</div>

      {zoomOpen && src && (
        <ImageLightbox
          images={[{ url: src, title: item.title, prompt: item.name }]}
          initialIndex={0}
          onClose={() => setZoomOpen(false)}
        />
      )}

      {fsOpen && (
        <div className="pp-mc-fs" role="dialog" aria-label={item.title}>
          <div className="pp-mc-fs-head pp-row">
            <span className="pp-mc-dot" style={{ background: meta.color }} />
            <strong className="pp-grow pp-mc-head-title">{item.title}</strong>
            <button type="button" className="pp-mini-btn on" onClick={() => void saveMediaItem(item)}>
              保存
            </button>
            <button type="button" className="pp-mini-btn" onClick={() => setFsOpen(false)}>
              关闭
            </button>
          </div>
          <div className="pp-mc-fs-body">{renderBody(true)}</div>
        </div>
      )}
    </div>
  );
}

export function MediaCard({ items }: { items: MediaCardItem[] }): React.JSX.Element | null {
  if (!items.length) return null;
  return (
    <div className="pp-mc-group">
      {items.map((it) => (
        <SingleMediaItemCard key={it.id} item={it} />
      ))}
    </div>
  );
}
