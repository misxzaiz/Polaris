/**
 * 共享纯数学地理计算库（@polaris/map-engine，W3-X3）：
 * 统一 Lite (`locate-map`) 与 Phone (`map-engine`) 的 WGS84 <-> GCJ02 纠偏、
 * Web Mercator 投影、Haversine 测距（修复 Lite 原第 250 行经纬度反传 Bug）与 Polyline 解析。
 */

const PI = Math.PI;
const A = 6378245.0;
const EE = 0.00669342162296594323;
const R = 6371000;

export function outCN(lng, lat) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function tLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
  return r;
}

function tLng(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
  return r;
}

/** WGS84 -> GCJ02（境外原样返回） */
export function w2g(lng, lat) {
  if (outCN(lng, lat)) return [lng, lat];
  let dLat = tLat(lng - 105, lat - 35);
  let dLng = tLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sq = Math.sqrt(magic);
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sq)) * PI);
  dLng = (dLng * 180) / ((A / sq) * Math.cos(radLat) * PI);
  return [lng + dLng, lat + dLat];
}

/** GCJ02 -> WGS84 迭代逆变换 */
export function g2w(lng, lat) {
  if (outCN(lng, lat)) return [lng, lat];
  let wLng = lng;
  let wLat = lat;
  for (let i = 0; i < 3; i++) {
    const [gLng, gLat] = w2g(wLng, wLat);
    wLng += lng - gLng;
    wLat += lat - gLat;
  }
  return [wLng, wLat];
}

export function lng2x(lng, z) {
  return ((lng + 180) / 360) * Math.pow(2, z);
}

export function lat2y(lat, z) {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const r = (clamped * PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / PI) / 2) * Math.pow(2, z);
}

export function x2lng(x, z) {
  return (x / Math.pow(2, z)) * 360 - 180;
}

export function y2lat(y, z) {
  const n = PI - (2 * PI * y) / Math.pow(2, z);
  return (180 / PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

/** 球面测距（米）：参数顺序统一为 (lat1, lng1, lat2, lng2) */
export function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = ((lat2 - lat1) * PI) / 180;
  const dLng = ((lng2 - lng1) * PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * PI) / 180) * Math.cos((lat2 * PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export const haver = haversineMeters;
