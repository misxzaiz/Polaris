//! cap.kv —— 第一个真实能力（经契约 Storage 读写）
//!
//! 对应 `dev/docs/sky/step3-dispatch.md` 阶段 C/P2：把 demo（cap.echo）换成
//! 第一个真实 capability，验证 dispatch 全链路 + `ctx.storage()` 在真实业务上跑通。
//!
//! # 动作协议（payload 统一 `{ "action": ... }`）
//!
//! - `get`   `{ "action": "get", "key": "k" }`         → `{ "value": <V> | null }`
//! - `set`   `{ "action": "set", "key": "k", "value": V }` → `{ "id": "k" }`
//! - `delete` `{ "action": "delete", "key": "k" }`     → `{ "deleted": true }`（留墓碑）
//! - `list`  `{ "action": "list", "prefix"?: "p." }`  → `{ "keys": [...] }`
//!
//! KV v2（docs/global-memory-kv-sync-spec.md §4，2026-12）——同步所需的增量与批量面：
//!
//! - `scan`   `{ "action": "scan", "prefix"?, "since"?: ms }`
//!   → `{ "changes": [{ key, updatedAt, deletedAt|null }], "serverTime": ms }`
//!   （`since` 缺省 0 = 全量，含迁移前的历史数据；按 updatedAt 升序）
//! - `getMany` `{ "action": "getMany", "keys": ["a","b"] }` → `{ "values": { "a": V|null, ... } }`
//! - `apply`  `{ "action": "apply", "items": [{ key, value, updatedAt }],
//!              "deletes": [{ key, deletedAt }] }`
//!   → `{ "applied": n, "skipped": n, "deleted": n }`（时间戳裁决：严格大于才覆盖；
//!   单事务 + 单条审计 `kv.apply`，供同步回放使用）
//!
//! 底层：经 `ctx.storage()` 访问契约 `Storage`（接线为 SqliteStorage，domain=`kv`），
//! 数据落在 `<DataRoot>/stores/kv.db`。`Source`/权限/审计由 RouterBus dispatch 统一把关。

use crate::contracts::{
    AuditEntry, Capability, CapabilityId, Context, Id, Item, KvChange, KvRecord,
    standard_describe, unsupported_action, Value,
};

/// `list` / `scan` 单次返回上限（防把整库灌进一次 dispatch）
const MAX_LIST_KEYS: usize = 5000;
/// `apply` 单批上限与单键体积上限
const MAX_APPLY_ITEMS: usize = 2000;
const MAX_KEY_LEN: usize = 512;
const MAX_VALUE_BYTES: usize = 1024 * 1024;

/// cap.kv —— 键值存储能力（真实业务，非 demo）
pub struct KvCapability;

const DOMAIN: &str = "kv";
const ACTIONS: &[&str] = &["get", "set", "delete", "list", "scan", "getMany", "apply"];

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 读可选字符串参数并校验长度
fn opt_string(params: &Value, name: &str) -> Result<Option<String>, String> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.len() <= MAX_KEY_LEN => Ok(Some(s.clone())),
        Some(_) => Err(format!("{} 须为字符串（≤ {} 字节）", name, MAX_KEY_LEN)),
    }
}

/// 读可选非负整数参数（毫秒时间戳等）
fn opt_u64(params: &Value, name: &str) -> Result<Option<u64>, String> {
    match params.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n
            .as_u64()
            .map(Some)
            .ok_or_else(|| format!("{} 须为非负整数", name)),
        Some(_) => Err(format!("{} 须为非负整数", name)),
    }
}

impl KvCapability {
    fn do_get(ctx: &dyn Context, key: &str) -> Result<Value, String> {
        let storage = ctx.storage()?;
        match storage.load(DOMAIN, &Id(key.to_string())) {
            Ok(item) => Ok(serde_json::json!({ "value": item.data })),
            Err(e) if e.contains("不存在") => Ok(serde_json::json!({ "value": Value::Null })),
            Err(e) => Err(e),
        }
    }

    /// 构造域审计条目（第五步阶段 D：业务写与审计同库同事务）
    fn audit_entry(ctx: &dyn Context, action: &str) -> AuditEntry {
        AuditEntry {
            timestamp_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            capability: CapabilityId("cap.kv".into()),
            source: ctx.source().clone(),
            action: action.to_string(),
            // 哈希链由 FileAuditSink（Bootstrap 直管）维护；domain_audit 是域内轨迹
            prev_hash: String::new(),
            detail: None,
            duration_ms: None,
        }
    }

