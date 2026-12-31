import test from 'node:test';
import assert from 'node:assert/strict';
import { __setWorkerBrokenForTest, serializeBackupWithSizeGuardAsync } from '../src/core/backup-serialize.ts';
import { serializeBackupWithSizeGuard, MAX_AUTO_BACKUP_BYTES } from '../src/core/backup.ts';
import { createSession } from '../src/core/sessions.ts';

test('第 5 批：备份序列化 Worker 化——回退路径与主线程版结果一致', async () => {
  // node 测试环境没有 Worker，__setWorkerBrokenForTest 保证走同步回退
  __setWorkerBrokenForTest(true);
  const big = 'B'.repeat(80_000);
  const oldDoc = createSession('旧会话');
  oldDoc.updatedAt = 1000;
  oldDoc.messages.push({
    id: 'm1',
    role: 'user',
    at: 1000,
    content: [
      { type: 'text', text: '说明' },
      { type: 'image', mime: 'image/jpeg', data: big, name: 'a.jpg' },
    ],
  });
  const recent = createSession('最新');
  recent.updatedAt = 9000;
  recent.messages.push({ id: 'm2', role: 'user', at: 9000, content: '纯文本' });

  const payload = { app: 'polaris-phone', version: 2, sessions: [oldDoc, recent] };
  const sync = serializeBackupWithSizeGuard(structuredClone(payload), 10_000);
  const asyncOut = await serializeBackupWithSizeGuardAsync(structuredClone(payload), 10_000);
  // 回退路径就是同一个函数：字节、裁剪数一致，json 等价
  assert.equal(asyncOut.bytes, sync.bytes);
  assert.equal(asyncOut.trimmedAttachments, sync.trimmedAttachments);
  assert.deepEqual(JSON.parse(asyncOut.json), JSON.parse(sync.json));
});

test('第 5 批：默认上限继承 MAX_AUTO_BACKUP_BYTES，不传参时完整保留', async () => {
  __setWorkerBrokenForTest(true);
  const doc = createSession('小会话');
  doc.messages.push({ id: 'm', role: 'user', at: 1, content: '短内容' });
  const out = await serializeBackupWithSizeGuardAsync({ sessions: [doc] });
  assert.equal(out.trimmedAttachments, 0);
  assert.ok(out.json.includes('小会话'));
  assert.equal(out.bytes, Buffer.byteLength(out.json, 'utf8'));
});
