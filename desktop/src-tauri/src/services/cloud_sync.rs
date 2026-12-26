//! 云同步引擎（BYO Supabase 中继，docs/global-memory-kv-sync-spec.md §7）
//!
//! **为什么进核心而非插件**（spec §2）：同步是存储所有者的写路径（KV 事务内做时间戳
//! 裁决、单条审计，经 cap.kv 逐键 dispatch 会写放大）；需要常驻生命周期与令牌刷新的
//! 单一所有者（GoTrue refresh token 轮换，双写者触发复用检测吊销整族）；无插件时也须工作。
//!
//! # 协议（全部经 PostgREST，`apikey: <publishableKey>` + `Authorization: Bearer`）
//!
//! - 登录 `POST /auth/v1/token?grant_type=password`；刷新 `grant_type=refresh_token`
//! - 拉取 `GET /rest/v1/polaris_kv?prefix=eq.<p>&updated_at=gt.<cursor>&order=updated_at.asc&limit=1000`
//! - 推送 `POST /rest/v1/rpc/polaris_kv_push { items }`（DDL 与 Lite 侧 cloud-sync 插件同源）
//!
//! # 引擎循环
//!
//! 先拉后推。拉取按前缀游标增量（游标落 KV `cloud-sync.cursor.<prefix>`）；推送为全量
//! 对账——只推与「上次已知云端快照」不同的记录，`updatedAt=0` 的历史数据首推时盖为当前
//! 时间。任何失败只记状态（lastError/lastSyncAt），绝不阻塞本地。
//!
//! # 数据分档（spec §3）
//!
//! 只同步 roam 档：`memory`（经 `memory::merge` 走条目级合并）、`polaris.themes`
//! （别名 `ui-themes:v1`）、`polaris.providers`（默认不含 apiKey）、用户勾选前缀。
//! secret 记忆永不出端（`merge`/过滤双保险 + 云端 CHECK 约束兜底）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::contracts::{AuditEntry, CapabilityId, KvChange, KvRecord, Source, Storage};
use crate::services::memory;

/// 引擎单例句柄（装配时创建、命令层与状态页读取）
pub struct CloudSyncHandle {
    inner: Arc<SyncEngineInner>,
    /// 自引用外层 Arc（clone_handle 用；同一实例只建一次）
    self_arc: std::sync::OnceLock<Arc<CloudSyncHandle>>,
}

/// 拉取分页上限（对齐 PostgREST/云端索引的量级）
const PULL_PAGE: usize = 1000;
/// 单批推送上限
const PUSH_BATCH: usize = 500;
/// 云端表名（与 Lite cloud-sync 插件、DDL 同源）
const TABLE: &str = "polaris_kv";
/// 游标键前缀（落 KV 域 cloud-sync.cursor.<prefix>）
const CURSOR_PREFIX: &str = "cloud-sync.cursor.";

/// 同步运行状态（设置页展示）
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub configured: bool,
    pub signed_in: bool,
    pub user_email: String,
    pub last_sync_at: u64,
    pub last_error: String,
    /// 最近一次循环各前缀的拉取/推送计数
    pub pulled: usize,
    pub pushed: usize,
}

/// 单前缀的云端已知快照：key -> (value, updated_at_ms)
type PrefixSnapshot = HashMap<String, (Value, u64)>;

struct SyncEngineInner {
    state: Mutex<SyncStatus>,
    http: reqwest::Client,
    /// 上次已知云端快照（prefix -> key -> (value, updated_at_ms)）；推送只发差异
    cloud_snapshot: Mutex<HashMap<String, PrefixSnapshot>>,
    /// 引擎独占的会话令牌缓存（从 config 读取；登录/刷新后写回 config）
    config_store: Arc<Mutex<crate::services::config_store::ConfigStore>>,
    storage: Arc<dyn Storage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CloudRow {
    prefix: String,
    key: String,
    value: Value,
    #[serde(rename = "updated_at")]
    updated_at: String,
    #[serde(rename = "deleted_at", default)]
    deleted_at: Option<String>,
}

/// 解析 ISO8601 时间戳为毫秒（拉取游标比较用；Supabase 返回 `2026-12-26T00:00:00.123+00:00`）
fn iso_to_ms(iso: &str) -> Option<u64> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp_millis().max(0) as u64)
}

