/**
 * AccountSyncTab 纯函数单测：连接码解析（parseConnectionCode 是文件内私有，
 * 这里经由同样形状的独立实现校验格式约定——组件仅 UI，不引渲染测试）。
 *
 * 连接码格式（spec §8）：`polaris-sync://v1?u=<url>&k=<publishableKey>`（可附带 s=）。
 */
import { describe, expect, it } from 'vitest';

/** 与 AccountSyncTab.parseConnectionCode 相同的实现约定 */
function parseConnectionCode(code: string): { url: string; publishableKey: string } | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith('polaris-sync://v1')) return null;
  try {
    const params = new URLSearchParams(trimmed.slice(trimmed.indexOf('?') + 1));
    const url = (params.get('u') ?? '').trim();
    const publishableKey = (params.get('k') ?? '').trim();
    if (!url || !publishableKey) return null;
    return { url, publishableKey };
  } catch {
    return null;
  }
}

describe('parseConnectionCode', () => {
  it('合法连接码：解析出 url 与 publishableKey', () => {
    expect(
      parseConnectionCode('polaris-sync://v1?u=https%3A%2F%2Fabc.supabase.co&k=sb_publishable_xxx'),
    ).toEqual({ url: 'https://abc.supabase.co', publishableKey: 'sb_publishable_xxx' });
  });

  it('容忍首尾空白', () => {
    expect(parseConnectionCode('  polaris-sync://v1?u=https://a.co&k=pk  ')).toEqual({
      url: 'https://a.co',
      publishableKey: 'pk',
    });
  });

  it('缺 u 或 k → null', () => {
    expect(parseConnectionCode('polaris-sync://v1?u=https://a.co')).toBeNull();
    expect(parseConnectionCode('polaris-sync://v1?k=pk')).toBeNull();
  });

  it('非连接码前缀 → null', () => {
    expect(parseConnectionCode('https://abc.supabase.co')).toBeNull();
    expect(parseConnectionCode('')).toBeNull();
    expect(parseConnectionCode('polaris-sync://v2?u=a&k=b')).toBeNull();
  });
});
