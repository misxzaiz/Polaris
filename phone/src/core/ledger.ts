/**
 * 日常记账纯核心：
 * - 零外部依赖，既驱动手机端 LedgerPanel，也驱动 AI 工具 `ledger`（6 动作）；
 * - 数据按日落桶（`ledger.day.YYYY-MM-DD`）存于手机本地 IDB plugin_kv（namespace='pocket-ledger'），
 *   天然随整机备份导出/导入。
 */
import type { ToolDef, ToolOutput } from './loop.ts';

export const LEDGER_NS = 'pocket-ledger';

export interface LedgerBill {
  id: string;
  ts: number;
  type: 'expense' | 'income';
  amount: number;
  category: string;
  note: string;
  source: 'panel' | 'ai' | 'import';
}

export interface LedgerSettings {
  schemaVersion: number;
  currency: string;
  currencySymbol: string;
  categories: string[];
  incomeCategories: string[];
  budgets: Record<string, number>;
  monthlyTotalBudget: number | null;
  excludeFromStats: string[];
}

export interface LedgerStats {
  month: string;
  totalExpense: number;
  totalIncome: number;
  net: number;
  count: number;
  byCategory: Array<{ category: string; amount: number; count: number; budget?: number; ratio?: number }>;
  byDay: Array<{ day: string; expense: number; income: number }>;
  monthlyBudget: number | null;
  budgetRatio: number | null;
}

export interface LedgerKv {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown) => Promise<void>;
  keys: () => Promise<string[]>;
}

export const DEFAULT_EXPENSE_CATEGORIES = ['餐饮', '交通', '购物', '居住', '娱乐', '医疗', '学习', '人情', '其他'];
export const DEFAULT_INCOME_CATEGORIES = ['工资', '理财', '红包', '退款', '其他收入'];

