/**
 * cloud-sync 插件的服务端半边：KV v2 云同步（自带 Supabase）+ 同步 Hub 端点 /api/sync/kv。
 *
 * 规格权威：desktop/plans/global-memory-kv-sync-spec.md（§3 数据分档、§6 Hub、§7 云表/协议/引擎、
 * §8 配置、§9 安全）。Lite 侧与桌面端的差异：桌面端把同步引擎放核心（Rust），Lite 按「功能路由
 * 原则」做成插件——server 半边是存储所有者（kv-store service）旁边的唯一写路径。
 *
 * 存哪（全部落 kv-store 的 namespace 'cloud-sync'，**设备档，永不上云**）：
 *   account → { backend:'none'|'supabase', url, publishableKey, userEmail, deviceId, deviceName }
 *   sync    → { memory:{enabled}, themes:{enabled}, kvPrefixes:string[], providers:{enabled, includeKeys} }
 *   session → { accessToken, refreshToken, expiresAt, userId }   设备档凭据，任何端点都不回传
 *   state   → { lastSyncAt, lastOkAt, lastPullAt, lastError, lastResult, owner }
 *   cursor.<prefix>    每个云端前缀一个拉取游标（云端返回的 updated_at ISO 原文）
 *   snapshot.<prefix>  上次已知云端快照 { [key]: { u: 毫秒, d: 是否墓碑, h: 内容哈希, x: 仅本地 } }
 *   providers.state    供应商记录的本地版本 { updatedAt, hash }
 * 同一 Lite 实例的所有浏览器因此共享登录与同步进度。
 *
 * 红线（§9）：kind==='secret' 的记忆永不上推，远端 secret 一律丢弃；session/account 的凭据不出端；
 *   /api/sync/kv 只放行 roam 档前缀（memory + 用户勾选的 namespace），其余 403。
 *
 * 端点（会话 cookie 或 Polaris Link Bearer，门禁写法对齐 long-memory 的 /api/sync/memory）：
 *   GET  /api/cloud-sync/status
 *   POST /api/cloud-sync/account     { connectionCode } | { url, publishableKey } | { backend:'none' }
 *   POST /api/cloud-sync/sign-in     { email, password }
 *   POST /api/cloud-sync/sign-out
 *   POST /api/cloud-sync/config      { memory?, themes?, providers?, kvPrefixes? }（patch）
 *   POST /api/cloud-sync/sync-now
 *   POST /api/cloud-sync/test
 *   POST /api/cloud-sync/init-schema { pat, projectRef }（PAT 用完即弃，不落盘不落日志）
 *   GET  /api/sync/kv?prefix=&since=                       → { ok, serverTime, prefix, changes, values }
 *   POST /api/sync/kv { prefix, items, deletes, since }    → apply 后返回该前缀 since 之后的变更
 * PLITE_CLOUD_SYNC=0 一键禁用整插件（路由放行、不定时器）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { normalizeMemoryItem } from '../../../packages/ai-core/src/memory.mjs';

const NS = 'cloud-sync';
/** Lite 本地长期记忆 namespace 对应云端前缀 memory（键名不变：item.<id>） */
const MEMORY_NS = 'long-memory';
const MEMORY_PREFIX = 'memory';
const MEMORY_KEY_PREFIX = 'item.';
const PROVIDERS_PREFIX = 'polaris';
const PROVIDERS_KEY = 'providers';
/** 禁止作为通用前缀同步的 namespace：cloud-sync（含会话令牌/游标）、long-memory（含 secret，只走 memory 映射） */
const DENIED_PREFIXES = new Set([NS, MEMORY_NS]);
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const BOOT_DELAY_MS = 15_000;          // 装配后延时自启（对齐 cron-agent：不依赖面板访问）
const CHECK_INTERVAL_MS = 30_000;      // 检查本地变更
const PULL_INTERVAL_MS = 5 * 60_000;   // 定期全量拉取
const REFRESH_AHEAD_MS = 5 * 60_000;   // access token 过期前 5 分钟刷新
const HTTP_TIMEOUT_MS = 20_000;
const PAGE_LIMIT = 1000;               // 规格 §7：limit=1000
const MAX_PAGES = 50;
const PUSH_BATCH_ITEMS = 100;
const PUSH_BATCH_BYTES = 4 * 1024 * 1024;
const EPISODE_TTL_MS = 14 * 24 * 3600 * 1000;  // 规格 §5：episode 超 14 天不再注入
const BODY_LIMIT = 4 * 1024 * 1024;
const MAX_PROVIDERS = 200;
/** 供应商配置里随记录漫游的字段。proxy（本机出口代理）属设备档，不进 payload。 */
const PROVIDER_FIELDS = ['id', 'name', 'baseURL', 'apiKey', 'keys', 'activeKeyId', 'failover', 'headers', 'models', 'activeModel', 'enabled', 'isDefault'];
const PROVIDER_NONKEY_FIELDS = ['name', 'baseURL', 'failover', 'headers', 'models', 'activeModel', 'enabled'];

/** 规格 §7 的 DDL（原文）+ 四向 RLS 策略。幂等，可重复执行。 */
const SCHEMA_SQL = `create table if not exists public.polaris_kv (
  user_id uuid not null references auth.users(id) on delete cascade,
  prefix text not null, key text not null, value jsonb not null,
  updated_at timestamptz not null default now(), deleted_at timestamptz,
  origin_device text,
  primary key (user_id, prefix, key),
  constraint polaris_kv_no_secret check (not (prefix = 'memory' and value->>'kind' = 'secret'))
);
alter table public.polaris_kv enable row level security;
-- 四向策略：using (auth.uid() = user_id) / with check (auth.uid() = user_id)
drop policy if exists polaris_kv_select on public.polaris_kv;
create policy polaris_kv_select on public.polaris_kv for select using (auth.uid() = user_id);
drop policy if exists polaris_kv_insert on public.polaris_kv;
create policy polaris_kv_insert on public.polaris_kv for insert with check (auth.uid() = user_id);
drop policy if exists polaris_kv_update on public.polaris_kv;
create policy polaris_kv_update on public.polaris_kv for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists polaris_kv_delete on public.polaris_kv;
create policy polaris_kv_delete on public.polaris_kv for delete using (auth.uid() = user_id);
create index if not exists polaris_kv_user_updated on public.polaris_kv(user_id, updated_at);
create or replace function public.polaris_kv_push(items jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare r jsonb; n int := 0;
begin
  for r in select * from jsonb_array_elements(items) loop
    insert into polaris_kv (user_id, prefix, key, value, updated_at, deleted_at, origin_device)
    values (auth.uid(), r->>'prefix', r->>'key', r->'value', timestamptz r->>'updated_at',
            timestamptz r->'deleted_at', r->>'origin_device')
    on conflict (user_id, prefix, key) do update
      set value = excluded.value, updated_at = excluded.updated_at,
          deleted_at = excluded.deleted_at, origin_device = excluded.origin_device
      where excluded.updated_at > polaris_kv.updated_at;
    if found then n := n + 1; end if;
  end loop;
  return jsonb_build_object('applied', n);
end $$;`;

/* ============================== 纯函数 ============================== */

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 云端时间戳 → 毫秒；非法返回 0（调用方按「无效」丢弃，绝不猜） */
function toMs(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 稳定序列化（对象键递归升序）：内容哈希只看内容不看键序——否则两端对同一份内容算出不同
 *  哈希，会互相「你有我没有」地来回推（ping-pong）。 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v).sort().filter((k) => v[k] !== undefined);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

function contentHash(v) {
  return createHash('sha1').update(stableStringify(v)).digest('hex').slice(0, 16);
}

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function maskKey(key) {
  const k = String(key ?? '');
  if (!k) return '';
  if (k.length <= 10) return '*'.repeat(k.length);
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

function fromBase64Url(s) {
  const b = String(s).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b + '='.repeat((4 - (b.length % 4)) % 4), 'base64').toString('utf8');
}

