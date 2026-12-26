//! 跨端同步 Hub 端点（Desktop `polaris-web`，docs/global-memory-kv-sync-spec.md §6）。
//!
//! 鉴权：Polaris Link Bearer（`authorized_link_or_web`，与 `/api/companion/*` 同门）。
//! 形态与 Lite 对齐：Phone 的 `syncController` 指向 `hostType: 'desktop'` 时走这里的
//! `/api/sync/memory`（修复此前 404 断链）。
//!
//! - `GET  /api/sync/memory?since=` → `{ ok, serverTime, items }`（不含 secret；含墓碑条目）
//! - `POST /api/sync/memory` `{ items }` → 确定性合并后返回全集（与 Lite 同形）
//! - `GET  /api/sync/kv?prefix=&since=` → `{ ok, serverTime, prefix, changes, values }`
//! - `POST /api/sync/kv` `{ prefix, items, deletes, since }` → apply 后返回该前缀增量
//!
//! 红线：只放行 roam 档前缀（`memory` / `polaris.themes` / `polaris.providers` /
//! 用户在 `sync.kvPrefixes` 勾选的前缀）；设备态与凭据永不可经 Hub 导出。

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::services::memory as memory_service;
use crate::web::api::link::authorized_link_or_web;
use crate::AppState;

/// 单批条目上限（与 cap.memory merge 一致）
const MAX_MEMORY_ITEMS: usize = 8000;
/// `/api/sync/kv` 单批上限（与 cap.kv apply 一致）
const MAX_KV_ITEMS: usize = 2000;

#[derive(Deserialize)]
pub struct SyncMemoryQuery {
    since: Option<u64>,
}

#[derive(Deserialize)]
pub struct SyncKvQuery {
    prefix: Option<String>,
    since: Option<u64>,
}

#[derive(Deserialize)]
pub struct SyncKvBody {
    prefix: String,
    #[serde(default)]
    items: Vec<Value>,
    #[serde(default)]
    deletes: Vec<Value>,
    since: Option<u64>,
}

/// 统一响应类型：错误带状态码，成功为 Json（避免 `impl IntoResponse` 不透明类型分叉）
type SyncResponse = axum::response::Response;

fn err_json(status: StatusCode, code: &str, message: &str) -> SyncResponse {
    (status, Json(json!({ "ok": false, "error": message, "code": code }))).into_response()
}

fn ok_json(val: Value) -> SyncResponse {
    Json(val).into_response()
}

/// `GET /api/sync/memory?since=` —— 拉取可同步记忆（含墓碑，不含 secret）
pub async fn handle_sync_memory_get(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<SyncMemoryQuery>,
) -> SyncResponse {
    if !authorized_link_or_web(&state, &headers) {
        return err_json(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "需要 Link Bearer 或管理员 token");
    }
    let storage = state.storage.as_ref();
    let since = q.since.unwrap_or(0);
    let items: Vec<Value> = memory_service::load_all(storage)
        .unwrap_or_default()
        .into_iter()
        .filter(|it| memory_service::is_syncable(it))
        .filter(|it| {
            // 增量语义：updatedAt 或 deletedAt 任一晚于 since
            let ts = it.updated_at.max(it.deleted_at.unwrap_or(0));
            since == 0 || ts > since
        })
        .map(|it| serde_json::to_value(&it).unwrap_or(Value::Null))
        .filter(|v| !v.is_null())
        .collect();
    ok_json(json!({ "ok": true, "serverTime": memory_service::now_ms(), "items": items }))
}

