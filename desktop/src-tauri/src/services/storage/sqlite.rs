//! 存储层：契约 `Storage`/`Transaction` 的 SQLite 实现（第二步 · 阶段 A）
//!
//! # 借 sky 骨架，不照抄未完成实现
//!
//! 沿用 sky 成熟部分：
//! - 按域分库 `stores/<domain>.db`（不是一个大库，域间隔离）
//! - `domain_audit` 表内嵌各域 DB（同库；审计写走事务连接）
//! - WAL 模式 + `synchronous NORMAL` + busy_timeout（设置顺序对齐 session_db
//!   范式：busy_timeout 先于 WAL 切换，另设 journal_size_limit 防 WAL 无界膨胀）
//! - FTS5 外部内容表，可丢弃可重建（绝不做增量索引）
//!
//! 补全 sky 骨架缺失（生产级）：
//! - `query`：sky 只全扫描 + limit 截断，忽略 `q.filter`。
//!   此处把 filter 解析成真实 `WHERE`（`json_extract(data, '$.key')`），
//!   支持字符串/数值/布尔精确匹配与 `limit` 下推。
//! - `begin`：sky 的 commit/rollback 是空操作（事务不真生效）。
//!   此处用真实 `BEGIN IMMEDIATE`：事务持有独立连接（惰性按域开启），
//!   `append_audit` 写入该连接，`commit` 落库 / `rollback` 全回滚（含审计），
//!   Drop 未收尾则自动 ROLLBACK 防悬挂。
//!
//! # 已知缺口（阶段 B 后）→ 已解决
//!
//! - **审计与业务写同库同事务**（裁决1已定）：`Transaction` trait 增加
//!   `store`/`delete`（事务内业务写），`SqliteTransaction` 在同一事务连接上
//!   执行业务写 + 审计写，commit 落库 / rollback 全回滚（含审计）——红线
//!   「同库同事务天然原子」达成。见测试 `txn_business_write_and_audit_commit_together`
//!   与 `txn_rollback_reverts_business_and_audit_together`。
//! - **FTS 无查询路径**：`rebuild_fts` 重建索引但无 `Storage` 查询方法触达 FTS，
//!   后续做全文检索时补（阶段 B 外待办）。

use crate::contracts::{
    AuditEntry, Id, Item, KvApplyStats, KvChange, KvRecord, KV_TOMBSTONE_TTL_MS, Query, Storage,
    Transaction,
};
use rusqlite::params;
use rusqlite::{Connection, OptionalExtension};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// KV v2 墓碑表（docs/global-memory-kv-sync-spec.md §4）：删除留墓碑供对端感知，
/// 同键重新写入时清除；超过 `KV_TOMBSTONE_TTL_MS` 的墓碑由后续删除操作惰性清理。
const TOMBSTONE_SCHEMA_SQL: &str = "
    CREATE TABLE IF NOT EXISTS item_tombstones (
        id          TEXT PRIMARY KEY,
        deleted_at  INTEGER NOT NULL
    );
";

/// 当前毫秒时间戳（KV v2 行时间戳；与 `chrono::Utc::now().timestamp_millis()` 同义）
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 前缀扫描的上界：`prefix + U+10FFFF}`。任何以 prefix 开头的键都落在
/// `[prefix, 上界)` 内——走主键范围查询，既用得上索引，又不像 LIKE 那样
/// 把键名里的 `_`/`%` 当通配符。
fn prefix_upper_bound(prefix: &str) -> String {
    format!("{prefix}\u{10FFFF}")
}

/// 某键的「生效时间戳」：活键取行 `updated_at`，墓碑取 `deleted_at`，取二者较大者
/// （两者皆无则 0）。时间戳裁决统一拿它与来者比较。
fn effective_ts(conn: &Connection, id: &str) -> Result<u64, String> {
    let row_ts: Option<i64> = conn
        .query_row(
            "SELECT updated_at FROM items WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查询行时间戳失败: {}", e))?;
    let tomb_ts: Option<i64> = conn
        .query_row(
            "SELECT deleted_at FROM item_tombstones WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查询墓碑失败: {}", e))?;
    let row_ts = row_ts.unwrap_or(0).max(0) as u64;
    let tomb_ts = tomb_ts.unwrap_or(0).max(0) as u64;
    Ok(row_ts.max(tomb_ts))
}

/// 清理过期墓碑（惰性；失败不影响主流程）
fn purge_expired_tombstones(conn: &Connection) {
    let cutoff = now_ms().saturating_sub(KV_TOMBSTONE_TTL_MS) as i64;
    let _ = conn.execute(
        "DELETE FROM item_tombstones WHERE deleted_at < ?1",
        params![cutoff],
    );
}

/// 每域建表 SQL（items + domain_audit 内嵌同库）
const SCHEMA_SQL: &str = "
    CREATE TABLE IF NOT EXISTS items (
        id   TEXT PRIMARY KEY,
        data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS domain_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp_ms INTEGER NOT NULL,
        capability TEXT NOT NULL,
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        prev_hash TEXT NOT NULL
    );
";

/// SQLite 存储实现
///
/// 每个域一个 `.db` 文件，`domain_audit` 表内嵌同库。
/// 连接池：`Mutex<HashMap<String, Arc<Mutex<Connection>>>>`，每域一连接，
/// 外层锁只护 map（微秒级），连接操作在**域级内锁**执行。
/// 2026-10-31 楔死根治：原形态整张 map 一把锁且**持锁执行 f**——任一域的
/// SQLite 调用挂死（双实例高频写 → kv WAL 膨胀 191MB → checkpoint 爬行）
/// 即拖死全部域的 storage dispatch（生产实证：kv 挂 → prompt_snippet 排队
/// 224s/299s → 512 blocking 池饱和 → 整实例 dispatch 楔死、线程 2814）。
/// 域级拆分后单域挂死只损失该域。
pub struct SqliteStorage {
    root_path: PathBuf,
    connections: Mutex<HashMap<String, Arc<Mutex<Connection>>>>,
}

impl SqliteStorage {
    pub fn new(data_root: &Path) -> Result<Self, String> {
        let stores_dir = data_root.join("stores");
        fs::create_dir_all(&stores_dir).map_err(|e| format!("创建 stores 目录失败: {}", e))?;
        Ok(Self {
            root_path: data_root.to_path_buf(),
            connections: Mutex::new(HashMap::new()),
        })
    }

