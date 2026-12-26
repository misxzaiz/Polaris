#![cfg(feature = "tauri-app")]

//! 云同步与长期记忆的 Tauri 命令层（薄壳）
//!
//! 业务在 `services::cloud_sync`（引擎）与 `services::memory` / `cap.memory`（记忆）。
//! 这里只做命令转发，供设置页「账号与同步」与「记忆管理」使用。

use crate::error::{AppError, Result};
use crate::services::{cloud_sync, memory};
use crate::AppState;
use serde_json::{json, Value};
use tauri::State;

/// 云同步状态（配置/登录/上次同步结果）
#[tauri::command]
pub fn cloud_sync_status(state: State<'_, AppState>) -> Result<Value> {
    let handle = state
        .cloud_sync
        .lock()
        .map_err(|_| AppError::ProcessError("云同步引擎锁失败".into()))?;
    let handle = handle.as_ref().ok_or_else(|| AppError::ProcessError("云同步引擎未装配".into()))?;
    Ok(serde_json::to_value(handle.status()).unwrap_or(Value::Null))
}

/// 邮箱密码登录（令牌由引擎独占写入 config）
#[tauri::command]
pub async fn cloud_sync_sign_in(
    state: State<'_, AppState>,
    email: String,
    password: String,
) -> Result<Value> {
    let status = with_engine(&state, move |h| {
        Box::pin(async move { h.sign_in(&email, &password).await })
    })
    .await?
    .map_err(AppError::ProcessError)?;
    Ok(serde_json::to_value(status).unwrap_or(Value::Null))
}

/// 登出（清令牌，不动本地数据）
#[tauri::command]
pub fn cloud_sync_sign_out(state: State<'_, AppState>) -> Result<Value> {
    let status = with_handle(&state, |h| h.sign_out())?;
    Ok(serde_json::to_value(status).unwrap_or(Value::Null))
}

/// 测试云连接与云表
#[tauri::command]
pub async fn cloud_sync_test(state: State<'_, AppState>) -> Result<String> {
    with_engine(&state, |h| Box::pin(async move { h.test().await }))
        .await?
        .map_err(AppError::ProcessError)
}

/// 立即同步一次（与后台循环同一入口）
#[tauri::command]
pub async fn cloud_sync_now(state: State<'_, AppState>) -> Result<Value> {
    let status = with_engine(&state, |h| {
        Box::pin(async move { Ok::<_, String>(h.sync_now().await) })
    })
    .await?
    .map_err(AppError::ProcessError)?;
    Ok(serde_json::to_value(status).unwrap_or(Value::Null))
}

fn with_handle<T>(
    state: &State<'_, AppState>,
    f: impl FnOnce(&cloud_sync::CloudSyncHandle) -> std::result::Result<T, String>,
) -> Result<T> {
    let guard = state
        .cloud_sync
        .lock()
        .map_err(|_| AppError::ProcessError("云同步引擎锁失败".into()))?;
    let handle = guard.as_ref().ok_or_else(|| AppError::ProcessError("云同步引擎未装配".into()))?;
    f(handle).map_err(AppError::ProcessError)
}

