import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBillTime,
  normalizeBill,
  computeStats,
  budgetHint,
  toCsv,
  buildLedgerTool,
  DEFAULT_LEDGER_SETTINGS,
  shiftMonth,
  loadMonthBills,
  parseBatchBillLines,
} from '../src/core/ledger.ts';

function makeMemKv(delayMs = 0) {
  const m = new Map();
  const wait = () => (delayMs > 0 ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());
  return {
    get: async (k) => {
      await wait();
      const v = m.get(k);
      return v === undefined ? undefined : structuredClone(v);
    },
    set: async (k, v) => {
      await wait();
      m.set(k, structuredClone(v));
    },
    keys: async () => {
      await wait();
      return [...m.keys()];
    },
  };
}

test('ledger：时段推导 resolveBillTime 与 shiftMonth', () => {
  const now = new Date(2026, 11, 16, 14, 30, 0).getTime();
  const r1 = resolveBillTime({ date: 'yesterday', timeOfDay: '晚上' }, now);
  const d1 = new Date(r1.ts);
  assert.equal(d1.getDate(), 15);
  assert.equal(d1.getHours(), 20);

  const r2 = resolveBillTime({ hint: '午饭拉面' }, now);
  assert.equal(new Date(r2.ts).getHours(), 12);

  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
});

test('ledger：AI 工具 6 动作全链路（增/查/统计/预算提醒/改/跨日迁移/删/分类/CSV）', async () => {
  const kv = makeMemKv();
  const tool = buildLedgerTool(kv);

  // 设置预算
  await tool.run({ action: 'categories', op: 'budget', monthlyTotalBudget: 100 });
  // 记两笔
  const a1 = await tool.run({ action: 'add', amount: 35.5, category: '餐饮', note: '午饭拉面', date: '2026-12-15', time: '12:10' });
  assert.equal(typeof a1, 'object');
  assert.ok(a1.text.includes('¥35.50'));
  const idMatch = /ID:\s*([A-Za-z0-9_]+)/.exec(a1.text);
  assert.ok(idMatch);
  const id1 = idMatch[1];

  const a2 = await tool.run({ action: 'add', amount: 80, category: '购物', note: '耳机', date: '2026-12-16' });
  assert.ok(typeof a2 === 'object' && a2.text.includes('超支'));

  // 统计
  const stRes = await tool.run({ action: 'stats', month: '2026-12' });
  assert.ok(typeof stRes === 'object' && stRes.text.includes('¥115.50'));
  assert.equal(stRes.card?.kind, 'kv');

  // 跨日修改
  const upd = await tool.run({ action: 'update', id: id1, patch: { amount: 40, date: '2026-12-16', note: '拉面加蛋' } });
  assert.ok(String(upd).includes('¥40.00'));

  // 查询确认
  const q = await tool.run({ action: 'query', month: '2026-12', keyword: '加蛋' });
  assert.ok(String(q).includes('拉面加蛋'));

  // 删除
  const del = await tool.run({ action: 'delete', id: id1 });
  assert.ok(String(del).includes('已删除'));

  // 纯统计与 CSV 转义校验
  const b = normalizeBill({ amount: 12.5, category: '交通', note: '地铁,早高峰', ts: Date.now() }).bill;
  const csv = toCsv([b]);
  assert.ok(csv.includes('"地铁,早高峰"'));
  const st = computeStats([b], { ...DEFAULT_LEDGER_SETTINGS, monthlyTotalBudget: 10 }, '2026-12');
  assert.ok(budgetHint(st).includes('超支'));
});