    fn get_domain_db_path(&self, domain: &str) -> PathBuf {
        self.root_path.join("stores").join(format!("{}.db", domain))
    }

    /// 打开一个域的连接（建目录 + 设 WAL/synchronous/busy_timeout + 建表）。
    /// 连接池与事务连接都走这里，保证 schema 一致。
    ///
    /// busy_timeout 设为 5s：事务连接持 `BEGIN IMMEDIATE` 写锁期间，
    /// 连接池对同域写入会等待而非立即 `SQLITE_BUSY`（rusqlite 默认 0）。
    fn open_domain_conn(&self, domain: &str) -> Result<Connection, String> {
        let db_path = self.get_domain_db_path(domain);
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("打开 {} 数据库失败: {}", domain, e))?;
        // busy_timeout 必须先于 journal_mode=WAL：WAL 切换需独占锁，多连接并发
        // 首次 open 时无 busy_timeout 会立即 `database is locked`（对齐
        // session_db.rs:135 范式；此前 WAL 先行属反序，多实例场景有竞窗）。
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|e| format!("设置 busy_timeout 失败: {}", e))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("设置 WAL 失败: {}", e))?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(|e| format!("设置 synchronous=NORMAL 失败: {}", e))?;
        // WAL 尺寸上限（2026-10-31 楔死治理）：高频写域的 WAL 曾无界膨胀到
        // 200MB（99% 满的盘上 checkpoint 爬行→写停顿→楔死）。设上限后
        // SQLite 在 checkpoint 时自动把 WAL 修剪到该值以内。
        conn.pragma_update(None, "journal_size_limit", 64 * 1024 * 1024_i64)
            .map_err(|e| format!("设置 journal_size_limit 失败: {}", e))?;
        conn.execute_batch(SCHEMA_SQL)
            .map_err(|e| format!("建表失败: {}", e))?;
        Self::migrate_kv_v2(&conn)?;
        Ok(conn)
    }

    /// KV v2 幂等迁移（每个域库执行）：`items` 增 `updated_at` 列（存量行记 0 =
    /// 时间未知的历史数据）+ 时间戳索引 + 墓碑表。可重复执行，开销为一次
    /// `PRAGMA table_info`。
    fn migrate_kv_v2(conn: &Connection) -> Result<(), String> {
        let mut stmt = conn
            .prepare("PRAGMA table_info(items)")
            .map_err(|e| format!("读取 items 表结构失败: {}", e))?;
        let has_updated_at = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(|e| format!("读取 items 表结构失败: {}", e))?
            .filter_map(Result::ok)
            .any(|name| name == "updated_at");
        drop(stmt);
        if !has_updated_at {
            conn.execute(
                "ALTER TABLE items ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0",
                [],
            )
            .map_err(|e| format!("items 增 updated_at 列失败: {}", e))?;
        }
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_items_updated_at ON items(updated_at);",
        )
        .map_err(|e| format!("建 updated_at 索引失败: {}", e))?;
        conn.execute_batch(TOMBSTONE_SCHEMA_SQL)
            .map_err(|e| format!("建墓碑表失败: {}", e))?;
        Ok(())
    }

    /// 取得（或懒创建）一个域的连接，并执行操作。
    ///
    /// 外层锁只护 map（微秒级）；连接操作在域级内锁执行——单域挂死不拖死
    /// 其他域。慢操作（>1s）落 warn：楔死前兆（如 WAL 膨胀后 checkpoint
    /// 爬行）从「224s 排队后爆发」变为秒级可见。
    ///
    /// 加固 H-3：warn 域级 10s 去重——kv 60 条/秒若某域卡在 1s+，原实现每秒
    /// 落 60 条 warn 反向制造日志洪水（与治理日志洪水的目标相悖）。窗口内
    /// 重复的慢操作只在 debug 落计数，不 warn。
    fn with_conn<F, R>(&self, domain: &str, f: F) -> Result<R, String>
    where
        F: FnOnce(&Connection) -> Result<R, String>,
    {
        let conn_arc = {
            let mut map = self
                .connections
                .lock()
                .map_err(|e| format!("锁连接池失败: {}", e))?;
            match map.get(domain) {
                Some(a) => Arc::clone(a),
                None => {
                    let conn = self.open_domain_conn(domain)?;
                    let arc = Arc::new(Mutex::new(conn));
                    map.insert(domain.to_string(), Arc::clone(&arc));
                    arc
                }
            }
        };
        let conn = conn_arc
            .lock()
            .map_err(|e| format!("锁 {} 域连接失败: {}", domain, e))?;
        let started = Instant::now();
        let out = f(&conn);
        let elapsed = started.elapsed();
        if elapsed >= Duration::from_secs(1) {
            self.observe_slow(domain, elapsed);
        }
        out
    }

    /// 慢操作告警去重（加固 H-3）：每域 10s 窗口内最多 1 条 warn。
    /// 窗口内重复的慢操作落 debug（带计数可见性，不刷屏）。
    fn observe_slow(&self, domain: &str, elapsed: Duration) {
        const SLOW_WARN_WINDOW: Duration = Duration::from_secs(10);
        // 进程级去重表：kv 等高频域的慢操作聚到一条 warn/10s
        static LAST_WARN: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
        let last = LAST_WARN.get_or_init(|| Mutex::new(HashMap::new()));

        let now = Instant::now();
        let should_warn = {
            let mut guard = last.lock().unwrap();
            match guard.get(domain) {
                Some(t) if now.duration_since(*t) < SLOW_WARN_WINDOW => false,
                _ => {
                    guard.insert(domain.to_string(), now);
                    true
                }
            }
        };
        if should_warn {
            tracing::warn!(
                domain = %domain,
                elapsed_ms = elapsed.as_millis() as u64,
                "[SqliteStorage] 慢操作（>1s），楔死前兆观测点（10s 去重）"
            );
        } else {
            tracing::debug!(
                domain = %domain,
                elapsed_ms = elapsed.as_millis() as u64,
                "[SqliteStorage] 慢操作（10s 窗口内已 warn，本次降 debug）"
            );
        }
    }

    /// 把 `q.filter` 解析成真实 WHERE 子句与 SQL 参数。
    ///
    /// - `{}` / `Null` / 非对象 → 全扫描（`(None, vec![])`）
    /// - 对象字段 `{"status":"open","priority":3}` →
    ///   `WHERE json_extract(data,'$.status') = ?1 AND json_extract(data,'$.priority') = ?2`
    ///
    /// 字段名白名单校验（只允许字母数字下划线，防注入路径）；
    /// 值经 `serde_json::Value` → `rusqlite::types::Value` 参数化绑定。
    fn build_filter_sql(
        filter: &serde_json::Value,
    ) -> Result<(Option<String>, Vec<rusqlite::types::Value>), String> {
        let serde_json::Value::Object(map) = filter else {
            return Ok((None, Vec::new()));
        };
        if map.is_empty() {
            return Ok((None, Vec::new()));
        }

        let mut wheres: Vec<String> = Vec::new();
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        for (k, v) in map {
            if k.is_empty() || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                return Err(format!(
                    "Filter 字段名不合法（只允许字母数字下划线）: {}",
                    k
                ));
            }
            wheres.push(format!("json_extract(data, '$.{}') = ?", k));
            args.push(Self::json_to_sql_value(v));
        }
        Ok((Some(wheres.join(" AND ")), args))
    }

    /// serde_json::Value → rusqlite::types::Value（参数绑定用）
    fn json_to_sql_value(v: &serde_json::Value) -> rusqlite::types::Value {
        match v {
            serde_json::Value::Null => rusqlite::types::Value::Null,
            serde_json::Value::Bool(b) => rusqlite::types::Value::Integer(*b as i64),
            serde_json::Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    rusqlite::types::Value::Integer(i)
                } else if let Some(f) = n.as_f64() {
                    rusqlite::types::Value::Real(f)
                } else {
                    rusqlite::types::Value::Null
                }
            }
            serde_json::Value::String(s) => rusqlite::types::Value::Text(s.clone()),
            // 复合值：json_extract 以文本返回；序列化后等值匹配
            serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
                rusqlite::types::Value::Text(v.to_string())
            }
        }
    }

    /// FTS5 重建（启动同步阻塞，可丢弃可重建）
    ///
    /// 绝不做增量索引。重建 = 全量扫描 items 表重建 FTS 索引。
    pub fn rebuild_fts(&self, domain: &str) -> Result<(), String> {
        self.with_conn(domain, |conn| {
            conn.execute("DROP TABLE IF EXISTS fts_items", [])
                .map_err(|e| format!("删 FTS 表失败: {}", e))?;
            conn.execute(
                "CREATE VIRTUAL TABLE IF NOT EXISTS fts_items USING fts5(
                    id, data,
                    content='items', content_rowid='rowid'
                )",
                [],
            )
            .map_err(|e| format!("建 FTS 表失败: {}", e))?;
            conn.execute(
                "INSERT INTO fts_items(rowid, id, data) SELECT rowid, id, data FROM items",
                [],
            )
            .map_err(|e| format!("重建 FTS 索引失败: {}", e))?;
            Ok(())
        })
    }

    /// 审计 source 落库用变体名，不存 token 明文（`Remote { token }` 脱敏）
    fn source_kind(source: &crate::contracts::Source) -> &'static str {
        match source {
            crate::contracts::Source::Bootstrap => "Bootstrap",
            crate::contracts::Source::Remote { .. } => "Remote",
            crate::contracts::Source::Plugin { .. } => "Plugin",
        }
    }

    /// 某域审计表行数（诊断/测试用：capability 同事务审计的验证入口）
    pub fn audit_count(&self, domain: &str) -> Result<i64, String> {
        self.with_conn(domain, |conn| {
            conn.query_row("SELECT COUNT(*) FROM domain_audit", [], |r| r.get(0))
                .map_err(|e| format!("审计计数失败: {}", e))
        })
    }

    /// 删行 + 写墓碑 + 惰性清理过期墓碑（连接池与事务两条删除路径共用）
    fn delete_with_tombstone(conn: &Connection, id: &str) -> Result<(), String> {
        conn.execute("DELETE FROM items WHERE id = ?1", params![id])
            .map_err(|e| format!("删除失败: {}", e))?;
        conn.execute(
            "INSERT OR REPLACE INTO item_tombstones (id, deleted_at) VALUES (?1, ?2)",
            params![id, now_ms() as i64],
        )
        .map_err(|e| format!("写墓碑失败: {}", e))?;
        purge_expired_tombstones(conn);
        Ok(())
    }
}