/**
 * 解析连接码 `polaris-sync://v1?u=<url>&k=<publishableKey>[&s=<base64url(sync 配置 JSON)>]`。
 * 只含公开信息（地址 + publishable key + 可选同步范围），不含任何会话。
 */
export function parseConnectionCode(input) {
  const s = String(input ?? '').trim();
  if (!s) throw httpError(400, 'INVALID_CONNECTION_CODE', '连接码不能为空');
  const m = /^polaris-sync:\/\/([^/?#]*)(\?.*)?$/i.exec(s);
  if (!m) throw httpError(400, 'INVALID_CONNECTION_CODE', '连接码格式不正确：应以 polaris-sync:// 开头');
  if (m[1] !== 'v1') throw httpError(400, 'INVALID_CONNECTION_CODE', `不支持的连接码版本：${m[1] || '（空）'}`);
  const params = new URLSearchParams(m[2] ?? '');
  const url = (params.get('u') ?? '').trim();
  const publishableKey = (params.get('k') ?? '').trim();
  if (!url || !publishableKey) throw httpError(400, 'INVALID_CONNECTION_CODE', '连接码不完整：缺少 Supabase 地址（u=）或 publishable key（k=）');
  let sync = null;
  const sParam = params.get('s');
  if (sParam) {
    try { sync = JSON.parse(fromBase64Url(sParam)); } catch { throw httpError(400, 'INVALID_CONNECTION_CODE', '连接码里的同步配置（s=）无法解析'); }
  }
  return { url, publishableKey, sync };
}

/** 生成连接码（status 回给面板，便于把本机的云端配置发给桌面端/另一台 Lite） */
export function buildConnectionCode({ url, publishableKey, sync }) {
  const qs = new URLSearchParams({ u: String(url ?? ''), k: String(publishableKey ?? '') });
  if (isObj(sync)) qs.set('s', Buffer.from(JSON.stringify(sync), 'utf8').toString('base64url'));
  return `polaris-sync://v1?${qs.toString()}`;
}

function sanitizePrefixes(raw) {
  const out = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    const s = String(p ?? '').trim();
    if (!PREFIX_RE.test(s) || DENIED_PREFIXES.has(s) || s === MEMORY_PREFIX || s === PROVIDERS_PREFIX || out.includes(s)) continue;
    if (out.length >= 32) break;
    out.push(s);
  }
  return out;
}

/** sync 配置缺省值对齐规格 §8：memory 开、themes 开、providers 关（includeKeys 缺省 true） */
function normalizeSyncConfig(raw) {
  const r = isObj(raw) ? raw : {};
  const m = isObj(r.memory) ? r.memory : {};
  const t = isObj(r.themes) ? r.themes : {};
  const p = isObj(r.providers) ? r.providers : {};
  return {
    memory: { enabled: m.enabled !== false },
    themes: { enabled: t.enabled !== false },
    providers: { enabled: p.enabled === true, includeKeys: p.includeKeys !== false },
    kvPrefixes: sanitizePrefixes(r.kvPrefixes),
  };
}

/** patch 只认已知字段并做类型校验（连接码里的 s= 与 /config 共用） */
function patchSyncConfig(cur, patch) {
  const p = isObj(patch) ? patch : {};
  const next = normalizeSyncConfig(cur);
  if (isObj(p.memory) && typeof p.memory.enabled === 'boolean') next.memory.enabled = p.memory.enabled;
  if (isObj(p.themes) && typeof p.themes.enabled === 'boolean') next.themes.enabled = p.themes.enabled;
  if (isObj(p.providers)) {
    if (typeof p.providers.enabled === 'boolean') next.providers.enabled = p.providers.enabled;
    if (typeof p.providers.includeKeys === 'boolean') next.providers.includeKeys = p.providers.includeKeys;
  }
  if (Array.isArray(p.kvPrefixes)) next.kvPrefixes = sanitizePrefixes(p.kvPrefixes);
  return next;
}

function normalizeAccount(raw) {
  const r = isObj(raw) ? raw : {};
  const url = String(r.url ?? '').trim().replace(/\/+$/, '');
  const publishableKey = String(r.publishableKey ?? '').trim();
  return {
    backend: url && publishableKey ? 'supabase' : 'none',
    url,
    publishableKey,
    userEmail: typeof r.userEmail === 'string' ? r.userEmail : '',
    deviceId: typeof r.deviceId === 'string' && r.deviceId ? r.deviceId : '',
    deviceName: typeof r.deviceName === 'string' && r.deviceName ? r.deviceName : '',
  };
}

function normalizeSession(raw) {
  if (!isObj(raw) || typeof raw.accessToken !== 'string' || !raw.accessToken) return null;
  return {
    accessToken: raw.accessToken,
    refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
    expiresAt: toMs(raw.expiresAt),
    userId: typeof raw.userId === 'string' ? raw.userId : '',
  };
}

function normalizeState(raw) {
  const r = isObj(raw) ? raw : {};
  return {
    lastSyncAt: toMs(r.lastSyncAt),
    lastOkAt: toMs(r.lastOkAt),
    lastPullAt: toMs(r.lastPullAt),
    lastError: typeof r.lastError === 'string' ? r.lastError : '',
    lastResult: isObj(r.lastResult) ? r.lastResult : null,
    owner: typeof r.owner === 'string' ? r.owner : '',
  };
}

/** 空快照/值表用无原型对象：key 来自用户数据，'__proto__' 也只是一个普通键 */
const emptyMap = () => Object.create(null);

function targetsOf(sync) {
  const out = [{ kind: 'kv', prefix: MEMORY_PREFIX, ns: MEMORY_NS, keyPrefix: MEMORY_KEY_PREFIX, memory: true }];
  for (const p of sync.kvPrefixes) out.push({ kind: 'kv', prefix: p, ns: p, keyPrefix: '', memory: false });
  if (sync.providers.enabled) out.push({ kind: 'providers', prefix: PROVIDERS_PREFIX, key: PROVIDERS_KEY });
  return out;
}

/**
 * 本地记忆条目 → 云表形态（normalizeMemoryItem：config→rule、event→episode，补 scope/status/entities/
 * confidence）。pinned/reason/expiresAt 等本地字段原样保留。返回 null 表示不可出端（secret / 无有效负载）。
 * 注意 normalizeMemoryItem 对缺失的 updatedAt/createdAt 会填「当前时间」——每次调用都不同，
 * 哈希永远对不上。所以先钉住时间戳再归一化。
 */
function memoryToCloud(key, item, rowTs, nowMs) {
  if (!isObj(item)) return null;
  if (item.kind === 'secret') return null;
  const raw = { ...item };
  if (!(toMs(raw.updatedAt) > 0)) raw.updatedAt = rowTs > 0 ? rowTs : nowMs;
  if (!(toMs(raw.createdAt) > 0)) raw.createdAt = raw.updatedAt;
  if (typeof raw.id !== 'string' || !raw.id) raw.id = key.startsWith(MEMORY_KEY_PREFIX) ? key.slice(MEMORY_KEY_PREFIX.length) : key;
  return { ...raw, ...normalizeMemoryItem(raw) };
}

/**
 * 云表形态 → 本地条目（rule→config、episode→event）。返回 { value } | 'delete' | null（丢弃）。
 * - 远端 kind==='secret'：红线，一律丢弃；
 * - 带 deletedAt 的软删条目：按删除处理（否则会被当成活条目落库并注入）；
 * - profile/preference 等 Lite 不认识的 kind 原样保留——long-memory 对未知 kind 按 fact 处理，不报错；
 * - episode→event 且无 expiresAt：按规格 §5「超 14 天不再注入」补过期时间。
 */
function memoryToLocal(key, value, ts) {
  if (!isObj(value)) return null;
  if (value.kind === 'secret') return null;
  if (value.deletedAt) return 'delete';
  const item = { ...value };
  if (item.kind === 'rule') item.kind = 'config';
  else if (item.kind === 'episode') {
    item.kind = 'event';
    if (!(toMs(item.expiresAt) > 0) && toMs(item.createdAt) > 0) item.expiresAt = toMs(item.createdAt) + EPISODE_TTL_MS;
  }
  if (typeof item.id !== 'string' || !item.id) item.id = key.startsWith(MEMORY_KEY_PREFIX) ? key.slice(MEMORY_KEY_PREFIX.length) : key;
  return { value: item };
}

function scrubProvider(p, includeKeys) {
  const src = isObj(p) ? p : {};
  const out = {};
  for (const f of PROVIDER_FIELDS) if (src[f] !== undefined) out[f] = src[f];
  if (includeKeys) return out;
  out.apiKey = '';
  if (Array.isArray(out.keys)) out.keys = out.keys.map((k) => ({ ...(isObj(k) ? k : {}), key: '' }));
  return out;
}

const hasKeys = (p) => !!(p && (p.apiKey || (Array.isArray(p.keys) && p.keys.some((x) => x?.key))));

/* ============================== 控制器（账号 + 引擎 + Hub 视图） ============================== */

/**
 * deps：{ kv | getKv, store, policy, fetchImpl, now, logger, timers, kvDbPath }
 * - kv：kv-store 的 service 访问器（或取它的函数，装配期不求值——装配期绝不打开 sqlite）；
 * - store：宿主注入的 provider store（providers 漫游经它的 save() 正规入口写回，不直写 providers.json）；
 * - policy：宿主的上游策略（SSRF 口径与 /api/providers/save 一致）；
 * - fetchImpl / now / timers：测试注入；
 * - kvDbPath：kv 库文件路径（只用来判断「库是否已存在」，见 tick）。
 */
export function createCloudSync(deps = {}) {
  const getKv = typeof deps.getKv === 'function' ? deps.getKv : () => deps.kv ?? null;
  const store = deps.store ?? null;
  const policy = deps.policy ?? { assertAllowedUrl: (raw) => new URL(String(raw)) };
  const fetchImpl = deps.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? null;
  const timersEnabled = deps.timers !== false;
  const kvDbPath = deps.kvDbPath ?? null;

  /* ---------- kv 读写（namespace cloud-sync，设备档） ---------- */
  const read = (key, dft = null) => {
    try { const v = getKv()?.get(NS, key); return v === undefined || v === null ? dft : v; } catch { return dft; }
  };
  const write = (key, value) => {
    try { getKv()?.set(NS, key, value); } catch (e) { logger?.warn?.(`[cloud-sync] 写状态失败 ${key}：${String(e?.message ?? e)}`); }
  };
  const kvV2 = () => {
    const k = getKv();
    return !!(k && typeof k.changes === 'function' && typeof k.getMany === 'function' && typeof k.apply === 'function');
  };
  const subKeys = (prefix) => {
    try {
      const k = getKv();
      if (!k) return [];
      return typeof k.keysWithPrefix === 'function' ? k.keysWithPrefix(NS, prefix) : (k.keys(NS) ?? []).filter((x) => String(x).startsWith(prefix));
    } catch { return []; }
  };

  const getAccount = () => normalizeAccount(read('account'));
  const getSession = () => normalizeSession(read('session'));
  const getSync = () => normalizeSyncConfig(read('sync'));

  let stateCache = null;
  const state = () => {
    if (!stateCache) stateCache = normalizeState(read('state'));
    return stateCache;
  };
  const setState = (patch) => {
    stateCache = { ...state(), ...patch };
    write('state', stateCache);
  };

  /* ---------- 快照 / 游标 ---------- */
  const snapshotMeta = new Map();  // prefix → { snap:{ [key]: {u,d,h,x} }, existed }
  /** existed=false 表示 kv 里原本没有快照（首次 / 被清）——调用方据此清游标做全量重建。
   *  例检（hasPendingLocalChanges）可能先于同步周期读到它，所以「原本有没有」要记住，不能只在首次返回。 */
  const loadSnapshot = (prefix) => {
    if (!snapshotMeta.has(prefix)) {
      const saved = read(`snapshot.${prefix}`);
      snapshotMeta.set(prefix, { snap: isObj(saved) ? JSON.parse(JSON.stringify(saved)) : emptyMap(), existed: isObj(saved) });
    }
    return snapshotMeta.get(prefix);
  };
  const saveSnapshot = (prefix) => {
    const meta = snapshotMeta.get(prefix);
    if (meta) meta.existed = true;
    write(`snapshot.${prefix}`, meta?.snap ?? emptyMap());
  };
  const readCursor = (prefix) => {
    const c = read(`cursor.${prefix}`);
    return typeof c === 'string' && c ? c : null;
  };
  const writeCursor = (prefix, iso) => write(`cursor.${prefix}`, iso);
  const providersState = () => {
    const s = read('providers.state');
    return isObj(s) ? { updatedAt: toMs(s.updatedAt), hash: typeof s.hash === 'string' ? s.hash : '' } : { updatedAt: 0, hash: '' };
  };

  /** 换云端项目 / 换账号 / 登出：旧账号的游标与快照全部作废（游标跨账号无意义，会漏拉） */
  function resetSyncState() {
    for (const key of [...subKeys('cursor.'), ...subKeys('snapshot.'), 'providers.state']) {
      try { getKv()?.del(NS, key); } catch { /* 清不掉只影响效率，不影响正确性 */ }
    }
    snapshotMeta.clear();
    setState({ lastPullAt: 0, owner: '' });
  }

  const ownerOf = (account, email) => `${account.url}|${String(email ?? '').toLowerCase()}`;

  /* ---------- Supabase HTTP 基座（规格 §7：apikey + Authorization: Bearer） ---------- */
  async function sbFetch(account, path, { method = 'GET', body, accessToken, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
    const headers = { apikey: account.publishableKey, 'Content-Type': 'application/json' };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    let resp;
    try {
      resp = await fetchImpl(`${account.url}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual', // 绝不把凭据带进重定向
      });
    } catch (e) {
      const what = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? '请求超时' : String(e?.message ?? e);
      throw Object.assign(new Error(`连不上云端：${what}`), { status: 0, transient: true });
    }
    const text = await resp.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 响应 */ }
    if (!resp.ok) {
      const up = isObj(json) ? json : {};
      // GoTrue：{error, error_description} | {msg, code}；PostgREST：{code, message, hint}
      const message = String(up.message ?? up.msg ?? up.error_description ?? up.error ?? up.hint ?? up.code ?? (text ? text.slice(0, 200) : `HTTP ${resp.status}`));
      throw Object.assign(new Error(message), {
        status: resp.status,
        upstreamCode: String(up.code ?? up.error_code ?? up.error ?? ''),
        transient: resp.status >= 500 || resp.status === 429,
      });
    }
    return json;
  }

  function gotrueMessage(e) {
    const d = String(e?.message ?? '');
    const all = `${e?.upstreamCode ?? ''} ${d}`;
    if (/invalid login credentials|invalid_grant/i.test(all)) return '邮箱或密码错误（或该账号未在 Supabase 项目中注册）';
    if (/invalid api key/i.test(all)) return 'publishable key 无效：与该 Supabase 项目不匹配';
    if (/email_not_confirmed|not confirmed/i.test(all)) return '邮箱尚未验证：请先查收验证邮件';
    if (/rate/i.test(all)) return '登录尝试过于频繁，请稍后再试';
    return d || `HTTP ${e?.status ?? '?'}`;
  }

  function sessionFromAuth(r, prev) {
    const expiresIn = Number(r?.expires_in);
    return {
      accessToken: String(r?.access_token ?? ''),
      refreshToken: typeof r?.refresh_token === 'string' ? r.refresh_token : (prev?.refreshToken ?? ''),
      // GoTrue 的 expires_at 是 unix 秒；缺失时用 expires_in 推，再缺失按 1 小时
      expiresAt: toMs(r?.expires_at) ? toMs(r?.expires_at) * 1000
        : (Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : now() + 3600 * 1000),
      userId: typeof r?.user?.id === 'string' ? r.user.id : (prev?.userId ?? ''),
    };
  }

  /**
   * 会话作废的唯一入口：登出 / 换云端项目 / 刷新失败 / 令牌被云端拒绝都走这里。
   * 同时清掉 account.userEmail（面板据此显示「已连接未登录」）。
   */
  function clearSession() {
    write('session', null);
    write('account', { ...getAccount(), userEmail: '' });
  }

  /** 刷新只由本引擎做（GoTrue refresh token 轮换：双写者会触发复用检测吊销整族） */
  async function refreshSession(account, session) {
    try {
      const r = await sbFetch(account, '/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refreshToken } });
      if (!r?.access_token) throw Object.assign(new Error('刷新登录态失败：云端响应缺少访问令牌'), { status: 502, transient: true });
      const next = sessionFromAuth(r, session);
      write('session', next);
      return next;
    } catch (e) {
      if (e.status === 400 || e.status === 401 || e.status === 403) {
        // refresh token 已失效 / 被吊销 / 已被用过：会话作废，等用户重新登录
        clearSession();
        throw new Error('登录已过期，请重新登录');
      }
      throw e; // 网络 / 5xx：保留会话，下个周期再试
    }
  }

  async function ensureFreshSession(account, session) {
    if (!session.refreshToken || !session.expiresAt || session.expiresAt - now() > REFRESH_AHEAD_MS) return session;
    return refreshSession(account, session);
  }

  /** REST 调用统一包装：401 = 令牌已被云端拒绝 → 会话作废（只记状态，不抛到进程级之外） */
  async function rest(account, session, path, init) {
    try {
      return await sbFetch(account, path, { ...init, accessToken: session.accessToken });
    } catch (e) {
      if (e.status === 401) {
        clearSession();
        throw new Error('登录已失效，请重新登录');
      }
      throw e;
    }
  }

  /* ---------- 拉取 / 推送 ---------- */
  /**
   * PostgREST 过滤值加引号：key 是任意字符串，含 . , : ( ) " 等 PostgREST 保留字符时必须用双引号
   * 包裹（内部的 " 与 \ 用反斜杠转义）。统一加引号最稳妥——不加引号的值只在无保留字符时才安全。
   */
  const quoteFilter = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

  /**
   * 拉取某前缀的增量行（updated_at 升序）。规格 §7：updated_at=gt.<游标>、order=updated_at.asc、limit=1000。
   *
   * 满页（= limit）时末行时间戳上的并列行可能跨页：主查询对并列行的次序不作保证，只信「末行」会漏掉
   * 同一毫秒里排在它后面的行，而下一页的 gt 又会把这些行永久跳过。所以满页后把末行时间戳 T 上的
   * 整个并列组单独读完整（updated_at=eq.<T>，按 key 升序、用 key=gt."K" 翻页），再继续 gt.<T>。
   * 两条都是顶层简单过滤，转义口径与规格自己的 updated_at=gt.<ISO> 一致，不使用 or() 组合表达式。
   * 返回 { rows, cursor }；cursor 是末行的 updated_at 原文（ISO），无新行时沿用入参。
   */
  async function pullPrefix(account, session, prefix, cursor, { key } = {}) {
    const base = { prefix: `eq.${prefix}`, select: 'prefix,key,value,updated_at,deleted_at' };
    const rows = new Map();
    let cur = cursor;
    const take = (list) => {
      let last = null;
      for (const r of Array.isArray(list) ? list : []) {
        if (!isObj(r) || r.prefix !== prefix || typeof r.key !== 'string' || !r.key || !toMs(r.updated_at)) continue;
        rows.set(r.key, r); // 升序到达：同键后到者覆盖（取最新）
        last = r;
      }
      return last;
    };
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const qs = new URLSearchParams({ ...base, order: 'updated_at.asc', limit: String(PAGE_LIMIT) });
      if (key) qs.set('key', `eq.${key}`);
      if (cur) qs.set('updated_at', `gt.${cur}`);
      const batch = await rest(account, session, `/rest/v1/polaris_kv?${qs.toString()}`, {});
      const last = take(batch);
      if (!last) break;
      cur = String(last.updated_at);
      if (!Array.isArray(batch) || batch.length < PAGE_LIMIT) break;

      // 满页：把末行时间戳上的并列组读完整
      const tieAt = String(last.updated_at);
      let afterKey = null;
      for (let n = 0; n < MAX_PAGES; n += 1) {
        const qs2 = new URLSearchParams({ ...base, 'updated_at': `eq.${tieAt}`, order: 'key.asc', limit: String(PAGE_LIMIT) });
        if (afterKey !== null) qs2.set('key', `gt.${quoteFilter(afterKey)}`);
        const ties = await rest(account, session, `/rest/v1/polaris_kv?${qs2.toString()}`, {});
        const tieLast = take(ties);
        if (!tieLast || !Array.isArray(ties) || ties.length < PAGE_LIMIT) break;
        afterKey = String(tieLast.key);
      }
    }
    return { rows: [...rows.values()], cursor: rows.size ? cur : cursor };
  }

  async function pushRows(account, session, prefix, items) {
    let applied = 0;
    let batch = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const r = await rest(account, session, '/rest/v1/rpc/polaris_kv_push', { method: 'POST', body: { items: batch } });
      applied += Number(r?.applied) || 0;
      batch = [];
      bytes = 0;
    };
    for (const it of items) {
      const row = {
        prefix,
        key: it.key,
        value: it.value,
        updated_at: new Date(it.ts).toISOString(),
        deleted_at: it.deleted ? new Date(it.ts).toISOString() : null,
        origin_device: account.deviceId,
      };
      const size = JSON.stringify(row).length;
      if (batch.length >= PUSH_BATCH_ITEMS || (batch.length && bytes + size > PUSH_BATCH_BYTES)) await flush();
      batch.push(row);
      bytes += size;
    }
    await flush();
    return applied;
  }

  /* ---------- 同步目标：kv 型（memory 映射 / 通用 namespace） ---------- */
  async function syncKvTarget(account, session, target) {
    const k = getKv();
    const { snap, existed } = loadSnapshot(target.prefix);
    // 快照丢失（首次/被清）→ 游标作废，全量拉取重建；否则按游标增量
    const cursor = existed ? readCursor(target.prefix) : null;
    const stampBase = now();

    // 1) 先拉：远端变更落本地（apply 内部严格大于才覆盖）
    const { rows, cursor: nextCursor } = await pullPrefix(account, session, target.prefix, cursor);
    const items = [];
    const deletes = [];
    let dropped = 0;
    for (const row of rows) {
      const ts = toMs(row.updated_at);
      const isDel = row.deleted_at !== null && row.deleted_at !== undefined && row.deleted_at !== '';
      snap[row.key] = { u: ts, d: isDel ? 1 : 0, h: contentHash(row.value) };
      if (isDel) { deletes.push({ key: row.key, deletedAt: ts }); continue; }
      if (target.memory) {
        const mapped = memoryToLocal(row.key, row.value, ts);
        if (!mapped) { dropped += 1; continue; }                 // 远端 secret：丢弃
        if (mapped === 'delete') { deletes.push({ key: row.key, deletedAt: ts }); continue; }
        items.push({ key: row.key, value: mapped.value, updatedAt: ts });
      } else {
        items.push({ key: row.key, value: row.value ?? null, updatedAt: ts });
      }
    }
    const appliedRows = rows.length ? k.apply(target.ns, items, deletes) : { applied: 0, skipped: 0, deleted: 0 };
    if (rows.length) writeCursor(target.prefix, nextCursor);

    // 2) 后推：全量对账。遍历本地全部键，只推「比上次已知云端版本更新」或「云端没有」的记录
    const candidates = k.changes(target.ns, 0).filter((c) => !target.keyPrefix || c.key.startsWith(target.keyPrefix));
    const liveKeys = candidates.filter((c) => !c.deletedAt).map((c) => c.key);
    const localValues = k.getMany(target.ns, liveKeys);
    const toPush = [];
    const restamp = [];
    let stamp = stampBase;
    for (const c of candidates) {
      const s = snap[c.key];
      const ts = c.deletedAt ?? c.updatedAt;
      if (s && !s.x && !(ts > s.u)) continue;        // 不比已知云端版本新：无需推（墓碑尤其不能推，否则会盖掉云端更新的版本）
      if (c.deletedAt) {
        // 云端没有（据我们所知）这个键：墓碑无需传播，记「仅本地」——否则 30s 例检会永远认为有待推变更。
        // 之后若别的设备把这个键推上来，拉取会用云端版本覆盖这条标记，届时墓碑若更新自会照常推送。
        if (!s || s.x) snap[c.key] = { u: c.deletedAt, d: 1, h: 'null', x: 1 };
        else toPush.push({ key: c.key, ts: c.deletedAt, value: null, deleted: true });
        continue;
      }
      let value = localValues[c.key];
      if (target.memory) {
        if (isObj(value) && value.deletedAt) {       // 本地遗留的软删条目：按墓碑处理
          if (s && !s.x) toPush.push({ key: c.key, ts: c.updatedAt, value: null, deleted: true });
          snap[c.key] = { u: c.updatedAt, d: 1, h: 'null', x: 1 };
          continue;
        }
        value = memoryToCloud(c.key, value, c.updatedAt, now());
        if (value === null) {
          // secret：永不出端。曾同步过的条目改成 secret → 推墓碑撤回云端旧副本；从未上云的只记「仅本地」
          if (s && !s.x && !s.d) toPush.push({ key: c.key, ts: c.updatedAt, value: null, deleted: true });
          snap[c.key] = { u: c.updatedAt, d: 0, h: '', x: 1 };
          continue;
        }
      }
      let outTs = c.updatedAt;
      if (!(outTs > 0)) {
        // 历史数据（updated_at=0/缺失）首推：盖为当前时间；同一批内逐条 +1ms，避免大量行共享同一时间戳
        outTs = Math.max(stamp, (s?.u ?? 0) + 1);
        stamp = Math.max(stamp, outTs) + 1;
        restamp.push({ key: c.key, value: localValues[c.key], updatedAt: outTs });
      } else if (s && !s.x && !(outTs > s.u)) {
        outTs = s.u + 1; // 时钟回拨兜底：保证严格大于已知云端版本
      }
      toPush.push({ key: c.key, ts: outTs, value, deleted: false });
    }
    if (restamp.length) k.apply(target.ns, restamp, []); // 盖过的时间戳回写本地，后续周期不再重复处理
    const pushed = toPush.length ? await pushRows(account, session, target.prefix, toPush) : 0;
    for (const it of toPush) snap[it.key] = { u: it.ts, d: it.deleted ? 1 : 0, h: contentHash(it.value) };
    saveSnapshot(target.prefix);
    // ignored：拉回但未落本地的条数（时间戳不比本地新 / 远端 secret 被丢弃）。
    // 注意：字段名不能叫 skipped——那个名字留给「未配置 / 未登录」的跳过原因（见 runCycle）。
    return { pulled: rows.length, applied: appliedRows.applied, deleted: appliedRows.deleted, ignored: appliedRows.skipped + dropped, pushed, rejected: toPush.length - pushed };
  }

  /* ---------- 同步目标：供应商配置（单记录 prefix=polaris, key=providers） ---------- */
  function providersOutbound(sync) {
    if (!store || typeof store.list !== 'function') return null;
    const list = store.list();
    if (!Array.isArray(list)) return null;
    return { providers: list.slice(0, MAX_PROVIDERS).map((p) => scrubProvider(p, sync.providers.includeKeys)) };
  }

  /** 远端供应商合并进本地：按 id 新增/更新非密钥字段；本机已有 Key、proxy、默认位不被覆盖 */
  function mergeProviders(value) {
    const remote = Array.isArray(value?.providers) ? value.providers : [];
    let changed = 0;
    for (const rp of remote.slice(0, MAX_PROVIDERS)) {
      if (!isObj(rp) || typeof rp.id !== 'string' || !rp.id) continue;
      try { policy.assertAllowedUrl(`${String(rp.baseURL ?? '')}/`); } catch { continue; } // 与 /api/providers/save 同一 SSRF 口径
      const local = store.get(rp.id);
      if (!local) {
        // 新增：默认位恒 false——本机的默认供应商不被远端改写（store.save 保证唯一默认）
        store.save({ ...scrubProvider(rp, true), isDefault: false });
        changed += 1;
        continue;
      }
      const next = { ...local };
      for (const f of PROVIDER_NONKEY_FIELDS) {
        if (rp[f] !== undefined) next[f] = rp[f];
      }
      let adopted = false;
      if (!hasKeys(local) && hasKeys(rp)) {
        // 本机这个供应商没有 Key 而远端带了：补上（本机已有的 Key 不被覆盖）
        next.apiKey = rp.apiKey;
        if (Array.isArray(rp.keys)) next.keys = rp.keys;
        if (typeof rp.activeKeyId === 'string') next.activeKeyId = rp.activeKeyId;
        adopted = true;
      }
      const differs = adopted || PROVIDER_NONKEY_FIELDS.some((f) => JSON.stringify(local[f] ?? null) !== JSON.stringify(next[f] ?? null));
      if (differs) { store.save(next); changed += 1; }
    }
    return changed;
  }

  async function syncProvidersTarget(account, session) {
    const sync = getSync();
    const { snap, existed } = loadSnapshot(PROVIDERS_PREFIX);
    const cursor = existed ? readCursor(PROVIDERS_PREFIX) : null;

    // 本地变更检测：出站内容（按 includeKeys 脱敏后）的哈希变了 → 本地版本号单调前进。
    // 首次（库里还没有 providers.state）本地版本记 0：云端若已有记录，先让它合并进来——
    // 否则后加入的设备会拿「现在」压过云端，本机原有供应商也永远上不了云。
    const before = providersOutbound(sync);
    if (!before) return { pulled: 0, merged: 0, pushed: 0, rejected: 0 };
    const had = providersState();
    let local = had;
    if (had.updatedAt === 0) {
      local = { updatedAt: 0, hash: contentHash(before) };
      write('providers.state', local);
    } else if (had.hash !== contentHash(before)) {
      local = { updatedAt: Math.max(now(), (had.updatedAt || 0) + 1), hash: contentHash(before) };
      write('providers.state', local);
    }

    // 1) 先拉
    const { rows, cursor: nextCursor } = await pullPrefix(account, session, PROVIDERS_PREFIX, cursor, { key: PROVIDERS_KEY });
    let merged = 0;
    let unionPush = false;
    const row = rows.find((r) => r.key === PROVIDERS_KEY);
    if (row) {
      const ts = toMs(row.updated_at);
      const isDel = row.deleted_at !== null && row.deleted_at !== undefined && row.deleted_at !== '';
      snap[PROVIDERS_KEY] = { u: ts, d: isDel ? 1 : 0, h: contentHash(row.value) };
      // 云端更新且本地此后没改过 → 合并进本地；合并后本地版本 = 云端版本（不回推，避免两端互相覆盖）
      if (!isDel && ts > local.updatedAt) {
        const remoteIds = new Set((Array.isArray(row.value?.providers) ? row.value.providers : []).map((p) => p?.id));
        const localOnly = store.list().some((p) => !remoteIds.has(p?.id));
        merged = mergeProviders(row.value);
        // 本地有云端没有的供应商：把合并后的并集推回去，并集才能传到其它设备。
        // 并集只会变大，且只在「相对云端多出供应商」的设备上推，必然收敛、不会 ping-pong。
        unionPush = localOnly;
        local = { updatedAt: ts, hash: contentHash(providersOutbound(sync)) };
        write('providers.state', local);
      } else if (isDel && ts > local.updatedAt) {
        local = { updatedAt: ts, hash: contentHash(providersOutbound(sync)) };
        write('providers.state', local);
      }
    }
    if (rows.length) writeCursor(PROVIDERS_PREFIX, nextCursor);

    // 2) 后推：本地版本比已知云端版本新（或云端没有 / 云端是墓碑 / 刚合并出并集）才推
    const s = snap[PROVIDERS_KEY];
    const wantPush = local.updatedAt > (s?.u ?? 0) || !s || s.d || unionPush;
    let pushed = 0;
    if (wantPush) {
      const payload = providersOutbound(sync);
      const ts = local.updatedAt > (s?.u ?? 0) && !unionPush ? local.updatedAt : Math.max(now(), (s?.u ?? 0) + 1);
      pushed = await pushRows(account, session, PROVIDERS_PREFIX, [{ key: PROVIDERS_KEY, ts, value: payload, deleted: false }]);
      snap[PROVIDERS_KEY] = { u: ts, d: 0, h: contentHash(payload) };
      if (local.updatedAt < ts) {
        local = { ...local, updatedAt: ts };
        write('providers.state', local);
      }
    }
    saveSnapshot(PROVIDERS_PREFIX);
    return { pulled: rows.length, merged, pushed, rejected: wantPush ? 1 - pushed : 0 };
  }

  /* ---------- 周期 ---------- */
  let running = null;
  function syncNow({ reason = 'manual' } = {}) {
    if (running) return running; // 已有周期在跑：合并（手动触发等它完成）
    running = runCycle(reason).finally(() => { running = null; });
    return running;
  }
  const kick = () => { syncNow({ reason: 'kick' }).catch(() => { /* 失败已记入状态 */ }); };

  async function runCycle(reason) {
    try {
      const account = getAccount();
      const session = getSession();
      if (account.backend !== 'supabase') return { ok: false, skipped: 'not-configured' };
      if (!session) return { ok: false, skipped: 'not-signed-in' }; // 未登录：绝不触网
      if (!kvV2()) throw new Error('kv-store 未装配或不支持 KV v2（需要 changes/getMany/apply）');
      const tokens = await ensureFreshSession(account, session);
      const targets = {};
      const totals = { pulled: 0, applied: 0, deleted: 0, ignored: 0, pushed: 0, rejected: 0, merged: 0 };
      for (const target of targetsOf(getSync())) {
        const r = target.kind === 'providers'
          ? await syncProvidersTarget(account, tokens)
          : await syncKvTarget(account, tokens, target);
        targets[target.prefix] = r;
        for (const f of Object.keys(totals)) totals[f] += Number(r[f]) || 0;
      }
      setState({ lastSyncAt: now(), lastOkAt: now(), lastPullAt: now(), lastError: '', lastResult: { ...totals, reason, at: now(), targets } });
      return { ok: true, ...totals, targets };
    } catch (e) {
      const msg = String(e?.message ?? e);
      setState({ lastSyncAt: now(), lastError: msg });
      logger?.warn?.(`[cloud-sync] 同步失败（${reason}）：${msg.slice(0, 200)}`);
      return { ok: false, error: msg };
    }
  }

  /** 30s 例检：有本地变更（比已知云端版本新的记录）才跑周期；拉取到点则无条件跑 */
  function hasPendingLocalChanges() {
    const k = getKv();
    if (!kvV2()) return false;
    const sync = getSync();
    for (const target of targetsOf(sync)) {
      if (target.kind === 'providers') {
        const outbound = providersOutbound(sync);
        if (!outbound) continue;
        if (providersState().hash !== contentHash(outbound)) return true;
        const s = loadSnapshot(PROVIDERS_PREFIX).snap[PROVIDERS_KEY];
        if (!s || s.d || providersState().updatedAt > s.u) return true;
        continue;
      }
      const snap = loadSnapshot(target.prefix).snap;
      for (const c of k.changes(target.ns, 0)) {
        if (target.keyPrefix && !c.key.startsWith(target.keyPrefix)) continue;
        const s = snap[c.key];
        // 云端没有这条、或本地版本比已知云端版本新 → 有待推变更（与 syncKvTarget 的推送条件同口径）
        if (!s || (c.deletedAt ?? c.updatedAt) > s.u) return true;
      }
    }
    return false;
  }

  async function tick() {
    try {
      // kv 库文件都还不存在 = 这个实例从没写过 kv，不可能有账号配置：不开库直接跳过
      // （测试/临时数据目录里，装配后无故打开 sqlite 句柄会让目录清理在 Windows 上 EPERM）
      if (kvDbPath && !existsSync(kvDbPath)) return;
      const account = getAccount();
      if (account.backend !== 'supabase' || !getSession()) return;
      const due = now() - state().lastPullAt >= PULL_INTERVAL_MS;
      if (!due && !hasPendingLocalChanges()) return;
      await syncNow({ reason: due ? 'scheduled-pull' : 'local-change' });
    } catch { /* 定时器回调绝不抛到进程级 */ }
  }

  let interval = null;
  let bootTimer = null;
  function start() {
    if (!timersEnabled || interval || bootTimer) return;
    // 装配后延时自启，不依赖面板访问（重启后没人打开面板同步也要跑）；unref 不阻塞进程退出
    bootTimer = setTimeout(() => {
      bootTimer = null;
      if (interval || !timersEnabled) return;
      interval = setInterval(() => { tick().catch(() => { /* 已在 tick 内兜底 */ }); }, CHECK_INTERVAL_MS);
      interval.unref?.();
      tick().catch(() => { /* 同上 */ });
    }, BOOT_DELAY_MS);
    bootTimer.unref?.();
  }
  function stop() {
    clearTimeout(bootTimer);
    bootTimer = null;
    clearInterval(interval);
    interval = null;
  }

  /* ---------- 账号 / 配置 ---------- */
  function requireConfigured() {
    const a = getAccount();
    if (a.backend !== 'supabase') throw httpError(400, 'NOT_CONFIGURED', '尚未配置云同步：请先粘贴连接码，或填写 Supabase 地址与 publishable key');
    return a;
  }

  function applyAccount({ url, publishableKey, syncPatch }) {
    url = String(url ?? '').trim().replace(/\/+$/, '');
    publishableKey = String(publishableKey ?? '').trim();
    if (!url || !publishableKey) throw httpError(400, 'INVALID_CONNECTION', '请同时填写 Supabase 地址与 publishable key（或直接粘贴连接码）');
    let u;
    try { u = policy.assertAllowedUrl(url); } catch (e) { throw httpError(400, 'INVALID_URL', `Supabase 地址不合法：${String(e?.message ?? e)}`); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpError(400, 'INVALID_URL', 'Supabase 地址只支持 http / https');
    const prev = getAccount();
    const account = {
      backend: 'supabase',
      url,
      publishableKey,
      userEmail: '',
      deviceId: prev.deviceId || `dev_${randomBytes(6).toString('hex')}`,
      deviceName: prev.deviceName || `Polaris Lite (${hostname()})`,
    };
    const backendChanged = prev.backend !== 'supabase' || prev.url !== url || prev.publishableKey !== publishableKey;
    if (backendChanged) {
      resetSyncState(); // 换了云端项目：旧项目的游标、快照全部作废
      write('session', null); // 旧项目的会话一并作废（下面立刻写入新 account）
    } else {
      account.userEmail = prev.userEmail;
    }
    write('account', account);
    if (syncPatch) write('sync', patchSyncConfig(getSync(), syncPatch));
    if (getSession()) kick();
    return publicAccount(getAccount());
  }

  /** { connectionCode } | { url, publishableKey } | { backend:'none' }（断开：清账号与会话，不动本地数据） */
  function configureAccount(input) {
    if (!isObj(input)) throw httpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象');
    if (input.backend === 'none') {
      resetSyncState();
      write('session', null);
      write('account', normalizeAccount({}));
      return publicAccount(getAccount());
    }    const code = String(input.connectionCode ?? '').trim();
    if (code) {
      const parsed = parseConnectionCode(code);
      return applyAccount({ url: parsed.url, publishableKey: parsed.publishableKey, syncPatch: parsed.sync });
    }
    return applyAccount({ url: input.url, publishableKey: input.publishableKey, syncPatch: null });
  }

  function publicAccount(a) {
    return {
      backend: a.backend,
      url: a.url,
      userEmail: a.userEmail,
      deviceId: a.deviceId,
      deviceName: a.deviceName,
      hasPublishableKey: !!a.publishableKey,
      publishableKeyMasked: maskKey(a.publishableKey),
    };
  }

  async function signIn(email, password) {
    const account = requireConfigured();
    email = String(email ?? '').trim();
    password = String(password ?? '');
    if (!EMAIL_RE.test(email)) throw httpError(400, 'INVALID_EMAIL', '邮箱格式不正确');
    if (!password) throw httpError(400, 'INVALID_PASSWORD', '请输入密码');
    let resp;
    try {
      resp = await sbFetch(account, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password } });
    } catch (e) {
      const bad = e.status === 400 || e.status === 401 || e.status === 403 || e.status === 429;
      throw httpError(bad ? 400 : 502, bad ? 'SIGN_IN_FAILED' : 'UPSTREAM_ERROR', gotrueMessage(e));
    }
    if (!resp?.access_token) throw httpError(502, 'SIGN_IN_FAILED', '登录失败：云端响应缺少访问令牌');
    const userEmail = typeof resp.user?.email === 'string' && resp.user.email ? resp.user.email : email;
    const owner = ownerOf(account, userEmail);
    if (state().owner && state().owner !== owner) resetSyncState(); // 换账号：旧账号的游标/快照作废
    write('session', sessionFromAuth(resp, null));
    write('account', { ...getAccount(), userEmail });
    setState({ owner });
    kick(); // 登录即同步一次（后台，不等）
    return { userEmail };
  }

  /** 登出：本地会话清除；尽力通知云端吊销 refresh token（失败不影响）；游标/快照作废（下次可能换账号） */
  async function signOut() {
    const account = getAccount();
    const session = getSession();
    clearSession();
    resetSyncState();
    if (session?.accessToken && account.backend === 'supabase') {
      try { await sbFetch(account, '/auth/v1/logout?scope=local', { method: 'POST', accessToken: session.accessToken }); } catch { /* 尽力而为 */ }
    }
    return { ok: true };
  }

  function patchConfig(patch) {
    const next = patchSyncConfig(getSync(), patch);
    write('sync', next);
    kick();
    return next;
  }

  /* ---------- 探测 / 初始化云表 ---------- */
  async function testConnection() {
    const account = requireConfigured();
    const session = getSession();
    let tokens = null;
    if (session) {
      try { tokens = await ensureFreshSession(account, session); } catch { tokens = null; }
    }
    try {
      await sbFetch(account, '/rest/v1/polaris_kv?select=updated_at&limit=1', { accessToken: tokens?.accessToken });
      return { ok: true, loggedIn: !!tokens, message: tokens ? '连接正常：云表可访问' : '连接正常：云表可访问（当前未登录）' };
    } catch (e) {
      const msg = e.status === 401
        ? (tokens ? '云端拒绝了访问令牌（401）：请重新登录' : '云端要求登录（401）：请先登录账号')
        : e.status === 403
          ? '无权访问云表（403）：请确认已执行建表 SQL，且行级安全策略允许本人读写自己的行'
          : /does not exist|42P01/i.test(String(e.message))
            ? '云表不存在：请先执行「初始化云表」，或在 Supabase SQL Editor 执行建表 SQL'
            : String(e.message ?? e);
      return { ok: false, status: e.status ?? 0, message: msg };
    }
  }

  async function initSchema(pat, projectRef) {
    pat = String(pat ?? '').trim();
    projectRef = String(projectRef ?? '').trim();
    if (pat.length < 20) throw httpError(400, 'INVALID_PAT', '个人访问令牌（PAT）格式不正确');
    if (!/^[a-z][a-z0-9-]{5,63}$/.test(projectRef)) throw httpError(400, 'INVALID_PROJECT_REF', '项目 ref 格式不正确（形如 abcdefgh.supabase.co 的前半段）');
    // PAT 只用于这一次请求：不落盘、不进日志、不进任何返回值
    let resp;
    try {
      resp = await fetchImpl(`https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/database/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${pat}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: SCHEMA_SQL }),
        signal: AbortSignal.timeout(30_000),
        redirect: 'manual',
      });
    } catch (e) {
      throw httpError(502, 'UPSTREAM_ERROR', `连不上 Supabase 管理接口：${String(e?.message ?? e)}`);
    }
    const text = await resp.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (!resp.ok) {
      const detail = String(json?.message ?? json?.msg ?? json?.error ?? text.slice(0, 200) ?? '');
      if (resp.status === 401) throw httpError(400, 'INIT_SCHEMA_FAILED', `初始化失败：PAT 无效或已过期（${detail}）`);
      if (resp.status === 403 || resp.status === 404) throw httpError(400, 'INIT_SCHEMA_FAILED', `初始化失败：无权操作该项目，请确认 project ref 与 PAT 所属账号（${detail}）`);
      throw httpError(502, 'INIT_SCHEMA_FAILED', `初始化失败：HTTP ${resp.status} ${detail}`.trim());
    }
    return { ok: true, message: '云表、推送 RPC 与行级安全策略已创建（幂等，可重复执行）' };
  }

  /* ---------- Hub 视图（/api/sync/kv）：只放行 roam 档前缀 ---------- */
  function allowedHubPrefixes() {
    const set = new Set([MEMORY_PREFIX]);
    for (const p of getSync().kvPrefixes) set.add(p);
    return set;
  }

  const hubView = (prefix) => (prefix === MEMORY_PREFIX
    ? { ns: MEMORY_NS, keyPrefix: MEMORY_KEY_PREFIX, memory: true }
    : { ns: prefix, keyPrefix: '', memory: false });

  /** 读侧：某前缀 since 之后的变更与取值。memory 以云表形态输出（kind 已归一化）；secret 不可见。 */
  function hubRead(prefix, since) {
    const k = getKv();
    const view = hubView(prefix);
    const changes = [];
    const liveKeys = [];
    for (const c of k.changes(view.ns, since)) {
      if (view.keyPrefix && !c.key.startsWith(view.keyPrefix)) continue;
      changes.push(c);
      if (!c.deletedAt) liveKeys.push(c.key);
    }
    const local = k.getMany(view.ns, liveKeys);
    const values = emptyMap();
    const visible = [];
    for (const c of changes) {
      if (c.deletedAt) { visible.push(c); continue; }
      const v = view.memory ? memoryToCloud(c.key, local[c.key], c.updatedAt, now()) : local[c.key];
      if (v === null) continue; // secret / 无有效负载：既不出值也不进变更流
      values[c.key] = v;
      visible.push(c);
    }
    return { changes: visible, values };
  }

  /** 写侧：远端变更落本地（memory：kind 映射回 Lite、secret 丢弃），返回 apply 统计 */
  function hubApply(prefix, items, deletes) {
    const k = getKv();
    const view = hubView(prefix);
    const localItems = [];
    const localDeletes = [];
    let dropped = 0;
    const inScope = (key) => typeof key === 'string' && !!key && (!view.keyPrefix || key.startsWith(view.keyPrefix));
    for (const it of Array.isArray(items) ? items : []) {
      if (!isObj(it) || !inScope(it.key)) { dropped += 1; continue; }
      const ts = toMs(it.updatedAt);
      if (view.memory) {
        const mapped = memoryToLocal(it.key, it.value, ts);
        if (!mapped) { dropped += 1; continue; }
        if (mapped === 'delete') localDeletes.push({ key: it.key, deletedAt: ts });
        else localItems.push({ key: it.key, value: mapped.value, updatedAt: ts });
      } else {
        localItems.push({ key: it.key, value: it.value ?? null, updatedAt: ts });
      }
    }
    for (const d of Array.isArray(deletes) ? deletes : []) {
      if (!isObj(d) || !inScope(d.key)) { dropped += 1; continue; }
      localDeletes.push({ key: d.key, deletedAt: toMs(d.deletedAt) });
    }
    return { ...k.apply(view.ns, localItems, localDeletes), dropped };
  }

  /* ---------- 状态 ---------- */
  function status() {
    const account = getAccount();
    const session = getSession();
    const sync = getSync();
    const st = state();
    const configured = account.backend === 'supabase';
    const k = getKv();
    const v2 = kvV2();
    const scopes = {
      memory: { state: sync.memory.enabled ? 'enabled' : 'disabled', count: 0, secrets: 0 },
      themes: { state: 'unsupported', enabled: sync.themes.enabled }, // Lite 无对应主题存储，本期不做
      providers: { state: sync.providers.enabled ? 'enabled' : 'disabled', includeKeys: sync.providers.includeKeys, count: 0 },
      kvPrefixes: [],
    };
    if (v2) {
      const memoryKeys = k.changes(MEMORY_NS, 0).filter((c) => !c.deletedAt && c.key.startsWith(MEMORY_KEY_PREFIX)).map((c) => c.key);
      const memoryValues = k.getMany(MEMORY_NS, memoryKeys);
      scopes.memory.count = memoryKeys.length;
      scopes.memory.secrets = memoryKeys.filter((key) => memoryValues[key]?.kind === 'secret').length;
      for (const p of sync.kvPrefixes) {
        scopes.kvPrefixes.push({ prefix: p, state: 'enabled', count: k.changes(p, 0).filter((c) => !c.deletedAt).length });
      }
    }
    if (store && typeof store.list === 'function') scopes.providers.count = store.list().length;
    return {
      ok: true,
      state: !configured ? 'unconfigured' : session ? 'signed-in' : 'configured',
      configured,
      ...publicAccount(account),
      loggedIn: !!session,
      sessionExpiresAt: session?.expiresAt ?? 0,
      connectionCode: configured ? buildConnectionCode({ url: account.url, publishableKey: account.publishableKey, sync }) : '',
      sync,
      kvV2: v2,
      lastSyncAt: st.lastSyncAt,
      lastOkAt: st.lastOkAt,
      lastError: st.lastError,
      lastResult: st.lastResult,
      running: !!running,
      scopes,
      namespaces: v2 && typeof k.namespaces === 'function' ? k.namespaces().filter((n) => !DENIED_PREFIXES.has(n)) : [],
      schemaInit: 'supported',
    };
  }

  return {
    status, syncNow, kick, start, stop, tick,
    kvV2, getSync, getSession, getAccount,
    configureAccount, signIn, signOut, patchConfig, testConnection, initSchema,
    allowedHubPrefixes, hubRead, hubApply,
  };
}