/// `POST /api/sync/memory` —— 与远端条目确定性合并（拒绝远端 secret），返回全集
pub async fn handle_sync_memory_post(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> SyncResponse {
    if !authorized_link_or_web(&state, &headers) {
        return err_json(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "需要 Link Bearer 或管理员 token");
    }
    let Some(items) = body.get("items").and_then(|v| v.as_array()) else {
        return err_json(StatusCode::BAD_REQUEST, "BAD_REQUEST", "body 须为 { items: [...] }");
    };
    if items.len() > MAX_MEMORY_ITEMS {
        return err_json(StatusCode::PAYLOAD_TOO_LARGE, "TOO_MANY", "items 单批最多 8000 条");
    }
    let storage = state.storage.as_ref();
    match memory_service::merge(storage, &crate::contracts::Source::Remote { token: String::new() }, items) {
        Ok(out) => {
            let items: Vec<Value> = out
                .items
                .iter()
                .map(|it| serde_json::to_value(it).unwrap_or(Value::Null))
                .filter(|v| !v.is_null())
                .collect();
            ok_json(json!({
                "ok": true, "serverTime": memory_service::now_ms(), "items": items,
                "applied": out.applied, "skipped": out.skipped, "rejected": out.rejected
            }))
        }
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "MERGE_FAILED", &e),
    }
}

/// `GET /api/sync/kv?prefix=&since=` —— 该前缀的变更流与值
pub async fn handle_sync_kv_get(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<SyncKvQuery>,
) -> SyncResponse {
    if !authorized_link_or_web(&state, &headers) {
        return err_json(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "需要 Link Bearer 或管理员 token");
    }
    let prefix = q.prefix.unwrap_or_default();
    if let Err(msg) = ensure_roam_prefix(&state, &prefix) {
        return err_json(StatusCode::FORBIDDEN, "PREFIX_NOT_ALLOWED", &msg);
    }
    let since = q.since.unwrap_or(0);
    let storage = state.storage.as_ref();
    let (changes, values) = match sync_kv_snapshot(storage, &prefix, since) {
        Ok(v) => v,
        Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, "READ_FAILED", &e),
    };
    ok_json(json!({ "ok": true, "serverTime": memory_service::now_ms(), "prefix": prefix, "changes": changes, "values": values }))
}

/// `POST /api/sync/kv` —— 应用远端变更后返回该前缀 since 之后的增量（双向一步完成）
pub async fn handle_sync_kv_post(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<SyncKvBody>,
) -> SyncResponse {
    if !authorized_link_or_web(&state, &headers) {
        return err_json(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "需要 Link Bearer 或管理员 token");
    }
    if body.items.len() + body.deletes.len() > MAX_KV_ITEMS {
        return err_json(StatusCode::PAYLOAD_TOO_LARGE, "TOO_MANY", "items + deletes 单批最多 2000 条");
    }
    if let Err(msg) = ensure_roam_prefix(&state, &body.prefix) {
        return err_json(StatusCode::FORBIDDEN, "PREFIX_NOT_ALLOWED", &msg);
    }
    let storage = state.storage.as_ref();
    // 解析与裁决复用 cap.kv 的 apply 语义（严格大于才覆盖），但直接走存储层：
    // 远端回放不是本机插件行为，不该在审计里按条放大。
    let mut records = Vec::with_capacity(body.items.len());
    for raw in &body.items {
        match parse_kv_record(raw) {
            Ok(r) => records.push(r),
            Err(e) => return err_json(StatusCode::BAD_REQUEST, "BAD_ITEM", &e),
        }
    }
    let mut deletes = Vec::with_capacity(body.deletes.len());
    for raw in &body.deletes {
        match parse_kv_delete(raw) {
            Ok(d) => deletes.push(d),
            Err(e) => return err_json(StatusCode::BAD_REQUEST, "BAD_DELETE", &e),
        }
    }
    let audit = crate::contracts::AuditEntry {
        timestamp_ms: memory_service::now_ms(),
        capability: crate::contracts::CapabilityId("cap.kv".into()),
        source: crate::contracts::Source::Remote { token: String::new() },
        action: "kv.apply".into(),
        prev_hash: String::new(),
        detail: Some(format!("hub sync prefix={} items={} deletes={}", body.prefix, records.len(), deletes.len())),
        duration_ms: None,
    };
    let stats = match storage.kv_apply(memory_service::KV_DOMAIN, &records, &deletes, &audit) {
        Ok(s) => s,
        Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, "APPLY_FAILED", &e),
    };
    let (changes, values) = match sync_kv_snapshot(storage, &body.prefix, body.since.unwrap_or(0)) {
        Ok(v) => v,
        Err(e) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, "READ_FAILED", &e),
    };
    ok_json(json!({
        "ok": true, "serverTime": memory_service::now_ms(), "prefix": body.prefix,
        "changes": changes, "values": values,
        "applied": stats.applied, "skipped": stats.skipped, "deleted": stats.deleted
    }))
}