impl Storage for SqliteStorage {
    fn root(&self) -> Result<String, String> {
        self.root_path
            .to_str()
            .map(|s| s.to_string())
            .ok_or_else(|| "DataRoot 路径非 UTF-8".into())
    }

    fn store(&self, domain: &str, item: &Item) -> Result<Id, String> {
        let id_str = &item.id.0;
        let data_json =
            serde_json::to_string(&item.data).map_err(|e| format!("序列化失败: {}", e))?;
        let ts = now_ms() as i64;
        self.with_conn(domain, |conn| {
            // KV v2：写入即盖时间戳，并清掉同键墓碑（墓碑只约束「已删除」的键）
            conn.execute(
                "INSERT OR REPLACE INTO items (id, data, updated_at) VALUES (?1, ?2, ?3)",
                params![id_str, data_json, ts],
            )
            .map_err(|e| format!("写入失败: {}", e))?;
            conn.execute(
                "DELETE FROM item_tombstones WHERE id = ?1",
                params![id_str],
            )
            .map_err(|e| format!("清理墓碑失败: {}", e))?;
            Ok(())
        })?;
        Ok(item.id.clone())
    }

    fn load(&self, domain: &str, id: &Id) -> Result<Item, String> {
        self.with_conn(domain, |conn| {
            let mut stmt = conn
                .prepare("SELECT data FROM items WHERE id = ?1")
                .map_err(|e| format!("准备查询失败: {}", e))?;
            let result = stmt.query_row(params![id.0], |row| {
                let data_str: String = row.get(0)?;
                Ok(data_str)
            });
            match result {
                Ok(data_str) => {
                    let data: serde_json::Value = serde_json::from_str(&data_str)
                        .map_err(|e| format!("反序列化失败: {}", e))?;
                    Ok(Item { id: id.clone(), data })
                }
                Err(rusqlite::Error::QueryReturnedNoRows) => {
                    Err(format!("项目不存在: {}", id.0))
                }
                Err(e) => Err(format!("查询失败: {}", e)),
            }
        })
    }

