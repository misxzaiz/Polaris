/**
 * 存储可靠性、数据防丢失与恢复闭环专项回归测试：
 * 1. IdbRepo 事务提交语义（readwrite 必等 oncomplete）、commit 阶段 QuotaExceededError 不吞错、onclose/InvalidStateError 自动重连、onblocked 等待/超时与退避重试；
 * 2. 空库哨兵检测、异常态禁止空快照覆盖、显式清空不误报、原生滚动快照与桌宠资产镜像一键恢复；
 * 3. 记忆镜像启动迁移“先擦空再恢复”竞态修复（写库失败时原 localStorage 镜像零损坏）；
 * 4. send() 写失败明确返回 false + 错误 toast（不再静默无反应）、runTurn 前置异常不泄漏 turns[sid]、会话写锁防草稿覆盖终态；
 * 5. 桌宠资产独立命名空间 pet-assets 免受 temp-files 160 条 LRU 与清空影响、老 temp: 自动迁移、savePetBundle 脏 key 局部写与失败回滚。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { IdbRepo } from '../src/core/sessions-idb.ts';
import { MemoryRepo, createSession } from '../src/core/sessions.ts';
import { saveTempFile, clearTempFiles } from '../src/core/temp-files.ts';
import {
  DATA_SENTINEL_KEY,
  PET_ASSETS_NS,
  PET_ASSET_PREFIX,
  detectStorageAnomaly,
  loadDataSentinel,
  markSessionsExplicitlyCleared,
  serializeBackupWithSizeGuard,
  shouldAllowAutoBackup,
  updateDataSentinel,
} from '../src/core/backup.ts';
import { AppController } from '../src/app/controller.ts';
import { DEFAULT_SEED_CHARACTERS, PET_NS, savePetCharacters, savePetPrefs } from '../src/core/pet.ts';
import { DEFAULT_PET_PREFS } from '../src/core/pet-types.ts';
import { SETTINGS_KEY, newProvider, saveSettings, normalizeSettings } from '../src/core/settings.ts';

function installNodeGlobals() {
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    };
  }
  if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
      visibilityState: 'visible',
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
    };
  }
}

function memKv(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => m.set(k, v),
    remove: (k) => m.delete(k),
    _map: m,
  };
}

/** 构造带可编程故障注入的模拟 IDBFactory，直接测试真实 IdbRepo 行为 */
function createFakeIdbFactory(opts = {}) {
  const storesData = new Map([
    ['sessions', new Map()],
    ['kv', new Map()],
    ['artifacts', new Map()],
    ['plugin_files', new Map()],
    ['plugin_kv', new Map()],
    ['gallery_items', new Map()],
    ['gallery_personas', new Map()],
    ['memories', new Map()],
    ['memory_meta', new Map()],
  ]);
  let openCalls = 0;
  let lastDb = null;

  const makeDb = () => {
    let closed = false;
    const db = {
      objectStoreNames: { contains: (n) => storesData.has(n) },
      createObjectStore: () => ({ createIndex() {} }),
      onversionchange: null,
      onclose: null,
      close() {
        closed = true;
      },
      _forceClose() {
        closed = true;
        db.onclose?.();
      },
      transaction(storeName, mode) {
        if (closed) {
          const err = new Error('The database connection is closing.');
          err.name = 'InvalidStateError';
          throw err;
        }
        const tx = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore(name) {
            const bucket = storesData.get(name);
            const scheduleReq = (runOp) => {
              const req = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                if (opts.onRequest) {
                  const handled = opts.onRequest({ storeName: name, mode, req, tx, bucket });
                  if (handled) return;
                }
                try {
                  req.result = runOp(bucket);
                  req.onsuccess?.();
                  if (mode === 'readwrite') {
                    const complete = () => {
                      if (opts.abortOnCommitError) {
                        tx.error = opts.abortOnCommitError;
                        tx.onabort?.();
                      } else {
                        tx.oncomplete?.();
                      }
                    };
                    if (opts.delayCommitMs) setTimeout(complete, opts.delayCommitMs);
                    else queueMicrotask(complete);
                  }
                } catch (e) {
                  req.error = e;
                  req.onerror?.();
                  tx.error = e;
                  tx.onerror?.();
                }
              });
              return req;
            };
            return {
              get: (k) => scheduleReq((b) => b.get(k)),
              getAll: () => scheduleReq((b) => [...b.values()]),
              getAllKeys: () => scheduleReq((b) => [...b.keys()]),
              put: (val, key) => scheduleReq((b) => {
                const k = key ?? val?.id ?? val?.k ?? val?.scope;
                b.set(k, structuredClone(val));
                return k;
              }),
              delete: (k) => scheduleReq((b) => { b.delete(k); }),
              clear: () => scheduleReq((b) => { b.clear(); }),
              index: () => ({ getAll: () => scheduleReq((b) => [...b.values()]) }),
            };
          },
        };
        return tx;
      },
    };
    lastDb = db;
    return db;
  };

  const factory = {
    open() {
      openCalls += 1;
      const callNum = openCalls;
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        if (opts.failOpenUntil && callNum <= opts.failOpenUntil) {
          const e = new Error('transient open error');
          e.name = 'UnknownError';
          req.error = e;
          req.onerror?.();
          return;
        }
        if (opts.blockMode === 'forever') {
          req.onblocked?.();
          return;
        }
        if (opts.blockMode === 'release-soon' && callNum === 1) {
          req.onblocked?.();
          setTimeout(() => {
            req.result = makeDb();
            req.onsuccess?.();
          }, 40);
          return;
        }
        req.result = makeDb();
        req.onsuccess?.();
      });
      return req;
    },
    getOpenCalls: () => openCalls,
    getLastDb: () => lastDb,
  };
  return factory;
}

