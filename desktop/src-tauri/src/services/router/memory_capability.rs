//! cap.memory —— 长期记忆能力（docs/global-memory-kv-sync-spec.md §5）
//!
//! 业务核在 [`crate::services::memory`]（数据模型、近似去重、检索、跨端合并、提示词组装）；
//! 本文件只做动作协议转发：`Source`/权限/审计由 RouterBus dispatch 统一把关，写操作的
//! 域审计与业务写同事务（经 `Storage::kv_apply`）。
//!
//! # 动作协议（payload 统一 `{ "action": ... }`）
//!
//! - `getConfig`  `{ "action": "getConfig" }` → `{ config }`
//! - `setConfig`  `{ "action": "setConfig", "enabled?", "injectLimit?", "staticBudget?", "dynamicBudget?" }` → `{ config }`
//! - `list`       `{ "action": "list", "scope?", "kind?", "includeDeleted?", "includeSecrets?", "limit?" }` → `{ items, count }`
//! - `get`        `{ "action": "get", "id" }` → `{ item }`
//! - `save`       `{ "action": "save", "text", "kind?", "scope?", "entities?", "confidence?", "reason?", "pinned?" }`
//!                → `{ id, action: "created"|"updated", item }`
//! - `update`     `{ "action": "update", "id", "text?", "kind?", "entities?", "pinned?", "status?" }` → `{ item }`
//! - `forget`     `{ "action": "forget", "id" }` → `{ ok: true, item }`（软删，条目作为墓碑保留）
//! - `recall`     `{ "action": "recall", "query", "limit?" }` → `{ items }`
//! - `merge`      `{ "action": "merge", "items": [..] }` → `{ applied, skipped, rejected, items }`
//! - `clear`      `{ "action": "clear", "scope?" }` → `{ count }`
//!
//! 红线：`kind === 'secret'` 永不注入提示词、永不出端——`recall` 与 `merge` 的返回集不含 secret，
//! 远端来的 secret 在 `merge` 中一律拒绝。

use crate::contracts::{
    standard_describe, unsupported_action, Capability, CapabilityId, Context, Value,
};
use crate::services::memory;

/// cap.memory —— 长期记忆能力
pub struct MemoryCapability;

const ACTIONS: &[&str] = &[
    "getConfig",
    "setConfig",
    "list",
    "get",
    "save",
    "update",
    "forget",
    "recall",
    "merge",
    "clear",
];