    /// 事务写：业务写 + 域审计同库同事务
    fn do_set(ctx: &dyn Context, key: &str, value: Value) -> Result<Value, String> {
        let storage = ctx.storage()?;
        let item = Item {
            id: Id(key.to_string()),
            data: value,
        };
        let mut txn = storage.begin().map_err(|e| format!("cap.kv 开启事务失败: {}", e))?;
        txn.store(DOMAIN, &item)
            .map_err(|e| format!("cap.kv 写入失败: {}", e))?;
        txn.append_audit(DOMAIN, &Self::audit_entry(ctx, "kv.set"))
            .map_err(|e| format!("cap.kv 审计写入失败: {}", e))?;
        txn.commit().map_err(|e| format!("cap.kv 事务提交失败: {}", e))?;
        Ok(serde_json::json!({ "id": item.id.0 }))
    }

    /// 事务删：业务删 + 域审计同库同事务
    fn do_delete(ctx: &dyn Context, key: &str) -> Result<Value, String> {
        let storage = ctx.storage()?;
        let mut txn = storage.begin().map_err(|e| format!("cap.kv 开启事务失败: {}", e))?;
        txn.delete(DOMAIN, &Id(key.to_string()))
            .map_err(|e| format!("cap.kv 删除失败: {}", e))?;
        txn.append_audit(DOMAIN, &Self::audit_entry(ctx, "kv.delete"))
            .map_err(|e| format!("cap.kv 审计写入失败: {}", e))?;
        txn.commit().map_err(|e| format!("cap.kv 事务提交失败: {}", e))?;
        Ok(serde_json::json!({ "deleted": true }))
    }

    /// 列键。带 `prefix` 时只列该前缀（前缀范围匹配，不把 `_`/`%` 当通配符）；
    /// 不带 prefix 保持旧行为（全量键），但受 `MAX_LIST_KEYS` 上限约束。
    fn do_list(ctx: &dyn Context, prefix: Option<&str>) -> Result<Value, String> {
        let storage = ctx.storage()?;
        let changes = storage.kv_scan(DOMAIN, prefix.unwrap_or(""), 0, MAX_LIST_KEYS)?;
        let keys: Vec<String> = changes
            .into_iter()
            .filter(|c| c.deleted_at.is_none())
            .map(|c| c.key)
            .collect();
        Ok(serde_json::json!({ "keys": keys }))
    }

    /// 变更流（KV v2）：活键与墓碑，按 updatedAt 升序
    fn do_scan(ctx: &dyn Context, prefix: Option<&str>, since: u64) -> Result<Value, String> {
        let storage = ctx.storage()?;
        let changes = storage.kv_scan(DOMAIN, prefix.unwrap_or(""), since, MAX_LIST_KEYS)?;
        let changes: Vec<Value> = changes
            .into_iter()
            .map(|c| {
                serde_json::json!({
                    "key": c.key,
                    "updatedAt": c.updated_at,
                    "deletedAt": c.deleted_at,
                })
            })
            .collect();
        Ok(serde_json::json!({ "changes": changes, "serverTime": now_ms() }))
    }

    /// 批量读（KV v2）：顺序与入参一致，不存在/已删为 null
    fn do_get_many(ctx: &dyn Context, keys: &[String]) -> Result<Value, String> {
        if keys.len() > MAX_APPLY_ITEMS {
            return Err(format!("keys 单批最多 {} 个", MAX_APPLY_ITEMS));
        }
        let storage = ctx.storage()?;
        let found = storage.kv_get_many(DOMAIN, keys)?;
        let mut values = serde_json::Map::with_capacity(keys.len());
        for (key, rec) in keys.iter().zip(found.into_iter()) {
            values.insert(key.clone(), rec.map(|r| r.value).unwrap_or(Value::Null));
        }
        Ok(serde_json::json!({ "values": Value::Object(values) }))
    }

    /// 批量应用远端变更（KV v2）：时间戳裁决的后写者胜，单事务 + 单条审计
    fn do_apply(
        ctx: &dyn Context,
        records: Vec<KvRecord>,
        deletes: Vec<KvChange>,
    ) -> Result<Value, String> {
        if records.len() + deletes.len() > MAX_APPLY_ITEMS {
            return Err(format!(
                "apply 单批最多 {} 条（items + deletes）",
                MAX_APPLY_ITEMS
            ));
        }
        if records.is_empty() && deletes.is_empty() {
            return Ok(serde_json::json!({ "applied": 0, "skipped": 0, "deleted": 0 }));
        }
        let storage = ctx.storage()?;
        let mut audit = Self::audit_entry(ctx, "kv.apply");
        audit.detail = Some(format!(
            "records={} deletes={}",
            records.len(),
            deletes.len()
        ));
        let stats = storage.kv_apply(DOMAIN, &records, &deletes, &audit)?;
        Ok(serde_json::json!({
            "applied": stats.applied,
            "skipped": stats.skipped,
            "deleted": stats.deleted,
        }))
    }

