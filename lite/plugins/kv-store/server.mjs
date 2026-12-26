/**
 * kv-store 插件的服务端半边（/api/kv/*）：通用键值存储（sqlite 落盘）。
 *
 * 这是「插件双入口」的服务端那一半：UI 半边在浏览器（index.ts 注册 cap.kv，
 * 经 /api/kv/* 读写），本文件提供 Node 侧实现，由 plugins/server-registry.mjs
 * 登记、server/host.mjs 统一装配。宿主不认识 /api/kv/* 的任何语义。
 *
 * 为什么要有它：此前插件数据落浏览器 localStorage（cap.config）——换浏览器/清缓存/
 * 多端使用即丢。kv-store 把存储上收到服务端 sqlite（单文件 <dataDir>/stores/kv-store.db），
 * 浏览器侧只是缓存视图；桌面/手机/Web 打开同一份。
 *
 * 安全模型（对齐 html-preview server 半边）：
 * - 会话 cookie 硬门禁（未登录 401）；PLITE_KV=0 一键禁用；
 * - namespace 由插件自报（建议用插件 id），key ≤ 200 字符，value ≤ 1MB；
 * - sqlite 预编译语句，无 SQL 拼接；写入同步落盘（WAL）。
 *
 * 跨插件访问（2026-11-26）：除了 HTTP 端点，本插件还把**领域操作**注册进
 * server/adapter-registry 的 service 表（id='kv-store'）。其它插件的 server 半边
 * （agent-runner 的 ledger 工具等）经 `registry.getService('kv-store')` 使用，
 * 不再自己 new DatabaseSync 复制本插件的表结构——换存储实现时消费方零改动。
 *
 * KV v2（2026-12-26，规格 desktop/plans/global-memory-kv-sync-spec.md §4）：为跨端同步补元数据。
 * - 行时间戳 items.updated_at（毫秒）本就存在；新增表 tombstones(id, deleted_at)：
 *   `del` = 删行 + 写墓碑（重新 set 同键则清墓碑），墓碑保留 30 天后惰性清理。
 * - 时间戳裁决统一为「严格大于才覆盖」（apply）；0 = 迁移前历史数据，在任何远端记录面前让位。
 * - 本地写入（set/del）的时间戳保证**严格大于该键现有时间戳**（行或墓碑）：同毫秒内的
 *   「改→删 / 删→改」、本机时钟回拨后，本地版本仍是更新的那个——否则同步推送会被自己
 *   留在云端的旧时间戳卡死（云端同样「严格大于才覆盖」）。
 * - 前缀枚举不再用 SQL LIKE：LIKE 会把 key / namespace 里的 `_`、`%` 当通配符。新访问器
 *   一律按主键区间 `id >= 'ns.' AND id < 'ns/'` 精确取（'.' 的下一个 ASCII 字符是 '/'），
 *   单键读取走 `id = ns + '.' + key` 精确匹配。旧方法（keys/keysWithPrefix）口径不变。
 *
 * 端点：
 *   GET  /api/kv/get?namespace=&key=     → { value } | { value: null }
 *   POST /api/kv/set   { namespace, key, value }
 *   POST /api/kv/delete{ namespace, key }
 *   GET  /api/kv/list?namespace=       → { keys: string[] }
 *   —— 以下为 KV v2 新增 ——
 *   GET  /api/kv/changes?namespace=&since=  → { changes:[{key,updatedAt,deletedAt|null}], serverTime }
 *          since=0 全量（含历史数据与全部墓碑）；since>0 只返回时间戳严格大于 since 的变更。
 *          墓碑条目的 updatedAt = deletedAt。调用方下次增量建议用 serverTime - 1 作 since：
 *          与 serverTime 同毫秒、但在本次查询之后落盘的写入，否则会漏掉。
 *   POST /api/kv/get-many { namespace, keys }            → { values: { key: value|null } }
 *   POST /api/kv/apply    { namespace, items, deletes }  → { applied, skipped, deleted }
 */
import { mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_KEY_LEN = 200;
const MAX_VALUE_BYTES = 1024 * 1024; // 1MB/键（记账日键、设置等远小于此）
/** KV v2：墓碑保留期——供同步对端感知「这个键被删了」，超期后惰性清理 */
const TOMBSTONE_TTL_MS = 30 * 24 * 3600 * 1000;
/** apply 是批量入口（一次同步可能带成百条记录），请求体上限单独放宽 */
const APPLY_BODY_LIMIT = 8 * 1024 * 1024;

/** 时间戳裁决用：有限正整数才有效；0 = 历史数据 / 缺失 / 非法 */
function toValidTs(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * KV 存储访问器（同步）：HTTP 半边与其它插件 server 半边共用。
 *
 * 建库延迟到首次读写：createHost 阶段不持 sqlite 句柄，避免 Windows 下
 * 测试/热重启 rmSync 数据目录时 EPERM（WAL 文件被锁）。
 *
 * options.now：时钟注入（测试用，缺省 Date.now）。
 */
export function createKvAccess({ dataDir, now = () => Date.now() } = {}) {
  const dbPath = resolve(resolve(dataDir ?? '.polaris-lite'), 'stores', 'kv-store.db');
  let db = null;
  let stmtGet = null;
  let stmtSet = null;
  let stmtDel = null;
  let stmtList = null;
  // KV v2 预编译语句
  let stmtRowTs = null;
  let stmtTombGet = null;
  let stmtTombUpsert = null;
  let stmtTombClear = null;
  let stmtTombPurge = null;
  let stmtLiveRange = null;
  let stmtTombRange = null;
  let stmtNsItems = null;
  let stmtNsTombs = null;

  function ensureDb() {
    if (db) return db;
    mkdirSync(dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    // KV v2：删除留墓碑（幂等迁移——老库首次打开时补建，已建则跳过）
    db.exec(`CREATE TABLE IF NOT EXISTS tombstones (
      id TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_tombstones_deleted_at ON tombstones(deleted_at)');
    stmtGet = db.prepare('SELECT data FROM items WHERE id = ?');
    stmtSet = db.prepare(`INSERT INTO items (id, data, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`);
    stmtDel = db.prepare('DELETE FROM items WHERE id = ?');
    stmtList = db.prepare("SELECT id FROM items WHERE id LIKE ? || '%' ORDER BY id");
    stmtRowTs = db.prepare('SELECT updated_at FROM items WHERE id = ?');
    stmtTombGet = db.prepare('SELECT deleted_at FROM tombstones WHERE id = ?');
    stmtTombUpsert = db.prepare(`INSERT INTO tombstones (id, deleted_at) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET deleted_at = excluded.deleted_at`);
    stmtTombClear = db.prepare('DELETE FROM tombstones WHERE id = ?');
    stmtTombPurge = db.prepare('DELETE FROM tombstones WHERE deleted_at < ?');
    // 前缀精确枚举：主键区间 [ns., ns/) —— 不用 LIKE（_ / % 会被当通配符）
    stmtLiveRange = db.prepare('SELECT id, updated_at FROM items WHERE id >= ? AND id < ?');
    stmtTombRange = db.prepare('SELECT id, deleted_at FROM tombstones WHERE id >= ? AND id < ?');
    stmtNsItems = db.prepare("SELECT DISTINCT substr(id, 1, instr(id, '.') - 1) AS ns FROM items WHERE instr(id, '.') > 0");
    stmtNsTombs = db.prepare("SELECT DISTINCT substr(id, 1, instr(id, '.') - 1) AS ns FROM tombstones WHERE instr(id, '.') > 0");
    return db;
  }

  /** 单事务执行：fn 抛错则回滚并原样抛出（node:sqlite 同步 API，事务内无并发交错） */
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 事务已被 sqlite 中止，无需再回滚 */ }
      throw e;
    }
  }

  const clock = () => Math.floor(Number(now()) || 0);

  function nsOf(namespace) {
    const ns = String(namespace ?? '').trim();
    if (!ns || ns.includes('/') || ns.includes('?')) throw new Error('namespace 不合法');
    return ns;
  }

  function fullId(namespace, key) {
    const ns = nsOf(namespace);
    const k = String(key ?? '').trim();
    if (!k) throw new Error('key 不能为空');
    const id = `${ns}.${k}`;
    if (id.length > MAX_KEY_LEN + ns.length + 1) throw new Error('key 过长');
    return id;
  }

  /** 某键当前时间戳（行与墓碑取大；都不存在为 0） */
  function currentTs(id) {
    return Math.max(Number(stmtRowTs.get(id)?.updated_at ?? 0), Number(stmtTombGet.get(id)?.deleted_at ?? 0));
  }

  /** 本地写入时间戳：严格大于该键现有时间戳（行或墓碑），且不早于本机时钟 */
  function nextTs(id) {
    return Math.max(clock(), Number(stmtRowTs.get(id)?.updated_at ?? 0) + 1, Number(stmtTombGet.get(id)?.deleted_at ?? 0) + 1);
  }

  /** namespace 在主键空间里的区间：[ns., ns/)（'.' 的下一个 ASCII 字符即 '/'） */
  function nsRange(namespace) {
    const ns = nsOf(namespace);
    return { ns, lo: `${ns}.`, hi: `${ns}/` };
  }

  return {
    /** 读一个键；不存在返回 null。JSON 损坏视为不存在（不 brick 调用方）。 */
    get(namespace, key) {
      ensureDb();
      const row = stmtGet.get(fullId(namespace, key));
      if (!row) return null;
      try { return JSON.parse(row.data); } catch { return null; }
    },
    /** 写一个键；value 超过 1MB 抛错（调用方转业务错误）。写行 + 清同键墓碑（单事务）。 */
    set(namespace, key, value) {
      ensureDb();
      const id = fullId(namespace, key);
      const json = JSON.stringify(value ?? null);
      if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) {
        throw new Error(`value 过大（> ${MAX_VALUE_BYTES} bytes）`);
      }
      tx(() => {
        stmtSet.run(id, json, nextTs(id));
        stmtTombClear.run(id);
      });
    },
    /**
     * 删一个键 = 删行 + 写墓碑（KV v2）。行不存在时不造墓碑——删一个从未存在的键没有
     * 可传播的语义，重复 del 也不会刷新原墓碑的时间。每次删除顺带清理 30 天前的墓碑。
     */
    del(namespace, key) {
      ensureDb();
      const id = fullId(namespace, key);
      const t = clock();
      tx(() => {
        const row = stmtRowTs.get(id);
        if (row) {
          const tomb = Number(stmtTombGet.get(id)?.deleted_at ?? 0);
          stmtDel.run(id);
          stmtTombUpsert.run(id, Math.max(t, Number(row.updated_at) + 1, tomb + 1));
        }
        stmtTombPurge.run(t - TOMBSTONE_TTL_MS);
      });
    },
    /** 某 namespace 下的全部键（去掉 `ns.` 前缀） */
    keys(namespace) {
      ensureDb();
      const ns = String(namespace ?? '').trim();
      if (!ns) return [];
      return stmtList.all(`${ns}.`).map((r) => String(r.id).slice(ns.length + 1));
    },
    /** 某 namespace 下匹配前缀的键（去掉 `ns.` 前缀），升序 */
    keysWithPrefix(namespace, prefix) {
      ensureDb();
      const ns = String(namespace ?? '').trim();
      if (!ns) return [];
      return stmtList.all(`${ns}.${String(prefix ?? '')}`).map((r) => String(r.id).slice(ns.length + 1));
    },

    /* ---------------- KV v2 新增访问器（旧方法口径不变） ---------------- */

    /**
     * 增量变更流：`[{ key, updatedAt, deletedAt|null }]`，按 updatedAt 升序（并列按 key）。
     * - since=0：全量——全部活键 + 全部墓碑（含 updated_at=0 的历史数据）；
     * - since>0：只返回 updatedAt > since 的活键与 deletedAt > since 的墓碑。
     * 墓碑条目的 updatedAt = deletedAt。
     */
    changes(namespace, since = 0) {
      ensureDb();
      const { ns, lo, hi } = nsRange(namespace);
      const s = toValidTs(since);
      const cut = ns.length + 1;
      const out = [];
      for (const r of stmtLiveRange.all(lo, hi)) {
        const updatedAt = Number(r.updated_at);
        // since=0 是全量：不按时间戳过滤（否则 updated_at=0 的历史数据会被 0 > 0 漏掉）
        if (s > 0 && updatedAt <= s) continue;
        out.push({ key: String(r.id).slice(cut), updatedAt, deletedAt: null });
      }
      for (const r of stmtTombRange.all(lo, hi)) {
        const deletedAt = Number(r.deleted_at);
        if (s > 0 && deletedAt <= s) continue;
        out.push({ key: String(r.id).slice(cut), updatedAt: deletedAt, deletedAt });
      }
      out.sort((a, b) => a.updatedAt - b.updatedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      return out;
    },
    /** 批量读：`{ [key]: value|null }`（不存在 / 已删 → null）。单键走 id 精确匹配，不用 LIKE。 */
    getMany(namespace, keys) {
      ensureDb();
      const { ns } = nsRange(namespace);
      const pairs = [];
      const seen = new Set();
      for (const raw of Array.isArray(keys) ? keys : []) {
        const k = String(raw ?? '').trim();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        let value = null;
        try {
          const row = stmtGet.get(`${ns}.${k}`);
          if (row) { try { value = JSON.parse(row.data); } catch { value = null; } }
        } catch { value = null; }
        pairs.push([k, value]);
      }
      // Object.fromEntries 用 CreateDataProperty 落 own 属性：key 恰为 __proto__ 也不会改原型
      return Object.fromEntries(pairs);
    },
    /**
     * 时间戳裁决的后写者胜（单事务）：items=[{key,value,updatedAt}]，deletes=[{key,deletedAt}]。
     * 严格大于才覆盖——行或墓碑的现有时间戳 >= 来者即跳过并计入 skipped；时间戳非法
     * （缺失 / 0 / 非数字）或 value 超限的单条跳过，不拖垮整批。同一批内按给定顺序依次裁决。
     */
    apply(namespace, items, deletes) {
      ensureDb();
      const { ns } = nsRange(namespace);
      const entries = [];
      let skipped = 0;
      const push = (raw, kind) => {
        if (!raw || typeof raw !== 'object') { skipped += 1; return; }
        const ts = kind === 'item' ? toValidTs(raw.updatedAt) : toValidTs(raw.deletedAt);
        if (!ts) { skipped += 1; return; }
        let id;
        try { id = fullId(ns, raw.key); } catch { skipped += 1; return; }
        let json = null;
        if (kind === 'item') {
          json = JSON.stringify(raw.value ?? null);
          if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) { skipped += 1; return; }
        }
        entries.push({ kind, id, ts, json });
      };
      for (const it of Array.isArray(items) ? items : []) push(it, 'item');
      for (const d of Array.isArray(deletes) ? deletes : []) push(d, 'delete');

      let applied = 0;
      let deleted = 0;
      tx(() => {
        for (const e of entries) {
          if (!(e.ts > currentTs(e.id))) { skipped += 1; continue; }
          if (e.kind === 'item') {
            stmtSet.run(e.id, e.json, e.ts);
            stmtTombClear.run(e.id);
            applied += 1;
          } else {
            stmtDel.run(e.id);
            stmtTombUpsert.run(e.id, e.ts);
            deleted += 1;
          }
        }
      });
      return { applied, skipped, deleted };
    },
    /**
     * 库里出现过的顶层 namespace（取 id 首个 '.' 之前的部分，去重升序）。
     * 仅用于「可同步的命名空间」候选提示——带点的子命名空间（如 long-memory.pet.x）
     * 会被归到其顶层名下，调用方自行决定是否采纳。
     */
    namespaces() {
      ensureDb();
      const out = new Set();
      for (const r of stmtNsItems.all()) if (r.ns) out.add(String(r.ns));
      for (const r of stmtNsTombs.all()) if (r.ns) out.add(String(r.ns));
      return [...out].sort();
    },
  };
}

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const hardOff = process.env.PLITE_KV === '0';
  const access = createKvAccess({ dataDir: options.dataDir });
  // 跨插件服务注册（consumer 见 agent-runner 的 kv 适配）
  options.registry?.registerService?.('kv-store', access);

  return async function kvApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/kv/')) return next?.();

    // 会话 cookie 硬门禁
    const session = getSession?.(req);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const readBody = (limit = MAX_VALUE_BYTES + 4096) => new Promise((r) => {
      let b = '';
      req.on('data', (c) => { b += c; if (b.length > limit) req.destroy(); });
      req.on('end', () => r(b));
    });

    try {
      const url = new URL(req.url, 'http://x');

      if (pathname === '/api/kv/get' && req.method === 'GET') {
        const value = access.get(url.searchParams.get('namespace'), url.searchParams.get('key'));
        return sendJson(200, { value });
      }

      if (pathname === '/api/kv/set' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        access.set(body.namespace, body.key, body.value);
        return sendJson(200, { ok: true });
      }

      if (pathname === '/api/kv/delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        access.del(body.namespace, body.key);
        return sendJson(200, { ok: true });
      }

      if (pathname === '/api/kv/list' && req.method === 'GET') {
        const ns = String(url.searchParams.get('namespace') ?? '').trim();
        if (!ns) return sendJson(400, { error: 'namespace required' });
        return sendJson(200, { keys: access.keys(ns) });
      }

      // ---- KV v2：门禁与上面完全一致（同一会话 cookie 硬门禁） ----
      if (pathname === '/api/kv/changes' && req.method === 'GET') {
        const ns = String(url.searchParams.get('namespace') ?? '').trim();
        if (!ns) return sendJson(400, { error: 'namespace required' });
        const since = Number(url.searchParams.get('since') ?? 0);
        return sendJson(200, { changes: access.changes(ns, Number.isFinite(since) ? since : 0), serverTime: Date.now() });
      }

      if (pathname === '/api/kv/get-many' && req.method === 'POST') {
        const body = JSON.parse((await readBody()) || '{}');
        return sendJson(200, { values: access.getMany(body.namespace, body.keys) });
      }

      if (pathname === '/api/kv/apply' && req.method === 'POST') {
        const body = JSON.parse((await readBody(APPLY_BODY_LIMIT)) || '{}');
        return sendJson(200, access.apply(body.namespace, body.items, body.deletes));
      }

      return sendJson(404, { error: 'not found' });
    } catch (e) {
      return sendJson(400, { error: String(e?.message ?? e) });
    }
  };
}
