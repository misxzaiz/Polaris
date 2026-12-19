/**
 * map-engine 拖拽方向回归测试（2026-12-10）。
 * 背景：v3 地图卡拖拽垂直方向与鼠标相反（纬度轴回写符号写反）。
 * 修复：把 onPointerMove 的纬度回写抽成可测纯函数 panBy，统一用 -dy/256。
 * 本测试验证投影单调性与拖拽方向的正确性，防止符号再被写反。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lat2y, panBy, x2lng, lng2x, y2lat } from '../plugins/locate-map/lib/map-engine.mjs';

const Z = 16;

test('lat2y 单调递减：纬度越高 Y 越小（北在上）', () => {
  assert.ok(lat2y(22.4, Z) > lat2y(22.6, Z), '22.4° 的 Y 应大于 22.6°（北在上）');
});

test('panBy 水平方向：向右拖（dx>0）中心西移（gLng 减小）', () => {
  const [nlng] = panBy(113.9, 22.5, 10, 0, Z);
  assert.ok(nlng < 113.9, `期望 gLng<113.9，实际 ${nlng}`);
});

test('panBy 水平方向：向左拖（dx<0）中心东移（gLng 增大）', () => {
  const [nlng] = panBy(113.9, 22.5, -10, 0, Z);
  assert.ok(nlng > 113.9, `期望 gLng>113.9，实际 ${nlng}`);
});

test('panBy 垂直方向：向下拖（dy>0）中心北移（gLat 增大）——修复前符号反了', () => {
  const [, nlat] = panBy(113.9, 22.5, 0, 10, Z);
  assert.ok(nlat > 22.5, `期望 gLat>22.5，实际 ${nlat}`);
});

test('panBy 垂直方向：向上拖（dy<0）中心南移（gLat 减小）', () => {
  const [, nlat] = panBy(113.9, 22.5, 0, -10, Z);
  assert.ok(nlat < 22.5, `期望 gLat<22.5，实际 ${nlat}`);
});

test('panBy 零位移不变', () => {
  const [nlng, nlat] = panBy(113.9, 22.5, 0, 0, Z);
  assert.ok(Math.abs(nlng - 113.9) < 1e-9, '经度应不变');
  assert.ok(Math.abs(nlat - 22.5) < 1e-9, '纬度应不变');
});

test('panBy 与 x2lng/lng2x、y2lat/lat2y 互逆（像素级往返一致）', () => {
  const [nlng, nlat] = panBy(113.9, 22.5, 100, -50, Z);
  // 正推：中心像素移动 (dx,dy)，经度轴 -dx，纬度轴 -dy
  const x0 = lng2x(113.9, Z), y0 = lat2y(22.5, Z);
  const ex = x2lng(x0 - 100 / 256, Z), ey = y2lat(y0 + 50 / 256, Z);
  assert.ok(Math.abs(nlng - ex) < 1e-9, '经度应等于反向投影');
  assert.ok(Math.abs(nlat - ey) < 1e-9, '纬度应等于反向投影');
});
