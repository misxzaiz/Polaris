# 全局记忆 · KV v2 · 云同步 规格（P0–P2）

> 状态：**实施中**（2026-12-26 立项）
> 背景：两轮分析定案见记忆 `polaris-global-memory-kv-supabase-analysis`；本 spec 是落地依据与跨端契约。
> 范围：`desktop/`（主）、`lite/`（云同步插件）、`packages/ai-core`（Lite 侧复用）。Phone 本期不改，经 Hub 间接受益。

---

## 1. 目标 / 非目标

**目标**

1. 桌面端有长期记忆：AI 记得用户偏好/事实，可增删查，注入提示词。
2. KV 具备同步所需的元数据（更新时间、墓碑、按前缀增量扫描、批量读写）。
3. 键有默认前缀、归属可推导；同步范围默认拒绝、显式开启。
4. 桌面端成为可用的同步 Hub（补 `/api/sync/*`），修复 Phone→Desktop 断链。
5. 可选云中继：用户自带 Supabase（托管或自托管），local-first，失败只降级。
6. 模型供应商可跨设备漫游，也可经加密文件导入导出。

**非目标（本期不做）**

- 官方托管后端、Realtime 推送、向量检索（P3，按需）。
- 旧插件键名批量重命名（走 manifest 声明旧前缀，零迁移）。
- Phone 端直连云（经 Hub 间接受益）。
- 各引擎的逐轮动态召回（只做首轮注入；后续轮由 AI 经 `cap.memory` 的 `recall` 自取）。

## 2. 为什么同步引擎进核心（而非插件）

- 同步是 **存储所有者的写路径**：必须在 KV 事务内做时间戳裁决并只记一条审计，经 `cap.kv` 逐键 dispatch 做不到（写放大 + 审计膨胀）。
- 需要**常驻生命周期**与会话令牌刷新的**单一所有者**（GoTrue refresh token 轮换，双写者会触发复用检测吊销整族）；令牌不应下发给插件进程。
- 属基础设施（与 `cap.app.update` / `cap.app.autolaunch` 同级），非独立面向用户功能；无插件安装时也须工作。

记忆的「反思/整合」等智能体行为后续可做成插件，经 `cap.memory` 读写。

## 3. 数据分档与键体系

| 档 | 含义 | 例 | 上云 |
|---|---|---|---|
| device | 绑定本机 | `*.meta`、端口、租约、遥测、窗口位置、Web token、机器人配置 | 永不 |
| roam | 跟人走 | `memory.*`、主题、`polaris.providers`、用户勾选的插件前缀 | 显式开启 |
| project | 跟工作区走 | 按工作区的提示词历史、会话 | 仅 Hub |

- 核心保留前缀：`polaris.`（核心数据）、`memory.`（长期记忆）。
- 插件键：新 kvclient 模板按 `manifest.kv.prefix`（缺省 = 插件 id）自动加前缀；旧插件的旧缩写由 manifest 声明，键名零迁移。未声明前缀的键一律按 device 处理（默认不同步，无回归面）。
- 存量别名：`ui-themes:v1` ↔ 云端 `polaris.themes`（由同步引擎做别名映射，前端读写的键不变）。

## 4. KV v2（存储与 cap.kv）

**存储**（`stores/<domain>.db`，幂等迁移）

- `items` 增列 `updated_at INTEGER NOT NULL DEFAULT 0`（毫秒时间戳；0 = 迁移前历史数据）。
- 新表 `item_tombstones(id PRIMARY KEY, deleted_at)`：删除留墓碑，30 天后惰性清理。
- `delete` 改为「删行 + 写墓碑」；重新 `store` 同键时清墓碑。

**`cap.kv` 动作**（payload 统一 `{action, ...}`）

