/**
 * 日常记账工作台面板（LedgerPanel）：
 * 支持月度收支/预算进度、一键快记、按日明细与删除、分类占比统计、预算设置与 CSV 导出。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { app } from '../controller.ts';
import {
  LEDGER_NS,
  addBillToKv,
  addBillsToKv,
  budgetHint,
  computeStats,
  currentMonth,
  dayKeyOf,
  deleteBillFromKv,
  fmtMoney,
  loadLedgerSettings,
  loadMonthBills,
  parseBatchBillLines,
  shiftMonth,
  toCsv,
  type LedgerBill,
  type LedgerKv,
  type LedgerSettings,
} from '../../core/ledger.ts';
import { Button, Field } from '../ui.tsx';

function makeAppLedgerKv(): LedgerKv {
  return {
    get: (k) => app.pluginKvGet(LEDGER_NS, k),
    set: (k, v) => app.pluginKvSet(LEDGER_NS, k, v),
    keys: () => app.pluginKvKeys(LEDGER_NS),
  };
}

export function LedgerPanel(): React.JSX.Element {
  const kv = useMemo(() => makeAppLedgerKv(), []);
  const [month, setMonth] = useState(() => currentMonth());
  const [tab, setTab] = useState<'list' | 'add' | 'stats' | 'budget'>('list');
  const [settings, setSettings] = useState<LedgerSettings | null>(null);
  const [bills, setBills] = useState<LedgerBill[]>([]);
  const [catFilter, setCatFilter] = useState('');
  const [busy, setBusy] = useState(false);

  // 快记表单（单笔 / 批量）
  const [addMode, setAddMode] = useState<'single' | 'batch'>('single');
  const [type, setType] = useState<'expense' | 'income'>('expense');
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState('餐饮');
  const [note, setNote] = useState('');
  const [date, setDate] = useState(() => dayKeyOf(Date.now()));
  const [batchText, setBatchText] = useState('');
  const [budgetDraft, setBudgetDraft] = useState('');

  const reload = useCallback(async () => {
    const [st, bs] = await Promise.all([loadLedgerSettings(kv), loadMonthBills(kv, month)]);
    setSettings(st);
    setBills(bs);
    setBudgetDraft(st.monthlyTotalBudget ? String(st.monthlyTotalBudget) : '');
  }, [kv, month]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const onChanged = (): void => {
      void reload();
    };
    window.addEventListener('polaris:ledger-changed', onChanged);
    return () => window.removeEventListener('polaris:ledger-changed', onChanged);
  }, [reload]);

  const parsedBatch = useMemo(
    () =>
      parseBatchBillLines(batchText, {
        defaultDate: date,
        expenseCategories: settings?.categories,
        incomeCategories: settings?.incomeCategories,
      }),
    [batchText, date, settings],
  );
  const validBatchItems = useMemo(() => parsedBatch.filter((x) => x.ok && x.item).map((x) => x.item!), [parsedBatch]);
  const batchExpenseSum = useMemo(
    () => validBatchItems.filter((x) => x.type === 'expense').reduce((s, x) => s + x.amount, 0),
    [validBatchItems],
  );
  const batchIncomeSum = useMemo(
    () => validBatchItems.filter((x) => x.type === 'income').reduce((s, x) => s + x.amount, 0),
    [validBatchItems],
  );

  const submitBatchBills = async (): Promise<void> => {
    if (!validBatchItems.length) {
      app.toast('请输入至少一行有效账单（例如：午饭拉面 35）', 'error');
      return;
    }
    setBusy(true);
    try {
      const r = await addBillsToKv(
        kv,
        validBatchItems.map((it) => ({ ...it, source: 'panel' })),
        { date, source: 'panel' },
      );
      if (!r.ok || !r.bills.length) {
        app.toast(r.error || '批量记账失败', 'error');
        return;
      }
      setBatchText('');
      app.toast(
        r.hint ? `已批量记账 ${r.bills.length} 笔 · ${r.hint}` : `已批量记账 ${r.bills.length} 笔`,
        'info',
      );
      setMonth(dayKeyOf(r.bills[0].ts).slice(0, 7));
      setTab('list');
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const stats = useMemo(
    () => (settings ? computeStats(bills, settings, month) : null),
    [bills, settings, month],
  );
  const sym = settings?.currencySymbol ?? '¥';
  const hint = stats ? budgetHint(stats, sym) : '';

  const submitBill = async (): Promise<void> => {
    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0) {
      app.toast('请输入大于 0 的金额', 'error');
      return;
    }
    setBusy(true);
    try {
      const r = await addBillToKv(kv, { amount: num, type, category, note, date, source: 'panel' });
      if (!r.ok) {
        app.toast(r.error || '记账失败', 'error');
        return;
      }
      setAmount('');
      setNote('');
      app.toast(r.hint ? `已记账 · ${r.hint}` : '已记一笔', 'info');
      setMonth(date.slice(0, 7));
      setTab('list');
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const removeOne = async (id: string): Promise<void> => {
    await deleteBillFromKv(kv, id);
    app.toast('已删除该笔账单', 'info');
    await reload();
  };

  const exportCsv = async (): Promise<void> => {
    const csv = toCsv(bills, sym);
    const name = `ledger-${month}.csv`;
    if (await app.saveTextFile(name, 'text/csv', csv)) {
      app.toast(`已导出 ${bills.length} 笔账单`, 'info');
      return;
    }
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    app.toast(`已导出 ${bills.length} 笔账单`, 'info');
  };

  const saveBudget = async (): Promise<void> => {
    if (!settings) return;
    const val = Number(budgetDraft);
    const next: LedgerSettings = {
      ...settings,
      monthlyTotalBudget: Number.isFinite(val) && val > 0 ? val : null,
    };
    await kv.set('settings', next);
    setSettings(next);
    app.toast('月度预算已保存', 'info');
  };

  const cats = type === 'income' ? (settings?.incomeCategories ?? ['工资', '其他收入']) : (settings?.categories ?? ['餐饮', '交通', '购物', '其他']);
  const visibleBills = useMemo(
    () => (catFilter ? bills.filter((b) => b.category === catFilter) : bills).slice().reverse(),
    [bills, catFilter],
  );

  return (
    <div className="pp-stack" data-testid="ledger-panel">
      {/* 月份切换 + 快捷记一笔 */}
      <div className="pp-row">
        <button type="button" className="pp-mini-btn" onClick={() => setMonth((m) => shiftMonth(m, -1))}>上月</button>
        <strong className="pp-grow" style={{ textAlign: 'center' }}>{month}</strong>
        <button type="button" className="pp-mini-btn" onClick={() => setMonth((m) => shiftMonth(m, 1))}>下月</button>
        <Button small variant="primary" onClick={() => setTab(tab === 'add' ? 'list' : 'add')}>
          {tab === 'add' ? '看明细' : '+ 记一笔'}
        </Button>
      </div>

      {/* 收支概览 */}
      {stats && (
        <div className="pp-stat-grid">
          <div className="pp-stat-box">
            <span className="pp-stat-lbl">本月支出</span>
            <span className="pp-stat-val is-out">{fmtMoney(stats.totalExpense, sym)}</span>
          </div>
          <div className="pp-stat-box">
            <span className="pp-stat-lbl">本月收入</span>
            <span className="pp-stat-val is-in">{fmtMoney(stats.totalIncome, sym)}</span>
          </div>
          <div className="pp-stat-box">
            <span className="pp-stat-lbl">结余</span>
            <span className="pp-stat-val">{fmtMoney(stats.net, sym)}</span>
          </div>
        </div>
      )}

      {stats?.monthlyBudget && stats.budgetRatio !== null && (
        <div className="pp-card pp-stack">
          <div className="pp-row">
            <span className="pp-small">月预算 {fmtMoney(stats.monthlyBudget, sym)}</span>
            <span className="pp-grow" />
            <span className="pp-small">{Math.round(stats.budgetRatio * 100)}%</span>
          </div>
          <div className="pp-bar-track">
            <div
              className={`pp-bar-fill${stats.budgetRatio >= 1 ? ' is-over' : stats.budgetRatio >= 0.8 ? ' is-warn' : ''}`}
              style={{ width: `${Math.min(100, Math.round(stats.budgetRatio * 100))}%` }}
            />
          </div>
          {hint && <div className="pp-muted pp-small">{hint}</div>}
        </div>
      )}

      <div className="pp-seg">
        {([
          ['list', `明细 (${bills.length})`],
          ['add', '记一笔'],
          ['stats', '分类统计'],
          ['budget', '预算/导出'],
        ] as const).map(([id, label]) => (
          <button key={id} type="button" className={tab === id ? 'is-on' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'add' && (
        <div className="pp-card pp-stack">
          <div className="pp-seg">
            <button type="button" className={addMode === 'single' ? 'is-on' : ''} onClick={() => setAddMode('single')}>
              单笔记账
            </button>
            <button type="button" className={addMode === 'batch' ? 'is-on' : ''} onClick={() => setAddMode('batch')}>
              批量记账
            </button>
          </div>

          {addMode === 'single' ? (
            <>
              <div className="pp-seg">
                <button type="button" className={type === 'expense' ? 'is-on' : ''} onClick={() => { setType('expense'); setCategory(settings?.categories[0] ?? '餐饮'); }}>
                  支出
                </button>
                <button type="button" className={type === 'income' ? 'is-on' : ''} onClick={() => { setType('income'); setCategory(settings?.incomeCategories[0] ?? '工资'); }}>
                  收入
                </button>
              </div>
              <div className="pp-grid2">
                <Field label={`金额（${sym}）`}>
                  <input className="pp-input pp-input-block" type="number" step="0.01" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
                </Field>
                <Field label="日期">
                  <input className="pp-input pp-input-block" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                </Field>
              </div>
              <div className="pp-tags-wrap">
                {cats.map((c) => (
                  <button key={c} type="button" className={`pp-mini-btn${category === c ? ' on' : ''}`} onClick={() => setCategory(c)}>
                    {c}
                  </button>
                ))}
              </div>
              <Field label="备注">
                <input className="pp-input pp-input-block" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：午饭拉面、地铁通勤…" />
              </Field>
              <Button variant="primary" disabled={busy || !amount.trim()} onClick={() => void submitBill()}>
                {busy ? '保存中…' : '保存账单'}
              </Button>
            </>
          ) : (
            <>
              <div className="pp-row">
                <span className="pp-small pp-muted">默认日期</span>
                <input className="pp-input" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                <span className="pp-grow" />
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={() => setBatchText('午饭拉面 35\n打车回公司 22.5\n咖啡 18\n+200 红包')}
                >
                  填示例
                </button>
              </div>
              <Field label="每行一笔（自动识别分类、金额、日期和 +/- 收支）">
                <textarea
                  className="pp-input pp-input-block pp-area"
                  rows={5}
                  value={batchText}
                  onChange={(e) => setBatchText(e.target.value)}
                  placeholder={'午饭拉面 35\n打车 22.5\n昨天 购物 120 耳机\n+200 红包'}
                />
              </Field>
              {parsedBatch.length > 0 && (
                <div className="pp-stack" style={{ gap: 6 }}>
                  <div className="pp-small pp-muted">
                    实时识别：{validBatchItems.length} 笔有效
                    {batchExpenseSum > 0 ? ` · 支出 ${fmtMoney(batchExpenseSum, sym)}` : ''}
                    {batchIncomeSum > 0 ? ` · 收入 ${fmtMoney(batchIncomeSum, sym)}` : ''}
                  </div>
                  {parsedBatch.map((row) => (
                    <div key={row.lineNo} className="pp-row" style={{ fontSize: 12, padding: '4px 8px', borderRadius: 8, background: 'var(--bg-subtle, rgba(128,128,128,0.08))' }}>
                      {row.ok && row.item ? (
                        <>
                          <span className="pp-grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            <strong>{row.item.category}</strong>
                            {row.item.note ? ` · ${row.item.note}` : ''}
                            {row.item.date && row.item.date !== date ? ` (${row.item.date})` : ''}
                          </span>
                          <span className={`pp-bill-amt ${row.item.type === 'income' ? 'is-in' : 'is-out'}`}>
                            {row.item.type === 'income' ? '+' : '-'}{fmtMoney(row.item.amount, sym)}
                          </span>
                        </>
                      ) : (
                        <span className="pp-muted">第 {row.lineNo} 行未识别：{row.raw}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <Button variant="primary" disabled={busy || validBatchItems.length === 0} onClick={() => void submitBatchBills()}>
                {busy ? '保存中…' : `批量保存 ${validBatchItems.length} 笔`}
              </Button>
            </>
          )}
        </div>
      )}

      {tab === 'list' && (
        <div className="pp-stack">
          <div className="pp-tags-wrap">
            <button type="button" className={`pp-mini-btn${!catFilter ? ' on' : ''}`} onClick={() => setCatFilter('')}>全部</button>
            {(stats?.byCategory ?? []).map((c) => (
              <button key={c.category} type="button" className={`pp-mini-btn${catFilter === c.category ? ' on' : ''}`} onClick={() => setCatFilter(c.category)}>
                {c.category} ({c.count})
              </button>
            ))}
          </div>
          {visibleBills.length === 0 ? (
            <div className="pp-card pp-muted">本月还没有账单记录。点击「+ 记一笔」，或直接在聊天里对 AI 说「午饭花了 32 元」。</div>
          ) : (
            visibleBills.map((b) => (
              <div key={b.id} className="pp-card pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">
                    {b.category}{b.note ? ` · ${b.note}` : ''}
                  </div>
                  <div className="pp-muted pp-small">
                    {new Date(b.ts).toLocaleString('zh-CN', { hour12: false })} · {b.source === 'ai' ? 'AI 记录' : '手动'}
                  </div>
                </div>
                <span className={`pp-bill-amt ${b.type === 'income' ? 'is-in' : 'is-out'}`}>
                  {b.type === 'income' ? '+' : '-'}{fmtMoney(b.amount, sym)}
                </span>
                <button type="button" className="pp-mini-btn danger" onClick={() => void removeOne(b.id)}>删</button>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'stats' && stats && (
        <div className="pp-stack">
          {stats.byCategory.length === 0 ? (
            <div className="pp-card pp-muted">本月暂无支出分类数据。</div>
          ) : (
            stats.byCategory.map((c) => {
              const pct = stats.totalExpense > 0 ? Math.round((c.amount / stats.totalExpense) * 100) : 0;
              return (
                <div key={c.category} className="pp-card pp-stack">
                  <div className="pp-row">
                    <strong>{c.category}</strong>
                    <span className="pp-muted pp-small">{c.count} 笔 · {pct}%</span>
                    <span className="pp-grow" />
                    <strong>{fmtMoney(c.amount, sym)}</strong>
                  </div>
                  <div className="pp-bar-track">
                    <div className="pp-bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {tab === 'budget' && (
        <div className="pp-card pp-stack">
          <Field label={`月度总预算（${sym}，留空不限制）`}>
            <input className="pp-input pp-input-block" type="number" value={budgetDraft} onChange={(e) => setBudgetDraft(e.target.value)} placeholder="如 3000" />
          </Field>
          <div className="pp-row">
            <Button small variant="primary" onClick={() => void saveBudget()}>保存预算</Button>
            <Button small variant="soft" disabled={bills.length === 0} onClick={() => void exportCsv()}>导出本月 CSV</Button>
          </div>
          <div className="pp-muted pp-small">账单数据保存在手机本地，且已纳入「设置 → 数据 → 导出备份」。</div>
        </div>
      )}
    </div>
  );
}
