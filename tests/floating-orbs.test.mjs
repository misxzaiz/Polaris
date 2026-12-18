import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORB_SIZE,
  clampPos,
  nearEdge,
  snapPos,
  spreadOrbs,
  panelGeom,
  pinyinInitial,
  defaultOrbPositions,
} from '../src/core/floating-orbs.ts';
import { normalizeSettings } from '../src/core/settings.ts';

test('floating-orbs：clampPos 视口安全边界夹取与 snapPos 贴边吸附', () => {
  const c = clampPos({ x: -100, y: 10 }, ORB_SIZE, 390, 844);
  assert.equal(c.x, 8 + ORB_SIZE / 2);
  assert.equal(c.y, 58 + ORB_SIZE / 2);

  // 距右边 ≤56px 触发吸附；中间停留不吸附
  assert.equal(nearEdge({ x: 350, y: 300 }, 390), true);
  assert.equal(snapPos({ x: 350, y: 300 }, ORB_SIZE, 390).x, 390 - 8 - ORB_SIZE / 2);
  assert.equal(nearEdge({ x: 200, y: 300 }, 390), false);
  assert.equal(snapPos({ x: 200, y: 300 }, ORB_SIZE, 390).x, 200);
});

test('floating-orbs：spreadOrbs 同侧垂直间距 <50px 自动上下错开', () => {
  const [a, b] = spreadOrbs({ x: 361, y: 400 }, { x: 361, y: 410 }, 390, 844);
  assert.ok(Math.abs(a.y - b.y) >= 50);

  // 异侧不错开
  const [l, r] = spreadOrbs({ x: 29, y: 400 }, { x: 361, y: 405 }, 390, 844);
  assert.equal(l.y, 400);
  assert.equal(r.y, 405);
});

test('floating-orbs：panelGeom 锚定不越界 + pinyinInitial 拼音声母段准确', () => {
  const defs = defaultOrbPositions(390, 844);
  const g = panelGeom(defs.act, 256, 480, 390, 844);
  assert.ok(g.left >= 8 && g.left + g.width <= 390 - 8);
  assert.ok(g.top >= 58);

  assert.equal(pinyinInitial('记账'), 'J');
  assert.equal(pinyinInitial('地图'), 'D');
  assert.equal(pinyinInitial('翻译'), 'F');
  assert.equal(pinyinInitial('画廊'), 'H');
  assert.equal(pinyinInitial('Token台账'), 'T');
  assert.equal(pinyinInitial('123'), '#');
});

test('settings.ui.orbs：开关、坐标、分页、置顶、点击数容错归一化', () => {
  const s = normalizeSettings({
    ui: {
      orbs: {
        enabled: false,
        dirPos: { x: 30, y: 200 },
        pageSize: 20,
        pinnedIds: ['act-new', 'panel:ledger'],
        clicks: { 'panel:ledger': 5, bad: -1 },
      },
    },
  });
  assert.equal(s.ui.orbs.enabled, false);
  assert.deepEqual(s.ui.orbs.dirPos, { x: 30, y: 200 });
  assert.equal(s.ui.orbs.pageSize, 20);
  assert.deepEqual(s.ui.orbs.pinnedIds, ['act-new', 'panel:ledger']);
  assert.equal(s.ui.orbs.clicks['panel:ledger'], 5);
  assert.equal(s.ui.orbs.clicks.bad, undefined);
});