    /// 解析 `apply.items`：`[{ key, value, updatedAt }]`
    fn parse_records(params: &Value) -> Result<Vec<KvRecord>, String> {
        let raw = match params.get("items") {
            None | Some(Value::Null) => return Ok(Vec::new()),
            Some(Value::Array(a)) => a,
            Some(_) => return Err("apply 的 items 须为数组".into()),
        };
        raw.iter()
            .map(|it| {
                let obj = it
                    .as_object()
                    .ok_or_else(|| "apply.items 每项须为对象 { key, value, updatedAt }".to_string())?;
                let key = obj
                    .get("key")
                    .and_then(|k| k.as_str())
                    .filter(|k| !k.is_empty() && k.len() <= MAX_KEY_LEN)
                    .ok_or_else(|| format!("apply.items 的 key 须为 1..={} 字节的字符串", MAX_KEY_LEN))?;
                let updated_at = obj
                    .get("updatedAt")
                    .and_then(|t| t.as_u64())
                    .ok_or_else(|| format!("apply.items[{}] 缺 updatedAt（毫秒时间戳）", key))?;
                let value = obj.get("value").cloned().unwrap_or(Value::Null);
                let size = serde_json::to_string(&value)
                    .map(|s| s.len())
                    .unwrap_or(usize::MAX);
                if size > MAX_VALUE_BYTES {
                    return Err(format!("apply.items[{}] 超过单键体积上限", key));
                }
                Ok(KvRecord {
                    key: key.to_string(),
                    value,
                    updated_at,
                })
            })
            .collect()
    }

    /// 解析 `apply.deletes`：`[{ key, deletedAt }]`
    fn parse_deletes(params: &Value) -> Result<Vec<KvChange>, String> {
        let raw = match params.get("deletes") {
            None | Some(Value::Null) => return Ok(Vec::new()),
            Some(Value::Array(a)) => a,
            Some(_) => return Err("apply 的 deletes 须为数组".into()),
        };
        raw.iter()
            .map(|it| {
                let obj = it
                    .as_object()
                    .ok_or_else(|| "apply.deletes 每项须为对象 { key, deletedAt }".to_string())?;
                let key = obj
                    .get("key")
                    .and_then(|k| k.as_str())
                    .filter(|k| !k.is_empty() && k.len() <= MAX_KEY_LEN)
                    .ok_or_else(|| format!("apply.deletes 的 key 须为 1..={} 字节的字符串", MAX_KEY_LEN))?;
                let deleted_at = obj
                    .get("deletedAt")
                    .and_then(|t| t.as_u64())
                    .ok_or_else(|| format!("apply.deletes[{}] 缺 deletedAt（毫秒时间戳）", key))?;
                Ok(KvChange {
                    key: key.to_string(),
                    updated_at: deleted_at,
                    deleted_at: Some(deleted_at),
                })
            })
            .collect()
    }
}

impl Capability for KvCapability {
    fn id(&self) -> CapabilityId {
        CapabilityId("cap.kv".into())
    }