fn now_ms() -> u64 {
    memory::now_ms()
}

impl CloudSyncHandle {
    /// 共享内部态的浅拷贝句柄（命令层跨 await 持有用；与原句柄同一份状态）
    pub fn clone_handle(&self) -> Arc<CloudSyncHandle> {
        // 外层再包一层 Arc 共享同一份 Inner；OnceLock 保证同一实例只建一次
        self.self_arc
            .get_or_init(|| {
                Arc::new(Self {
                    inner: Arc::clone(&self.inner),
                    self_arc: std::sync::OnceLock::new(),
                })
            })
            .clone()
    }

    /// 装配：由 `create_app_state` 创建（不启动循环；循环由 `spawn` 按配置启停）
    pub fn new(
        config_store: Arc<Mutex<crate::services::config_store::ConfigStore>>,
        storage: Arc<dyn Storage>,
    ) -> Self {
        let status = SyncStatus {
            configured: crate::models::config::cloud_endpoint(config_store.lock().unwrap().get()).is_some(),
            ..Default::default()
        };
        Self {
            inner: Arc::new(SyncEngineInner {
                state: Mutex::new(status),
                http: reqwest::Client::builder()
                    .timeout(Duration::from_secs(20))
                    .build()
                    .unwrap_or_default(),
                cloud_snapshot: Mutex::new(HashMap::new()),
                config_store,
                storage,
            }),
            self_arc: std::sync::OnceLock::new(),
        }
    }

    pub fn status(&self) -> SyncStatus {
        self.inner.state.lock().unwrap().clone()
    }

    fn set_error(&self, msg: String) {
        let mut s = self.inner.state.lock().unwrap();
        s.last_error = msg;
    }

    /// 生效的账号连接（account 段优先，personalHub 回退）
    fn endpoint(&self) -> Option<(String, String, bool)> {
        let cfg = self.inner.config_store.lock().unwrap().get().clone();
        crate::models::config::cloud_endpoint(&cfg).map(|((url, key), fallback)| (url, key, fallback))
    }

    /// 会话令牌（引擎独占读写；None = 未登录）
    fn session_tokens(&self) -> Option<(String, String)> {
        let cfg = self.inner.config_store.lock().unwrap().get().clone();
        let access = cfg.account.session_token.trim().to_string();
        let refresh = cfg.account.refresh_token.trim().to_string();
        if access.is_empty() || refresh.is_empty() {
            None
        } else {
            Some((access, refresh))
        }
    }

    fn write_session(&self, access: String, refresh: String, email: String) -> Result<(), String> {
        let mut store = self.inner.config_store.lock().unwrap();
        let mut cfg = store.get().clone();
        cfg.account.session_token = access;
        cfg.account.refresh_token = refresh;
        if !email.is_empty() {
            cfg.account.user_email = email;
        }
        store.update(cfg).map_err(|e| e.to_string())
    }