fn opt_str(params: &Value, name: &str) -> Option<String> {
    params
        .get(name)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn opt_bool(params: &Value, name: &str) -> bool {
    params.get(name).and_then(|v| v.as_bool()).unwrap_or(false)
}

fn opt_u64(params: &Value, name: &str) -> Option<u64> {
    params.get(name).and_then(|v| v.as_u64())
}

fn opt_f64(params: &Value, name: &str) -> Option<f64> {
    params.get(name).and_then(|v| v.as_f64())
}

fn opt_entities(params: &Value) -> Vec<String> {
    params
        .get("entities")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|e| e.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

impl MemoryCapability {
    fn do_get_config(ctx: &dyn Context) -> Result<Value, String> {
        let config = memory::load_config(ctx.storage()?);
        Ok(serde_json::json!({ "config": config }))
    }

    fn do_set_config(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let storage = ctx.storage()?;
        let mut config = memory::load_config(storage);
        if let Some(v) = params.get("enabled").and_then(|v| v.as_bool()) {
            config.enabled = v;
        }
        if let Some(v) = opt_u64(params, "injectLimit") {
            config.inject_limit = v;
        }
        if let Some(v) = opt_u64(params, "staticBudget") {
            config.static_budget = v;
        }
        if let Some(v) = opt_u64(params, "dynamicBudget") {
            config.dynamic_budget = v;
        }
        let config = memory::save_config(storage, ctx.source(), config)?;
        Ok(serde_json::json!({ "config": config }))
    }

    fn do_list(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let scope = opt_str(params, "scope");
        let kind = opt_str(params, "kind").map(|k| memory::normalize_kind(&k));
        let include_deleted = opt_bool(params, "includeDeleted");
        let include_secrets = opt_bool(params, "includeSecrets");
        let limit = opt_u64(params, "limit").unwrap_or(500).clamp(1, 5000) as usize;
        let mut items: Vec<memory::MemoryItem> = memory::load_all(ctx.storage()?)?
            .into_iter()
            .filter(|it| include_deleted || it.deleted_at.is_none())
            .filter(|it| include_secrets || it.kind != "secret")
            .filter(|it| scope.as_deref().is_none_or(|s| it.scope == s))
            .filter(|it| kind.as_deref().is_none_or(|k| it.kind == k))
            .collect();
        items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
        let count = items.len();
        items.truncate(limit);
        Ok(serde_json::json!({ "items": items, "count": count }))
    }

    fn do_get(ctx: &dyn Context, id: &str) -> Result<Value, String> {
        let item = memory::get(ctx.storage()?, id)?.ok_or_else(|| format!("记忆不存在: {id}"))?;
        Ok(serde_json::json!({ "item": item }))
    }

    fn do_save(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let req = memory::SaveRequest {
            text: opt_str(params, "text").ok_or_else(|| "save 需要 text 参数".to_string())?,
            kind: opt_str(params, "kind"),
            scope: opt_str(params, "scope"),
            entities: opt_entities(params),
            confidence: opt_f64(params, "confidence"),
            reason: opt_str(params, "reason"),
            pinned: opt_bool(params, "pinned"),
        };
        let out = memory::save(ctx.storage()?, ctx.source(), req)?;
        Ok(serde_json::json!({ "id": out.item.id, "action": out.action, "item": out.item }))
    }

    fn do_update(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let id = opt_str(params, "id").ok_or_else(|| "update 需要 id 参数".to_string())?;
        let patch = memory::UpdateRequest {
            text: opt_str(params, "text"),
            kind: opt_str(params, "kind"),
            entities: params.get("entities").and_then(|v| v.as_array()).map(|_| opt_entities(params)),
            pinned: params.get("pinned").and_then(|v| v.as_bool()),
            status: opt_str(params, "status"),
        };
        let item = memory::update(ctx.storage()?, ctx.source(), &id, patch)?;
        Ok(serde_json::json!({ "item": item }))
    }

    fn do_forget(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let id = opt_str(params, "id").ok_or_else(|| "forget 需要 id 参数".to_string())?;
        let item = memory::forget(ctx.storage()?, ctx.source(), &id)?;
        Ok(serde_json::json!({ "ok": true, "item": item }))
    }

    fn do_recall(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let query = opt_str(params, "query").unwrap_or_default();
        let limit = opt_u64(params, "limit").unwrap_or(8);
        let items = memory::recall(ctx.storage()?, &query, limit as usize)?;
        Ok(serde_json::json!({ "items": items }))
    }

    fn do_merge(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let remote = params
            .get("items")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "merge 需要 items 数组参数".to_string())?;
        if remote.len() > 8000 {
            return Err("merge 单批最多 8000 条".into());
        }
        let out = memory::merge(ctx.storage()?, ctx.source(), remote)?;
        Ok(serde_json::json!({
            "applied": out.applied,
            "skipped": out.skipped,
            "rejected": out.rejected,
            "items": out.items,
        }))
    }

    fn do_clear(ctx: &dyn Context, params: &Value) -> Result<Value, String> {
        let count = memory::clear(ctx.storage()?, ctx.source(), opt_str(params, "scope").as_deref())?;
        Ok(serde_json::json!({ "count": count }))
    }
}

impl Capability for MemoryCapability {
    fn id(&self) -> CapabilityId {
        CapabilityId("cap.memory".into())
    }

    fn describe(&self) -> Value {
        standard_describe(
            "cap.memory",
            "长期记忆",
            "长期记忆：跨会话记住用户的偏好、规则、画像与关键事实（get/list/save/update/forget/recall/merge/clear/getConfig/setConfig）。save 会做近似去重；forget 为软删；recall 按关键词检索；kind=secret 的条目永不注入提示词、永不出端",
            Some("数据落 <DataRoot>/stores/kv.db 的 memory.* 前缀；关闭注入（setConfig enabled=false）不清空已有记忆"),
            serde_json::json!({
                "getConfig": { "params": {}, "returns": "{ config: { enabled, injectLimit, staticBudget, dynamicBudget } }" },
                "setConfig": { "params": { "enabled?": "boolean", "injectLimit?": "number", "staticBudget?": "number", "dynamicBudget?": "number" }, "returns": "{ config }" },
                "list": { "params": { "scope?": "string", "kind?": "rule|profile|preference|fact|episode|secret", "includeDeleted?": "boolean", "includeSecrets?": "boolean", "limit?": "number" }, "returns": "{ items: MemoryItem[], count: number }" },
                "get": { "params": { "id": "string（必填）" }, "returns": "{ item: MemoryItem }" },
                "save": { "params": { "text": "string（必填，≤500 字）", "kind?": "string（缺省 fact）", "scope?": "string（缺省 global）", "entities?": "string[]", "confidence?": "number 0..1", "reason?": "string", "pinned?": "boolean" }, "returns": "{ id, action: created|updated, item }" },
                "update": { "params": { "id": "string（必填）", "text?": "string", "kind?": "string", "entities?": "string[]", "pinned?": "boolean", "status?": "active|superseded|archived|pending" }, "returns": "{ item }" },
                "forget": { "params": { "id": "string（必填）" }, "returns": "{ ok: true, item }" },
                "recall": { "params": { "query": "string", "limit?": "number（缺省 8）" }, "returns": "{ items: MemoryItem[] }" },
                "merge": { "params": { "items": "MemoryItem[]（远端条目，≤8000）" }, "returns": "{ applied, skipped, rejected, items }" },
                "clear": { "params": { "scope?": "string（缺省 global）" }, "returns": "{ count }" }
            }),
        )
    }

    fn invoke(&self, params: Value, ctx: &dyn Context) -> Result<Value, String> {
        let action = params
            .get("action")
            .and_then(|a| a.as_str())
            .ok_or_else(|| "cap.memory 需要 action 参数".to_string())?;
        match action {
            "getConfig" => Self::do_get_config(ctx),
            "setConfig" => Self::do_set_config(ctx, &params),
            "list" => Self::do_list(ctx, &params),
            "get" => Self::do_get(ctx, &opt_str(&params, "id").ok_or_else(|| "get 需要 id 参数".to_string())?),
            "save" => Self::do_save(ctx, &params),
            "update" => Self::do_update(ctx, &params),
            "forget" => Self::do_forget(ctx, &params),
            "recall" => Self::do_recall(ctx, &params),
            // `import` 是 `merge` 的别名：导入即按时间戳确定性合并，不做整库覆盖
            "merge" | "import" => Self::do_merge(ctx, &params),
            "clear" => Self::do_clear(ctx, &params),
            other => Err(unsupported_action("cap.memory", other, ACTIONS)),
        }
    }

    fn dependencies(&self) -> Vec<CapabilityId> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::{Source, Storage};
    use crate::services::storage::SqliteStorage;
    use std::sync::Arc;

    /// 提供真实临时 SqliteStorage 的测试 Context
    struct TestCtx {
        storage: Arc<SqliteStorage>,
        caller: crate::contracts::PluginId,
    }
    impl Context for TestCtx {
        fn resolve_cap(&self, _id: &CapabilityId) -> Result<Value, String> {
            Err("not implemented".into())
        }
        fn storage(&self) -> Result<&dyn Storage, String> {
            Ok(self.storage.as_ref())
        }
        fn check_permission(
            &self,
            _req: &crate::contracts::PermissionRequest,
        ) -> Result<crate::contracts::PermissionVerdict, String> {
            Ok(crate::contracts::PermissionVerdict::Allow)
        }
        fn source(&self) -> &Source {
            static S: Source = Source::Bootstrap;
            &S
        }
        fn caller_id(&self) -> &crate::contracts::PluginId {
            &self.caller
        }
        fn plugin_config(&self) -> Result<Value, String> {
            Ok(Value::Null)
        }
    }

    fn make_ctx() -> TestCtx {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let tmp = std::env::temp_dir().join(format!(
            "polaris-test-memory-cap-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        TestCtx {
            storage: Arc::new(SqliteStorage::new(&tmp).unwrap()),
            caller: crate::contracts::PluginId("cap.memory".into()),
        }
    }

    fn call(cap: &MemoryCapability, ctx: &TestCtx, params: Value) -> Result<Value, String> {
        cap.invoke(params, ctx)
    }

    #[test]
    fn describe_contract_is_valid() {
        let problems = crate::contracts::validate_describe("cap.memory", &MemoryCapability.describe());
        assert!(problems.is_empty(), "cap.memory describe 契约违例: {problems:?}");
    }

    #[test]
    fn save_recall_forget_roundtrip() {
        let cap = MemoryCapability;
        let ctx = make_ctx();
        let saved = call(&cap, &ctx, serde_json::json!({
            "action": "save", "text": "部署脚本在 scripts/deploy.ps1", "kind": "fact", "reason": "用户告知"
        }))
        .unwrap();
        assert_eq!(saved["action"], "created");
        let id = saved["id"].as_str().unwrap().to_string();

        let hits = call(&cap, &ctx, serde_json::json!({ "action": "recall", "query": "deploy" })).unwrap();
        assert_eq!(hits["items"].as_array().unwrap().len(), 1);

        let listed = call(&cap, &ctx, serde_json::json!({ "action": "list" })).unwrap();
        assert_eq!(listed["count"], 1);

        let gone = call(&cap, &ctx, serde_json::json!({ "action": "forget", "id": id })).unwrap();
        assert_eq!(gone["ok"], true);
        let listed = call(&cap, &ctx, serde_json::json!({ "action": "list" })).unwrap();
        assert_eq!(listed["count"], 0, "已遗忘的条目默认不列出");
        let listed = call(&cap, &ctx, serde_json::json!({ "action": "list", "includeDeleted": true })).unwrap();
        assert_eq!(listed["count"], 1, "带 includeDeleted 可见墓碑");
    }

    #[test]
    fn secrets_are_hidden_by_default_and_never_recallable() {
        let cap = MemoryCapability;
        let ctx = make_ctx();
        call(&cap, &ctx, serde_json::json!({ "action": "save", "text": "门禁密码 1234", "kind": "secret" })).unwrap();
        assert!(call(&cap, &ctx, serde_json::json!({ "action": "recall", "query": "密码" })).unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(call(&cap, &ctx, serde_json::json!({ "action": "list" })).unwrap()["count"], 0);
        assert_eq!(
            call(&cap, &ctx, serde_json::json!({ "action": "list", "includeSecrets": true })).unwrap()["count"],
            1,
            "仅显式 includeSecrets 才可见"
        );
    }

    #[test]
    fn merge_returns_syncable_set_and_rejects_remote_secret() {
        let cap = MemoryCapability;
        let ctx = make_ctx();
        let local = call(&cap, &ctx, serde_json::json!({ "action": "save", "text": "本地事实", "kind": "fact" })).unwrap();
        let out = call(
            &cap,
            &ctx,
            serde_json::json!({
                "action": "merge",
                "items": [
                    { "id": "remote-1", "kind": "preference", "text": "回复要简短", "updatedAt": 1 },
                    { "id": "remote-2", "kind": "secret", "text": "远端凭据", "updatedAt": 2 }
                ]
            }),
        )
        .unwrap();
        assert_eq!(out["applied"], 1);
        assert_eq!(out["rejected"], 1, "远端 secret 被拒绝");
        let ids: Vec<&str> = out["items"].as_array().unwrap().iter().map(|i| i["id"].as_str().unwrap()).collect();
        assert!(ids.contains(&"remote-1"));
        assert!(ids.contains(&local["id"].as_str().unwrap()), "返回集包含本地可出端条目");
        assert!(!ids.contains(&"remote-2"));
    }

    #[test]
    fn config_roundtrip_and_validation() {
        let cap = MemoryCapability;
        let ctx = make_ctx();
        let cfg = call(&cap, &ctx, serde_json::json!({ "action": "getConfig" })).unwrap();
        assert_eq!(cfg["config"]["enabled"], true, "缺省开启");
        let cfg = call(&cap, &ctx, serde_json::json!({ "action": "setConfig", "enabled": false, "injectLimit": 1000 })).unwrap();
        assert_eq!(cfg["config"]["enabled"], false);
        assert_eq!(cfg["config"]["injectLimit"], 1000);
        let cfg = call(&cap, &ctx, serde_json::json!({ "action": "getConfig" })).unwrap();
        assert_eq!(cfg["config"]["enabled"], false, "配置已落盘");

        assert!(call(&cap, &ctx, serde_json::json!({ "action": "save", "text": "   " })).is_err());
        assert!(call(&cap, &ctx, serde_json::json!({ "action": "update", "id": "nope", "text": "x" })).is_err());
        assert!(call(&cap, &ctx, serde_json::json!({ "action": "merge", "items": "nope" })).is_err());
        let err = call(&cap, &ctx, serde_json::json!({ "action": "explode" })).unwrap_err();
        assert!(err.contains("merge") && err.contains("cap.help show target=cap.memory"), "自纠文案: {err}");
    }
}