test('ledger 回归：AI 同轮并发 Promise.all 记多笔同日账单不丢失、不互相覆盖', async () => {
  // 模拟真实 IndexedDB 异步读/写延迟（旧代码并发 get 同日桶会互相覆盖只剩 1 笔）
  const kv = makeMemKv(8);
  const tool = buildLedgerTool(kv);

  const items = [
    { amount: 18, category: '餐饮', note: '早餐豆浆', date: '2026-12-17' },
    { amount: 35.5, category: '餐饮', note: '午饭拉面', date: '2026-12-17' },
    { amount: 22, category: '交通', note: '打车', date: '2026-12-17' },
    { amount: 16, category: '餐饮', note: '咖啡', date: '2026-12-17' },
    { amount: 120, category: '购物', note: '日用品', date: '2026-12-17' },
  ];

  const results = await Promise.all(
    items.map((it) => tool.run({ action: 'add', ...it })),
  );
  assert.equal(results.length, 5);

  const saved = await loadMonthBills(kv, '2026-12');
  assert.equal(saved.length, 5, '并发记 5 笔同日账单必须全部入库，不能只剩 1 笔');
  const total = Math.round(saved.reduce((s, b) => s + b.amount, 0) * 100) / 100;
  assert.equal(total, 211.5);
  assert.equal(new Set(saved.map((b) => b.id)).size, 5, '每笔账单 ID 必须唯一');
});

test('ledger 批量记账：batch_add 与 add(items) 支持跨日、混收支、跳过无效项与面板多行解析', async () => {
  const kv = makeMemKv(3);
  const tool = buildLedgerTool(kv);
  await tool.run({ action: 'categories', op: 'budget', monthlyTotalBudget: 150 });

  // 1) batch_add 一次记多笔（含跨日、收入与 1 条无效金额）
  const b1 = await tool.run({
    action: 'batch_add',
    date: '2026-12-17',
    items: [
      { amount: 35, category: '餐饮', note: '午饭' },
      { amount: 22.5, category: '交通', note: '打车' },
      { amount: 120, category: '购物', note: '耳机', date: '2026-12-16' },
      { amount: 500, type: 'income', category: '红包', note: '奖金' },
      { amount: -5, category: '其他', note: '无效金额' },
    ],
  });
  assert.equal(typeof b1, 'object');
  assert.ok(b1.text.includes('已批量记账 4 笔'));
  assert.ok(b1.text.includes('跳过 1 笔无效'));
  assert.ok(b1.text.includes('超支'));
  assert.equal(b1.card?.kind, 'kv');

  // 2) 兼容 action='add' 直接传 items 数组
  const b2 = await tool.run({
    action: 'add',
    items: [
      { amount: 15, category: '餐饮', note: '奶茶', date: '2026-12-17' },
      { amount: 8, category: '交通', note: '地铁', date: '2026-12-17' },
    ],
  });
  assert.equal(typeof b2, 'object');
  assert.ok(b2.text.includes('已批量记账 2 笔'));

  const all = await loadMonthBills(kv, '2026-12');
  assert.equal(all.length, 6);

  // 3) 面板多行自然文本解析
  const parsed = parseBatchBillLines(
    [
      '午饭拉面 35',
      '打车回公司 22.5',
      '2026-12-15 购物 120 耳机',
      '+200 红包',
      '收入 工资 8000',
      '咖啡18元',
      '无金额的乱写行',
    ].join('\n'),
    { defaultDate: '2026-12-17' },
  );
  assert.equal(parsed.length, 7);
  assert.equal(parsed.filter((x) => x.ok).length, 6);
  assert.equal(parsed[0].item.category, '餐饮');
  assert.equal(parsed[0].item.amount, 35);
  assert.equal(parsed[1].item.category, '交通');
  assert.equal(parsed[2].item.date, '2026-12-15');
  assert.equal(parsed[2].item.category, '购物');
  assert.equal(parsed[3].item.type, 'income');
  assert.equal(parsed[3].item.category, '红包');
  assert.equal(parsed[4].item.type, 'income');
  assert.equal(parsed[4].item.amount, 8000);
  assert.equal(parsed[5].item.category, '餐饮');
  assert.equal(parsed[5].item.amount, 18);
  assert.equal(parsed[6].ok, false);
});