    fn query(&self, domain: &str, q: &Query) -> Result<Vec<Item>, String> {
        self.with_conn(domain, |conn| {
            let (where_sql, filter_args) = Self::build_filter_sql(&q.filter)?;

            let base = match &where_sql {
                Some(w) => format!("SELECT id, data FROM items WHERE {}", w),
                None => "SELECT id, data FROM items".to_string(),
            };
            let sql = match q.limit {
                Some(_) => format!("{} LIMIT ?", base),
                None => base,
            };

            let mut stmt = conn.prepare(&sql).map_err(|e| format!("准备查询失败: {}", e))?;

            // 参数：filter args + 可选 limit
            let mut all_args = filter_args;
            if let Some(limit) = q.limit {
                all_args.push(rusqlite::types::Value::Integer(limit as i64));
            }

            let rows = stmt
                .query_map(rusqlite::params_from_iter(all_args), |row| {
                    let id_str: String = row.get(0)?;
                    let data_str: String = row.get(1)?;
                    Ok((id_str, data_str))
                })
                .map_err(|e| format!("执行查询失败: {}", e))?;

            let mut items = Vec::new();
            for row in rows {
                let (id_str, data_str) = row.map_err(|e| format!("读取行失败: {}", e))?;
                let data: serde_json::Value = serde_json::from_str(&data_str)
                    .map_err(|e| format!("反序列化失败: {}", e))?;
                items.push(Item { id: Id(id_str), data });
            }
            Ok(items)
        })
    }

    fn delete(&self, domain: &str, id: &Id) -> Result<(), String> {
        self.with_conn(domain, |conn| {
            Self::delete_with_tombstone(conn, &id.0)
        })
    }

    // ---- KV v2（docs/global-memory-kv-sync-spec.md §4）----

    fn kv_put(&self, domain: &str, record: &KvRecord) -> Result<(), String> {
        let data = serde_json::to_string(&record.value)
            .map_err(|e| format!("序列化失败: {}", e))?;
        self.with_conn(domain, |conn| {
            conn.execute(
                "INSERT OR REPLACE INTO items (id, data, updated_at) VALUES (?1, ?2, ?3)",
                params![record.key, data, record.updated_at as i64],
            )
            .map_err(|e| format!("写入失败: {}", e))?;
            conn.execute(
                "DELETE FROM item_tombstones WHERE id = ?1",
                params![record.key],
            )
            .map_err(|e| format!("清理墓碑失败: {}", e))?;
            Ok(())
        })
    }

    fn kv_get_many(
        &self,
        domain: &str,
        keys: &[String],
    ) -> Result<Vec<Option<KvRecord>>, String> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        // SQLite 变量个数有上限（旧版 999），分块查询后按入参顺序回填
        const CHUNK: usize = 500;
        let mut found: HashMap<String, KvRecord> = HashMap::with_capacity(keys.len());
        for chunk in keys.chunks(CHUNK) {
            self.with_conn(domain, |conn| {
                let placeholders: Vec<String> =
                    (1..=chunk.len()).map(|i| format!("?{i}")).collect();
                let sql = format!(
                    "SELECT id, data, updated_at FROM items WHERE id IN ({})",
                    placeholders.join(", ")
                );
                let mut stmt = conn
                    .prepare_cached(&sql)
                    .map_err(|e| format!("准备批量查询失败: {}", e))?;
                let rows = stmt
                    .query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                        let id: String = row.get(0)?;
                        let data: String = row.get(1)?;
                        let ts: i64 = row.get(2)?;
                        Ok((id, data, ts))
                    })
                    .map_err(|e| format!("批量查询失败: {}", e))?;
                for row in rows {
                    let (id, data, ts) = row.map_err(|e| format!("读取行失败: {}", e))?;
                    let value = serde_json::from_str(&data)
                        .map_err(|e| format!("反序列化失败: {}", e))?;
                    found.insert(
                        id.clone(),
                        KvRecord {
                            key: id,
                            value,
                            updated_at: ts.max(0) as u64,
                        },
                    );
                }
                Ok(())
            })?;
        }
        Ok(keys
            .iter()
            .map(|k| found.get(k).cloned())
            .collect())
    }

    fn kv_scan(
        &self,
        domain: &str,
        prefix: &str,
        since: u64,
        limit: usize,
    ) -> Result<Vec<KvChange>, String> {
        let upper = prefix_upper_bound(prefix);
        let since_i = since as i64;
        let limit_i = limit as i64;
        self.with_conn(domain, |conn| {
            // since == 0 → 全量（含 updated_at=0 的历史数据）；否则只取 updated_at > since
            let mut stmt = conn
                .prepare_cached(
                    "SELECT id, updated_at, deleted_at FROM (
                        SELECT id, updated_at, NULL AS deleted_at FROM items
                         WHERE id >= ?1 AND id < ?2 AND (updated_at > ?3 OR ?3 = 0)
                        UNION ALL
                        SELECT id, deleted_at, deleted_at FROM item_tombstones
                         WHERE id >= ?1 AND id < ?2 AND deleted_at > ?3
                     ) ORDER BY updated_at ASC, id ASC LIMIT ?4",
                )
                .map_err(|e| format!("准备变更流查询失败: {}", e))?;
            let rows = stmt
                .query_map(params![prefix, upper, since_i, limit_i], |row| {
                    let id: String = row.get(0)?;
                    let ts: i64 = row.get(1)?;
                    let deleted: Option<i64> = row.get(2)?;
                    Ok(KvChange {
                        key: id,
                        updated_at: ts.max(0) as u64,
                        deleted_at: deleted.map(|d| d.max(0) as u64),
                    })
                })
                .map_err(|e| format!("变更流查询失败: {}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("读取行失败: {}", e))?);
            }
            Ok(out)
        })
    }

    fn kv_apply(
        &self,
        domain: &str,
        records: &[KvRecord],
        deletes: &[KvChange],
        audit: &AuditEntry,
    ) -> Result<KvApplyStats, String> {
        // 单事务：业务写与审计同连接同事务（契约红线）；审计只记一条，避免
        // 同步回放把 domain_audit 写爆
        let mut txn = SqliteTransaction {
            storage: self,
            conns: HashMap::new(),
            finished: false,
        };
        let mut stats = KvApplyStats::default();
        {
            let conn = txn.tx_conn(domain)?;
            for rec in records {
                let local = effective_ts(conn, &rec.key)?;
                if rec.updated_at <= local {
                    stats.skipped += 1;
                    continue;
                }
                let data = serde_json::to_string(&rec.value)
                    .map_err(|e| format!("序列化失败: {}", e))?;
                conn.execute(
                    "INSERT OR REPLACE INTO items (id, data, updated_at) VALUES (?1, ?2, ?3)",
                    params![rec.key, data, rec.updated_at as i64],
                )
                .map_err(|e| format!("应用记录失败: {}", e))?;
                conn.execute(
                    "DELETE FROM item_tombstones WHERE id = ?1",
                    params![rec.key],
                )
                .map_err(|e| format!("清理墓碑失败: {}", e))?;
                stats.applied += 1;
            }
            for del in deletes {
                let deleted_at = del.deleted_at.unwrap_or(del.updated_at);
                let local = effective_ts(conn, &del.key)?;
                if deleted_at <= local {
                    continue;
                }
                conn.execute("DELETE FROM items WHERE id = ?1", params![del.key])
                    .map_err(|e| format!("删除失败: {}", e))?;
                conn.execute(
                    "INSERT OR REPLACE INTO item_tombstones (id, deleted_at) VALUES (?1, ?2)",
                    params![del.key, deleted_at as i64],
                )
                .map_err(|e| format!("写墓碑失败: {}", e))?;
                stats.deleted += 1;
            }
        }
        if stats.applied + stats.deleted > 0 {
            txn.append_audit(domain, audit)?;
        }
        txn.commit()?;
        Ok(stats)
    }

    /// 开启一场真实事务（`BEGIN IMMEDIATE`）。
    ///
    /// 事务连接惰性按域开启（第一个 `append_audit` 时针对该域 `BEGIN IMMEDIATE`）。
    /// commit 落库 / rollback 全回滚（含审计），Drop 未收尾则自动回滚。
    fn begin(&self) -> Result<Box<dyn Transaction + '_>, String> {
        Ok(Box::new(SqliteTransaction {
            storage: self,
            conns: HashMap::new(),
            finished: false,
        }))
    }
}