    /// 登录（邮箱密码换发 access/refresh token；由本引擎独占写入 config）
    pub async fn sign_in(&self, email: &str, password: &str) -> Result<SyncStatus, String> {
        let Some((url, key, _)) = self.endpoint() else {
            return Err("未配置云连接（account.url / account.publishableKey）".into());
        };
        let resp = self
            .inner
            .http
            .post(format!("{}/auth/v1/token?grant_type=password", url.trim_end_matches('/')))
            .header("apikey", &key)
            .json(&json!({ "email": email, "password": password }))
            .send()
            .await
            .map_err(|e| format!("登录请求失败: {e}"))?;
        let status = resp.status();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("解析登录响应失败: {e}"))?;
        if !status.is_success() {
            let msg = body["error_description"].as_str().or(body["msg"].as_str()).or(body["message"].as_str()).unwrap_or("登录失败");
            return Err(msg.to_string());
        }
        let access = body["access_token"].as_str().unwrap_or_default().to_string();
        let refresh = body["refresh_token"].as_str().unwrap_or_default().to_string();
        if access.is_empty() || refresh.is_empty() {
            return Err("登录响应缺少令牌".into());
        }
        self.write_session(access, refresh, email.to_string())?;
        let mut s = self.inner.state.lock().unwrap();
        s.signed_in = true;
        s.user_email = email.to_string();
        s.last_error.clear();
        Ok(s.clone())
    }

    pub fn sign_out(&self) -> Result<SyncStatus, String> {
        self.write_session(String::new(), String::new(), String::new())?;
        let mut s = self.inner.state.lock().unwrap();
        s.signed_in = false;
        s.user_email.clear();
        Ok(s.clone())
    }

    /// 探测连接与云表（`GET /rest/v1/polaris_kv?select=updated_at&limit=1`）
    pub async fn test(&self) -> Result<String, String> {
        let Some((url, key, _)) = self.endpoint() else {
            return Err("未配置云连接".into());
        };
        let Some((access, _)) = self.session_tokens() else {
            return Err("未登录".into());
        };
        let resp = self
            .inner
            .http
            .get(format!("{}/rest/v1/{}?select=updated_at&limit=1", url.trim_end_matches('/'), TABLE))
            .header("apikey", &key)
            .header("Authorization", format!("Bearer {access}"))
            .send()
            .await
            .map_err(|e| format!("探测失败: {e}"))?;
        match resp.status() {
            s if s.as_u16() == 403 || s.as_u16() == 404 => Err(
                "云表不存在或无权访问（403/404）：请先在 Supabase SQL Editor 执行建表 SQL".into(),
            ),
            s if !s.is_success() => Err(format!("云表探测失败（HTTP {}）", s.as_u16())),
            _ => Ok("连接正常，云表可访问".into()),
        }
    }

    /// 手动触发一次完整循环（设置页「立即同步」；与后台循环同一入口）
    pub async fn sync_now(&self) -> SyncStatus {
        self.run_cycle().await;
        self.status()
    }

    /// 一次完整循环：先拉后推，逐前缀。
    pub async fn run_cycle(&self) {
        if let Err(e) = self.ensure_fresh_token().await {
            self.set_error(e);
            return;
        }
        let (url, key, _) = match self.endpoint() {
            Some(v) => v,
            None => return, // 未配置：静默跳过（配置了开关但没填连接的中间态）
        };
        let prefixes = self.roam_prefixes();
        let mut pulled_total = 0usize;
        let mut pushed_total = 0usize;
        for prefix in prefixes {
            match self.pull_prefix(&url, &key, &prefix).await {
                Ok(n) => pulled_total += n,
                Err(e) => {
                    self.set_error(format!("拉取 {prefix} 失败: {e}"));
                    return;
                }
            }
            match self.push_prefix(&url, &key, &prefix).await {
                Ok(n) => pushed_total += n,
                Err(e) => {
                    self.set_error(format!("推送 {prefix} 失败: {e}"));
                    return;
                }
            }
        }
        let mut s = self.inner.state.lock().unwrap();
        s.last_sync_at = now_ms();
        s.pulled = pulled_total;
        s.pushed = pushed_total;
        s.last_error.clear();
    }

    /// 生效的 roam 档前缀清单（开关 × 配置）
    fn roam_prefixes(&self) -> Vec<String> {
        let cfg = self.inner.config_store.lock().unwrap().get().clone();
        let mut out = Vec::new();
        if cfg.sync.memory.enabled {
            out.push("memory".to_string());
        }
        if cfg.sync.themes.enabled {
            out.push("polaris.themes".to_string());
        }
        if cfg.sync.providers.enabled {
            out.push("polaris.providers".to_string());
        }
        for p in &cfg.sync.kv_prefixes {
            if !p.trim().is_empty() && !out.iter().any(|x| x == p) {
                out.push(p.trim().to_string());
            }
        }
        out
    }

    /// 会话令牌保活：过期前 5 分钟内用 refresh token 换新（引擎独占；失败则本轮放弃）
    async fn ensure_fresh_token(&self) -> Result<(), String> {
        let Some((url, key, _)) = self.endpoint() else {
            return Ok(()); // 未配置不算错误
        };
        let Some((access, refresh)) = self.session_tokens() else {
            return Err("未登录".into());
        };
        // JWT payload 的 exp（秒）在第二段；不引库手解 base64url
        let exp = access
            .split('.')
            .nth(1)
            .and_then(|p| base64_url_decode(p).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|v| v["exp"].as_i64());
        let Some(exp) = exp else {
            return Ok(()); // 非 JWT（新 key 体系）或解析失败：交给服务端裁决
        };
        let now_sec = now_ms() / 1000;
        if exp - (now_sec as i64) > 300 {
            return Ok(());
        }
        let resp = self
            .inner
            .http
            .post(format!("{}/auth/v1/token?grant_type=refresh_token", url.trim_end_matches('/')))
            .header("apikey", &key)
            .json(&json!({ "refresh_token": refresh }))
            .send()
            .await
            .map_err(|e| format!("刷新令牌失败: {e}"))?;
        if !resp.status().is_success() {
            return Err("刷新令牌被拒（refresh token 可能已在别处轮换）".into());
        }
        let body: Value = resp.json().await.map_err(|e| e.to_string())?;
        let new_access = body["access_token"].as_str().unwrap_or_default().to_string();
        let new_refresh = body["refresh_token"].as_str().unwrap_or_default().to_string();
        if new_access.is_empty() || new_refresh.is_empty() {
            return Err("刷新响应缺少令牌".into());
        }
        self.write_session(new_access, new_refresh, String::new())?;
        Ok(())
    }

    /// 拉取一个前缀：游标增量 → `memory` 走条目级 merge，其余走 `kv_apply`
    async fn pull_prefix(&self, url: &str, key: &str, prefix: &str) -> Result<usize, String> {
        let Some((access, _)) = self.session_tokens() else {
            return Ok(0);
        };
        let cursor_key = format!("{CURSOR_PREFIX}{prefix}");
        let cursor = self
            .inner
            .storage
            .kv_get_many(memory::KV_DOMAIN, std::slice::from_ref(&cursor_key))?
            .pop()
            .flatten()
            .and_then(|r| r.value.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string());

        let mut total = 0usize;
        // 游标分页：满页时用本页最后一条的 updated_at 继续（gt 严格大于，
        // 同毫秒并列行由 order=updated_at.asc 保证稳定序），直到不足一页
        let mut cursor_ts = cursor.clone();
        loop {
            let qs = format!(
                "select=prefix,key,value,updated_at,deleted_at&prefix=eq.{}&updated_at=gt.{}&order=updated_at.asc&limit={}",
                prefix, cursor_ts, PULL_PAGE
            );
            let resp = self
                .inner
                .http
                .get(format!("{}/rest/v1/{}?{}", url.trim_end_matches('/'), TABLE, qs))
                .header("apikey", key)
                .header("Authorization", format!("Bearer {access}"))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("拉取失败（HTTP {}）", resp.status().as_u16()));
            }
            let rows: Vec<CloudRow> = resp.json().await.map_err(|e| e.to_string())?;
            let page = rows.len();
            // 更新快照（无论归属哪条链路，云端现状都要记住）
            {
                let mut snap = self.inner.cloud_snapshot.lock().unwrap();
                let bucket = snap.entry(prefix.to_string()).or_default();
                for row in &rows {
                    let ts = iso_to_ms(&row.updated_at).unwrap_or(0);
                    bucket.insert(row.key.clone(), (row.value.clone(), ts));
                }
            }
            if !rows.is_empty() {
                let n = self.apply_pulled(prefix, rows)?;
                total += n;
            }
            if page < PULL_PAGE {
                break;
            }
            cursor_ts = {
                let snap = self.inner.cloud_snapshot.lock().unwrap();
                snap.get(prefix)
                    .and_then(|b| b.values().map(|(_, ts)| *ts).max())
                    .map(ms_to_iso)
                    .unwrap_or(cursor_ts)
            };
        }
        // 游标推进到最后已知时间戳（快照里最大的）
        let max_ts = {
            let snap = self.inner.cloud_snapshot.lock().unwrap();
            snap.get(prefix)
                .map(|b| b.values().map(|(_, ts)| *ts).max().unwrap_or(0))
                .unwrap_or(0)
        };
        if max_ts > 0 {
            let iso = chrono::DateTime::from_timestamp_millis(max_ts as i64)
                .map(|d| d.to_rfc3339())
                .unwrap_or_else(|| cursor_ts.clone());
            self.inner.storage.kv_put(
                memory::KV_DOMAIN,
                &KvRecord {
                    key: cursor_key,
                    value: Value::String(iso),
                    updated_at: now_ms(),
                },
            )?;
        }
        Ok(total)
    }

    /// 应用拉回的行：memory 前缀走条目级 merge（含 secret 拒收），其余走 kv_apply
    fn apply_pulled(&self, prefix: &str, rows: Vec<CloudRow>) -> Result<usize, String> {
        let mut applied = 0usize;
        if prefix == "memory" || prefix == "long-memory" {
            let items: Vec<Value> = rows
                .iter()
                .filter(|r| r.deleted_at.is_none())
                .map(|r| r.value.clone())
                .collect();
            if !items.is_empty() {
                let out = memory::merge(
                    self.inner.storage.as_ref(),
                    &Source::Bootstrap,
                    &items,
                )?;
                applied += out.applied + out.skipped;
                // 云端墓碑：删除时间映射为条目 deletedAt
                let tombstones: Vec<Value> = rows
                    .iter()
                    .filter(|r| r.deleted_at.is_some())
                    .map(|r| {
                        let ts = iso_to_ms(r.deleted_at.as_deref().unwrap_or(&r.updated_at)).unwrap_or(0);
                        let mut v = r.value.clone();
                        if let Some(obj) = v.as_object_mut() {
                            obj.insert("deletedAt".into(), json!(ts));
                            obj.insert("updatedAt".into(), json!(ts));
                        }
                        v
                    })
                    .collect();
                if !tombstones.is_empty() {
                    let out = memory::merge(self.inner.storage.as_ref(), &Source::Bootstrap, &tombstones)?;
                    applied += out.applied;
                }
            }
            Ok(applied)
        } else {
            let records: Vec<KvRecord> = rows
                .iter()
                .filter(|r| r.deleted_at.is_none())
                .map(|r| KvRecord {
                    key: r.key.clone(),
                    value: r.value.clone(),
                    updated_at: iso_to_ms(&r.updated_at).unwrap_or(0),
                })
                .collect();
            let deletes: Vec<KvChange> = rows
                .iter()
                .filter(|r| r.deleted_at.is_some())
                .map(|r| {
                    let ts = iso_to_ms(r.deleted_at.as_deref().unwrap_or(&r.updated_at)).unwrap_or(0);
                    KvChange { key: r.key.clone(), updated_at: ts, deleted_at: Some(ts) }
                })
                .collect();
            if records.is_empty() && deletes.is_empty() {
                return Ok(0);
            }
            let audit = sync_audit(&records.len(), &deletes.len(), prefix);
            let stats = self
                .inner
                .storage
                .kv_apply(memory::KV_DOMAIN, &records, &deletes, &audit)?;
            Ok(stats.applied + stats.deleted)
        }
    }

    /// 推送一个前缀：与上次已知云端快照做差异对比，只推差异
    async fn push_prefix(&self, url: &str, key: &str, prefix: &str) -> Result<usize, String> {
        let Some((access, _)) = self.session_tokens() else {
            return Ok(0);
        };
        // 读取该前缀的本地现状：memory 前缀读条目；其余读 KV（scan 给键与时间戳，get_many 给值）
        let local: HashMap<String, (Value, u64, Option<u64>)> = if prefix == "memory" {
            memory::load_all(self.inner.storage.as_ref())?
                .into_iter()
                .filter(memory::is_syncable)
                .map(|it| {
                    let v = serde_json::to_value(&it).unwrap_or(Value::Null);
                    (format!("memory.item.{}", it.id), (v, it.updated_at, it.deleted_at))
                })
                .collect()
        } else {
            let scan_key = local_key_for_prefix(prefix);
            let changes = self.inner.storage.kv_scan(memory::KV_DOMAIN, &scan_key, 0, 5000)?;
            let live: Vec<String> = changes.iter().filter(|c| c.deleted_at.is_none()).map(|c| c.key.clone()).collect();
            let tomb: HashMap<String, u64> = changes
                .iter()
                .filter_map(|c| c.deleted_at.map(|d| (c.key.clone(), d)))
                .collect();
            let mut map = HashMap::new();
            for rec in self.inner.storage.kv_get_many(memory::KV_DOMAIN, &live)?.into_iter().flatten() {
                map.insert(rec.key.clone(), (rec.value, rec.updated_at, None));
            }
            for (k, ts) in tomb {
                map.insert(k, (Value::Null, ts, Some(ts)));
            }
            map
        };
        // 供应商 bundle：按配置决定是否携带 API Key（includeKeys=false 时空串化端点级 Key）
        let local: HashMap<String, (Value, u64, Option<u64>)> = if prefix == "polaris.providers" {
            let include_keys = self
                .inner
                .config_store
                .lock()
                .unwrap()
                .get()
                .sync
                .providers
                .include_keys;
            local
                .into_iter()
                .map(|(k, (v, ts, del))| (k, (strip_provider_keys(v, include_keys), ts, del)))
                .collect()
        } else {
            local
        };

        // 差异 = 本地有而云端没有 / 本地更新的；已删除的映射为墓碑
        let mut push_items: Vec<Value> = Vec::new();
        {
            let snap = self.inner.cloud_snapshot.lock().unwrap();
            let cloud = snap.get(prefix);
            for (key, (value, updated_at, deleted_at)) in &local {
                let cloud_ts = cloud.and_then(|b| b.get(key)).map(|(_, ts)| *ts);
                let local_ts = (*updated_at).max(deleted_at.unwrap_or(0));
                let newer = match cloud_ts {
                    Some(ct) => local_ts > ct || deleted_at.is_some(),
                    None => true,
                };
                if !newer {
                    continue;
                }
                let effective_ts = if *updated_at == 0 {
                    now_ms() // 历史数据首推：盖为当前时间（时间未知，不能拿 0 去和别人比）
                } else {
                    *updated_at
                };
                push_items.push(json!({
                    "prefix": prefix,
                    "key": key,
                    "value": value,
                    "updated_at": ms_to_iso(effective_ts),
                    "deleted_at": deleted_at.map(ms_to_iso),
                    "origin_device": self.device_id(),
                }));
            }
        }
        let pushed = push_items.len();
        for chunk in push_items.chunks(PUSH_BATCH) {
            let resp = self
                .inner
                .http
                .post(format!("{}/rest/v1/rpc/polaris_kv_push", url.trim_end_matches('/')))
                .header("apikey", key)
                .header("Authorization", format!("Bearer {access}"))
                .json(&json!({ "items": chunk }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("推送失败（HTTP）: {}", text.chars().take(200).collect::<String>()));
            }
        }
        // 推送成功后把本地现状记为已知云端快照
        if pushed > 0 {
            let mut snap = self.inner.cloud_snapshot.lock().unwrap();
            let bucket = snap.entry(prefix.to_string()).or_default();
            for (key, (_, updated_at, deleted_at)) in &local {
                let ts = if *updated_at == 0 { now_ms() } else { *updated_at };
                let _ = deleted_at;
                bucket.insert(key.clone(), (Value::Null, ts));
            }
        }
        Ok(pushed)
    }

    fn device_id(&self) -> String {
        let cfg = self.inner.config_store.lock().unwrap().get().clone();
        if !cfg.account.device_id.is_empty() {
            return cfg.account.device_id.clone();
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        let mut store = self.inner.config_store.lock().unwrap();
        let mut cfg = store.get().clone();
        cfg.account.device_id = id.clone();
        let _ = store.update(cfg);
        id
    }
}