/// 跨 await 的引擎调用：锁内 clone 共享句柄（不持锁跨 await）。
/// 闭包返回 Box::pin 的 future，其 Output 为 `Result<T, String>`（引擎业务错误文案）；
/// `with_engine` 返回 `Result<Result<T, String>>`（外层是装配/锁错误）。
async fn with_engine<T>(
    state: &State<'_, AppState>,
    f: impl FnOnce(
        std::sync::Arc<cloud_sync::CloudSyncHandle>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = std::result::Result<T, String>> + Send>>,
) -> Result<std::result::Result<T, String>> {
    let handle = {
        let guard = state
            .cloud_sync
            .lock()
            .map_err(|_| AppError::ProcessError("云同步引擎锁失败".into()))?;
        guard
            .as_ref()
            .map(|h| h.clone_handle())
            .ok_or_else(|| AppError::ProcessError("云同步引擎未装配".into()))?
    };
    Ok(f(handle).await)
}

// ---------------------------------------------------------------------------
// 记忆管理（设置页「长期记忆」）
// ---------------------------------------------------------------------------

/// 读记忆列表（经 cap.memory 同一业务核；参数对齐其 list 动作）
#[tauri::command]
pub fn memory_list(
    _state: State<'_, AppState>,
    scope: Option<String>,
    kind: Option<String>,
    include_deleted: Option<bool>,
    include_secrets: Option<bool>,
    limit: Option<u64>,
) -> Result<Value> {
    let storage = memory::global_storage()
        .ok_or_else(|| AppError::ProcessError("存储未装配".into()))?;
    let now = memory::now_ms();
    let mut items: Vec<memory::MemoryItem> = memory::load_all(storage.as_ref()).map_err(AppError::ProcessError)?
        .into_iter()
        .filter(|it| include_deleted.unwrap_or(false) || it.deleted_at.is_none())
        .filter(|it| include_secrets.unwrap_or(false) || it.kind != "secret")
        .filter(|it| scope.as_deref().is_none_or(|s| it.scope == s))
        .filter(|it| kind.as_deref().is_none_or(|k| it.kind == memory::normalize_kind(k)))
        .filter(|it| it.status == "active" || include_deleted.unwrap_or(false))
        .collect();
    let _ = now;
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
    let count = items.len();
    let limit = limit.unwrap_or(500).clamp(1, 5000) as usize;
    items.truncate(limit);
    Ok(json!({ "items": items, "count": count }))
}

/// 写入 / 更新一条记忆（业务核做去重与墓碑语义）
#[tauri::command]
pub fn memory_save(
    _state: State<'_, AppState>,
    text: String,
    kind: Option<String>,
    scope: Option<String>,
    reason: Option<String>,
) -> Result<Value> {
    let storage = memory::global_storage()
        .ok_or_else(|| AppError::ProcessError("存储未装配".into()))?;
    let out = memory::save(
        storage.as_ref(),
        &crate::contracts::Source::Bootstrap,
        memory::SaveRequest {
            text,
            kind,
            scope,
            reason,
            ..Default::default()
        },
    )
    .map_err(AppError::ProcessError)?;
    Ok(serde_json::to_value(out).unwrap_or(Value::Null))
}

/// 遗忘一条记忆（软删）
#[tauri::command]
pub fn memory_forget(_state: State<'_, AppState>, id: String) -> Result<Value> {
    let storage = memory::global_storage()
        .ok_or_else(|| AppError::ProcessError("存储未装配".into()))?;
    let item = memory::forget(storage.as_ref(), &crate::contracts::Source::Bootstrap, &id).map_err(AppError::ProcessError)?;
    Ok(json!({ "ok": true, "item": item }))
}

/// 记忆开关与预算（读写同一份配置）
#[tauri::command]
pub fn memory_get_config(_state: State<'_, AppState>) -> Result<Value> {
    let storage = memory::global_storage()
        .ok_or_else(|| AppError::ProcessError("存储未装配".into()))?;
    Ok(serde_json::to_value(memory::load_config(storage.as_ref())).unwrap_or(Value::Null))
}

#[tauri::command]
pub fn memory_set_config(
    _state: State<'_, AppState>,
    enabled: Option<bool>,
    inject_limit: Option<u64>,
    static_budget: Option<u64>,
    dynamic_budget: Option<u64>,
) -> Result<Value> {
    let storage = memory::global_storage()
        .ok_or_else(|| AppError::ProcessError("存储未装配".into()))?;
    let mut config = memory::load_config(storage.as_ref());
    if let Some(v) = enabled {
        config.enabled = v;
    }
    if let Some(v) = inject_limit {
        config.inject_limit = v;
    }
    if let Some(v) = static_budget {
        config.static_budget = v;
    }
    if let Some(v) = dynamic_budget {
        config.dynamic_budget = v;
    }
    let config = memory::save_config(storage.as_ref(), &crate::contracts::Source::Bootstrap, config).map_err(AppError::ProcessError)?;
    Ok(serde_json::to_value(config).unwrap_or(Value::Null))
}