/** 构造支持原生 backup.* 的 mock fetch（模拟 Android 壳 / Dev 桥） */
function createNativeBackupFetchStub() {
  const backups = [];
  const assets = new Map();
  const origFetch = globalThis.fetch;

  const install = () => {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/~native/device.info')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              platform: 'android',
              app: '11.9.0',
              epoch: 'e1',
              actions: [
                'backup.save',
                'backup.list',
                'backup.read',
                'backup.delete',
                'backup.asset_put',
                'backup.asset_list',
                'backup.asset_get',
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.includes('/~native/backup.')) {
        const action = u.slice(u.indexOf('/~native/') + '/~native/'.length);
        const args = init?.body ? JSON.parse(String(init.body)) : {};
        if (action === 'backup.save') {
          const entry = {
            id: `core_${Date.now()}_${backups.length}`,
            at: Date.now(),
            bytes: Buffer.byteLength(String(args.json || ''), 'utf8'),
            sessionsCount: Number(args.sessionsCount) || 0,
            petCustomCount: Number(args.petCustomCount) || 0,
            memoryCount: Number(args.memoryCount) || 0,
            reason: args.reason || 'auto',
          };
          backups.unshift({ entry, json: args.json });
          return new Response(JSON.stringify({ ok: true, data: { entry, count: backups.length } }), { status: 200 });
        }
        if (action === 'backup.list') {
          return new Response(JSON.stringify({ ok: true, data: { backups: backups.map((b) => b.entry) } }), { status: 200 });
        }
        if (action === 'backup.read') {
          const hit = args.id ? backups.find((b) => b.entry.id === args.id) : backups[0];
          if (!hit) return new Response(JSON.stringify({ ok: false, error: 'unavailable', message: '无快照' }), { status: 200 });
          return new Response(JSON.stringify({ ok: true, data: { id: hit.entry.id, json: hit.json, bytes: hit.entry.bytes } }), { status: 200 });
        }
        if (action === 'backup.asset_put') {
          assets.set(args.rel, { mime: args.mime || 'image/png', data: args.data });
          return new Response(JSON.stringify({ ok: true, data: { rel: args.rel } }), { status: 200 });
        }
        if (action === 'backup.asset_list') {
          return new Response(JSON.stringify({ ok: true, data: { assets: [...assets.keys()] } }), { status: 200 });
        }
        if (action === 'backup.asset_get') {
          const hit = assets.get(args.rel);
          if (!hit) return new Response(JSON.stringify({ ok: false, error: 'unavailable', message: '无资产' }), { status: 200 });
          return new Response(JSON.stringify({ ok: true, data: { rel: args.rel, mime: hit.mime, data: hit.data } }), { status: 200 });
        }
      }
      if (u.includes('/~events')) {
        return new Response(JSON.stringify({ ok: true, data: [], epoch: 'e1' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
  };

  return {
    install,
    restore: () => { globalThis.fetch = origFetch; },
    backups,
    assets,
  };
}

describe('IdbRepo 事务可靠性、断连自愈与打开重试', () => {
  it('readwrite 事务必须等待 transaction.oncomplete 才 resolve，不会在 onsuccess 提前返回', async () => {
    const idb = createFakeIdbFactory({ delayCommitMs: 50 });
    const repo = await IdbRepo.open('test-db', { idb });
    const t0 = Date.now();
    await repo.put(createSession('等提交测试'));
    assert.ok(Date.now() - t0 >= 40, 'put 必须等待事务 oncomplete 后再返回');
  });

  it('commit 阶段因 QuotaExceededError 触发 onabort 时，错误绝不被 r.onsuccess 吞掉', async () => {
    const quotaErr = new Error('Quota exceeded');
    quotaErr.name = 'QuotaExceededError';
    const idb = createFakeIdbFactory({ abortOnCommitError: quotaErr });
    const repo = await IdbRepo.open('test-db', { idb });
    await assert.rejects(
      () => repo.put(createSession('超配额测试')),
      (err) => err instanceof Error && err.name === 'QuotaExceededError',
    );
  });

  it('底层触发 onclose 或 InvalidStateError 后，自动单飞重连并重试成功', async () => {
    const idb = createFakeIdbFactory();
    const repo = await IdbRepo.open('test-db', { idb });
    const doc = createSession('重连测试');
    await repo.put(doc);
    assert.equal(idb.getOpenCalls(), 1);

    // 模拟 WebView 底层异常关闭 IDB 连接
    idb.getLastDb()._forceClose();
    assert.equal(repo.isClosed(), true);

    const got = await repo.get(doc.id);
    assert.equal(got?.title, '重连测试');
    assert.equal(idb.getOpenCalls(), 2, '应自动触发一次重连');
    assert.equal(repo.isClosed(), false);
  });

  it('open() 遇到瞬态失败自动退避重试；onblocked 等待释放成功、永久阻塞则超时报 BlockedError', async () => {
    const retryIdb = createFakeIdbFactory({ failOpenUntil: 2 });
    const repo1 = await IdbRepo.open('retry-db', { idb: retryIdb, retryDelaysMs: [10, 10] });
    assert.equal(retryIdb.getOpenCalls(), 3);
    repo1.close();

    const releaseIdb = createFakeIdbFactory({ blockMode: 'release-soon' });
    const repo2 = await IdbRepo.open('release-db', { idb: releaseIdb, blockedTimeoutMs: 300, retryDelaysMs: [] });
    assert.ok(repo2);
    repo2.close();

    const blockedIdb = createFakeIdbFactory({ blockMode: 'forever' });
    await assert.rejects(
      () => IdbRepo.open('blocked-db', { idb: blockedIdb, blockedTimeoutMs: 60, retryDelaysMs: [] }),
      (err) => err instanceof Error && err.name === 'BlockedError',
    );
  });
});

describe('空库哨兵、自动备份覆盖红线与一键快照恢复', () => {
  it('哨兵存在但重开读出空库 → 触发 storageAnomaly，且自动备份硬门控拒绝覆盖已有好快照', async () => {
    installNodeGlobals();
    const stub = createNativeBackupFetchStub();
    stub.install();
    try {
      const kv = memKv();
      // 模拟此前成功使用过并写入 2 个会话 + 桌宠资产，且原生目录已有一份健康快照
      const repo1 = new MemoryRepo();
      const s1 = createSession('重要会话一');
      s1.messages.push({ id: 'm1', role: 'user', at: 100, content: '请记住这个方案' });
      await repo1.put(s1);

      const ctrl1 = new AppController();
      await ctrl1.init(repo1, kv);
      // 写入一个桌宠自定义资产与自定义角色
      const petImg = await ctrl1.writePetAssetItem({ name: 'hero.png', mime: 'image/png', data: 'iVBORw0KGgo=' });
      assert.ok(petImg.path.startsWith(PET_ASSET_PREFIX));
      const curPet = ctrl1.state.petBundle;
      await ctrl1.savePetBundle({
        ...curPet,
        prefs: { ...curPet.prefs, enabled: true },
        characters: [
          ...curPet.characters,
          {
            ...structuredClone(DEFAULT_SEED_CHARACTERS[0]),
            id: 'custom_hero',
            name: '自建伙伴',
            atlas: {
              ...structuredClone(DEFAULT_SEED_CHARACTERS[0].atlas),
              avatarUrl: petImg.path,
              layers: [{ ...structuredClone(DEFAULT_SEED_CHARACTERS[0].atlas.layers[0]), url: petImg.path }],
            },
          },
        ],
      });
      // 手动立即打一份原生快照
      const snapRes = await ctrl1.runAutoBackupNow('test', { force: true });
      assert.equal(snapRes.ok, true);
      assert.equal(stub.backups.length, 1);
      assert.equal(stub.assets.size, 1);

      // 模拟 IndexedDB 被 Chromium 静默重建为空库（新 MemoryRepo），但 localStorage（含供应商与哨兵）完好
      const savedProv = newProvider({ name: '我的主模型', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-live', model: 'gpt-4o' });
      saveSettings(kv, normalizeSettings({ providers: [savedProv], activeProvider: savedProv.id }));

      const emptyRepo = new MemoryRepo();
      const ctrl2 = new AppController();
      await ctrl2.init(emptyRepo, kv);

      assert.ok(ctrl2.state.storageAnomaly, '空库但哨兵存在时必须触发 storageAnomaly 阻断页');
      // 异常态下自动备份必须被拒绝，严禁冲掉原好快照
      const blockedBackup = await ctrl2.runAutoBackupNow('auto', { force: false });
      assert.equal(blockedBackup.ok, false);
      assert.equal(stub.backups.length, 1, '绝不能往原生备份目录覆盖空快照');

      // 一键从本机快照恢复：会话 + 自建桌宠 + 桌宠资产镜像全部复活，且保留当前模型供应商
      const restoreRes = await ctrl2.restoreFromNativeBackup();
      assert.equal(restoreRes.ok, true);
      assert.equal(restoreRes.sessions, 1);
      assert.equal(ctrl2.state.storageAnomaly, null);
      assert.equal(ctrl2.state.sessions.length, 1);
      assert.equal(ctrl2.state.sessions[0].title, '重要会话一');
      assert.ok(ctrl2.state.petBundle.characters.some((c) => c.id === 'custom_hero'), '自建桌宠角色已完整恢复');
      const restoredAsset = await ctrl2.readPetAssetItem(petImg.path);
      assert.equal(restoredAsset?.content.data, 'iVBORw0KGgo=', '原生镜像中的桌宠图片资产已回填');
      assert.equal(ctrl2.state.settings.providers[0].name, '我的主模型', '既有模型供应商配置保持不变');
    } finally {
      stub.restore();
    }
  });

  it('用户显式 clearAllSessions 后重开空库不误报异常', async () => {
    installNodeGlobals();
    const stub = createNativeBackupFetchStub();
    stub.install();
    try {
      const kv = memKv();
      const repo = new MemoryRepo();
      await repo.put(createSession('待清空'));
      const ctrl = new AppController();
      await ctrl.init(repo, kv);
      assert.equal(loadDataSentinel(kv)?.sessionsCount, 1);

      await ctrl.clearAllSessions();
      assert.equal(loadDataSentinel(kv)?.sessionsCount, 0);

      const ctrl2 = new AppController();
      await ctrl2.init(repo, kv);
      assert.equal(ctrl2.state.storageAnomaly, null, '显式清空后不应误报空库异常');
    } finally {
      stub.restore();
    }
  });

  it('shouldAllowAutoBackup 覆盖门控与 serializeBackupWithSizeGuard 体积守卫', () => {
    assert.equal(
      shouldAllowAutoBackup({
        hasStorageAnomaly: true,
        currentSessionsCount: 5,
        currentHasCustomPet: true,
        currentMemoriesCount: 3,
        lastSnapshotSessionsCount: 5,
      }).allow,
      false,
    );
    assert.equal(
      shouldAllowAutoBackup({
        hasStorageAnomaly: false,
        currentSessionsCount: 0,
        currentHasCustomPet: false,
        currentMemoriesCount: 1,
        lastSnapshotSessionsCount: 3,
      }).allow,
      false,
    );

    const bigImg = 'A'.repeat(60_000);
    const oldDoc = createSession('早期带图会话');
    oldDoc.updatedAt = 1000;
    oldDoc.messages.push({
      id: 'm_old',
      role: 'user',
      at: 1000,
      content: [
        { type: 'text', text: '旧图说明' },
        { type: 'image', mime: 'image/jpeg', data: bigImg, name: 'old.jpg' },
      ],
    });
    const newDoc = createSession('最新会话');
    newDoc.updatedAt = 9000;
    newDoc.messages.push({ id: 'm_new', role: 'user', at: 9000, content: '最新纯文本' });

    const guarded = serializeBackupWithSizeGuard({ sessions: [oldDoc, newDoc] }, 10_000);
    assert.equal(guarded.trimmedAttachments, 1);
    const parsed = JSON.parse(guarded.json);
    assert.equal(parsed.sessions.length, 2);
    assert.equal(parsed.sessions[1].messages[0].content, '最新纯文本');
    assert.ok(JSON.stringify(parsed.sessions[0]).includes('自动快照已省略大图'));
  });
});

describe('记忆镜像启动竞态修复', () => {
  it('IDB 写记忆失败时，绝不把 localStorage 里的原记忆镜像擦成 []', async () => {
    installNodeGlobals();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('no', { status: 404 });
    try {
      const kv = memKv({
        'polaris-phone.memory': JSON.stringify(['用户住深圳', '偏好中文简洁回答']),
      });
      const failingRepo = new MemoryRepo();
      failingRepo.putMemory = async () => {
        throw new Error('IDB write failed');
      };
      const ctrl = new AppController();
      await ctrl.init(failingRepo, kv);

      // 关键断言：即使 IDB 迁移写入失败，localStorage 镜像必须原封不动保留！
      const preserved = JSON.parse(kv.get('polaris-phone.memory'));
      assert.deepEqual(preserved, ['用户住深圳', '偏好中文简洁回答']);
      assert.deepEqual(ctrl.state.memory, ['用户住深圳', '偏好中文简洁回答']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('对话发送防静默失败与会话写锁', () => {
  it('repo.put 抛 QuotaExceededError 时 send() 返回 false 并弹错误 toast，不产生未捕获异常', async () => {
    installNodeGlobals();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('no', { status: 404 });
    try {
      const kv = memKv();
      const prov = newProvider({ name: 'Test', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-1', model: 'm1' });
      saveSettings(kv, normalizeSettings({ providers: [prov], activeProvider: prov.id }));

      const repo = new MemoryRepo();
      repo.put = async () => {
        const err = new Error('Storage quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      };
      const ctrl = new AppController();
      await ctrl.init(repo, kv);

      const ok = await ctrl.send('这条消息应该触发存储失败提示');
      assert.equal(ok, false);
      assert.equal(ctrl.state.toast?.kind, 'error');
      assert.match(ctrl.state.toast?.text ?? '', /存储空间不足|QuotaExceededError/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('withSessionLock 串行化同会话并发读写，避免慢写入覆盖新状态', async () => {
    installNodeGlobals();
    const ctrl = new AppController();
    const order = [];
    let releaseFirst;
    const gate = new Promise((r) => { releaseFirst = r; });

    const p1 = ctrl['withSessionLock']('s_lock', async () => {
      order.push('1-start');
      await gate;
      order.push('1-end');
    });
    const p2 = ctrl['withSessionLock']('s_lock', async () => {
      order.push('2-start');
      order.push('2-end');
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(order, ['1-start']);
    releaseFirst();
    await Promise.all([p1, p2]);
    assert.deepEqual(order, ['1-start', '1-end', '2-start', '2-end']);
  });
});

describe('桌宠资产独立空间 pet-assets 与局部保存', () => {
  it('写入 170 个 temp-files 并清空临时文件，pet-asset: 桌宠立绘与动作帧零丢失', async () => {
    installNodeGlobals();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('no', { status: 404 });
    try {
      const kv = memKv();
      const repo = new MemoryRepo();
      const ctrl = new AppController();
      await ctrl.init(repo, kv);

      const savedPet = await ctrl.writePetAssetItem({ name: 'sprite_base.png', mime: 'image/png', data: 'UEVUX0R BVEE='.replace(' ', '') });
      // 连续灌入 170 个临时文件超过 MAX_TEMP_FILES=160
      for (let i = 0; i < 170; i++) {
        await saveTempFile(ctrl['tempKv'](), { name: `f_${i}.txt`, mime: 'text/plain', text: `row-${i}` });
      }
      await clearTempFiles(ctrl['tempKv'](), 0);

      const got = await ctrl.readTempFileItem(savedPet.path);
      assert.ok(got?.content?.data, '清空 temp-files 后 pet-asset: 仍完整可读');
      assert.equal(got.content.data, 'UEVUX0RBVEE=');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('启动时自动把老角色引用的 temp: 图片无损迁移到 pet-assets', async () => {
    installNodeGlobals();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('no', { status: 404 });
    try {
      const kv = memKv();
      const repo = new MemoryRepo();
      const tempKv = {
        get: (k) => repo.pluginKvGet('temp-files', k),
        set: (k, v) => repo.pluginKvSet('temp-files', k, v),
        del: (k) => repo.pluginKvDel('temp-files', k),
        keys: () => repo.pluginKvKeys('temp-files'),
      };
      const oldTemp = await saveTempFile(tempKv, { name: 'legacy_pet.png', mime: 'image/png', data: 'TEVHQUNZ' });

      const petKv = {
        get: (k) => repo.pluginKvGet(PET_NS, k),
        set: (k, v) => repo.pluginKvSet(PET_NS, k, v),
        keys: () => repo.pluginKvKeys(PET_NS),
      };
      const customChar = {
        ...structuredClone(DEFAULT_SEED_CHARACTERS[0]),
        id: 'legacy_char',
        name: '老版本自建桌宠',
        atlas: {
          ...structuredClone(DEFAULT_SEED_CHARACTERS[0].atlas),
          avatarUrl: oldTemp.path,
          layers: [{ ...structuredClone(DEFAULT_SEED_CHARACTERS[0].atlas.layers[0]), url: oldTemp.path }],
        },
      };
      await savePetPrefs(petKv, { ...DEFAULT_PET_PREFS, enabled: true, activeCharacterId: 'legacy_char' });
      await savePetCharacters(petKv, [...DEFAULT_SEED_CHARACTERS, customChar]);

      const ctrl = new AppController();
      await ctrl.init(repo, kv);
      // 等待后台迁移 microtask/async 落完
      await new Promise((r) => setTimeout(r, 40));

      const migratedChar = ctrl.state.petBundle.characters.find((c) => c.id === 'legacy_char');
      assert.ok(migratedChar?.atlas?.avatarUrl?.startsWith(PET_ASSET_PREFIX), '老 temp: 引用应自动改写为 pet-asset:');

      // 清空 temp-files 后，迁移后的桌宠资产依然可读
      await ctrl.purgeTempFiles(0);
      const img = await ctrl.resolvePetImageDataUrl(migratedChar.atlas.avatarUrl);
      assert.equal(img, 'data:image/png;base64,TEVHQUNZ');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('savePetBundle 仅写脏 key，且落盘失败时回滚内存态并弹错误 toast', async () => {
    installNodeGlobals();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('no', { status: 404 });
    try {
      const kv = memKv();
      const repo = new MemoryRepo();
      const writtenKeys = [];
      const origSet = repo.pluginKvSet.bind(repo);
      let shouldFail = false;
      repo.pluginKvSet = async (ns, k, v) => {
        if (shouldFail) throw new Error('disk full');
        if (ns === PET_NS) writtenKeys.push(k);
        return origSet(ns, k, v);
      };

      const ctrl = new AppController();
      await ctrl.init(repo, kv);
      writtenKeys.length = 0;

      const cur = ctrl.state.petBundle;
      await ctrl.savePetBundle({ ...cur, prefs: { ...cur.prefs, enabled: true } });
      assert.deepEqual(writtenKeys, ['prefs'], '只改 prefs 时不应重写其余 5 个大 key');

      // 模拟落盘失败：内存应回滚到上一个有效 bundle
      shouldFail = true;
      await assert.rejects(() => ctrl.savePetBundle({ ...ctrl.state.petBundle, prefs: { ...ctrl.state.petBundle.prefs, scale: 2.0 } }));
      assert.equal(ctrl.state.petBundle.prefs.scale, cur.prefs.scale, '写入失败后应回滚乐观状态');
      assert.equal(ctrl.state.toast?.kind, 'error');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
