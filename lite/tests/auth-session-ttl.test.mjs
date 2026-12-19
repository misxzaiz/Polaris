/**
 * 会话 TTL 环境变量覆盖回归（2026-12-05 手机端点「12 小时过期要每天重登」修复）。
 * PLITE_SESSION_TTL_MS 生效路径：createAuthMiddleware 读取 → 会话 cookie Max-Age 与过期时间一致。
 * 只测中间件构造与常量读取逻辑，不起真实 HTTP 服务（零依赖秒级）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthMiddleware } from '../server/auth-session.mjs';

const mkAuth = () => {
  const dir = mkdtempSync(join(tmpdir(), 'plite-auth-ttl-'));
  return { dir, auth: createAuthMiddleware({ dataDir: dir }) };
};

test('默认（无环境变量）：TTL 回退 12h', () => {
  const prev = process.env.PLITE_SESSION_TTL_MS;
  delete process.env.PLITE_SESSION_TTL_MS;
  const { dir, auth } = mkAuth();
  try {
    assert.equal(auth.sessionTtlMs, 12 * 60 * 60 * 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev !== undefined) process.env.PLITE_SESSION_TTL_MS = prev;
  }
});

test('PLITE_SESSION_TTL_MS=30 天：生效（手机端点场景）', () => {
  const prev = process.env.PLITE_SESSION_TTL_MS;
  process.env.PLITE_SESSION_TTL_MS = String(30 * 24 * 60 * 60 * 1000);
  const { dir, auth } = mkAuth();
  try {
    assert.equal(auth.sessionTtlMs, 30 * 24 * 60 * 60 * 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev !== undefined) process.env.PLITE_SESSION_TTL_MS = prev;
    else delete process.env.PLITE_SESSION_TTL_MS;
  }
});

test('非法值（0/负数/字符串）：回退默认 12h，不裸崩', () => {
  const prev = process.env.PLITE_SESSION_TTL_MS;
  for (const bad of ['0', '-1000', 'abc', '']) {
    process.env.PLITE_SESSION_TTL_MS = bad;
    const { dir, auth } = mkAuth();
    try {
      assert.equal(auth.sessionTtlMs, 12 * 60 * 60 * 1000, `输入 ${JSON.stringify(bad)} 应回退默认`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (prev !== undefined) process.env.PLITE_SESSION_TTL_MS = prev;
  else delete process.env.PLITE_SESSION_TTL_MS;
});

test('显式 options.sessionTtlMs 优先于环境变量', () => {
  const prev = process.env.PLITE_SESSION_TTL_MS;
  process.env.PLITE_SESSION_TTL_MS = String(30 * 24 * 60 * 60 * 1000);
  const dir = mkdtempSync(join(tmpdir(), 'plite-auth-ttl-'));
  const auth = createAuthMiddleware({ dataDir: dir, sessionTtlMs: 3600_000 });
  try {
    assert.equal(auth.sessionTtlMs, 3600_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (prev !== undefined) process.env.PLITE_SESSION_TTL_MS = prev;
    else delete process.env.PLITE_SESSION_TTL_MS;
  }
});