/* ============================== HTTP 中间件 ============================== */

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const hardOff = process.env.PLITE_CLOUD_SYNC === '0';
  const logger = options.logger ?? null;
  const cloudSync = createCloudSync({
    getKv: () => options.registry?.getService?.('kv-store') ?? null,
    store: options.store ?? null,
    policy: options.policy,
    fetchImpl: options.fetchImpl,
    now: options.now,
    logger,
    timers: options.timers,
    // 与 kv-store 同一口径的库文件路径：只用来判断「库是否已存在」，不打开它
    kvDbPath: resolve(resolve(options.dataDir ?? '.polaris-lite'), 'stores', 'kv-store.db'),
  });
  options.registry?.registerService?.('cloud-sync', {
    status: cloudSync.status,
    syncNow: cloudSync.syncNow,
    kick: cloudSync.kick,
    // stop / tick：同进程消费方与测试用（关掉后台定时器、手动驱动一次例检）
    stop: cloudSync.stop,
    tick: cloudSync.tick,
  });
  if (!hardOff) cloudSync.start();

  return async function cloudSyncApi(req, res, next) {
    if (hardOff) return next?.();
    const [pathname] = (req.url ?? '').split('?');
    const isHub = pathname === '/api/sync/kv';
    if (!pathname.startsWith('/api/cloud-sync/') && !isHub) return next?.();

    // 门禁：会话 cookie 或 Polaris Link Bearer（与 long-memory 的 /api/sync/memory 同款）
    const authed = getSession?.(req) || options.registry?.getService?.('polaris-link')?.verifyRequest?.(req, 'any');
    if (!authed) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const readBody = () => new Promise((resolveBody, rejectBody) => {
      let b = '';
      req.on('data', (c) => {
        b += c;
        if (b.length > BODY_LIMIT) { req.destroy(); rejectBody(httpError(413, 'BODY_TOO_LARGE', '请求体过大')); }
      });
      req.on('end', () => {
        if (!b.trim()) return resolveBody({});
        try { resolveBody(JSON.parse(b)); } catch { rejectBody(httpError(400, 'BAD_JSON', 'JSON 解析失败')); }
      });
      req.on('error', (e) => rejectBody(e));
    });
    const sinceOf = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };

    try {
      const url = new URL(req.url, 'http://x');

      // ---- Hub：/api/sync/kv（只放行 roam 档前缀，其余 403）----
      if (isHub) {
        if (!cloudSync.kvV2()) throw httpError(503, 'KV_V2_UNAVAILABLE', 'kv-store 未装配或不支持 KV v2');
        let prefix = String(url.searchParams.get('prefix') ?? '').trim();
        let body = null;
        if (req.method === 'POST') {
          body = await readBody();
          if (!prefix) prefix = String(body.prefix ?? '').trim();
        } else if (req.method !== 'GET') {
          throw httpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET / POST');
        }
        if (!prefix) throw httpError(400, 'PREFIX_REQUIRED', '缺少 prefix');
        if (!cloudSync.allowedHubPrefixes().has(prefix)) {
          throw httpError(403, 'PREFIX_NOT_ALLOWED', `前缀 ${prefix} 不在可同步范围（仅 memory 与设置里勾选的命名空间）`);
        }
        const since = sinceOf(req.method === 'POST' ? (body.since ?? url.searchParams.get('since')) : url.searchParams.get('since'));
        let applied = null;
        if (req.method === 'POST') applied = cloudSync.hubApply(prefix, body.items, body.deletes);
        const { changes, values } = cloudSync.hubRead(prefix, since);
        return sendJson(200, { ok: true, serverTime: Date.now(), prefix, changes, values, ...(applied ? { applied } : {}) });
      }

      if (pathname === '/api/cloud-sync/status' && req.method === 'GET') {
        return sendJson(200, cloudSync.status());
      }

      if (pathname === '/api/cloud-sync/account' && req.method === 'POST') {
        const account = cloudSync.configureAccount(await readBody());
        return sendJson(200, { ok: true, account, sync: cloudSync.getSync() });
      }

      if (pathname === '/api/cloud-sync/sign-in' && req.method === 'POST') {
        const body = await readBody();
        const r = await cloudSync.signIn(body.email, body.password);
        return sendJson(200, { ok: true, userEmail: r.userEmail, ...cloudSync.status() });
      }

      if (pathname === '/api/cloud-sync/sign-out' && req.method === 'POST') {
        await readBody();
        await cloudSync.signOut();
        return sendJson(200, { ok: true, ...cloudSync.status() });
      }

      if (pathname === '/api/cloud-sync/config' && req.method === 'POST') {
        const sync = cloudSync.patchConfig(await readBody());
        return sendJson(200, { ok: true, sync });
      }

      if (pathname === '/api/cloud-sync/sync-now' && req.method === 'POST') {
        await readBody();
        const r = await cloudSync.syncNow({ reason: 'manual' });
        if (r.skipped) {
          throw httpError(400, r.skipped === 'not-configured' ? 'NOT_CONFIGURED' : 'NOT_SIGNED_IN',
            r.skipped === 'not-configured' ? '尚未配置云同步' : '尚未登录云端账号');
        }
        return sendJson(200, { ...r, status: cloudSync.status() });
      }

      if (pathname === '/api/cloud-sync/test' && req.method === 'POST') {
        await readBody();
        return sendJson(200, await cloudSync.testConnection());
      }

      if (pathname === '/api/cloud-sync/init-schema' && req.method === 'POST') {
        const body = await readBody();
        return sendJson(200, await cloudSync.initSchema(body.pat, body.projectRef));
      }

      return sendJson(404, { error: 'not found' });
    } catch (e) {
      const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 600 ? e.status : 500;
      const message = status >= 500 && !e?.code ? '云同步内部错误' : String(e?.message ?? e);
      if (status >= 500) logger?.warn?.(`[cloud-sync] ${req.method} ${pathname} → ${status}：${String(e?.message ?? e).slice(0, 200)}`);
      return sendJson(status, { ok: false, error: message, code: e?.code ?? 'CLOUD_SYNC_ERROR' });
    }
  };
}
