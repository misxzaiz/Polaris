/*! SimpleAI 内置长期记忆工具（docs/global-memory-kv-sync-spec.md §5）。
 *
 * 与 `services::memory::context_block` 配对：首轮把既有记忆作为背景资料注入，
 * 本组工具让模型主动增删查。这里只是薄包装——全部业务在 [`crate::services::memory`]
 * （近似去重、软删墓碑、相关性检索），本文件只做参数解析与「未开启」判断。
 *
 * 其他引擎（Claude CLI / 插件引擎）经 MCP 总线的 `bus_dispatch`（target=cap.memory）
 * 拿到同等能力。
 */

use serde_json::{json, Value};

use crate::services::memory;
use super::{Tool, ToolContext, ToolOutcome};

/// 记忆总开关关闭时所有记忆工具的统一返回（不写入、不报错）
const DISABLED: &str = "长期记忆未开启（可在 设置 → 账号与同步 → 长期记忆 中开启）。";

fn with_storage<R: serde::Serialize>(
    f: impl FnOnce(&dyn crate::contracts::Storage) -> Result<R, String>,
) -> ToolOutcome {
    let Some(storage) = memory::global_storage() else {
        return ToolOutcome::fail("长期记忆不可用：存储未装配。");
    };
    if !memory::load_config(storage.as_ref()).enabled {
        return ToolOutcome::fail(DISABLED);
    }
    match f(storage.as_ref()) {
        Ok(v) => ToolOutcome::ok(serde_json::to_string(&v).unwrap_or_else(|_| "{}".into())),
        Err(e) => ToolOutcome::fail(e),
    }
}

const KINDS_DESC: &str = "rule (behavioral rule) | profile (who the user is) | preference (likes/dislikes) | fact (long-lived fact) | episode (recent event, expires in 14 days)";

struct MemorySaveTool;

#[async_trait::async_trait]
impl Tool for MemorySaveTool {
    fn name(&self) -> &'static str {
        "memory_save"
    }

    fn spec(&self) -> Value {
        json!({
            "type": "function",
            "function": {
                "name": "memory_save",
                "description": "Save a long-term memory about the user for future sessions. Use it when the user states a durable preference, a working convention, a correction of your behavior, or a long-lived project fact. Do not store secrets (passwords, tokens) or transient details. Near-duplicate memories are merged automatically.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string", "description": "One self-contained sentence (<= 500 chars). State the fact directly, e.g. '用户偏好中文回复'." },
                        "kind": { "type": "string", "enum": ["rule", "profile", "preference", "fact", "episode"], "description": KINDS_DESC },
                        "reason": { "type": "string", "description": "Why this is worth remembering (shown in the memory manager)." }
                    },
                    "required": ["text"]
                }
            }
        })
    }

    async fn execute(&self, args: &Value, _ctx: &ToolContext<'_>) -> ToolOutcome {
        let Some(text) = args["text"].as_str().map(str::trim).filter(|t| !t.is_empty()) else {
            return ToolOutcome::fail("memory_save requires a non-empty 'text' parameter".to_string());
        };
        let req = memory::SaveRequest {
            text: text.to_string(),
            kind: args["kind"].as_str().map(|s| s.to_string()),
            reason: args["reason"].as_str().map(|s| s.to_string()),
            ..Default::default()
        };
        with_storage(|s| memory::save(s, &crate::contracts::Source::Bootstrap, req))
    }
}

struct MemoryRecallTool;

#[async_trait::async_trait]
impl Tool for MemoryRecallTool {
    fn name(&self) -> &'static str {
        "memory_recall"
    }

    fn spec(&self) -> Value {
        json!({
            "type": "function",
            "function": {
                "name": "memory_recall",
                "description": "Search long-term memories by keywords when you need background that was not injected into this conversation (e.g. the user refers to 'what we agreed on earlier').",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Keywords to match (Chinese or English)." },
                        "limit": { "type": "integer", "description": "Max items to return (default 8)." }
                    },
                    "required": ["query"]
                }
            }
        })
    }

    async fn execute(&self, args: &Value, _ctx: &ToolContext<'_>) -> ToolOutcome {
        let query = args["query"].as_str().unwrap_or("");
        let limit = args["limit"].as_u64().unwrap_or(8);
        with_storage(|s| memory::recall(s, query, limit as usize))
    }
}

struct MemoryUpdateTool;

#[async_trait::async_trait]
impl Tool for MemoryUpdateTool {
    fn name(&self) -> &'static str {
        "memory_update"
    }

    fn spec(&self) -> Value {
        json!({
            "type": "function",
            "function": {
                "name": "memory_update",
                "description": "Edit or pin an existing long-term memory by id (use when the user corrects or refines something you remembered).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "Memory id (from memory_recall results or the injected memory block)." },
                        "text": { "type": "string", "description": "New text (optional)." },
                        "pinned": { "type": "boolean", "description": "Pin or unpin (optional). Pinned memories are always injected first." }
                    },
                    "required": ["id"]
                }
            }
        })
    }

    async fn execute(&self, args: &Value, _ctx: &ToolContext<'_>) -> ToolOutcome {
        let Some(id) = args["id"].as_str().map(str::trim).filter(|t| !t.is_empty()) else {
            return ToolOutcome::fail("memory_update requires an 'id' parameter".to_string());
        };
        let patch = memory::UpdateRequest {
            text: args["text"].as_str().map(|s| s.to_string()),
            pinned: args["pinned"].as_bool(),
            ..Default::default()
        };
        with_storage(|s| memory::update(s, &crate::contracts::Source::Bootstrap, id, patch))
    }
}

struct MemoryForgetTool;

#[async_trait::async_trait]
impl Tool for MemoryForgetTool {
    fn name(&self) -> &'static str {
        "memory_forget"
    }

    fn spec(&self) -> Value {
        json!({
            "type": "function",
            "function": {
                "name": "memory_forget",
                "description": "Delete an outdated or wrong long-term memory by id. Prefer updating instead when only part of it changed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "Memory id (from memory_recall results)." }
                    },
                    "required": ["id"]
                }
            }
        })
    }

    async fn execute(&self, args: &Value, _ctx: &ToolContext<'_>) -> ToolOutcome {
        let Some(id) = args["id"].as_str().map(str::trim).filter(|t| !t.is_empty()) else {
            return ToolOutcome::fail("memory_forget requires an 'id' parameter".to_string());
        };
        with_storage(|s| memory::forget(s, &crate::contracts::Source::Bootstrap, id))
    }
}

pub(super) fn register(registry: &mut Vec<Box<dyn Tool>>) {
    registry.push(Box::new(MemorySaveTool));
    registry.push(Box::new(MemoryRecallTool));
    registry.push(Box::new(MemoryUpdateTool));
    registry.push(Box::new(MemoryForgetTool));
}