| 动作 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `get/set/delete` | 同旧 | 同旧 | `set` 记 `updated_at=now`；`delete` 留墓碑 |
| `list` | `prefix?` | `{keys}` | 旧形状不变；带 `prefix` 时只列该前缀 |
| `scan` | `prefix?`, `since?` | `{changes:[{key,updatedAt,deletedAt\|null}], serverTime}` | 增量变更流；`since=0` 为全量（含历史数据） |
| `getMany` | `keys:[..]` | `{values:{key:value\|null}}` | 批量读 |
| `apply` | `items:[{key,value,updatedAt}]`, `deletes:[{key,deletedAt}]` | `{applied,skipped,deleted}` | 时间戳裁决的后写者胜；单事务 + 单条审计 `kv.apply` |

时间戳裁决统一为「严格大于才覆盖」；`updatedAt=0` 的历史数据在任何远端记录面前让位。

## 5. `cap.memory`（长期记忆）

条目落 KV 域 `kv`、键 `memory.item.<id>`；配置在 `memory.settings`。条目的行时间戳 = `item.updatedAt`。

**条目**（与 `packages/ai-core/src/memory.mjs` 对齐）

```
{ id, scope:'global', kind:'rule'|'profile'|'preference'|'fact'|'episode'|'secret',
  text(≤500), status:'active'|'superseded'|'archived'|'pending', entities:[],
  confidence:0.8, source:'user'|'tool'|'reflect'|..., reason?, pinned:false,
  createdAt, updatedAt, deletedAt|null, hitCount, lastHitAt?, expiresAt? }
```

**红线**：`kind==='secret'` 永不注入提示词、永不出端（不上云、不进 Hub 同步、拒绝远端 secret 注入）。

**动作**

| 动作 | 入参 | 返回 |
|---|---|---|
| `list` | `scope?`, `kind?`, `includeDeleted?`, `includeSecrets?` | `{items}` |
| `get` | `id` | `{item}` |
| `save` | `text`, `kind?`, `scope?`, `entities?`, `confidence?`, `reason?` | `{id, action:'created'\|'updated'}`（近似去重：同 scope 内文本高度相似则更新） |
| `update` | `id`, `text?`, `kind?`, `entities?`, `pinned?`, `status?` | `{item}` |
| `forget` | `id`, `reason?` | `{ok}`（软删：条目置 `deletedAt`，作为墓碑保留） |
| `recall` | `query`, `limit?` | `{items}`（词面 BM25-lite + CJK 2-gram + 实体重合 + 时间衰减） |
| `merge` | `items:[..]` | `{items}`（按 id + updatedAt + deletedAt 确定性合并，拒绝远端 secret） |
| `clear` | `scope?` | `{count}` |
| `getConfig` / `setConfig` | `{enabled,injectLimit,staticBudget,dynamicBudget}` | `{config}` |

**注入**：`rule/profile/preference`（置顶优先）进静态段，`fact/episode` 按当轮问题相关性进动态段；`episode` 超 14 天不再注入。SimpleAI 作为首轮上下文消息注入并内置 `memory_save/recall/update/forget` 工具；其余引擎经 `append_system_prompt` 追加静态段。

## 6. Hub 同步端点（桌面 `polaris-web`）

鉴权：Polaris Link Bearer 或管理员 Web token。只放行 roam 档前缀（`memory`、`polaris.themes`、`polaris.providers`、用户勾选前缀）。

| 方法 | 路径 | 语义 |
|---|---|---|
| GET | `/api/sync/memory?since=` | `{ok, serverTime, items}`（不含 secret；含带 `deletedAt` 的墓碑条目） |
| POST | `/api/sync/memory` `{items}` | 合并后返回 `{ok, serverTime, items}`（与 Lite 同形，Phone 直接可用） |
| GET | `/api/sync/kv?prefix=&since=` | `{ok, serverTime, prefix, changes, values}` |
| POST | `/api/sync/kv` `{prefix, items, deletes, since}` | 应用后返回该前缀 `since` 之后的变更（双向同步一步完成） |

## 7. 云中继（BYO Supabase）

