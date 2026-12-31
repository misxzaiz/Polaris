import test from 'node:test';
import assert from 'node:assert/strict';
import { ComposerDrafts } from '../src/app/composerDrafts.ts';

const image = (name) => ({
  kind: 'image', url: `blob:${name}`, part: { type: 'image', name, mime: 'image/png', data: 'private-pixels' },
});

function storage(t) {
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    get length() { return values.size; },
    key: (i) => [...values.keys()][i],
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous);
    else delete globalThis.sessionStorage;
  });
  return values;
}

test('发起时绑定草稿：选图、拍照乱序完成，B 和聊天室的文字、附件及忙态独立，存储只有文字', async (t) => {
  const saved = storage(t);
  const drafts = new ComposerDrafts();
  const owner = drafts.get('A');
  owner.setText('原文');
  const album = Promise.withResolvers();
  const camera = Promise.withResolvers();
  const pendingAlbum = owner.collect(() => album.promise);
  const pendingCamera = owner.collect(() => camera.promise);
  const b = drafts.get('B');
  b.setText('另一条');
  const room = drafts.get('chatroom:A');
  assert.equal(b.getSnapshot().pendingFiles, 0);
  camera.resolve([image('camera')]);
  await pendingCamera;
  assert.equal(owner.getSnapshot().pendingFiles, 1);
  album.resolve([image('album')]);
  await pendingAlbum;
  assert.equal(owner.getSnapshot().pendingFiles, 0);
  assert.deepEqual(drafts.get('A').getSnapshot().attaches, [image('camera'), image('album')]);
  assert.deepEqual(b.getSnapshot().attaches, []);
  assert.equal(b.getSnapshot().text, '另一条');
  assert.deepEqual(room.getSnapshot().attaches, []);
  assert.deepEqual([...saved.values()], ['原文', '另一条']);
  const restored = new ComposerDrafts().get('A').getSnapshot();
  assert.equal(restored.text, '原文');
  assert.deepEqual(restored.attaches, []);
});

test('提交同步取走快照，双击只发一次；A 失败恢复原文与图片，不覆盖后来编辑，也不触碰 B', async (t) => {
  storage(t);
  const drafts = new ComposerDrafts();
  const a = drafts.get('A');
  const first = image('one');
  a.add([first], '  第一条 ');
  const gate = Promise.withResolvers();
  const calls = [];
  const send = (payload) => { calls.push(payload); return gate.promise; };
  const pending = a.submit(send);
  const duplicate = a.submit(send);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [{ type: 'text', text: '第一条' }, first.part]);
  assert.equal(a.getSnapshot().text, '');
  a.add([image('two')], '下一条');
  drafts.get('B').setText('独立编辑');
  gate.resolve(false);
  await Promise.all([pending, duplicate]);
  assert.equal(a.getSnapshot().text, '  第一条 \n下一条');
  assert.deepEqual(a.getSnapshot().attaches, [first, image('two')]);
  assert.equal(drafts.get('B').getSnapshot().text, '独立编辑');
  assert.deepEqual(drafts.get('B').getSnapshot().attaches, []);
  await assert.rejects(a.submit(async () => { throw new Error('保存失败'); }), /保存失败/);
  assert.deepEqual(a.getSnapshot().attaches, [first, image('two')]);
});