    fn describe(&self) -> Value {
        // describe 一律经 standard_describe 构造（contracts 单一事实来源，顶层键不手拼）。
        // 2026-10-25 审计修正：delete 实际返回 { deleted: true }（do_delete），
        // 旧 describe 写 { ok: true } 会误导 AI 误判结果；set 的 value 实现可省略
        //（缺省 null），describe 以 ? 后缀标注可选并注明缺省值。
        standard_describe(
            "cap.kv",
            "键值存储",
            "键值存储：数据根内持久化 KV（get/set/delete/list/scan/getMany/apply），写操作与域审计同库同事务；键名请带归属前缀（如 <插件id>.<键>，核心用 polaris.），删除留墓碑",
            Some("数据落 <DataRoot>/stores/kv.db（SqliteStorage，domain=kv）；get 不存在的键不报错，返回 value:null；updatedAt 为毫秒时间戳，0 表示迁移前的历史数据"),
            serde_json::json!({
                "get": { "params": { "key": "string（必填）" }, "returns": "{ value: any | null }" },
                "set": { "params": { "key": "string（必填）", "value?": "any（可 JSON 序列化，缺省 null）" }, "returns": "{ id: string }" },
                "delete": { "params": { "key": "string（必填）" }, "returns": "{ deleted: true }" },
                "list": { "params": { "prefix?": "string（只列该前缀；缺省全量，上限 5000 键）" }, "returns": "{ keys: string[] }" },
                "scan": { "params": { "prefix?": "string", "since?": "number（毫秒时间戳，只取其后变更；缺省 0 = 全量含历史数据）" }, "returns": "{ changes: [{ key, updatedAt, deletedAt|null }], serverTime }" },
                "getMany": { "params": { "keys": "string[]（≤2000）" }, "returns": "{ values: { [key]: any | null } }" },
                "apply": { "params": { "items?": "[{ key, value, updatedAt }]", "deletes?": "[{ key, deletedAt }]" }, "returns": "{ applied: number, skipped: number, deleted: number }（时间戳严格大于才覆盖；单事务单审计）" }
            }),
        )
    }

    fn invoke(&self, params: Value, ctx: &dyn Context) -> Result<Value, String> {
        let action = params
            .get("action")
            .and_then(|a| a.as_str())
            .ok_or_else(|| "cap.kv 需要 action 参数（get/set/delete/list/scan/getMany/apply）".to_string())?;

        match action {
            "get" => {
                let key = params
                    .get("key")
                    .and_then(|k| k.as_str())
                    .ok_or_else(|| "get 需要 key 参数".to_string())?;
                Self::do_get(ctx, key)
            }
            "set" => {
                let key = params
                    .get("key")
                    .and_then(|k| k.as_str())
                    .ok_or_else(|| "set 需要 key 参数".to_string())?;
                let value = params.get("value").cloned().unwrap_or(Value::Null);
                Self::do_set(ctx, key, value)
            }
            "delete" => {
                let key = params
                    .get("key")
                    .and_then(|k| k.as_str())
                    .ok_or_else(|| "delete 需要 key 参数".to_string())?;
                Self::do_delete(ctx, key)
            }
            "list" => Self::do_list(ctx, opt_string(&params, "prefix")?.as_deref()),
            "scan" => Self::do_scan(
                ctx,
                opt_string(&params, "prefix")?.as_deref(),
                opt_u64(&params, "since")?.unwrap_or(0),
            ),
            "getMany" => {
                let keys: Vec<String> = match params.get("keys") {
                    Some(Value::Array(a)) => a
                        .iter()
                        .map(|k| {
                            k.as_str()
                                .filter(|s| !s.is_empty() && s.len() <= MAX_KEY_LEN)
                                .map(|s| s.to_string())
                                .ok_or_else(|| "getMany 的 keys 每项须为非空字符串".to_string())
                        })
                        .collect::<Result<_, _>>()?,
                    _ => return Err("getMany 需要 keys 数组参数".into()),
                };
                Self::do_get_many(ctx, &keys)
            }
            "apply" => {
                let records = Self::parse_records(&params)?;
                let deletes = Self::parse_deletes(&params)?;
                Self::do_apply(ctx, records, deletes)
            }
            // 错误即文档：未知动作附合法清单 + cap.help 自查入口（contracts::unsupported_action）
            other => Err(unsupported_action("cap.kv", other, ACTIONS)),
        }
    }

    fn dependencies(&self) -> Vec<CapabilityId> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::Storage;
    use crate::services::storage::SqliteStorage;
    use std::sync::Arc;

    /// 用临时目录建 SqliteStorage，构造一个提供 storage 的测试 Context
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
        fn source(&self) -> &crate::contracts::Source {
            static S: crate::contracts::Source = crate::contracts::Source::Bootstrap;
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
        let name = format!("polaris-kv-cap-test-{}", COUNTER.fetch_add(1, Ordering::SeqCst));
        let tmp = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let storage = Arc::new(SqliteStorage::new(&tmp).unwrap());
        TestCtx {
            storage,
            caller: crate::contracts::PluginId("cap.kv".into()),
        }
    }

    #[test]
    fn set_get_roundtrip() {
        let cap = KvCapability;
        let ctx = make_ctx();
        let set = cap
            .invoke(serde_json::json!({"action": "set", "key": "greeting", "value": "你好"}), &ctx)
            .unwrap();
        assert_eq!(set["id"], "greeting");

        let get = cap
            .invoke(serde_json::json!({"action": "get", "key": "greeting"}), &ctx)
            .unwrap();
        assert_eq!(get["value"], "你好");
    }