/// SQLite 事务（借用生命周期，对齐契约 `Box<dyn Transaction + '_>`）
///
/// 事务连接不与连接池共享：`append_audit` 在独立连接上执行
/// `BEGIN IMMEDIATE` → 写入 `domain_audit`。commit/rollback 控制该连接上
/// 所有写入的同事务原子性。与连接池业务写的隔离由 WAL 快照隔离提供
/// （事务连接开启期间，连接池对该域的并发写仍可见，见测试
/// audit_rollback_reverts_after_writes）。
///
/// 契约红线「审计与业务写同库同事务」：`Transaction::store`/`delete` 在同一
/// 事务连接上执行业务写（`tx_conn` 复用），commit 落库 / rollback 全回滚
/// （含审计）。业务写与审计完全同事务，见测试
/// txn_business_write_and_audit_commit_together 与
/// txn_rollback_reverts_business_and_audit_together。
pub struct SqliteTransaction<'a> {
    storage: &'a SqliteStorage,
    /// 已开启事务的域连接（惰性创建）
    conns: HashMap<String, Connection>,
    /// 是否已 commit/rollback（防 Drop 重复回滚）
    finished: bool,
}

impl SqliteTransaction<'_> {
    /// 按域取得事务连接；首次访问时打开该域库并 `BEGIN IMMEDIATE`。
    fn tx_conn(&mut self, domain: &str) -> Result<&mut Connection, String> {
        if !self.conns.contains_key(domain) {
            let conn = self.storage.open_domain_conn(domain)?;
            conn.execute("BEGIN IMMEDIATE", [])
                .map_err(|e| format!("开始事务失败: {}", e))?;
            self.conns.insert(domain.to_string(), conn);
        }
        self.conns
            .get_mut(domain)
            .ok_or_else(|| format!("事务连接不存在: {}", domain))
    }
}

impl Transaction for SqliteTransaction<'_> {
    fn commit(&mut self) -> Result<(), String> {
        if self.finished {
            return Err("事务已结束".into());
        }
        for (domain, conn) in self.conns.iter_mut() {
            conn.execute("COMMIT", [])
                .map_err(|e| format!("提交事务失败({}): {}", domain, e))?;
        }
        self.finished = true;
        Ok(())
    }

    fn rollback(&mut self) -> Result<(), String> {
        if self.finished {
            return Err("事务已结束".into());
        }
        for (domain, conn) in self.conns.iter_mut() {
            conn.execute("ROLLBACK", [])
                .map_err(|e| format!("回滚事务失败({}): {}", domain, e))?;
        }
        self.finished = true;
        Ok(())
    }

    fn append_audit(&mut self, domain: &str, entry: &AuditEntry) -> Result<(), String> {
        let source_kind = SqliteStorage::source_kind(&entry.source);
        let conn = self.tx_conn(domain)?;
        conn.execute(
            "INSERT INTO domain_audit (timestamp_ms, capability, source, action, prev_hash)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                entry.timestamp_ms as i64,
                entry.capability.0,
                source_kind,
                entry.action,
                entry.prev_hash,
            ],
        )
        .map_err(|e| format!("审计写入失败: {}", e))?;
        Ok(())
    }

    fn store(&mut self, domain: &str, item: &Item) -> Result<Id, String> {
        // 复用 tx_conn：在同一事务连接上写 items 表 → 与 append_audit 同事务
        let conn = self.tx_conn(domain)?;
        let data = serde_json::to_string(&item.data)
            .map_err(|e| format!("序列化业务数据失败: {}", e))?;
        // KV v2：盖时间戳并清同键墓碑
        conn.execute(
            "INSERT INTO items (id, data, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
            params![item.id.0, data, now_ms() as i64],
        )
        .map_err(|e| format!("事务业务写失败: {}", e))?;
        conn.execute(
            "DELETE FROM item_tombstones WHERE id = ?1",
            params![item.id.0],
        )
        .map_err(|e| format!("事务清理墓碑失败: {}", e))?;
        Ok(item.id.clone())
    }

    fn delete(&mut self, domain: &str, id: &Id) -> Result<(), String> {
        // 同一事务连接上的业务删（删行 + 墓碑）→ 与 append_audit 同事务
        let conn = self.tx_conn(domain)?;
        SqliteStorage::delete_with_tombstone(conn, &id.0)
    }
}