export const DEFAULT_LEDGER_SETTINGS: LedgerSettings = {
  schemaVersion: 2,
  currency: 'CNY',
  currencySymbol: '¥',
  categories: [...DEFAULT_EXPENSE_CATEGORIES],
  incomeCategories: [...DEFAULT_INCOME_CATEGORIES],
  budgets: {},
  monthlyTotalBudget: null,
  excludeFromStats: [],
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function dayKeyOf(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function currentMonth(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

export function shiftMonth(month: string, delta: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return currentMonth();
  const d = new Date(Number(m[1]), Number(m[2]) - 1 + delta, 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

let billIdSeq = 0;

export function makeBillId(now = Date.now()): string {
  billIdSeq = (billIdSeq + 1) % 1_000_000;
  return `b_${now.toString(36)}_${billIdSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// 串行化所有记账写入（read-modify-write），彻底杜绝 AI 并行多工具调用 / 并发通知入账导致同日账单互相覆盖只剩 1 笔
let ledgerWriteTail: Promise<void> = Promise.resolve();

function withLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = ledgerWriteTail;
  let release!: () => void;
  ledgerWriteTail = new Promise<void>((r) => {
    release = r;
  });
  return prev
    .catch(() => undefined)
    .then(fn)
    .finally(() => release());
}

function notifyLedgerChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('polaris:ledger-changed'));
  }
}

export function fmtMoney(n: number, sym = '¥'): string {
  const v = Number.isFinite(n) ? n : 0;
  return `${sym}${v.toFixed(2)}`;
}

const TIME_OF_DAY_HOURS: Record<string, number> = {
  凌晨: 3,
  早上: 8,
  早晨: 8,
  上午: 10,
  中午: 12,
  午饭: 12,
  午餐: 12,
  下午: 15,
  傍晚: 18,
  晚饭: 19,
  晚餐: 19,
  晚上: 20,
  夜宵: 22,
};

/** 推导账单时间戳：优先级 time > timeOfDay > hint 关键词 > 当前时刻 */
export function resolveBillTime(
  raw: { date?: string; time?: string; timeOfDay?: string; hint?: string },
  now = Date.now(),
): { ts?: number; error?: string } {
  const base = new Date(now);
  let y = base.getFullYear();
  let mo = base.getMonth();
  let da = base.getDate();

  const ds = String(raw.date ?? '').trim().toLowerCase();
  if (ds === 'yesterday' || ds === '昨天') {
    const t = new Date(y, mo, da - 1);
    y = t.getFullYear();
    mo = t.getMonth();
    da = t.getDate();
  } else if (ds === '前天') {
    const t = new Date(y, mo, da - 2);
    y = t.getFullYear();
    mo = t.getMonth();
    da = t.getDate();
  } else if (ds && ds !== 'today' && ds !== '今天') {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(ds);
    if (!m) return { error: `无法解析日期：${raw.date}（支持 today/yesterday/YYYY-MM-DD）` };
    y = Number(m[1]);
    mo = Number(m[2]) - 1;
    da = Number(m[3]);
  }

  let hh = base.getHours();
  let mm = base.getMinutes();
  const tsStr = String(raw.time ?? '').trim();
  if (tsStr) {
    const tm = /^(\d{1,2}):(\d{2})$/.exec(tsStr);
    if (!tm) return { error: `无法解析时间：${tsStr}（需 HH:MM）` };
    hh = Math.min(23, Math.max(0, Number(tm[1])));
    mm = Math.min(59, Math.max(0, Number(tm[2])));
  } else if (raw.timeOfDay && TIME_OF_DAY_HOURS[raw.timeOfDay.trim()] !== undefined) {
    hh = TIME_OF_DAY_HOURS[raw.timeOfDay.trim()];
    mm = 0;
  } else if (raw.hint) {
    for (const [kw, h] of Object.entries(TIME_OF_DAY_HOURS)) {
      if (raw.hint.includes(kw)) {
        hh = h;
        mm = 0;
        break;
      }
    }
  }
  const dt = new Date(y, mo, da, hh, mm, 0, 0);
  if (Number.isNaN(dt.getTime())) return { error: '日期时间不合法' };
  return { ts: dt.getTime() };
}

export function normalizeBill(
  raw: Record<string, unknown>,
  validCategories: string[] = DEFAULT_EXPENSE_CATEGORIES,
): { bill?: LedgerBill; error?: string } {
  const amount = Math.round(Number(raw.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
    return { error: '金额必须是大于 0 的合法数字' };
  }
  const type: 'expense' | 'income' = raw.type === 'income' ? 'income' : 'expense';
  const fallbackCat = type === 'income' ? '其他收入' : '其他';
  const rawCat = typeof raw.category === 'string' ? raw.category.trim() : '';
  const category = rawCat && (validCategories.length === 0 || validCategories.includes(rawCat))
    ? rawCat
    : rawCat || fallbackCat;
  const ts = Number(raw.ts);
  const finalTs = Number.isFinite(ts) && ts > 0 ? Math.round(ts) : Date.now();
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeBillId(finalTs);
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 200) : '';
  const source: LedgerBill['source'] = raw.source === 'ai' || raw.source === 'import' ? raw.source : 'panel';
  return { bill: { id, ts: finalTs, type, amount, category, note, source } };
}

export function appendBills(existing: LedgerBill[], incoming: LedgerBill[]): LedgerBill[] {
  const map = new Map<string, LedgerBill>();
  for (const b of existing) map.set(b.id, b);
  for (const b of incoming) map.set(b.id, b);
  return [...map.values()].sort((a, b) => a.ts - b.ts);
}

export function removeBill(existing: LedgerBill[], id: string): { arr: LedgerBill[]; removed: boolean } {
  const arr = existing.filter((b) => b.id !== id);
  return { arr, removed: arr.length !== existing.length };
}

export function filterBills(
  bills: LedgerBill[],
  f: { category?: string; type?: 'expense' | 'income'; keyword?: string } = {},
): LedgerBill[] {
  const kw = (f.keyword ?? '').trim().toLowerCase();
  return bills.filter((b) => {
    if (f.type && b.type !== f.type) return false;
    if (f.category && b.category !== f.category) return false;
    if (kw && !b.note.toLowerCase().includes(kw) && !b.category.toLowerCase().includes(kw)) return false;
    return true;
  });
}

export function computeStats(bills: LedgerBill[], settings: LedgerSettings, month: string): LedgerStats {
  const excl = new Set(settings.excludeFromStats ?? []);
  let totalExpense = 0;
  let totalIncome = 0;
  const catMap = new Map<string, { amount: number; count: number }>();
  const dayMap = new Map<string, { expense: number; income: number }>();

  for (const b of bills) {
    if (excl.has(b.category)) continue;
    const dk = dayKeyOf(b.ts);
    const dItem = dayMap.get(dk) ?? { expense: 0, income: 0 };
    if (b.type === 'income') {
      totalIncome += b.amount;
      dItem.income += b.amount;
    } else {
      totalExpense += b.amount;
      dItem.expense += b.amount;
      const cItem = catMap.get(b.category) ?? { amount: 0, count: 0 };
      cItem.amount += b.amount;
      cItem.count += 1;
      catMap.set(b.category, cItem);
    }
    dayMap.set(dk, dItem);
  }

  const byCategory = [...catMap.entries()]
    .map(([category, v]) => {
      const budget = settings.budgets?.[category];
      const amount = Math.round(v.amount * 100) / 100;
      return {
        category,
        amount,
        count: v.count,
        ...(budget && budget > 0 ? { budget, ratio: Math.round((amount / budget) * 1000) / 1000 } : {}),
      };
    })
    .sort((a, b) => b.amount - a.amount);

  const byDay = [...dayMap.entries()]
    .map(([day, v]) => ({
      day,
      expense: Math.round(v.expense * 100) / 100,
      income: Math.round(v.income * 100) / 100,
    }))
    .sort((a, b) => b.day.localeCompare(a.day));

  totalExpense = Math.round(totalExpense * 100) / 100;
  totalIncome = Math.round(totalIncome * 100) / 100;
  const mb = settings.monthlyTotalBudget && settings.monthlyTotalBudget > 0 ? settings.monthlyTotalBudget : null;
  return {
    month,
    totalExpense,
    totalIncome,
    net: Math.round((totalIncome - totalExpense) * 100) / 100,
    count: bills.length,
    byCategory,
    byDay,
    monthlyBudget: mb,
    budgetRatio: mb ? Math.round((totalExpense / mb) * 1000) / 1000 : null,
  };
}

export function budgetHint(stats: LedgerStats, sym = '¥'): string {
  const alerts: string[] = [];
  if (stats.monthlyBudget && stats.budgetRatio !== null) {
    const pct = Math.round(stats.budgetRatio * 100);
    if (stats.budgetRatio >= 1) {
      alerts.push(`本月总支出已达预算 ${pct}%（超支 ${fmtMoney(stats.totalExpense - stats.monthlyBudget, sym)}）`);
    } else if (stats.budgetRatio >= 0.8) {
      alerts.push(`本月总支出已用预算 ${pct}%，剩余 ${fmtMoney(stats.monthlyBudget - stats.totalExpense, sym)}`);
    }
  }
  for (const c of stats.byCategory) {
    if (c.budget && c.ratio && c.ratio >= 0.9) {
      alerts.push(`「${c.category}」已用预算 ${Math.round(c.ratio * 100)}%`);
    }
  }
  return alerts.join('；');
}

export function toCsv(bills: LedgerBill[], sym = '¥'): string {
  const esc = (s: unknown): string => {
    const v = String(s ?? '');
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  const header = ['日期时间', '类型', '分类', `金额(${sym})`, '备注', '来源', 'ID'].join(',');
  const rows = [...bills]
    .sort((a, b) => b.ts - a.ts)
    .map((b) =>
      [
        new Date(b.ts).toLocaleString('zh-CN', { hour12: false }),
        b.type === 'income' ? '收入' : '支出',
        b.category,
        b.amount.toFixed(2),
        b.note,
        b.source,
        b.id,
      ]
        .map(esc)
        .join(','),
    );
  return `\uFEFF${[header, ...rows].join('\n')}`;
}

export async function loadLedgerSettings(kv: LedgerKv): Promise<LedgerSettings> {
  const raw = await kv.get('settings');
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_LEDGER_SETTINGS, budgets: {} };
  const o = raw as Partial<LedgerSettings>;
  return {
    ...DEFAULT_LEDGER_SETTINGS,
    ...o,
    categories: Array.isArray(o.categories) && o.categories.length ? o.categories : [...DEFAULT_EXPENSE_CATEGORIES],
    incomeCategories: Array.isArray(o.incomeCategories) && o.incomeCategories.length ? o.incomeCategories : [...DEFAULT_INCOME_CATEGORIES],
    budgets: o.budgets && typeof o.budgets === 'object' ? { ...o.budgets } : {},
    monthlyTotalBudget: typeof o.monthlyTotalBudget === 'number' && o.monthlyTotalBudget > 0 ? o.monthlyTotalBudget : null,
  };
}

export async function loadMonthBills(kv: LedgerKv, month: string): Promise<LedgerBill[]> {
  const prefix = `ledger.day.${month}-`;
  const allKeys = await kv.keys();
  const bills: LedgerBill[] = [];
  for (const k of allKeys) {
    if (!k.startsWith(prefix)) continue;
    const arr = await kv.get(k);
    if (Array.isArray(arr)) bills.push(...(arr as LedgerBill[]));
  }
  return bills.sort((a, b) => a.ts - b.ts);
}

export interface BatchAddResult {
  ok: boolean;
  bills: LedgerBill[];
  failed: Array<{ index: number; error: string }>;
  hint?: string;
  error?: string;
}

export interface ParsedBatchLine {
  lineNo: number;
  raw: string;
  ok: boolean;
  item?: {
    amount: number;
    type: 'expense' | 'income';
    category: string;
    note: string;
    date?: string;
    time?: string;
    timeOfDay?: string;
  };
  error?: string;
}

const CAT_KEYWORDS: Array<[string, RegExp]> = [
  ['餐饮', /早饭|早餐|午饭|午餐|晚饭|晚餐|夜宵|外卖|奶茶|咖啡|火锅|烧烤|拉面|面条|餐厅|吃饭|聚餐|零食|水果|买菜|饭/],
  ['交通', /打车|滴滴|出租|地铁|公交|高铁|火车|机票|加油|油费|停车|过路费|单车|出行|通勤/],
  ['购物', /淘宝|京东|拼多多|超市|便利店|网购|衣服|鞋|耳机|数码|日用|购物|买/],
  ['居住', /房租|水费|电费|燃气|物业|宽带|话费|水电/],
  ['医疗', /医院|挂号|买药|体检|看病|药店|医疗|牙科/],
  ['娱乐', /电影|游戏|唱歌|ktv|演出|演唱会|门票|旅游|会员|娱乐/i],
  ['学习', /买书|书籍|课程|培训|学费|文具|资料|学习/],
  ['人情', /份子|礼金|送礼|请客|人情/],
];

const INCOME_KEYWORDS: Array<[string, RegExp]> = [
  ['工资', /工资|薪资|发薪|奖金|绩效/],
  ['理财', /理财|分红|利息|基金|股票|收益/],
  ['红包', /红包|转账/],
  ['退款', /退款|报销|返现/],
];

function guessCategory(note: string, type: 'expense' | 'income', categories: string[]): string {
  const rules = type === 'income' ? INCOME_KEYWORDS : CAT_KEYWORDS;
  for (const [cat, re] of rules) {
    if (re.test(note)) return cat;
  }
  return type === 'income' ? (categories.includes('其他收入') ? '其他收入' : categories[0] || '其他收入') : (categories.includes('其他') ? '其他' : categories[0] || '其他');
}

/**
 * 解析面板「批量记账」多行文本，每行支持灵活自然写法，例如：
 * - `午饭拉面 35` / `餐饮 35 午饭拉面` / `打车 22.5`
 * - `收入 工资 8000` / `+200 红包`
 * - `2026-12-15 购物 120 耳机` / `昨天 晚饭 48`
 */
export function parseBatchBillLines(
  text: string,
  opts: {
    defaultDate?: string;
    expenseCategories?: string[];
    incomeCategories?: string[];
  } = {},
): ParsedBatchLine[] {
  const expCats = opts.expenseCategories?.length ? opts.expenseCategories : DEFAULT_EXPENSE_CATEGORIES;
  const incCats = opts.incomeCategories?.length ? opts.incomeCategories : DEFAULT_INCOME_CATEGORIES;
  const allCats = new Set([...expCats, ...incCats]);
  const lines = String(text ?? '').split(/\r?\n/);
  const out: ParsedBatchLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || /^#|^\/\//.test(raw)) continue;
    const lineNo = i + 1;

    // 统一分隔符：中英文逗号、分号、制表符、冒号（保留 HH:MM 时间）
    const cleaned = raw
      .replace(/[,，;；\t]+/g, ' ')
      .replace(/(?<!\d)[:：](?!\d)/g, ' ')
      .replace(/^\s*[-*•·]\s+/, '')
      .trim();
    const tokens = cleaned.split(/\s+/).filter(Boolean);

    let type: 'expense' | 'income' | null = null;
    let date: string | undefined = opts.defaultDate;
    let time: string | undefined;
    let timeOfDay: string | undefined;
    let category = '';
    let amount: number | null = null;
    const noteParts: string[] = [];

    for (const tok of tokens) {
      if (tok === '收入' || tok === '入账') {
        type = 'income';
        continue;
      }
      if (tok === '支出' || tok === '消费' || tok === '花') {
        type = 'expense';
        continue;
      }
      if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(tok) || /^(today|yesterday|今天|昨天|前天)$/i.test(tok)) {
        date = tok;
        continue;
      }
      if (/^\d{1,2}:\d{2}$/.test(tok)) {
        time = tok;
        continue;
      }
      // 金额 token：支持 +200 / -35 / ¥35.5 / 35元 / 35块
      const amtMatch = /^([+-])?[¥￥]?(\d+(?:\.\d{1,2})?)[元块]?$/.exec(tok);
      if (amtMatch && amount === null) {
        const num = Number(amtMatch[2]);
        if (Number.isFinite(num) && num > 0) {
          amount = Math.round(num * 100) / 100;
          if (amtMatch[1] === '+' && !type) type = 'income';
          else if (amtMatch[1] === '-' && !type) type = 'expense';
          continue;
        }
      }
      if (!category && allCats.has(tok)) {
        category = tok;
        if (!type && incCats.includes(tok) && !expCats.includes(tok)) type = 'income';
        continue;
      }
      if (!timeOfDay && TIME_OF_DAY_HOURS[tok] !== undefined) {
        timeOfDay = tok;
      }
      noteParts.push(tok);
    }

    // 容错：类似「午饭35元」「咖啡18.5」粘在一起没打空格的写法
    if (amount === null) {
      const glued = raw.match(/([+-])?[¥￥]?(\d+(?:\.\d{1,2})?)\s*[元块]?/);
      if (glued) {
        const num = Number(glued[2]);
        if (Number.isFinite(num) && num > 0) {
          amount = Math.round(num * 100) / 100;
          if (glued[1] === '+' && !type) type = 'income';
          const stripped = raw.replace(glued[0], ' ').trim();
          if (stripped) {
            noteParts.length = 0;
            noteParts.push(stripped);
          }
        }
      }
    }

    if (amount === null || amount <= 0) {
      out.push({ lineNo, raw, ok: false, error: '未识别到有效金额（示例：午饭拉面 35）' });
      continue;
    }

    const note = noteParts.join(' ').trim();
    const finalType: 'expense' | 'income' = type ?? (category && incCats.includes(category) && !expCats.includes(category) ? 'income' : 'expense');
    const finalCat = category || guessCategory(note, finalType, finalType === 'income' ? incCats : expCats);
    out.push({
      lineNo,
      raw,
      ok: true,
      item: {
        amount,
        type: finalType,
        category: finalCat,
        note,
        ...(date ? { date } : {}),
        ...(time ? { time } : {}),
        ...(timeOfDay ? { timeOfDay } : {}),
      },
    });
  }
  return out;
}

function buildNormalizedBill(
  raw: Record<string, unknown>,
  validCategories: string[],
  now: number,
  defaults?: Record<string, unknown>,
): { bill?: LedgerBill; error?: string } {
  const merged = defaults ? { ...defaults, ...raw } : raw;
  let ts: number;
  if (typeof merged.ts === 'number' && merged.ts > 0) ts = merged.ts;
  else {
    const resolved = resolveBillTime(
      {
        date: typeof merged.date === 'string' ? merged.date : undefined,
        time: typeof merged.time === 'string' ? merged.time : undefined,
        timeOfDay: typeof merged.timeOfDay === 'string' ? merged.timeOfDay : undefined,
        hint: typeof merged.note === 'string' ? merged.note : undefined,
      },
      now,
    );
    if (resolved.error || !resolved.ts) return { error: resolved.error || '时间无效' };
    ts = resolved.ts;
  }
  return normalizeBill({ ...merged, ts }, validCategories);
}

/** 批量写入多笔账单（按日合桶一次写入 + 全程写锁串行化，避免并发覆写丢失） */
export async function addBillsToKv(
  kv: LedgerKv,
  items: Array<Record<string, unknown>>,
  defaults: Record<string, unknown> = {},
  now = Date.now(),
): Promise<BatchAddResult> {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, bills: [], failed: [], error: '批量记账至少需要提供 1 笔账单（items 不能为空）' };
  }
  const result = await withLedgerLock(async (): Promise<BatchAddResult> => {
    const settings = await loadLedgerSettings(kv);
    const valid = [...new Set([...settings.categories, ...settings.incomeCategories])];
    const bills: LedgerBill[] = [];
    const failed: Array<{ index: number; error: string }> = [];
    const byDay = new Map<string, LedgerBill[]>();
    const touchedMonths = new Set<string>();

    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object') {
        failed.push({ index: i, error: '账单项格式无效' });
        continue;
      }
      const norm = buildNormalizedBill(raw, valid, now + i, defaults);
      if (norm.error || !norm.bill) {
        failed.push({ index: i, error: norm.error || '账单无效' });
        continue;
      }
      bills.push(norm.bill);
      const day = dayKeyOf(norm.bill.ts);
      const dk = `ledger.day.${day}`;
      const bucket = byDay.get(dk) ?? [];
      bucket.push(norm.bill);
      byDay.set(dk, bucket);
      touchedMonths.add(day.slice(0, 7));
    }

    if (bills.length === 0) {
      return {
        ok: false,
        bills: [],
        failed,
        error: failed[0]?.error || '没有可保存的有效账单',
      };
    }

    for (const [dk, incoming] of byDay.entries()) {
      const prev = await kv.get(dk);
      const merged = appendBills(Array.isArray(prev) ? (prev as LedgerBill[]) : [], incoming);
      await kv.set(dk, merged);
    }

    const hints: string[] = [];
    for (const month of touchedMonths) {
      const monthBills = await loadMonthBills(kv, month);
      const h = budgetHint(computeStats(monthBills, settings, month), settings.currencySymbol);
      if (h) hints.push(touchedMonths.size > 1 ? `[${month}] ${h}` : h);
    }
    const hint = hints.join('；');
    return { ok: true, bills, failed, ...(hint ? { hint } : {}) };
  });
  if (result.ok) notifyLedgerChanged();
  return result;
}

export async function addBillToKv(
  kv: LedgerKv,
  raw: Record<string, unknown>,
  now = Date.now(),
): Promise<{ ok: boolean; bill?: LedgerBill; hint?: string; error?: string }> {
  const r = await addBillsToKv(kv, [raw], {}, now);
  if (!r.ok || !r.bills.length) return { ok: false, error: r.error || '账单无效' };
  return { ok: true, bill: r.bills[0], ...(r.hint ? { hint: r.hint } : {}) };
}

export async function deleteBillFromKv(kv: LedgerKv, id: string): Promise<boolean> {
  const removedAny = await withLedgerLock(async () => {
    const keys = (await kv.keys()).filter((k) => k.startsWith('ledger.day.'));
    for (const dk of keys) {
      const prev = await kv.get(dk);
      if (!Array.isArray(prev)) continue;
      const { arr, removed } = removeBill(prev as LedgerBill[], id);
      if (removed) {
        await kv.set(dk, arr);
        return true;
      }
    }
    return false;
  });
  if (removedAny) notifyLedgerChanged();
  return removedAny;
}

export async function updateBillInKv(
  kv: LedgerKv,
  id: string,
  patch: Record<string, unknown>,
  now = Date.now(),
): Promise<{ ok: boolean; bill?: LedgerBill; error?: string }> {
  const res = await withLedgerLock(async () => {
    const settings = await loadLedgerSettings(kv);
    const valid = [...new Set([...settings.categories, ...settings.incomeCategories])];
    const keys = (await kv.keys()).filter((k) => k.startsWith('ledger.day.'));
    for (const dk of keys) {
      const prev = await kv.get(dk);
      if (!Array.isArray(prev)) continue;
      const list = prev as LedgerBill[];
      const idx = list.findIndex((b) => b.id === id);
      if (idx < 0) continue;
      const old = list[idx];
      let nextTs = old.ts;
      if (patch.date !== undefined || patch.time !== undefined || patch.timeOfDay !== undefined) {
        const resolved = resolveBillTime(
          {
            date: typeof patch.date === 'string' ? patch.date : dayKeyOf(old.ts),
            time: typeof patch.time === 'string' ? patch.time : undefined,
            timeOfDay: typeof patch.timeOfDay === 'string' ? patch.timeOfDay : undefined,
            hint: typeof patch.note === 'string' ? patch.note : old.note,
          },
          now,
        );
        if (!resolved.error && resolved.ts) nextTs = resolved.ts;
      } else if (typeof patch.ts === 'number' && patch.ts > 0) {
        nextTs = patch.ts;
      }
      const norm = normalizeBill(
        {
          ...old,
          ...(patch.amount !== undefined ? { amount: Number(patch.amount) } : {}),
          ...(patch.type !== undefined ? { type: patch.type } : {}),
          ...(patch.category !== undefined ? { category: patch.category } : {}),
          ...(patch.note !== undefined ? { note: patch.note } : {}),
          ts: nextTs,
          id: old.id,
        },
        valid,
      );
      if (norm.error || !norm.bill) return { ok: false, error: norm.error || '修改后账单无效' };
      const newDk = `ledger.day.${dayKeyOf(norm.bill.ts)}`;
      if (newDk === dk) {
        const nextList = [...list];
        nextList[idx] = norm.bill;
        await kv.set(dk, nextList.sort((a, b) => a.ts - b.ts));
      } else {
        await kv.set(dk, list.filter((b) => b.id !== id));
        const dstPrev = await kv.get(newDk);
        await kv.set(newDk, appendBills(Array.isArray(dstPrev) ? (dstPrev as LedgerBill[]) : [], [norm.bill]));
      }
      return { ok: true, bill: norm.bill };
    }
    return { ok: false, error: `未找到账单 ${id}` };
  });
  if (res.ok) notifyLedgerChanged();
  return res;
}

/** 构造供 AI 调用的 `ledger` 工具（7 动作：add/batch_add/query/stats/update/delete/categories） */
export function buildLedgerTool(kv: LedgerKv): ToolDef {
  return {
    name: 'ledger',
    label: '日常记账',
    description:
      '本地日常记账本。支持 action：add（记一笔，传 amount/category/note/type?/date?/time?/timeOfDay?；若同时记多笔可直接传 items 数组或用 batch_add）、batch_add（批量一次记多笔账单，传 items:[{amount,category?,note?,type?,date?,time?,timeOfDay?}]，可配顶层默认 date/type/category；多笔消费优先用 batch_add）、query（查明细，可按 month/category/type/keyword 筛选）、stats（月度收支与预算统计）、update（改账单，传 id+patch）、delete（删账单，传 id）、categories（分类与预算管理，op=list/add/remove/budget）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'batch_add', 'query', 'stats', 'update', 'delete', 'categories'] },
        items: {
          type: 'array',
          description: '批量记账列表（batch_add 或 add 传入多笔时使用）',
          items: {
            type: 'object',
            properties: {
              amount: { type: 'number', description: '金额（正数）' },
              type: { type: 'string', enum: ['expense', 'income'], description: '支出或收入，默认 expense' },
              category: { type: 'string', description: '分类（如 餐饮/交通/购物/工资）' },
              note: { type: 'string', description: '备注说明' },
              date: { type: 'string', description: '日期：today / yesterday / YYYY-MM-DD' },
              time: { type: 'string', description: '时间：HH:MM' },
              timeOfDay: { type: 'string', description: '时段：早上/中午/下午/晚上' },
            },
            required: ['amount'],
          },
        },
        amount: { type: 'number', description: '金额（正数）' },
        type: { type: 'string', enum: ['expense', 'income'], description: '支出或收入，默认 expense' },
        category: { type: 'string', description: '分类（如 餐饮/交通/购物/工资）' },
        note: { type: 'string', description: '备注说明' },
        date: { type: 'string', description: '日期：today / yesterday / YYYY-MM-DD' },
        time: { type: 'string', description: '时间：HH:MM' },
        timeOfDay: { type: 'string', description: '时段：早上/中午/下午/晚上' },
        month: { type: 'string', description: '月份：this / last / YYYY-MM' },
        keyword: { type: 'string', description: '搜索关键词' },
        limit: { type: 'number', description: '返回条数上限（默认 20）' },
        id: { type: 'string', description: '账单 ID（update/delete 用）' },
        patch: { type: 'object', description: '更新字段对象（update 用）' },
        op: { type: 'string', enum: ['list', 'add', 'remove', 'budget'], description: 'categories 子操作' },
        name: { type: 'string', description: '分类名（categories 用）' },
        kind: { type: 'string', enum: ['expense', 'income'] },
        monthlyTotalBudget: { type: 'number', description: '月度总预算（categories op=budget 用）' },
      },
      required: ['action'],
    },
    capability: 'ledger',
    risk: 'safe-write',
    summary: (a) => {
      const act = String(a.action ?? '');
      if (act === 'batch_add' || (act === 'add' && Array.isArray(a.items))) {
        const n = Array.isArray(a.items) ? a.items.length : 0;
        return `批量记账 ${n} 笔`;
      }
      if (act === 'add') return `记一笔 ¥${a.amount ?? ''} ${a.category ?? ''}`.trim();
      return `记账 · ${act}`;
    },
    run: async (args): Promise<string | ToolOutput> => {
      const action = String(args.action ?? '');
      const settings = await loadLedgerSettings(kv);
      const sym = settings.currencySymbol;

      if (action === 'batch_add' || (action === 'add' && Array.isArray(args.items))) {
        const rawItems = Array.isArray(args.items) ? (args.items as Array<Record<string, unknown>>) : [];
        const defaults: Record<string, unknown> = {
          source: 'ai',
          ...(typeof args.date === 'string' && args.date ? { date: args.date } : {}),
          ...(typeof args.time === 'string' && args.time ? { time: args.time } : {}),
          ...(typeof args.timeOfDay === 'string' && args.timeOfDay ? { timeOfDay: args.timeOfDay } : {}),
          ...(args.type === 'income' || args.type === 'expense' ? { type: args.type } : {}),
          ...(typeof args.category === 'string' && args.category ? { category: args.category } : {}),
        };
        const res = await addBillsToKv(kv, rawItems, defaults);
        if (!res.ok || !res.bills.length) throw new Error(res.error || '批量记账失败');
        const totalExp = res.bills.filter((b) => b.type === 'expense').reduce((s, b) => s + b.amount, 0);
        const totalInc = res.bills.filter((b) => b.type === 'income').reduce((s, b) => s + b.amount, 0);
        const summaryParts: string[] = [];
        if (totalExp > 0) summaryParts.push(`支出 ${fmtMoney(totalExp, sym)}`);
        if (totalInc > 0) summaryParts.push(`收入 ${fmtMoney(totalInc, sym)}`);
        const entries = [
          { label: '已记笔数', value: `${res.bills.length} 笔${res.failed.length ? `（跳过 ${res.failed.length} 笔无效）` : ''}` },
          ...(summaryParts.length ? [{ label: '合计', value: summaryParts.join(' · ') }] : []),
          ...res.bills.slice(0, 8).map((b) => ({
            label: `${b.category}${b.note ? ` · ${b.note}` : ''}`,
            value: `${b.type === 'income' ? '+' : '-'}${fmtMoney(b.amount, sym)}`,
          })),
          ...(res.bills.length > 8 ? [{ label: '其余', value: `另有 ${res.bills.length - 8} 笔已入账` }] : []),
          ...(res.hint ? [{ label: '预算提醒', value: res.hint }] : []),
        ];
        const lines = res.bills.map(
          (b) => `- [ID: ${b.id}] ${dayKeyOf(b.ts)} ${b.type === 'income' ? '+' : '-'}${fmtMoney(b.amount, sym)} ${b.category}${b.note ? `（${b.note}）` : ''}`,
        );
        const failText = res.failed.length
          ? `\n跳过 ${res.failed.length} 笔无效：${res.failed.map((f) => `第 ${f.index + 1} 笔(${f.error})`).join('；')}`
          : '';
        return {
          text: `已批量记账 ${res.bills.length} 笔（${summaryParts.join('，')}）：\n${lines.join('\n')}${failText}${res.hint ? `\n提醒：${res.hint}` : ''}`,
          card: { kind: 'kv', title: `批量记账成功（${res.bills.length} 笔）`, data: { entries } },
        };
      }

      if (action === 'add') {
        const res = await addBillToKv(kv, { ...args, source: 'ai' });
        if (!res.ok || !res.bill) throw new Error(res.error || '记账失败');
        const b = res.bill;
        const entries = [
          { label: '类型 / 分类', value: `${b.type === 'income' ? '收入' : '支出'} · ${b.category}` },
          { label: '金额', value: fmtMoney(b.amount, sym) },
          { label: '时间', value: new Date(b.ts).toLocaleString('zh-CN', { hour12: false }) },
          ...(b.note ? [{ label: '备注', value: b.note }] : []),
          ...(res.hint ? [{ label: '预算提醒', value: res.hint }] : []),
        ];
        return {
          text: `已记账（ID: ${b.id}）：${b.type === 'income' ? '收入' : '支出'} ${fmtMoney(b.amount, sym)} · ${b.category}${b.note ? `（${b.note}）` : ''}${res.hint ? `\n提醒：${res.hint}` : ''}`,
          card: { kind: 'kv', title: '记账成功', data: { entries } },
        };
      }

      if (action === 'query' || action === 'stats') {
        const rawM = String(args.month ?? 'this');
        const month = rawM === 'last' ? shiftMonth(currentMonth(), -1) : rawM === 'this' || !rawM ? currentMonth() : rawM;
        const rawBills = await loadMonthBills(kv, month);
        const bills = filterBills(rawBills, {
          category: typeof args.category === 'string' && args.category ? args.category : undefined,
          type: args.type === 'income' || args.type === 'expense' ? args.type : undefined,
          keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
        });
        if (action === 'stats') {
          const st = computeStats(bills, settings, month);
          const hint = budgetHint(st, sym);
          const entries = [
            { label: '本月支出', value: fmtMoney(st.totalExpense, sym) },
            { label: '本月收入', value: fmtMoney(st.totalIncome, sym) },
            { label: '结余', value: fmtMoney(st.net, sym) },
            ...(st.monthlyBudget ? [{ label: '月度预算', value: `${fmtMoney(st.monthlyBudget, sym)}（已用 ${Math.round((st.budgetRatio ?? 0) * 100)}%）` }] : []),
            ...st.byCategory.slice(0, 5).map((c) => ({ label: c.category, value: `${fmtMoney(c.amount, sym)}（${c.count} 笔）` })),
          ];
          return {
            text: `${month} 账单统计（共 ${st.count} 笔）：支出 ${fmtMoney(st.totalExpense, sym)}，收入 ${fmtMoney(st.totalIncome, sym)}，结余 ${fmtMoney(st.net, sym)}${hint ? `\n${hint}` : ''}\n分类明细：${st.byCategory.map((c) => `${c.category} ${fmtMoney(c.amount, sym)}`).join('、') || '暂无'}`,
            card: { kind: 'kv', title: `${month} 收支统计`, data: { entries } },
          };
        }
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
        const list = bills.slice(-limit).reverse();
        if (!list.length) return `${month} 没有符合条件的账单记录。`;
        return `${month} 共 ${bills.length} 笔（展示最近 ${list.length} 笔）：\n${list
          .map((b) => `- [${b.id}] ${new Date(b.ts).toLocaleString('zh-CN', { hour12: false })} ${b.type === 'income' ? '+' : '-'}${fmtMoney(b.amount, sym)} ${b.category}${b.note ? ` · ${b.note}` : ''}`)
          .join('\n')}`;
      }

      if (action === 'delete') {
        const id = String(args.id ?? '').trim();
        if (!id) throw new Error('缺少参数 id（请先用 query 查询账单 ID）');
        const ok = await deleteBillFromKv(kv, id);
        if (!ok) throw new Error(`未找到账单 ${id}`);
        return `已删除账单 ${id}。`;
      }

      if (action === 'update') {
        const id = String(args.id ?? '').trim();
        if (!id) throw new Error('缺少参数 id');
        const r = await updateBillInKv(kv, id, (args.patch ?? {}) as Record<string, unknown>);
        if (!r.ok || !r.bill) throw new Error(r.error || '更新失败');
        return `已更新账单 ${r.bill.id}：${fmtMoney(r.bill.amount, sym)} ${r.bill.category}${r.bill.note ? `（${r.bill.note}）` : ''}`;
      }

      if (action === 'categories') {
        const op = String(args.op ?? 'list');
        if (op === 'list') {
          return JSON.stringify({ categories: settings.categories, incomeCategories: settings.incomeCategories, monthlyTotalBudget: settings.monthlyTotalBudget, budgets: settings.budgets }, null, 2);
        }
        if (op === 'add') {
          const name = String(args.name ?? '').trim();
          if (!name) throw new Error('缺少分类名 name');
          const key = args.kind === 'income' ? 'incomeCategories' : 'categories';
          await withLedgerLock(async () => {
            const fresh = await loadLedgerSettings(kv);
            if (!fresh[key].includes(name)) {
              fresh[key].push(name);
              await kv.set('settings', fresh);
            }
          });
          notifyLedgerChanged();
          return `分类「${name}」已添加。`;
        }
        if (op === 'remove') {
          const name = String(args.name ?? '').trim();
          const key = args.kind === 'income' ? 'incomeCategories' : 'categories';
          await withLedgerLock(async () => {
            const fresh = await loadLedgerSettings(kv);
            fresh[key] = fresh[key].filter((x) => x !== name);
            await kv.set('settings', fresh);
          });
          notifyLedgerChanged();
          return `分类「${name}」已移除。`;
        }
        if (op === 'budget') {
          const updated = await withLedgerLock(async () => {
            const fresh = await loadLedgerSettings(kv);
            if (typeof args.monthlyTotalBudget === 'number') {
              fresh.monthlyTotalBudget = args.monthlyTotalBudget > 0 ? args.monthlyTotalBudget : null;
            }
            if (typeof args.name === 'string' && args.name.trim() && typeof args.amount === 'number') {
              if (args.amount > 0) fresh.budgets[args.name.trim()] = args.amount;
              else delete fresh.budgets[args.name.trim()];
            }
            await kv.set('settings', fresh);
            return fresh;
          });
          notifyLedgerChanged();
          return `预算已更新（月度总预算：${updated.monthlyTotalBudget ? fmtMoney(updated.monthlyTotalBudget, sym) : '未设'}）。`;
        }
      }
      throw new Error(`未知 ledger action：${action}`);
    },
  };
}