**表与 RPC**（应用内置 DDL；一键初始化或 SQL Editor 执行）

```sql
create table if not exists public.polaris_kv (
  user_id uuid not null references auth.users(id) on delete cascade,
  prefix text not null, key text not null, value jsonb not null,
  updated_at timestamptz not null default now(), deleted_at timestamptz,
  origin_device text,
  primary key (user_id, prefix, key),
  constraint polaris_kv_no_secret check (not (prefix = 'memory' and value->>'kind' = 'secret'))
);
alter table public.polaris_kv enable row level security;
-- 四向策略：using (auth.uid() = user_id) / with check (auth.uid() = user_id)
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
end $$;
```

**协议**：全部经 PostgREST，`apikey: <publishableKey>` + `Authorization: Bearer <access_token>`。

- 登录：`POST /auth/v1/token?grant_type=password`；刷新：`grant_type=refresh_token`（会话由 Rust 引擎独占刷新）。
- 拉取：`GET /rest/v1/polaris_kv?prefix=eq.<p>&updated_at=gt.<cursor>&order=updated_at.asc&limit=1000`。
- 推送：`POST /rest/v1/rpc/polaris_kv_push {items}`。

**引擎**（核心 Rust，后台 tokio 任务）：先拉后推；拉取按前缀游标增量；推送为全量对账（只推与上次已知云端快照不同的记录；`updatedAt=0` 的历史数据首推时盖为当前时间）。每 30s 检查本地变更，每 5 分钟拉取，另可手动触发。任何失败只记状态，不阻塞本地。

## 8. 配置

```ts
account: { backend:'none'|'supabase', url, publishableKey, sessionToken?, refreshToken?,
           userEmail?, deviceId, deviceName?, encryptionKey? }
sync:    { memory:{enabled:true}, themes:{enabled:true},
           providers:{enabled:false, includeKeys:true}, kvPrefixes:string[] }
```

- `personalHub.{supabaseUrl,supabaseAnonKey}` 迁移读取：`account.*` 为空时回退到 personalHub 的值（双向不回写）。
- `cap.config` 白名单新增 `account`（`url/publishableKey/backend/deviceName`）与 `sync`；`sessionToken/refreshToken/encryptionKey` 脱敏，仅桌面主窗口可写。
- 连接码：`polaris-sync://v1?u=<url>&k=<publishableKey>`（可附带 `s=<base64url(sync 配置 JSON)>`）；只含公开信息，不含会话。

## 9. 安全

- 云端只收 roam 档；`secret` 记忆客户端过滤 + 服务端 CHECK 双保险。
- 供应商 API Key：漫游需显式开启；加密文件导入导出强制口令（WebCrypto AES-GCM + PBKDF2），导出默认不含 Key。
- `/api/sync/kv` 仅放行 roam 档前缀，设备态与凭据不可经 Hub 导出。
- 记忆注入段做明确分隔与预算，标注来源为「既有记忆」，避免与用户指令混淆。

## 10. 验收

- [x] `cargo check` 通过（KV v2 批次）；`cargo clippy --lib`、`cargo check --no-default-features --bin polaris-web --bin polaris-mcp` 收尾统一跑。
- [x] KV v2 单测：迁移幂等、墓碑、scan 全量/增量、apply 时间戳裁决、单条审计（独立 harness 实跑 44 例全绿）。
- [ ] `cap.memory` 单测：去重、软删墓碑、recall 排序、merge 无损且拒绝 secret。
- [ ] 同步引擎单测（假传输层）：先拉后推、历史数据首推、墓碑传播、secret 不出端。
- [ ] `pnpm exec tsc --noEmit`、`pnpm lint`、相关 vitest 通过。
- [ ] Lite：`npm test` 通过，cloud-sync 插件单测覆盖推拉与脱敏。
- [ ] 真机：Phone 对桌面 `POST /api/sync/memory` 返回 200（修复前 404）。