    #[test]
    fn get_missing_returns_null() {
        let cap = KvCapability;
        let ctx = make_ctx();
        let get = cap
            .invoke(serde_json::json!({"action": "get", "key": "nope"}), &ctx)
            .unwrap();
        assert_eq!(get["value"], Value::Null);
    }

    #[test]
    fn delete_removes() {
        let cap = KvCapability;
        let ctx = make_ctx();
        cap.invoke(serde_json::json!({"action": "set", "key": "k", "value": 1}), &ctx).unwrap();
        let del = cap.invoke(serde_json::json!({"action": "delete", "key": "k"}), &ctx).unwrap();
        assert_eq!(del["deleted"], true);
        let get = cap.invoke(serde_json::json!({"action": "get", "key": "k"}), &ctx).unwrap();
        assert_eq!(get["value"], Value::Null);
    }

    #[test]
    fn list_returns_keys() {
        let cap = KvCapability;
        let ctx = make_ctx();
        cap.invoke(serde_json::json!({"action": "set", "key": "a", "value": 1}), &ctx).unwrap();
        cap.invoke(serde_json::json!({"action": "set", "key": "b", "value": 2}), &ctx).unwrap();
        let list = cap.invoke(serde_json::json!({"action": "list"}), &ctx).unwrap();
        let keys: Vec<_> = list["keys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap()).collect();
        assert!(keys.contains(&"a"));
        assert!(keys.contains(&"b"));
    }

    #[test]
    fn set_and_delete_write_domain_audit() {
        // 第五步阶段 D：写路径与域审计同库同事务
        let cap = KvCapability;
        let ctx = make_ctx();
        cap.invoke(serde_json::json!({"action": "set", "key": "k", "value": 1}), &ctx).unwrap();
        cap.invoke(serde_json::json!({"action": "delete", "key": "k"}), &ctx).unwrap();
        assert_eq!(ctx.storage.audit_count("kv").unwrap(), 2, "set+delete 各应落一条域审计");
        // 读路径不落审计
        cap.invoke(serde_json::json!({"action": "get", "key": "k"}), &ctx).unwrap();
        assert_eq!(ctx.storage.audit_count("kv").unwrap(), 2);
    }

    #[test]
    fn missing_action_returns_err() {
        let cap = KvCapability;
        let ctx = make_ctx();
        let r = cap.invoke(serde_json::json!({}), &ctx);
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("action"));
    }

    #[test]
    fn unknown_action_returns_err() {
        let cap = KvCapability;
        let ctx = make_ctx();
        let r = cap.invoke(serde_json::json!({"action": "explode"}), &ctx);
        assert!(r.is_err());
        // 自纠文案：列出合法动作 + cap.help 指引（contracts::unsupported_action）
        let err = r.unwrap_err();
        assert!(err.contains("get, set, delete, list"), "应列合法动作: {err}");
        assert!(err.contains("cap.help show target=cap.kv"), "应附自查入口: {err}");
    }

    #[test]
    fn describe_contract() {
        // describe 契约校验（contracts::validate_describe）：顶层键白名单 + 每动作 params/returns 齐全
        let problems = crate::contracts::validate_describe("cap.kv", &KvCapability.describe());
        assert!(problems.is_empty(), "cap.kv describe 契约违例: {problems:?}");
        // 审计修正回归：delete 返回形状与实现（do_delete → { deleted: true }）一致
        let d = KvCapability.describe();
        assert_eq!(d["id"], "cap.kv");
        assert_eq!(d["name"], "键值存储");
        assert_eq!(d["actions"]["delete"]["returns"], "{ deleted: true }");
    }

    // ---- KV v2（docs/global-memory-kv-sync-spec.md §4）----