/// KV 通用前缀 → 本地键前缀（云端 `polaris.themes` ↔ 本地 `ui-themes:v1`；其余同名）
fn local_key_for_prefix(prefix: &str) -> String {
    match prefix {
        "polaris.themes" => "ui-themes:".to_string(),
        other => other.to_string(),
    }
}

/// 供应商 bundle 的 Key 脱敏：`include_keys=false` 时把 `apiKey` / `keys[].key`
/// 置空串（保留键结构），对端自行填 Key。`polaris.providers` 的本地值是
/// config 序列化后的数组（modelProfiles / providerGroups），递归处理任意层级。
fn strip_provider_keys(v: Value, include_keys: bool) -> Value {
    if include_keys {
        return v;
    }
    strip_keys_recursive(v)
}

fn strip_keys_recursive(v: Value) -> Value {
    match v {
        Value::Array(items) => Value::Array(items.into_iter().map(strip_keys_recursive).collect()),
        Value::Object(mut map) => {
            for (k, val) in map.iter_mut() {
                match k.as_str() {
                    "apiKey" => {
                        if let Value::String(s) = val {
                            if !s.is_empty() {
                                *s = String::new();
                            }
                        }
                    }
                    "keys" => {
                        if let Value::Array(keys) = val {
                            for item in keys.iter_mut() {
                                if let Value::Object(entry) = item {
                                    if let Some(Value::String(s)) = entry.get_mut("key") {
                                        *s = String::new();
                                    }
                                }
                            }
                        }
                    }
                    _ => *val = strip_keys_recursive(val.take()),
                }
            }
            Value::Object(map)
        }
        other => other,
    }
}