/// 校验前缀属于 roam 档：memory（别名 long-memory）+ 核心漫游前缀 + 用户勾选前缀
fn ensure_roam_prefix(state: &AppState, prefix: &str) -> Result<(), String> {
    let prefix = prefix.trim();
    let allowed = if prefix.is_empty() {
        false
    } else {
        let config = state.lock_config().map(|c| c.get().clone()).ok();
        match config {
            Some(cfg) => {
                let core = ["memory", "long-memory", "polaris.themes", "polaris.providers"];
                core.contains(&prefix) || cfg.sync.kv_prefixes.iter().any(|p| p == prefix)
            }
            None => ["memory", "long-memory"].contains(&prefix),
        }
    };
    if allowed {
        Ok(())
    } else {
        Err(format!(
            "前缀 {prefix:?} 不在漫游白名单（memory / polaris.themes / polaris.providers / 用户勾选的插件前缀）"
        ))
    }
}

/// 读取某前缀的变更流 + 活键值快照（供 GET 与 POST 响应共用）
fn sync_kv_snapshot(
    storage: &dyn crate::contracts::Storage,
    prefix: &str,
    since: u64,
) -> Result<(Vec<Value>, Value), String> {
    let changes: Vec<Value> = storage
        .kv_scan(memory_service::KV_DOMAIN, prefix, since, MAX_KV_ITEMS)?
        .into_iter()
        .map(|c| {
            json!({ "key": c.key, "updatedAt": c.updated_at, "deletedAt": c.deleted_at })
        })
        .collect();
    let live_keys: Vec<String> = storage
        .kv_scan(memory_service::KV_DOMAIN, prefix, 0, MAX_KV_ITEMS)?
        .into_iter()
        .filter(|c| c.deleted_at.is_none())
        .map(|c| c.key)
        .collect();
    let mut values = serde_json::Map::new();
    if !live_keys.is_empty() {
        for rec in storage.kv_get_many(memory_service::KV_DOMAIN, &live_keys)?.into_iter().flatten() {
            values.insert(rec.key, rec.value);
        }
    }
    Ok((changes, Value::Object(values)))
}

fn parse_kv_record(raw: &Value) -> Result<crate::contracts::KvRecord, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "items 每项须为 { key, value, updatedAt }".to_string())?;
    let key = obj
        .get("key")
        .and_then(|k| k.as_str())
        .filter(|k| !k.is_empty() && k.len() <= 512)
        .ok_or_else(|| "key 须为 1..=512 字节的字符串".to_string())?;
    let updated_at = obj
        .get("updatedAt")
        .and_then(|t| t.as_u64())
        .ok_or_else(|| format!("items[{key}] 缺 updatedAt（毫秒时间戳）"))?;
    Ok(crate::contracts::KvRecord {
        key: key.to_string(),
        value: obj.get("value").cloned().unwrap_or(Value::Null),
        updated_at,
    })
}

fn parse_kv_delete(raw: &Value) -> Result<crate::contracts::KvChange, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "deletes 每项须为 { key, deletedAt }".to_string())?;
    let key = obj
        .get("key")
        .and_then(|k| k.as_str())
        .filter(|k| !k.is_empty() && k.len() <= 512)
        .ok_or_else(|| "key 须为 1..=512 字节的字符串".to_string())?;
    let deleted_at = obj
        .get("deletedAt")
        .and_then(|t| t.as_u64())
        .ok_or_else(|| format!("deletes[{key}] 缺 deletedAt（毫秒时间戳）"))?;
    Ok(crate::contracts::KvChange {
        key: key.to_string(),
        updated_at: deleted_at,
        deleted_at: Some(deleted_at),
    })
}