    #[test]
    fn list_with_prefix_filters_and_omits_deleted() {
        let cap = KvCapability;
        let ctx = make_ctx();
        for k in ["foo.a", "foo.b", "foobar", "bar"] {
            cap.invoke(serde_json::json!({"action": "set", "key": k, "value": 1}), &ctx)
                .unwrap();
        }
        cap.invoke(serde_json::json!({"action": "delete", "key": "foo.b"}), &ctx)
            .unwrap();
        let list = cap
            .invoke(serde_json::json!({"action": "list", "prefix": "foo."}), &ctx)
            .unwrap();
        assert_eq!(list["keys"], serde_json::json!(["foo.a"]), "前缀 foo. 不应命中 foobar，已删键不出现");
        // 旧形状兼容：不带 prefix 返回全量键
        let all = cap.invoke(serde_json::json!({"action": "list"}), &ctx).unwrap();
        let keys: Vec<&str> = all["keys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap()).collect();
        assert!(keys.contains(&"foobar") && keys.contains(&"bar") && !keys.contains(&"foo.b"));
    }

    #[test]
    fn scan_reports_live_changes_and_tombstones() {
        let cap = KvCapability;
        let ctx = make_ctx();
        cap.invoke(serde_json::json!({"action": "set", "key": "a", "value": 1}), &ctx).unwrap();
        cap.invoke(serde_json::json!({"action": "delete", "key": "a"}), &ctx).unwrap();
        cap.invoke(serde_json::json!({"action": "set", "key": "b", "value": 2}), &ctx).unwrap();
        let scan = cap.invoke(serde_json::json!({"action": "scan"}), &ctx).unwrap();
        let changes = scan["changes"].as_array().unwrap();
        assert_eq!(changes.len(), 2);
        assert!(changes.iter().any(|c| c["key"] == "a" && !c["deletedAt"].is_null()), "a 应为墓碑");
        assert!(changes.iter().any(|c| c["key"] == "b" && c["deletedAt"].is_null()), "b 应为活键");
        assert!(scan["serverTime"].as_u64().unwrap() > 0);
        // since 过滤：只取其后的变更
        let b_ts = changes.iter().find(|c| c["key"] == "b").unwrap()["updatedAt"].as_u64().unwrap();
        let later = cap
            .invoke(serde_json::json!({"action": "scan", "since": b_ts}), &ctx)
            .unwrap();
        assert!(later["changes"].as_array().unwrap().is_empty(), "严格大于：等于 since 的不返回");
    }

    #[test]
    fn get_many_preserves_order_and_nulls() {
        let cap = KvCapability;
        let ctx = make_ctx();
        cap.invoke(serde_json::json!({"action": "set", "key": "x", "value": "vx"}), &ctx).unwrap();
        let out = cap
            .invoke(serde_json::json!({"action": "getMany", "keys": ["missing", "x"]}), &ctx)
            .unwrap();
        assert_eq!(out["values"]["missing"], Value::Null);
        assert_eq!(out["values"]["x"], "vx");
        let r = cap.invoke(serde_json::json!({"action": "getMany"}), &ctx);
        assert!(r.is_err());
    }

    #[test]
    fn apply_is_lww_and_audits_once() {
        let cap = KvCapability;
        let ctx = make_ctx();
        let apply = |items: Value, deletes: Value| {
            cap.invoke(serde_json::json!({"action": "apply", "items": items, "deletes": deletes}), &ctx)
                .unwrap()
        };
        let s = apply(
            serde_json::json!([{ "key": "k", "value": "v1", "updatedAt": 100 }]),
            serde_json::json!([]),
        );
        assert_eq!((s["applied"].as_u64(), s["skipped"].as_u64()), (Some(1), Some(0)));
        // 更旧与相等的来者都跳过
        let s = apply(
            serde_json::json!([
                { "key": "k", "value": "old", "updatedAt": 99 },
                { "key": "k", "value": "same", "updatedAt": 100 }
            ]),
            serde_json::json!([]),
        );
        assert_eq!((s["applied"].as_u64(), s["skipped"].as_u64()), (Some(0), Some(2)));
        let got = cap.invoke(serde_json::json!({"action": "get", "key": "k"}), &ctx).unwrap();
        assert_eq!(got["value"], "v1");
        // 更新的墓碑删除本地键
        let s = apply(serde_json::json!([]), serde_json::json!([{ "key": "k", "deletedAt": 101 }]));
        assert_eq!(s["deleted"].as_u64(), Some(1));
        let got = cap.invoke(serde_json::json!({"action": "get", "key": "k"}), &ctx).unwrap();
        assert_eq!(got["value"], Value::Null);
        // 两批有变更各一条审计；全跳过的批不记审计
        assert_eq!(ctx.storage.audit_count("kv").unwrap(), 2);
        // 缺 updatedAt 的记录报错（自纠文案）
        let r = cap.invoke(
            serde_json::json!({"action": "apply", "items": [{ "key": "k", "value": 1 }]}),
            &ctx,
        );
        assert!(r.unwrap_err().contains("updatedAt"));
    }
}