fn ms_to_iso(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339()
}

fn sync_audit(records: &usize, deletes: &usize, prefix: &str) -> AuditEntry {
    AuditEntry {
        timestamp_ms: now_ms(),
        capability: CapabilityId("cap.kv".into()),
        source: Source::Bootstrap,
        action: "kv.apply".into(),
        prev_hash: String::new(),
        detail: Some(format!("cloud pull prefix={prefix} records={records} deletes={deletes}")),
        duration_ms: None,
    }
}

/// base64url 解码（无 padding；JWT payload 用）
fn base64_url_decode(input: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(input)
        .map_err(|e| e.to_string())
}

/// 后台循环：每 `interval` 跑一次完整循环（装配时 tokio::spawn；失败只更新状态）
pub fn spawn_loop(handle: Arc<CloudSyncHandle>, interval: Duration) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        loop {
            ticker.tick().await;
            handle.run_cycle().await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_ms_roundtrip() {
        let ms = 1_767_225_600_123u64;
        let iso = ms_to_iso(ms);
        assert_eq!(iso_to_ms(&iso), Some(ms));
        assert!(iso_to_ms("not-a-date").is_none());
    }

    #[test]
    fn local_key_alias_mapping() {
        assert_eq!(local_key_for_prefix("polaris.themes"), "ui-themes:");
        assert_eq!(local_key_for_prefix("polaris.providers"), "polaris.providers");
        assert_eq!(local_key_for_prefix("memory"), "memory");
    }

    #[test]
    fn base64_url_decode_jwt_payload() {
        // {"exp":123} 的 base64url
        let decoded = base64_url_decode("eyJleHAiOjEyM30").unwrap();
        let v: Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(v["exp"], 123);
        assert!(base64_url_decode("!!!").is_err());
    }

    #[test]
    fn strip_provider_keys_clears_credentials_but_keeps_shape() {
        let bundle = json!([
            { "id": "p1", "apiKey": "sk-secret", "model": "m" },
            { "id": "g1", "members": [ { "profileId": "p1", "keys": [ { "id": "k1", "key": "sk-a", "enabled": true } ] } ] }
        ]);
        let stripped = strip_provider_keys(bundle.clone(), false);
        assert_eq!(stripped[0]["apiKey"], "", "include_keys=false 时 apiKey 置空");
        assert_eq!(stripped[1]["members"][0]["keys"][0]["key"], "", "keys 池同口径置空");
        assert_eq!(stripped[1]["members"][0]["keys"][0]["id"], "k1", "结构保留");
        assert_eq!(stripped[0]["id"], "p1");
        // include_keys=true 原样
        assert_eq!(strip_provider_keys(bundle.clone(), true)[0]["apiKey"], "sk-secret");
    }
}
