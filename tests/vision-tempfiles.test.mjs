import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTempFilesTool,
  clearTempFiles,
  deleteTempFile,
  listTempFiles,
  normalizeTempPath,
  readTempFile,
  saveTempFile,
} from '../src/core/temp-files.ts';
import {
  buildLookTool,
  describeActiveVisionModel,
  resetVisionCooldown,
  resolveVisionCandidates,
} from '../src/core/vision.ts';
import { buildContext } from '../src/core/sessions.ts';
import { normalizeSettings } from '../src/core/settings.ts';
import { sanitizeSettingsForAi } from '../src/core/self-ops.ts';

function createMemKv() {
  const map = new Map();
  return {
    async get(k) { return map.get(k); },
    async set(k, v) { if (v === null) map.delete(k); else map.set(k, structuredClone(v)); },
    async del(k) { map.delete(k); },
    async keys() { return [...map.keys()]; },
  };
}

describe('temp-files workspace & look vision engine v3.4', () => {
  it('saves, lists, reads with offset/limit, writes, deletes, and rejects traversal in temp: paths', async () => {
    assert.throws(() => normalizeTempPath('temp:../../etc/passwd'), /非法临时文件路径/);
    const kv = createMemKv();
    const imgMeta = await saveTempFile(kv, {
      name: 'receipt.png',
      mime: 'image/png',
      data: 'iVBORw0KGgo=',
      source: 'upload',
      sessionId: 's1',
    });
    assert.match(imgMeta.path, /^temp:\d{4}-\d{2}-\d{2}\/receipt_[a-z0-9]+\.png$/);
    assert.equal(imgMeta.kind, 'image');

    const tool = buildTempFilesTool({ kv, getCurrentSessionId: () => 's1' });
    const wOut = await tool.run({ action: 'write', path: 'notes.md', text: 'ABCDEFGHIJ0123456789' });
    assert.ok(wOut.text.includes('temp:'));

    const listAll = await listTempFiles(kv);
    assert.equal(listAll.length, 2);
    const notePath = listAll.find((f) => f.name === 'notes.md').path;

    const rOut = await tool.run({ action: 'read', path: notePath, offset: 5, limit: 200 });
    assert.ok(rOut.text.includes('FGHIJ0123456789'));

    const imgReadHint = await tool.run({ action: 'read', path: imgMeta.path });
    assert.ok(imgReadHint.text.includes('look({ path:'));

    assert.equal(await deleteTempFile(kv, notePath), true);
    assert.equal(await readTempFile(kv, notePath), null);
    assert.equal(await clearTempFiles(kv, 0), 1);
    assert.equal((await listTempFiles(kv)).length, 0);
  });

  it('guides non-vision chat models to call look({ path }) with tempPath instead of dropping image info', () => {
    const msgs = [
      {
        id: 'm1',
        role: 'user',
        at: 1,
        content: [
          { type: 'text', text: '帮我提取图中金额' },
          { type: 'image', mime: 'image/jpeg', data: 'AAAA', name: 'bill.jpg', tempPath: 'temp:2026-12-17/bill_abcd.jpg' },
        ],
      },
    ];
    const wireNoVision = buildContext(msgs, { system: 'sys', images: false });
    const userContent = wireNoVision[1].content;
    const textJoined = Array.isArray(userContent) ? userContent.map((p) => (p.type === 'text' ? p.text : '')).join('\n') : String(userContent);
    assert.ok(textJoined.includes('temp:2026-12-17/bill_abcd.jpg'));
    assert.ok(textJoined.includes('look({ path: "temp:2026-12-17/bill_abcd.jpg" })'));
  });

  it('resolves dedicated vision model, falls back with soft-fail cooldown, and redacts vision.apiKey', async () => {
    resetVisionCooldown();
    const settings = normalizeSettings({
      providers: [
        {
          id: 'p_text',
          name: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-text',
          activeModel: 'deepseek-chat',
          modelConfigs: [{ id: 'deepseek-chat', protocol: 'inherit', capabilities: { vision: false, tools: true } }],
        },
        {
          id: 'p_vl',
          name: 'ZhipuVL',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          apiKey: 'sk-vl',
          activeModel: 'glm-4v-flash',
          modelConfigs: [{ id: 'glm-4v-flash', protocol: 'inherit', capabilities: { vision: true, tools: false } }],
        },
      ],
      vision: {
        providerId: '',
        modelId: '',
        baseUrl: 'https://custom-vl.example/v1',
        apiKey: 'sk-secret-vl',
        model: 'custom-vl-1',
      },
    });

    const sanitized = sanitizeSettingsForAi(settings);
    assert.equal(sanitized.vision.apiKey, '***');
    assert.equal(sanitized.vision.hasApiKey, true);
    assert.equal(describeActiveVisionModel(settings), 'custom-vl-1');

    const cands = resolveVisionCandidates(settings);
    assert.equal(cands.length, 2);
    assert.equal(cands[0].modelId, 'custom-vl-1');
    assert.equal(cands[1].modelId, 'glm-4v-flash');

    const kv = createMemKv();
    const saved = await saveTempFile(kv, { name: 'shot.jpg', mime: 'image/jpeg', data: '/9j/4AAQ', source: 'screenshot' });

    const triedUrls = [];
    const lookTool = buildLookTool({
      getSettings: () => settings,
      tempKv: kv,
      getGalleryItems: () => [],
      relay: async (req) => {
        triedUrls.push(req.url);
        // 第一个候选报 429 限流，应自动冷却并切换到第二个候选 glm-4v-flash 成功返回！
        if (req.url.includes('custom-vl.example')) {
          return new Response(JSON.stringify({ error: { message: 'rate limit 429' } }), { status: 429, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '图中是一张咖啡小票，总计 28.5 元。' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const out = await lookTool.run({ path: saved.path, prompt: '识别小票金额' });
    assert.equal(triedUrls.length, 2, '首候选 429 后应自动切换次候选');
    assert.ok(out.text.includes('glm-4v-flash'));
    assert.ok(out.text.includes('28.5 元'));

    // 再次排序时，刚触发 429 冷却的 custom-vl-1 应自动退居其后
    const afterCool = resolveVisionCandidates(settings);
    assert.equal(afterCool[0].modelId, 'glm-4v-flash');
    resetVisionCooldown();
  });
});
