/**
 * 共享纯数据零 eval 交互面板模板编译器 + Desktop DSL 降级映射器（@polaris/chat-ui，W3-X2）：
 * - 三端通跑（Phone / Lite / Desktop）同一套纯 JSON 模板规范（table / checklist / dashboard / timeline / calc）；
 * - 零 eval / new Function，严格满足 SANDBOX_CSP；
 * - 提供 panelTemplateToDesktopDsl 将模板降级映射为 Desktop cap.ui.render 原生 DSL 节点。
 */

export const BUILTIN_TEMPLATE_IDS = ['table', 'checklist', 'dashboard', 'timeline', 'calc'];

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 将纯数据模板编译为自包含零 eval 沙箱 HTML（用于 Lite html-preview / Phone / Desktop 沙箱车道） */
export function renderPanelTemplateHtml(templateId, data = {}) {
  const title = escHtml(data.title || templateId);
  let body = '';

  if (templateId === 'dashboard') {
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const cards = metrics
      .map(
        (m) =>
          `<div class="card"><div class="lbl">${escHtml(m.label)}</div><div class="val">${escHtml(m.value)}</div>${
            m.delta ? `<div class="sub">${escHtml(m.delta)}</div>` : ''
          }</div>`,
      )
      .join('');
    body = `<div class="grid">${cards || '<div class="empty">暂无指标</div>'}</div>`;
  } else if (templateId === 'table') {
    const cols = Array.isArray(data.columns) ? data.columns : [];
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const thead = cols.map((c) => `<th>${escHtml(typeof c === 'string' ? c : c.label ?? c.key)}</th>`).join('');
    const tbody = rows
      .map((r) => {
        const cells = Array.isArray(r)
          ? r
          : cols.map((c) => r[typeof c === 'string' ? c : c.key]);
        return `<tr>${cells.map((v) => `<td>${escHtml(v)}</td>`).join('')}</tr>`;
      })
      .join('');
    body = `<div class="tbl-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`;
  } else if (templateId === 'checklist') {
    const items = Array.isArray(data.items) ? data.items : [];
    body = `<ul class="list">${items
      .map(
        (it) =>
          `<li class="${it.done ? 'done' : ''}"><label><input type="checkbox" ${it.done ? 'checked' : ''} /><span>${escHtml(
            it.text ?? it.label ?? '',
          )}</span></label></li>`,
      )
      .join('')}</ul>`;
  } else if (templateId === 'timeline') {
    const events = Array.isArray(data.events) ? data.events : [];
    body = `<ol class="tl">${events
      .map(
        (ev) =>
          `<li><div class="tl-time">${escHtml(ev.time ?? '')}</div><div class="tl-title">${escHtml(ev.title ?? '')}</div>${
            ev.detail ? `<div class="tl-detail">${escHtml(ev.detail)}</div>` : ''
          }</li>`,
      )
      .join('')}</ol>`;
  } else if (templateId === 'calc') {
    const items = Array.isArray(data.inputs) ? data.inputs : [];
    body = `<div class="calc">${items
      .map(
        (inp) =>
          `<div class="calc-row"><span>${escHtml(inp.label ?? inp.name)}</span><strong>${escHtml(inp.value ?? '')} ${escHtml(
            inp.unit ?? '',
          )}</strong></div>`,
      )
      .join('')}${data.result !== undefined ? `<div class="calc-res">结果：${escHtml(data.result)}</div>` : ''}</div>`;
  } else {
    body = `<pre class="raw">${escHtml(JSON.stringify(data, null, 2))}</pre>`;
  }

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${title}</title>
<style>
:root{color-scheme:light dark;--bg:#f7f8fa;--card:#fff;--fg:#101828;--dim:#667085;--bd:rgba(15,23,42,.1);--ac:#1d4ed8}
@media(prefers-color-scheme:dark){:root{--bg:#16161a;--card:#1f1f26;--fg:#e2ded6;--dim:#9c968d;--bd:rgba(230,220,200,.14);--ac:#c7a66b}}
body{margin:0;padding:14px;font:13.5px/1.55 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
h1{margin:0 0 12px;font-size:15px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}
.card{padding:12px;border-radius:10px;background:var(--card);border:1px solid var(--bd)}
.lbl{font-size:11.5px;color:var(--dim)}.val{font-size:20px;font-weight:700;margin-top:4px;color:var(--ac)}.sub{font-size:11px;color:var(--dim);margin-top:2px}
.tbl-wrap{overflow-x:auto;background:var(--card);border:1px solid var(--bd);border-radius:10px}
table{width:100%;border-collapse:collapse;font-size:12.5px}th,td{padding:8px 10px;border-bottom:1px solid var(--bd);text-align:left}th{color:var(--dim);font-weight:600}
.list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.list li{padding:9px 12px;border-radius:8px;background:var(--card);border:1px solid var(--bd)}.list li.done span{text-decoration:line-through;color:var(--dim)}
.list label{display:flex;gap:8px;align-items:center}
.tl{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:10px}.tl-time{font-size:11px;color:var(--dim)}.tl-title{font-weight:600}.tl-detail{font-size:12px;color:var(--dim)}
.calc{display:flex;flex-direction:column;gap:8px}.calc-row{display:flex;justify-content:space-between;padding:8px 12px;background:var(--card);border:1px solid var(--bd);border-radius:8px}
.calc-res{padding:10px 12px;border-radius:8px;background:var(--card);border:1px solid var(--ac);font-weight:700;color:var(--ac)}
</style></head><body><h1>${title}</h1>${body}</body></html>`;
}

/** 映射到 Desktop cap.ui.render 原生 DSL 节点（dashboard/table/checklist/timeline/calc 无缝降级） */
export function panelTemplateToDesktopDsl(templateId, data = {}) {
  const title = String(data.title || templateId);
  if (templateId === 'dashboard') {
    const metrics = Array.isArray(data.metrics) ? data.metrics.slice(0, 12) : [];
    return {
      type: 'vstack',
      children: [
        { type: 'text', content: title, variant: 'heading' },
        {
          type: 'hstack',
          children: metrics.map((m) => ({
            type: 'metric',
            label: String(m.label ?? ''),
            value: String(m.value ?? ''),
            delta: m.delta ? String(m.delta) : undefined,
          })),
        },
      ],
    };
  }
  if (templateId === 'table') {
    const cols = Array.isArray(data.columns)
      ? data.columns.map((c) => (typeof c === 'string' ? c : String(c.label ?? c.key ?? '')))
      : [];
    const rows = Array.isArray(data.rows)
      ? data.rows.slice(0, 30).map((r) => (Array.isArray(r) ? r.map(String) : cols.map((_, idx) => String(Object.values(r)[idx] ?? ''))))
      : [];
    return {
      type: 'vstack',
      children: [
        { type: 'text', content: title, variant: 'heading' },
        { type: 'table', columns: cols, rows },
      ],
    };
  }
  const lines = Array.isArray(data.items)
    ? data.items.map((it) => `${it.done ? '[x]' : '[ ]'} ${it.text ?? it.label ?? ''}`)
    : Array.isArray(data.events)
      ? data.events.map((ev) => `${ev.time ?? ''} ${ev.title ?? ''}`.trim())
      : [JSON.stringify(data)];
  return {
    type: 'vstack',
    children: [
      { type: 'text', content: title, variant: 'heading' },
      ...lines.slice(0, 20).map((line) => ({ type: 'text', content: String(line) })),
    ],
  };
}