impl Drop for SqliteTransaction<'_> {
    fn drop(&mut self) {
        // 未收尾而丢弃 → 自动回滚（防悬挂事务占用 WAL）
        if !self.finished {
            for conn in self.conns.values_mut() {
                let _ = conn.execute("ROLLBACK", []);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::{CapabilityId, Source};
    use std::fs;

    /// 每次唯一目录，避免并发测试污染
    fn setup_storage() -> (PathBuf, SqliteStorage) {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let mut name = "polaris-test-storage-sqlite-".to_string();
        name.push_str(&COUNTER.fetch_add(1, Ordering::SeqCst).to_string());
        let tmp = std::env::temp_dir().join(name);
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let storage = SqliteStorage::new(&tmp).unwrap();
        (tmp, storage)
    }

    /// 审计表行数（同文件测试可访问私有方法）
    fn audit_count(storage: &SqliteStorage, domain: &str) -> i64 {
        storage
            .with_conn(domain, |conn| {
                conn.query_row("SELECT COUNT(*) FROM domain_audit", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap()
    }

    fn make_entry() -> AuditEntry {
        AuditEntry {
            timestamp_ms: 1000,
            capability: CapabilityId("cap.echo".into()),
            source: Source::Bootstrap,
            action: "store".into(),
            prev_hash: "0".repeat(64),
            detail: None,
            duration_ms: None,
        }
    }

    #[test]
    fn store_and_load_roundtrip() {
        let (_tmp, storage) = setup_storage();
        let item = Item {
            id: Id("test-1".into()),
            data: serde_json::Value::String("hello".into()),
        };
        let id = storage.store("test_domain", &item).unwrap();
        assert_eq!(id.0, "test-1");

        let loaded = storage.load("test_domain", &Id("test-1".into())).unwrap();
        assert_eq!(loaded.id.0, "test-1");
        assert_eq!(loaded.data, serde_json::Value::String("hello".into()));
    }

    #[test]
    fn query_with_filter_returns_matching_rows() {
        let (_tmp, storage) = setup_storage();
        storage
            .store(
                "domain_a",
                &Item {
                    id: Id("a1".into()),
                    data: serde_json::json!({"status": "open", "priority": 3}),
                },
            )
            .unwrap();
        storage
            .store(
                "domain_a",
                &Item {
                    id: Id("a2".into()),
                    data: serde_json::json!({"status": "closed", "priority": 1}),
                },
            )
            .unwrap();
        storage
            .store(
                "domain_a",
                &Item {
                    id: Id("a3".into()),
                    data: serde_json::json!({"status": "open", "priority": 5}),
                },
            )
            .unwrap();

        let r = storage
            .query(
                "domain_a",
                &Query {
                    filter: serde_json::json!({ "status": "open" }),
                    limit: None,
                },
            )
            .unwrap();
        assert_eq!(r.len(), 2);
        let ids: Vec<_> = r.iter().map(|i| i.id.0.as_str()).collect();
        assert!(ids.contains(&"a1"));
        assert!(ids.contains(&"a3"));
    }

    #[test]
    fn query_with_numeric_filter() {
        let (_tmp, storage) = setup_storage();
        storage
            .store(
                "domain_n",
                &Item {
                    id: Id("n1".into()),
                    data: serde_json::json!({"priority": 3}),
                },
            )
            .unwrap();
        storage
            .store(
                "domain_n",
                &Item {
                    id: Id("n2".into()),
                    data: serde_json::json!({"priority": 1}),
                },
            )
            .unwrap();
        let r = storage
            .query(
                "domain_n",
                &Query {
                    filter: serde_json::json!({ "priority": 3 }),
                    limit: None,
                },
            )
            .unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].id.0, "n1");
    }

    #[test]
    fn query_with_limit() {
        let (_tmp, storage) = setup_storage();
        for i in 0..5 {
            storage
                .store(
                    "limit_domain",
                    &Item {
                        id: Id(format!("l{}", i)),
                        data: serde_json::json!(i),
                    },
                )
                .unwrap();
        }
        let r = storage
            .query(
                "limit_domain",
                &Query {
                    filter: serde_json::Value::Null,
                    limit: Some(3),
                },
            )
            .unwrap();
        assert_eq!(r.len(), 3);
    }

    #[test]
    fn delete_then_load_fails() {
        let (_tmp, storage) = setup_storage();
        storage
            .store(
                "del_domain",
                &Item {
                    id: Id("d1".into()),
                    data: serde_json::Value::String("x".into()),
                },
            )
            .unwrap();
        assert!(storage.delete("del_domain", &Id("d1".into())).is_ok());
        assert!(storage.load("del_domain", &Id("d1".into())).is_err());
    }

    #[test]
    fn audit_commit_persists() {
        let (_tmp, storage) = setup_storage();
        storage
            .store(
                "audit_commit",
                &Item {
                    id: Id("x1".into()),
                    data: serde_json::Value::String("data".into()),
                },
            )
            .unwrap();

        let mut txn = storage.begin().unwrap();
        txn.append_audit("audit_commit", &make_entry()).unwrap();
        drop(txn); // Drop 未收尾 → 自动回滚

        // 事务已 drop（未 commit），不应落库
        assert_eq!(audit_count(&storage, "audit_commit"), 0);

        // 重新开事务并 commit
        let mut txn = storage.begin().unwrap();
        txn.append_audit("audit_commit", &make_entry()).unwrap();
        txn.commit().unwrap();
        assert_eq!(audit_count(&storage, "audit_commit"), 1);
    }

    #[test]
    fn audit_commit_persists_immediately() {
        let (_tmp, storage) = setup_storage();
        let mut txn = storage.begin().unwrap();
        txn.append_audit("audit_c", &make_entry()).unwrap();
        txn.commit().unwrap();
        assert_eq!(audit_count(&storage, "audit_c"), 1);
    }

    #[test]
    fn audit_rollback_reverts() {
        let (_tmp, storage) = setup_storage();
        let mut txn = storage.begin().unwrap();
        txn.append_audit("audit_r", &make_entry()).unwrap();
        txn.rollback().unwrap();
        // 回滚 → 审计不落库（真实事务，非 sky 骨架空操作）
        assert_eq!(audit_count(&storage, "audit_r"), 0);
    }

    #[test]
    fn audit_rollback_reverts_after_writes() {
        let (_tmp, storage) = setup_storage();
        // 先写一条业务数据
        storage
            .store(
                "audit_rw",
                &Item {
                    id: Id("r1".into()),
                    data: serde_json::json!({"status": "open"}),
                },
            )
            .unwrap();

        let mut txn = storage.begin().unwrap();
        txn.append_audit("audit_rw", &make_entry()).unwrap();
        txn.append_audit("audit_rw", &make_entry()).unwrap();
        assert_eq!(audit_count(&storage, "audit_rw"), 0); // 未 commit 看不到
        txn.rollback().unwrap();
        // 两条审计都回滚
        assert_eq!(audit_count(&storage, "audit_rw"), 0);
    }

    #[test]
    fn fts5_rebuild_is_dropable_and_rebuildable() {
        let (_tmp, storage) = setup_storage();
        storage
            .store(
                "fts_domain",
                &Item {
                    id: Id("f1".into()),
                    data: serde_json::Value::String("hello world".into()),
                },
            )
            .unwrap();
        storage
            .store(
                "fts_domain",
                &Item {
                    id: Id("f2".into()),
                    data: serde_json::Value::String("foo bar".into()),
                },
            )
            .unwrap();
        assert!(storage.rebuild_fts("fts_domain").is_ok());
        assert!(storage.rebuild_fts("fts_domain").is_ok());
    }

    #[test]
    fn audit_source_kind_not_token() {
        let (_tmp, storage) = setup_storage();
        let mut txn = storage.begin().unwrap();
        let entry = AuditEntry {
            timestamp_ms: 1000,
            capability: CapabilityId("cap.echo".into()),
            source: Source::Remote { token: "SECRET_TOKEN".into() },
            action: "store".into(),
            prev_hash: "0".repeat(64),
            detail: None,
            duration_ms: None,
        };
        txn.append_audit("audit_src", &entry).unwrap();
        txn.commit().unwrap();

        let stored: String = storage
            .with_conn("audit_src", |conn| {
                conn.query_row("SELECT source FROM domain_audit", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(stored, "Remote", "审计 source 应存变体名，不存 token");
        assert!(!stored.contains("SECRET_TOKEN"));
    }

    #[test]
    fn filter_field_name_injection_rejected() {
        let (_tmp, storage) = setup_storage();
        storage
            .store(
                "inj_domain",
                &Item {
                    id: Id("i1".into()),
                    data: serde_json::json!({"a\":1;DROP TABLE items": "x"}),
                },
            )
            .unwrap();
        // 字段名含非法字符 → 拒绝而非执行
        let r = storage.query(
            "inj_domain",
            &Query {
                filter: serde_json::json!({"status\"; DROP TABLE items;--": "open"}),
                limit: None,
            },
        );
        assert!(r.is_err());
    }

    // =========================================================================
    // 裁决1：审计与业务写「同事务」（Transaction::store/delete）
    // =========================================================================

    /// 业务数据是否存在于 items 表
    fn item_exists(storage: &SqliteStorage, domain: &str, id: &str) -> bool {
        storage
            .with_conn(domain, |conn| {
                conn.query_row("SELECT COUNT(*) FROM items WHERE id = ?1", params![id], |r| {
                    r.get::<_, i64>(0)
                })
                .map_err(|e| e.to_string())
            })
            .unwrap()
            > 0
    }

    #[test]
    fn txn_business_write_and_audit_commit_together() {
        let (_tmp, storage) = setup_storage();
        let entry = AuditEntry {
            timestamp_ms: 2000,
            capability: CapabilityId("cap.todo.create".into()),
            source: Source::Bootstrap,
            action: "store".into(),
            prev_hash: "0".repeat(64),
            detail: None,
            duration_ms: None,
        };
        let item = Item {
            id: Id("t1".into()),
            data: serde_json::json!({"content": "一起提交"}),
        };

        // 同一事务：业务写 + 审计写，commit 后都落库
        let mut txn = storage.begin().unwrap();
        txn.store("txn_domain", &item).unwrap();
        txn.append_audit("txn_domain", &entry).unwrap();
        txn.commit().unwrap();

        assert!(item_exists(&storage, "txn_domain", "t1"), "业务写应已落库");
        let audit: i64 = storage
            .with_conn("txn_domain", |conn| {
                conn.query_row("SELECT COUNT(*) FROM domain_audit", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(audit, 1, "审计应已落库");
    }

    #[test]
    fn txn_rollback_reverts_business_and_audit_together() {
        let (_tmp, storage) = setup_storage();
        let entry = make_entry();
        let item = Item {
            id: Id("t2".into()),
            data: serde_json::json!({"content": "一起回滚"}),
        };

        // 同一事务：业务写 + 审计写，rollback 后都消失
        let mut txn = storage.begin().unwrap();
        txn.store("txn_rb", &item).unwrap();
        txn.append_audit("txn_rb", &entry).unwrap();
        txn.rollback().unwrap();

        assert!(!item_exists(&storage, "txn_rb", "t2"), "业务写应已回滚");
        let audit: i64 = storage
            .with_conn("txn_rb", |conn| {
                conn.query_row("SELECT COUNT(*) FROM domain_audit", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(audit, 0, "审计应已回滚（同事务，不留残留）");
    }

    // ---- KV v2（docs/global-memory-kv-sync-spec.md §4）----

    fn kv_audit(storage: &SqliteStorage, domain: &str) -> i64 {
        audit_count(storage, domain)
    }

    #[test]
    fn kv_v2_migration_is_idempotent_and_legacy_rows_get_zero_ts() {
        let (tmp, storage) = setup_storage();
        let db = tmp.join("stores").join("legacy.db");
        // 模拟迁移前的库：只有 (id, data) 两列的 items 表 + 一行历史数据
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE items (id TEXT PRIMARY KEY, data TEXT NOT NULL);
                 INSERT INTO items (id, data) VALUES ('old.key', '\"legacy\"');",
            )
            .unwrap();
        }
        let rec = storage.kv_get_many("legacy", &["old.key".to_string()]).unwrap();
        assert_eq!(rec[0].as_ref().unwrap().updated_at, 0, "存量行时间戳应记 0（时间未知）");
        assert_eq!(rec[0].as_ref().unwrap().value, serde_json::json!("legacy"));
        // 再次打开（迁移重复执行）不应报错
        let storage2 = SqliteStorage::new(&tmp).unwrap();
        let rec2 = storage2.kv_get_many("legacy", &["old.key".to_string()]).unwrap();
        assert_eq!(rec2[0].as_ref().unwrap().updated_at, 0);
    }

    #[test]
    fn kv_v2_store_stamps_time_and_clears_tombstone() {
        let (_tmp, storage) = setup_storage();
        let before = now_ms();
        storage
            .store("kvts", &Item { id: Id("a".into()), data: serde_json::json!(1) })
            .unwrap();
        let rec = storage.kv_get_many("kvts", &["a".to_string()]).unwrap().remove(0).unwrap();
        assert!(rec.updated_at >= before, "store 应盖当前时间戳");

        storage.delete("kvts", &Id("a".into())).unwrap();
        assert!(storage.kv_get_many("kvts", &["a".to_string()]).unwrap()[0].is_none());
        let changes = storage.kv_scan("kvts", "", 0, 100).unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].key, "a");
        assert!(changes[0].deleted_at.is_some(), "删除应留墓碑");

        // 同键重写 → 墓碑清除，scan 只剩活键
        storage
            .store("kvts", &Item { id: Id("a".into()), data: serde_json::json!(2) })
            .unwrap();
        let changes = storage.kv_scan("kvts", "", 0, 100).unwrap();
        assert_eq!(changes.len(), 1);
        assert!(changes[0].deleted_at.is_none(), "重写后墓碑应被清除");
    }

    #[test]
    fn kv_v2_scan_prefix_and_since_semantics() {
        let (_tmp, storage) = setup_storage();
        for (k, ts) in [("foo.a", 10u64), ("foo.b.c", 20), ("foobar.x", 30), ("bar.a", 40)] {
            storage
                .kv_put(
                    "kvscan",
                    &KvRecord {
                        key: k.to_string(),
                        value: serde_json::json!(ts),
                        updated_at: ts,
                    },
                )
                .unwrap();
        }
        // 前缀范围查询：foo. 命中 foo.a / foo.b.c，不含 foobar.x（LIKE 'foo%' 会误伤）
        let keys: Vec<String> = storage
            .kv_scan("kvscan", "foo.", 0, 100)
            .unwrap()
            .into_iter()
            .map(|c| c.key)
            .collect();
        assert_eq!(keys, vec!["foo.a".to_string(), "foo.b.c".to_string()]);
        // since 过滤：只取时间戳严格大于 since 的记录，升序
        let keys: Vec<String> = storage
            .kv_scan("kvscan", "", 20, 100)
            .unwrap()
            .into_iter()
            .map(|c| c.key)
            .collect();
        assert_eq!(keys, vec!["foobar.x".to_string(), "bar.a".to_string()]);
        // 键名里的下划线不被当通配符
        storage
            .kv_put(
                "kvscan",
                &KvRecord {
                    key: "a_b.x".to_string(),
                    value: serde_json::json!(1),
                    updated_at: 50,
                },
            )
            .unwrap();
        storage
            .kv_put(
                "kvscan",
                &KvRecord {
                    key: "axb.x".to_string(),
                    value: serde_json::json!(1),
                    updated_at: 51,
                },
            )
            .unwrap();
        let keys: Vec<String> = storage
            .kv_scan("kvscan", "a_b.", 0, 100)
            .unwrap()
            .into_iter()
            .map(|c| c.key)
            .collect();
        assert_eq!(keys, vec!["a_b.x".to_string()]);
    }

    #[test]
    fn kv_v2_get_many_preserves_order_and_handles_underscore_keys() {
        let (_tmp, storage) = setup_storage();
        for k in ["k_1", "k%2"] {
            storage
                .kv_put(
                    "kvmany",
                    &KvRecord { key: k.to_string(), value: serde_json::json!(k), updated_at: 1 },
                )
                .unwrap();
        }
        let out = storage
            .kv_get_many("kvmany", &["k%2".to_string(), "missing".to_string(), "k_1".to_string()])
            .unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].as_ref().unwrap().value, serde_json::json!("k%2"));
        assert!(out[1].is_none());
        assert_eq!(out[2].as_ref().unwrap().value, serde_json::json!("k_1"));
    }

    #[test]
    fn kv_v2_apply_lww_strictly_greater_and_single_audit() {
        let (_tmp, storage) = setup_storage();
        let entry = make_entry();
        let rec = |key: &str, v: u64, ts: u64| KvRecord {
            key: key.to_string(),
            value: serde_json::json!(v),
            updated_at: ts,
        };
        // 新建
        let s = storage.kv_apply("kvlww", &[rec("a", 1, 100)], &[], &entry).unwrap();
        assert_eq!((s.applied, s.skipped, s.deleted), (1, 0, 0));
        // 来者更旧 → 跳过；相等也跳过（严格大于）
        let s = storage.kv_apply("kvlww", &[rec("a", 2, 99), rec("a", 3, 100)], &[], &entry).unwrap();
        assert_eq!((s.applied, s.skipped, s.deleted), (0, 2, 0));
        assert_eq!(storage.kv_get_many("kvlww", &["a".to_string()]).unwrap()[0]
            .as_ref().unwrap().value, serde_json::json!(1));
        // 来者更新 → 覆盖
        let s = storage.kv_apply("kvlww", &[rec("a", 4, 101)], &[], &entry).unwrap();
        assert_eq!(s.applied, 1);
        // 全部跳过的一批不记审计；有变更的批只记一条
        let audit_after_skip = kv_audit(&storage, "kvlww");
        assert_eq!(audit_after_skip, 2, "两次有变更的批各一条审计，跳过批不记");
        // 远端墓碑：更旧的墓碑不生效，更新的生效并删除本地行
        let del = |ts: u64| KvChange { key: "a".to_string(), updated_at: ts, deleted_at: Some(ts) };
        let s = storage.kv_apply("kvlww", &[], &[del(101)], &entry).unwrap();
        assert_eq!(s.deleted, 0, "墓碑时间戳不大于本地 → 不删");
        let s = storage.kv_apply("kvlww", &[], &[del(102)], &entry).unwrap();
        assert_eq!(s.deleted, 1);
        assert!(storage.kv_get_many("kvlww", &["a".to_string()]).unwrap()[0].is_none());
        // 更新的墓碑挡住更旧的记录重建；更新的记录则清除墓碑
        let s = storage.kv_apply("kvlww", &[rec("a", 5, 101)], &[], &entry).unwrap();
        assert_eq!(s.skipped, 1, "墓碑(102) 新于来者(101) → 不应复活");
        let s = storage.kv_apply("kvlww", &[rec("a", 6, 103)], &[], &entry).unwrap();
        assert_eq!(s.applied, 1);
        let changes = storage.kv_scan("kvlww", "", 0, 100).unwrap();
        assert!(changes.iter().all(|c| c.deleted_at.is_none()), "复活后墓碑应清除");
    }
}