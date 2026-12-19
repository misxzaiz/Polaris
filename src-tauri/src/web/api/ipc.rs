//! Generic IPC Bridge — routes unmatched /api/* requests to Tauri command handlers.
//!
//! Instead of creating individual HTTP routes for every Tauri command, this module
//! provides a single catch-all handler that dispatches based on the URL path.
//! The URL `/api/snippet-list` is converted to command `snippet_list` and dispatched
//! to the appropriate business logic function.

use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::Request;
use axum::Json;
use serde::Deserialize;
use serde_json::Value;

use crate::commands::scheduler::ProtocolDocuments;
use crate::models::scheduler::{
    CreateProtocolTemplateParams, CreateTaskParams, PromptTemplate, ProtocolTemplate,
    ScheduledTask, TaskCategory, TaskMode,
};
use crate::commands::router::RouterDispatchRequest;
use crate::contracts::Router as _; // dispatch
use crate::services::scheduler::protocol_task::ProtocolTaskService;
use crate::services::scheduler::protocol_template::ProtocolTemplateService;
use crate::services::scheduler::TaskUpdateParams;
use crate::services::unified_scheduler_repository::UnifiedSchedulerRepository;
use crate::utils::LockStatus;
use crate::AppState;

use super::WebError;

/// Handle all unmatched /api/* paths by dispatching to the appropriate handler.
pub async fn handle_ipc_bridge(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
) -> Result<Json<Value>, WebError> {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    // Convert kebab-case path to snake_case command name: "/snippet-list" → "snippet_list"
    let command = path.trim_start_matches('/').replace('-', "_");

    let bytes = axum::body::to_bytes(body, 1024 * 1024)
        .await
        .map_err(|e| WebError::Internal(format!("Failed to read body: {}", e)))?;

    let args: Value = if bytes.is_empty() {
        Value::Object(serde_json::Map::new())
    } else {
        serde_json::from_slice(&bytes)
            .map_err(|e| WebError::BadRequest(format!("Invalid JSON: {}", e)))?
    };

    tracing::debug!(
        "[Web:IPC] command={} args_keys={:?}",
        command,
        args.as_object().map(|o| o.keys().collect::<Vec<_>>())
    );

    match command.as_str() {
        // ── Workspace ──────────────────────────────────────────────────────
        "validate_workspace_path" => dispatch_validate_workspace_path(&args),
        "get_home_dir" => dispatch_get_home_dir(),
        "get_directory_info" => dispatch_get_directory_info(&args),
        "path_exists" => dispatch_path_exists(&args),

        // ── Snippets ───────────────────────────────────────────────────────

        // ── Dispatched tasks (dispatch_task MCP) ───────────────────────────
        "dispatch_report_status" => dispatch_report_dispatch_status(&state, &args),
        "dispatch_create_task" => dispatch_create_dispatch_task(&state, &args),
        "dispatch_list_tasks" => {
            let tasks = state.list_dispatched_tasks();
            serde_json::to_value(tasks)
                .map(Json)
                .map_err(|e| WebError::Internal(format!("序列化派发任务失败: {}", e)))
        }
        // ── 专家/专家团(自定义 + 用户自建,内置 corpus 已移除) ─────────
        "agent_corpus_rosters" => crate::commands::agent_corpus::corpus_rosters_inner()
            .map_err(bad_request)
            .map(Json),
        "user_roster_save" => {
            let members: Vec<String> = args
                .get("members")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let g = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
            crate::commands::agent_corpus::user_roster_save_inner(
                &require_string(&args, "slug")?,
                &g("title"),
                &g("summary"),
                members,
            )
            .map_err(bad_request)
            .map(|_| Json(Value::Null))
        }
        "user_roster_delete" => crate::commands::agent_corpus::user_roster_delete_inner(
            &require_string(&args, "slug")?,
        )
        .map_err(bad_request)
        .map(|_| Json(Value::Null)),
        "simple_ai_list_agents" => {
            to_json(crate::commands::agent_corpus::simple_ai_list_agents_inner())
        }
        "custom_agent_list" => {
            to_json(crate::commands::agent_corpus::custom_agent_list_inner())
        }
        "custom_agent_save" => {
            let g = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
            let tools: Vec<String> = args
                .get("tools")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            crate::commands::agent_corpus::custom_agent_save_inner(
                &require_string(&args, "slug")?,
                &g("name"),
                &g("description"),
                &g("emoji"),
                &g("systemPrompt"),
                &tools,
            )
            .map_err(bad_request)
            .map(|p| Json(Value::String(p.to_string_lossy().to_string())))
        }
        "custom_agent_delete" => crate::commands::agent_corpus::custom_agent_delete_inner(
            &require_string(&args, "slug")?,
        )
        .map_err(bad_request)
        .map(|_| Json(Value::Null)),
        "nexus_start_roster" => {
            let source = args.get("sourceSessionId").and_then(Value::as_str).map(str::to_string);
            let work_dir = args.get("workDir").and_then(Value::as_str).map(str::to_string);
            let mode = args.get("mode").and_then(Value::as_str).map(str::to_string);
            crate::commands::nexus::nexus_start_roster_impl(
                &state,
                &require_string(&args, "scenario")?,
                &require_string(&args, "goal")?,
                source,
                work_dir,
                mode,
            )
            .map_err(WebError::BadRequest)
            .and_then(to_json)
        }
        "nexus_list_pipelines" => to_json(crate::services::nexus_pipeline::list_pipelines()),
        "nexus_resolve_escalation" => crate::services::nexus_pipeline::resolve_escalation(
            &state,
            &require_string(&args, "rosterId")?,
            &require_string(&args, "qaSlug")?,
            &require_string(&args, "action")?,
        )
        .map_err(WebError::BadRequest)
        .map(|_| Json(Value::Null)),
        "nexus_dispatch_group" => crate::services::nexus_pipeline::dispatch_group(
            &state,
            &require_string(&args, "rosterId")?,
            &require_string(&args, "activation")?,
        )
        .map_err(WebError::BadRequest)
        .and_then(to_json),

        "dispatch_delete_task" => {
            let dispatch_id = require_string(&args, "dispatchId")?;
            if !state.delete_dispatched_task(&dispatch_id) {
                return Err(WebError::BadRequest(format!("未找到派发任务: {}", dispatch_id)));
            }
            Ok(Json(Value::Null))
        }

        // ── Scheduler: Task CRUD ───────────────────────────────────────────
        "scheduler_list_tasks" => dispatch_scheduler_list_tasks(&state, &args),
        "scheduler_get_task" => dispatch_scheduler_get_task(&state, &args),
        "scheduler_create_task" => dispatch_scheduler_create_task(&state, &args),
        "scheduler_update_task" => dispatch_scheduler_update_task(&state, &args),
        "scheduler_delete_task" => dispatch_scheduler_delete_task(&state, &args),
        "scheduler_toggle_task" => dispatch_scheduler_toggle_task(&state, &args),

        // ── Scheduler: Listing helpers ─────────────────────────────────────
        "scheduler_list_tasks_by_category" => {
            dispatch_scheduler_list_by_category(&state, &args)
        }
        "scheduler_list_tasks_by_mode" => dispatch_scheduler_list_by_mode(&state, &args),
        "scheduler_list_tasks_by_group" => dispatch_scheduler_list_by_group(&state, &args),
        "scheduler_get_workspace_breakdown" => {
            dispatch_scheduler_workspace_breakdown(&state, &args)
        }

        // ── Scheduler: Utility ─────────────────────────────────────────────
        "scheduler_validate_trigger" => dispatch_scheduler_validate_trigger(&args),
        "scheduler_parse_interval" => dispatch_scheduler_parse_interval(&args),

        // ── Scheduler: Lock & Status ───────────────────────────────────────
        "scheduler_get_lock_status" => dispatch_scheduler_lock_status(),
        "scheduler_acquire_lock" => dispatch_scheduler_acquire_lock(),
        "scheduler_release_lock" => dispatch_scheduler_release_lock(),
        "scheduler_get_status" => dispatch_scheduler_get_status(&state).await,

        // ── Scheduler: Templates ───────────────────────────────────────────
        "scheduler_list_templates" => dispatch_scheduler_list_templates(&state, &args),
        "scheduler_get_template" => dispatch_scheduler_get_template(&state, &args),
        "scheduler_create_template" => dispatch_scheduler_create_template(&state, &args),
        "scheduler_update_template" => dispatch_scheduler_update_template(&state, &args),
        "scheduler_delete_template" => dispatch_scheduler_delete_template(&state, &args),
        "scheduler_toggle_template" => dispatch_scheduler_toggle_template(&state, &args),
        "scheduler_build_prompt" => dispatch_scheduler_build_prompt(&state, &args),

        // ── Integrations ───────────────────────────────────────────────────
        "list_integration_instances" => dispatch_list_integration_instances(&state).await,
        "list_integration_instances_by_platform" => {
            dispatch_list_integration_instances_by_platform(&state, &args).await
        }
        "get_active_integration_instance" => {
            dispatch_get_active_integration_instance(&state, &args).await
        }

        // ── Context Memory ─────────────────────────────────────────────────

        // ── Config ──────────────────────────────────────────────────────────
        // D 阶段：config 读写统一走 router_dispatch cap.config（get full / patch 顶层对象）。
        // 旧 get_config 直读分支已摘除（前端 configService → configDispatchService）。
        "health_check" => {
            let store = state.lock_config()?;
            let status = store.health_status();
            serde_json::to_value(status)
                .map(Json)
                .map_err(|e| WebError::Internal(format!("序列化失败: {e}")))
        }

        // ── Config helpers ─────────────────────────────────────────────────
        "set_work_dir" => dispatch_set_work_dir(&state, &args).await,
        "reset_cli_config" => dispatch_reset_cli_config(&state).await,
        "set_personal_hub_session" => dispatch_set_personal_hub_session(&state, &args),
        "get_personal_hub_session_token" => dispatch_get_personal_hub_session_token(&state),
        "test_model_profile_connection" => dispatch_test_model_profile_connection(&state, &args).await,
        "fetch_models_for_profile" => dispatch_fetch_models_for_profile(&state, &args).await,
        "agnes_get_config" => dispatch_agnes_get_config(),
        "agnes_save_config" => dispatch_agnes_save_config(&args),
        "agnes_generate_image" => dispatch_agnes_generate_image(&args).await,
        "agnes_create_video" => dispatch_agnes_create_video(&args).await,
        "agnes_query_video" => dispatch_agnes_query_video(&args).await,
        "add_claude_permission_rules" => dispatch_add_claude_permission_rules(&args).await,
        "cli_extract_structured" => dispatch_cli_extract_structured(&state, &args).await,

        // ── File Explorer ──────────────────────────────────────────────────
        "read_directory" => dispatch_read_directory(&args).await,
        "get_file_content" => dispatch_get_file_content(&args).await,
        "create_file" => dispatch_create_file(&args).await,
        "create_directory" => dispatch_create_directory(&args).await,
        "delete_file" => dispatch_delete_file(&args).await,
        "rename_file" => dispatch_rename_file(&args).await,
        "copy_path" => dispatch_copy_path(&args).await,
        "move_path" => dispatch_move_path(&args).await,
        "copy_path_to_directory" => dispatch_copy_path_to_directory(&args).await,
        "move_path_to_directory" => dispatch_move_path_to_directory(&args).await,
        "save_dropped_file_to_directory" => dispatch_save_dropped_file_to_directory(&args).await,
        "set_file_clipboard" => dispatch_set_file_clipboard(&args).await,
        "get_file_clipboard" => dispatch_get_file_clipboard().await,
        "search_files" => dispatch_search_files(&args).await,
        "search_file_contents" => dispatch_search_file_contents(&args).await,
        "search_file_contents_detailed" => dispatch_search_file_contents_detailed(&args).await,
        "read_commands" => dispatch_read_commands(&args).await,
        "download_file_binary" => dispatch_download_file_binary(&args).await,

        // ── LSP 语言服务器配置（需求库 #030 Web 侧补齐）────────────────────
        // lsp_config_* 五命令此前在 Web ipc 桥无路由，HTTP invoke 落 NotFound，
        // LSP 设置页在 tauri:dev:web（HTTP 传输）下保存/开关/删除全部静默失败。
        // 进程管理四命令（lsp_start/send/stop/list_sessions）依赖 tauri-app 事件
        // 通道（AppHandle emit），Web 模式明确 4xx 拒绝而非静默 NotFound。
        "lsp_config_list" => dispatch_lsp_config_list(&state),
        "lsp_config_upsert" => dispatch_lsp_config_upsert(&state, &args),
        "lsp_config_remove" => dispatch_lsp_config_remove(&state, &args),
        "lsp_config_toggle" => dispatch_lsp_config_toggle(&state, &args),
        "lsp_check_command" => dispatch_lsp_check_command(&args),
        "lsp_index_references" => dispatch_lsp_index_references(&state, &args),
        "lsp_index_definition" => dispatch_lsp_index_definition(&state, &args),
        "lsp_index_open" => dispatch_lsp_index_open(&state, &args),
        "lsp_index_close" => dispatch_lsp_index_close(&state, &args),
        "lsp_index_rebuild" => dispatch_lsp_index_rebuild(&state, &args),
        "lsp_index_status" => dispatch_lsp_index_status(&state, &args),
        "lsp_index_update_file" => dispatch_lsp_index_update_file(&state, &args),
        cmd if cmd.starts_with("lsp_start")
            || cmd.starts_with("lsp_send")
            || cmd.starts_with("lsp_stop")
            || cmd.starts_with("lsp_list_sessions") =>
        {
            Err(WebError::BadRequest(
                "LSP 进程管理需要桌面 Tauri 运行时（tauri-app feature），web 模式不可用".into(),
            ))
        }

        // ── Git ──────────────────────────────────────────────────────────────
        // PR-1（git 面板 vNext）：git_* 统一转发 cap.git（RouterBus 能力内薄转发），
        // 旧 web/api/git_dispatch.rs 双写派发表已删。兼容语义保持：成功返回裸结果
        // JSON，失败走 WebError（500 Internal，message 为人类可读错误串）。
        cmd if cmd.starts_with("git_") => {
            dispatch_git_via_bus(&state, cmd, &args).await
        }

        // ── Requirement ───────────────────────────────────────────────────────
        "list_requirements" => dispatch_list_requirements(&state, &args),
        "create_requirement" => dispatch_create_requirement(&state, &args),
        "update_requirement" => dispatch_update_requirement(&state, &args),
        "delete_requirement" => dispatch_delete_requirement(&state, &args),
        "save_requirement_prototype" => dispatch_save_requirement_prototype(&state, &args),
        "read_requirement_prototype" => dispatch_read_requirement_prototype(&state, &args),
        "get_requirement_workspace_breakdown" => dispatch_requirement_workspace_breakdown(&state, &args),

        // ── Scheduler: Run & Protocol ─────────────────────────────────────────
        "scheduler_run_task" => dispatch_scheduler_run_task(&state, &args).await,
        "scheduler_update_run_status" => dispatch_scheduler_update_run_status(&state, &args).await,
        "scheduler_start" => dispatch_scheduler_start(state.clone()).await,
        "scheduler_stop" => dispatch_scheduler_stop(&state).await,
        // ── Scheduler: Protocol Documents ───────────────────────────────────
        "scheduler_read_protocol_documents" => {
            dispatch_scheduler_read_protocol_documents(&args)
        }
        "scheduler_build_protocol_prompt" => dispatch_scheduler_build_protocol_prompt(&args),
        "scheduler_update_protocol" => dispatch_scheduler_update_protocol(&args),
        "scheduler_update_supplement" => dispatch_scheduler_update_supplement(&args),
        "scheduler_update_memory_index" => dispatch_scheduler_update_memory_index(&args),
        "scheduler_update_memory_tasks" => dispatch_scheduler_update_memory_tasks(&args),
        "scheduler_clear_supplement" => dispatch_scheduler_clear_supplement(&args),
        "scheduler_backup_supplement" => dispatch_scheduler_backup_supplement(&args),
        "scheduler_backup_document" => dispatch_scheduler_backup_document(&args),
        "scheduler_has_supplement_content" => {
            dispatch_scheduler_has_supplement_content(&args)
        }
        "scheduler_needs_backup" => dispatch_scheduler_needs_backup(&args),
        "scheduler_extract_user_content" => dispatch_scheduler_extract_user_content(&args),
        "scheduler_render_protocol_document" => {
            dispatch_scheduler_render_protocol_document(&args)
        }
        // ── Scheduler: Protocol Templates ───────────────────────────────────
        "scheduler_list_protocol_templates" => {
            dispatch_scheduler_list_protocol_templates(&state)
        }
        "scheduler_list_protocol_templates_by_category" => {
            dispatch_scheduler_list_protocol_templates_by_category(&state, &args)
        }
        "scheduler_get_protocol_template" => {
            dispatch_scheduler_get_protocol_template(&state, &args)
        }
        "scheduler_create_protocol_template" => {
            dispatch_scheduler_create_protocol_template(&state, &args)
        }
        "scheduler_update_protocol_template" => {
            dispatch_scheduler_update_protocol_template(&state, &args)
        }
        "scheduler_delete_protocol_template" => {
            dispatch_scheduler_delete_protocol_template(&state, &args)
        }
        "scheduler_toggle_protocol_template" => {
            dispatch_scheduler_toggle_protocol_template(&state, &args)
        }

        // ── Contract Router: 统一转发总线（契约第三步 P2）───────────────
        "router_dispatch" => dispatch_router_dispatch(&state, &args).await,
        "respond_permission_request" => dispatch_respond_permission_request(&state, &args).await,
        "router_dispatch_stream" => dispatch_router_dispatch_stream(&state, &args).await,
        "audit_tail" => dispatch_audit_tail(&args),
        "audit_verify" => dispatch_audit_verify(),
        "router_list_caps" => dispatch_router_list_caps(&state),

        // ── Executor: 通用执行器 ──────────────────────────────────────────────
        "execute" => dispatch_execute(&state, &args).await,
        "executor_list" => dispatch_executor_list(&state),

        // ── Engine Metadata ────────────────────────────────────────────────
        "get_engine_metadata_list" => {
            let registry = state.engine_registry.lock().await;
            let metas = registry.list_all_metadata();
            Ok(Json(serde_json::to_value(metas).unwrap_or_default()))
        }
        "get_opencode_models" => {
            let models = crate::commands::engine_metadata::get_opencode_models_impl()?;
            Ok(Json(serde_json::to_value(models).unwrap_or_default()))
        }
        // ── Other commands ────────────────────────────────────────────────────
        "cli_get_agents" => dispatch_cli_get_agents(&state),
        "cli_get_auth_status" => dispatch_cli_get_auth_status(&state),
        "cli_get_version" => dispatch_cli_get_version(&state),
        "cli_check_installed" => dispatch_cli_check_installed(&args),
        "cli_find_paths" => dispatch_cli_find_paths(&args),
        "cli_get_version_for" => dispatch_cli_get_version_for(&args),
        "baidu_translate" => dispatch_baidu_translate(&args).await,
        "find_claude_paths" => dispatch_find_claude_paths(),
        "validate_claude_path" => dispatch_validate_claude_path(&args),
        "detect_claude" => dispatch_detect_claude(&state),
        "read_claude_settings" => dispatch_read_claude_settings().await,
        "write_claude_settings" => dispatch_write_claude_settings(&args).await,
        "get_claude_settings_path" => dispatch_get_claude_settings_path().await,
        "write_file_absolute" => dispatch_write_file_absolute(&args),
        "read_file_absolute" => dispatch_read_file_absolute(&args),

        // ── File Watcher ──────────────────────────────────────────────────
        "fs_watch_start" => {
            // File watcher requires Tauri AppHandle for event emission;
            // not functional in pure web mode. Return OK to avoid 404 errors.
            tracing::debug!("[Web:IPC] fs_watch_start: no-op in web mode (no AppHandle)");
            Ok(Json(serde_json::json!({ "status": "ok" })))
        }
        "fs_watch_stop" => dispatch_fs_watch_stop(&state),
        "fs_watch_status" => Ok(Json(serde_json::json!({ "watching": false, "path": null }))),

        // ── MCP Manager ────────────────────────────────────────────────────
        "mcp_list_servers" => dispatch_mcp_list_servers(&state, &args),
        "mcp_health_check" => dispatch_mcp_health_check(&state),
        "mcp_health_check_one" => dispatch_mcp_health_check_one(&state, &args),
        "mcp_add_server" => dispatch_mcp_add_server(&state, &args),
        "mcp_remove_server" => dispatch_mcp_remove_server(&state, &args),

        // ── Terminal ───────────────────────────────────────────────────────
        "terminal_create" => dispatch_terminal_create(&state, &args),
        "terminal_write" => dispatch_terminal_write(&state, &args),
        "terminal_resize" => dispatch_terminal_resize(&state, &args),
        "terminal_close" => dispatch_terminal_close(&state, &args),
        "terminal_list" => dispatch_terminal_list(&state),
        "terminal_get" => dispatch_terminal_get(&state, &args),
        "terminal_discover_scripts" => dispatch_terminal_discover_scripts(&args).await,
        #[cfg(feature = "tauri-app")]
        "terminal_open_in_external" => dispatch_terminal_open_in_external(&args),

        // ── Network ──────────────────────────────────────────────────────
        "get_local_ips" => dispatch_get_local_ips(),
        "get_web_server_status" => dispatch_get_web_server_status(&state).await,

        // ── Chat session liveness（Web 断线重连状态恢复） ────────────────────
        "is_chat_session_running" => dispatch_is_chat_session_running(&state, &args).await,

        // ── Integration ────────────────────────────────────────────────────
        "init_integration" => Ok(Json(Value::Null)), // no-op in web mode (no AppHandle)
        "get_all_integration_status" => dispatch_get_all_integration_status(&state).await,
        "send_integration_message" => Err(WebError::BadRequest("send_integration_message requires local runtime".into())),

        // ── Plugin ─────────────────────────────────────────────────────────
        // 管理面（plugin_list ~ plugin_apply_update）已上总线（cap.pluginDiscovery），
        // 走 router_dispatch；旧 HTTP dispatcher 已删除。以下为独立域保留：
        // plugin_state_*（前端记忆）、plugin_get/set_config（插件配置）、
        // register/unregister_plugin_engine（引擎注册表）。
        "plugin_state_load" => dispatch_plugin_state_load(&state),
        "plugin_state_save" => dispatch_plugin_state_save(&state, &args),
        // 插件配置读写（受 appConfigRead/appConfigWrite 权限约束）
        "plugin_get_config" => dispatch_plugin_get_config(&state, &args).await,
        "plugin_set_config" => dispatch_plugin_set_config(&state, &args).await,
        // 插件引擎注册 / 注销（前端插件系统 contributes.engines 触发）
        "register_plugin_engine" => dispatch_register_plugin_engine(&state, &args).await,
        "unregister_plugin_engine" => dispatch_unregister_plugin_engine(&state, &args).await,

        // ── Data Root ──────────────────────────────────────────────────────
        // 管理面已上总线（cap.data_root）；仅保留 open_path_in_explorer 平台壳命令
        "open_path_in_explorer" => dispatch_open_path_in_explorer(&args),

        // ── Dialog Storage ─────────────────────────────────────────────────
        "dialog_list" => dispatch_dialog_list(),
        "dialog_list_meta" => dispatch_dialog_list_meta(),
        "dialog_read" => dispatch_dialog_read(&args),
        "dialog_read_page" => dispatch_dialog_read_page(&args),
        "dialog_write" => dispatch_dialog_write(&args),
        "dialog_consolidate" => dispatch_dialog_consolidate(&args),
        "dialog_append" => dispatch_dialog_append(&args),
        "dialog_delete" => dispatch_dialog_delete(&args),

        // ── Session Messages（session-v2 阶段 1b，SQLite append-only）────────
        "message_append" => dispatch_message_append(&args),
        "message_revise" => dispatch_message_revise(&args),
        "message_read" => dispatch_message_read(&args),
        "message_read_history" => dispatch_message_read_history(&args),
        "message_get_latest" => dispatch_message_get_latest(&args),
        "message_delete_by_conversation" => dispatch_message_delete_by_conversation(&args),
        "message_tombstone_after" => dispatch_message_tombstone_after(&args),
        "message_revise_undelete" => dispatch_message_revise_undelete(&args),

        // ── Session State（session-v2 阶段 2，状态权威）────────────────────
        "session_get_status" => dispatch_session_get_status(&args),
        "session_request_start" => dispatch_session_request_start(&args),
        "session_request_interrupt" => dispatch_session_request_interrupt(&args),
        "session_event_append" => dispatch_session_event_append(&args),
        "session_event_read" => dispatch_session_event_read(&args),
        "session_event_read_after_seq" => dispatch_session_event_read_after_seq(&args),
        "session_event_current_seq" => dispatch_session_event_current_seq(&args),
        "session_event_delete_by_conversation" => dispatch_session_event_delete_by_conversation(&args),
        "session_reconcile" => dispatch_session_reconcile(&args),
        "session_register" => dispatch_session_register(&args),
        "session_get" => dispatch_session_get(&args),
        "session_list" => dispatch_session_list(&args),
        "session_append_message" => dispatch_session_append_message(&args),
        "session_update_metadata" => dispatch_session_update_metadata(&args),
        "session_delete" => dispatch_session_delete(&args),

        // ── Session Index（workspace 级投影，S1）───────────────────────────
        "session_index_register" => dispatch_session_index_register(&args),
        "session_index_list" => dispatch_session_index_list(&args),
        "session_index_list_after" => dispatch_session_index_list_after(&args),
        "session_index_delete" => dispatch_session_index_delete(&args),

        // ── History Index ──────────────────────────────────────────────────
        "history_query" => dispatch_history_query(&args),
        "history_search" => dispatch_history_search(&args),
        "history_mark" => dispatch_history_mark(&args),

        // ── Usage Statistics ───────────────────────────────────────────────
        // 查询代理层用量数据库（与 Tauri 命令同名同参，走 record_usage 写入）。
        // 参数为 camelCase（前端 invoke 直接透传），这里转成后端函数的 snake_case。
        "get_usage_summary" => dispatch_get_usage_summary(&args),
        "get_usage_model_stats" => dispatch_get_usage_model_stats(&args),
        "get_usage_engine_stats" => dispatch_get_usage_engine_stats(&args),
        "get_usage_daily_trends" => dispatch_get_usage_daily_trends(&args),
        "get_usage_recent_logs" => dispatch_get_usage_recent_logs(&args),

        // ── Built-in Browser（web 模式不支持）─────────────────────────────
        // 内置浏览器完全依赖 Tauri 原生 WebView（commands/browser.rs 全量
        // tauri-app 门控）。web/内嵌 webview 场景没有原生能力，任何 browser_*
        // 命令在此显式返回 4xx 明确错误，而不是落到下面 NotFound ——
        // 否则前端 MCP/面板调用会得到「Command not supported via HTTP」这种
        // 与浏览器无关的误导性信息。
        //
        // 例外：browser_check_embed 是 iframe 降级模式的轻量预检（HEAD 探测
        // X-Frame-Options / frame-ancestors），不需要 Tauri AppHandle，web 模式可用。
        "browser_check_embed" => dispatch_browser_check_embed(&args).await,
        cmd if cmd.starts_with("browser_") => Err(WebError::BadRequest(
            "内置浏览器需要桌面 Tauri 运行时（tauri-app feature），web 模式不可用".into(),
        )),

        // ── Unsupported ────────────────────────────────────────────────────
        _ => {
            tracing::debug!("[Web:IPC] Unsupported command: {}", command);
            Err(WebError::NotFound(format!(
                "Command not supported via HTTP: {}",
                command
            )))
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/// Convert `crate::error::Result<T>` → `Result<Json<Value>, WebError>`
macro_rules! json_result {
    ($expr:expr) => {
        match $expr {
            Ok(val) => Ok(Json(
                serde_json::to_value(val)
                    .map_err(|e| WebError::Internal(format!("Serialization error: {}", e)))?,
            )),
            Err(e) => Err(e.into()),
        }
    };
}

/// Extract a required string field from JSON args.
fn require_string(args: &Value, key: &str) -> Result<String, WebError> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| WebError::BadRequest(format!("Missing required field: {}", key)))
}

/// Get the app config directory from AppState.
fn get_config_dir(state: &AppState) -> Result<std::path::PathBuf, WebError> {
    state
        .app_config_dir
        .get()
        .cloned()
        .ok_or_else(|| WebError::Internal("Config dir not set".into()))
}

/// Create a UnifiedSchedulerRepository from state and args.
fn get_scheduler_repo(state: &AppState, args: &Value) -> Result<UnifiedSchedulerRepository, WebError> {
    let config_dir = get_config_dir(state)?;
    let workspace = args
        .get("workspacePath")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from);
    Ok(UnifiedSchedulerRepository::new(config_dir, workspace))
}

// ═══════════════════════════════════════════════════════════════════════════
// Workspace
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_validate_workspace_path(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    let p = Path::new(&path);
    let valid = p.exists() && p.is_dir();
    Ok(Json(serde_json::to_value(valid).unwrap()))
}

fn dispatch_get_home_dir() -> Result<Json<Value>, WebError> {
    let home = dirs::home_dir()
        .and_then(|p| p.to_str().map(String::from))
        .ok_or_else(|| WebError::Internal("Cannot determine home directory".into()))?;
    Ok(Json(Value::String(home)))
}

fn dispatch_get_directory_info(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    let p = Path::new(&path);
    if !p.exists() || !p.is_dir() {
        return Err(WebError::BadRequest("Path does not exist or is not a directory".into()));
    }
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("Unknown");
    let has_git = p.join(".git").exists();
    Ok(Json(serde_json::json!({
        "name": name,
        "path": path,
        "hasGit": has_git
    })))
}

fn dispatch_path_exists(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    Ok(Json(serde_json::to_value(Path::new(&path).exists()).unwrap()))
}

// ═══════════════════════════════════════════════════════════════════════════
// Snippets
// ═══════════════════════════════════════════════════════════════════════════

fn to_json<T: serde::Serialize>(value: T) -> Result<Json<Value>, WebError> {
    serde_json::to_value(value)
        .map(Json)
        .map_err(|e| WebError::Internal(format!("序列化失败: {}", e)))
}

fn bad_request(e: crate::error::AppError) -> WebError {
    WebError::BadRequest(e.to_message())
}

/// iframe 降级模式的嵌入性预检：HEAD/GET 目标 URL，解析 X-Frame-Options 与
/// CSP frame-ancestors，判断该站点是否允许被第三方 iframe 嵌入。
///
/// 背景：web 模式内置浏览器用 `<iframe>` 渲染页面；Bing/Google/GitHub/MDN
/// 等站点通过 X-Frame-Options / frame-ancestors 拒绝嵌入，导致 iframe 白屏
/// 且不触发 onLoad。前端导航前调用本命令可提前给出明确提示。
async fn dispatch_browser_check_embed(args: &Value) -> Result<Json<Value>, WebError> {
    let url = require_string(args, "url")?;
    // 仅允许 http/https，避免 SSRF 打到内网协议
    let parsed = url.parse::<reqwest::Url>().map_err(|_| {
        WebError::BadRequest(format!("无效的 URL: {}", url))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Ok(Json(serde_json::json!({
            "embeddable": false,
            "reason": "unsupported_scheme",
            "finalUrl": url,
        })));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::limited(5))
        // 用真实浏览器 UA，尽量拿到与浏览器一致的最终响应（302 → cn.bing.com 等）
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36".to_string())
        .build()
        .map_err(|e| WebError::Internal(format!("创建 HTTP 客户端失败: {}", e)))?;

    let resp = match client.get(parsed.clone()).send().await {
        Ok(r) => r,
        Err(e) => {
            // 网络失败不判定为"禁止嵌入"（可能是内网地址/离线），返回未知
            return Ok(Json(serde_json::json!({
                "embeddable": true,
                "reason": format!("probe_failed: {}", e),
                "finalUrl": url,
            })));
        }
    };

    let final_url = resp.url().to_string();
    let headers = resp.headers();

    // 1) X-Frame-Options: DENY / SAMEORIGIN
    let xfo = headers
        .get("x-frame-options")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.to_ascii_lowercase());
    if let Some(v) = &xfo {
        if v.contains("deny") || v.contains("sameorigin") {
            return Ok(Json(serde_json::json!({
                "embeddable": false,
                "reason": "x_frame_options",
                "detail": v,
                "finalUrl": final_url,
            })));
        }
    }

    // 2) CSP frame-ancestors（多个 CSP 头都要检查）
    let csp_headers = headers.get_all("content-security-policy");
    for csp in csp_headers.iter() {
        if let Ok(csp_str) = csp.to_str() {
            for directive in csp_str.split(';') {
                let d = directive.trim();
                if !d.to_ascii_lowercase().starts_with("frame-ancestors") {
                    continue;
                }
                let value = d.split_whitespace().skip(1).collect::<Vec<_>>();
                if value.is_empty() {
                    // frame-ancestors 无值 = 不允许任何来源
                    return Ok(Json(serde_json::json!({
                        "embeddable": false,
                        "reason": "csp_frame_ancestors",
                        "detail": d.to_string(),
                        "finalUrl": final_url,
                    })));
                }
                if value.iter().any(|v| {
                    v.eq_ignore_ascii_case("'none'")
                }) {
                    return Ok(Json(serde_json::json!({
                        "embeddable": false,
                        "reason": "csp_frame_ancestors",
                        "detail": d.to_string(),
                        "finalUrl": final_url,
                    })));
                }
                // 仅 self 或明确白名单域名：self 对其他站点等于禁止嵌入
                if value.iter().any(|v| v.eq_ignore_ascii_case("'self'")) {
                    return Ok(Json(serde_json::json!({
                        "embeddable": false,
                        "reason": "csp_frame_ancestors_self",
                        "detail": d.to_string(),
                        "finalUrl": final_url,
                    })));
                }
            }
        }
    }

    Ok(Json(serde_json::json!({
        "embeddable": true,
        "reason": "ok",
        "finalUrl": final_url,
    })))
}

fn dispatch_report_dispatch_status(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let dispatch_id = require_string(args, "dispatchId")?;
    let status = require_string(args, "status")?;
    let summary = args
        .get("summary")
        .and_then(Value::as_str)
        .map(str::to_string);
    let latest_activity = args
        .get("latestActivity")
        .and_then(Value::as_str)
        .map(str::to_string);
    let conversation_id = args
        .get("conversationId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let result = crate::commands::dispatch::report_dispatch_status_impl(
        state,
        &dispatch_id,
        &status,
        summary,
        latest_activity,
        conversation_id,
    )
    .map_err(|e| WebError::BadRequest(e.to_message()))?;
    serde_json::to_value(result)
        .map(Json)
        .map_err(|e| WebError::Internal(format!("序列化回报结果失败: {}", e)))
}

fn dispatch_create_dispatch_task(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let opt_str = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let prompt = require_string(args, "prompt")?;
    let params = crate::services::ask_listener::DispatchTaskParams {
        source_session_id: opt_str("sourceSessionId").unwrap_or_default(),
        prompt: prompt.trim().to_string(),
        title: opt_str("title"),
        work_dir: opt_str("workDir"),
        engine_id: opt_str("engineId"),
        role: opt_str("role"),
        provider: opt_str("provider"),
        model: opt_str("model"),
        dispatch_id: None,
        result_schema: opt_str("resultSchema"),
        roster_id: None,
        append_system_prompt: opt_str("appendSystemPrompt"),
    };
    let task = crate::commands::dispatch::create_dispatch_task_impl(state, params)
        .map_err(|e| WebError::BadRequest(e.to_message()))?;
    let value = serde_json::to_value(task)
        .map_err(|e| WebError::Internal(format!("序列化派发任务失败: {}", e)))?;
    Ok(Json(value))
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduler: Task CRUD
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_scheduler_list_tasks(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.list_tasks())
}

fn dispatch_scheduler_get_task(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.get_task(&id))
}

fn dispatch_scheduler_create_task(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let params: CreateTaskParams = serde_json::from_value(
        args.get("params").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid create params: {}", e)))?;
    let repo = get_scheduler_repo(state, args)?;

    // 协议模式:创建任务文档结构(对齐桌面端 commands/scheduler.rs:78-95)
    let mut task = repo.create_task(params.clone())
        .map_err(|e| WebError::Internal(format!("创建任务失败: {}", e)))?;

    if params.mode == TaskMode::Protocol {
        let work_dir = params.work_dir.clone().unwrap_or_else(|| ".".to_string());
        let mission = task.mission.clone().unwrap_or_else(|| task.name.clone());

        let task_path = ProtocolTaskService::create_task_structure(
            &work_dir,
            &task.id,
            &mission,
            None,
        ).map_err(|e| WebError::Internal(format!("创建协议文档失败: {}", e)))?;

        // 回填 task_path
        task = repo.update_task(&task.id, TaskUpdateParams {
            task_path: Some(task_path),
            ..Default::default()
        }).map_err(|e| WebError::Internal(format!("回填 task_path 失败: {}", e)))?;
    }

    to_json(task)
}

fn dispatch_scheduler_update_task(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let task: ScheduledTask = serde_json::from_value(
        args.get("task").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid task: {}", e)))?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.update_task(
        &task.id,
        TaskUpdateParams {
            name: Some(task.name),
            enabled: Some(task.enabled),
            trigger_type: Some(task.trigger_type),
            trigger_value: Some(task.trigger_value),
            engine_id: Some(task.engine_id),
            prompt: Some(task.prompt),
            work_dir: task.work_dir,
            description: task.description,
            mode: Some(task.mode),
            category: Some(task.category),
            mission: task.mission,
            task_path: task.task_path,
            template_id: task.template_id,
            template_params: task.template_params,
            max_runs: task.max_runs,
            current_runs: Some(task.current_runs),
            max_retries: task.max_retries,
            retry_count: Some(task.retry_count),
            retry_interval: task.retry_interval,
            timeout_minutes: task.timeout_minutes,
            group: task.group,
            notify_on_complete: Some(task.notify_on_complete),
            // === 执行器 ===
            executor_type: Some(task.executor_type),
            executor_params: task.executor_params,
            ..Default::default()
        }
    ))
}

fn dispatch_scheduler_delete_task(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.delete_task(&id))
}

fn dispatch_scheduler_toggle_task(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let enabled = args
        .get("enabled")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| WebError::BadRequest("Missing 'enabled' field".into()))?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.toggle_task(&id, enabled))
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduler: Listing helpers
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_scheduler_list_by_category(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let category_str = require_string(args, "category")?;
    let category: TaskCategory = serde_json::from_value(Value::String(category_str))
        .map_err(|e| WebError::BadRequest(format!("Invalid category: {}", e)))?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.list_tasks_by_category(category))
}

fn dispatch_scheduler_list_by_mode(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let mode_str = require_string(args, "mode")?;
    let mode: TaskMode = serde_json::from_value(Value::String(mode_str))
        .map_err(|e| WebError::BadRequest(format!("Invalid mode: {}", e)))?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.list_tasks_by_mode(mode))
}

fn dispatch_scheduler_list_by_group(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let group = require_string(args, "group")?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.list_tasks_by_group(&group))
}

fn dispatch_scheduler_workspace_breakdown(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.get_workspace_breakdown())
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduler: Utility
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_scheduler_validate_trigger(args: &Value) -> Result<Json<Value>, WebError> {
    let trigger_type_str = require_string(args, "triggerType")?;
    let trigger_value = require_string(args, "triggerValue")?;
    let trigger_type: crate::models::scheduler::TriggerType = serde_json::from_value(Value::String(trigger_type_str))
        .map_err(|e| WebError::BadRequest(format!("Invalid triggerType: {}", e)))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let result = trigger_type.calculate_next_run(&trigger_value, now);
    Ok(Json(serde_json::json!(result)))
}

fn dispatch_scheduler_parse_interval(args: &Value) -> Result<Json<Value>, WebError> {
    let value = require_string(args, "value")?;
    let result = crate::models::scheduler::parse_interval(&value);
    Ok(Json(serde_json::to_value(result).unwrap()))
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduler: Lock & Status
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_scheduler_lock_status() -> Result<Json<Value>, WebError> {
    let status = crate::utils::get_lock_status();
    Ok(Json(serde_json::to_value(LockStatus {
        is_holder: status.is_holder,
        is_locked_by_other: status.is_locked_by_other,
        pid: std::process::id(),
    })
    .unwrap()))
}

fn dispatch_scheduler_acquire_lock() -> Result<Json<Value>, WebError> {
    let acquired = crate::utils::acquire_and_hold_lock()
        .map_err(|e| WebError::Internal(format!("Lock error: {}", e)))?;
    Ok(Json(Value::Bool(acquired)))
}

fn dispatch_scheduler_release_lock() -> Result<Json<Value>, WebError> {
    let _ = crate::utils::release_held_lock();
    Ok(Json(serde_json::json!({ "status": "ok" })))
}

async fn dispatch_scheduler_get_status(state: &AppState) -> Result<Json<Value>, WebError> {
    use crate::commands::scheduler::SchedulerStatus;
    let lock_status = crate::utils::get_lock_status();
    // 与桌面端同源：锁只代表「本进程持有」，守护任务可能已 panic 退出。
    let healthy = crate::commands::scheduler::daemon_healthy(state).await;
    let pid = std::process::id();
    let status = SchedulerStatus {
        is_running: healthy,
        is_holder: lock_status.is_holder,
        is_locked_by_other: lock_status.is_locked_by_other,
        pid,
        message: if healthy {
            Some("调度器正在运行".to_string())
        } else if lock_status.is_holder {
            Some("守护进程未运行（锁已持有，守护任务未启动或已退出）".to_string())
        } else if lock_status.is_locked_by_other {
            Some("其他实例正在运行调度器".to_string())
        } else {
            Some("调度器未运行".to_string())
        },
    };
    Ok(Json(serde_json::to_value(status).unwrap()))
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduler: Templates
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_scheduler_list_templates(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.list_templates())
}

fn dispatch_scheduler_get_template(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.get_template(&id))
}

fn dispatch_scheduler_create_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CreateTemplateRequest {
        name: String,
        content: String,
        description: Option<String>,
        enabled: Option<bool>,
    }
    let req: CreateTemplateRequest = serde_json::from_value(args.clone())
        .map_err(|e| WebError::BadRequest(format!("Invalid template: {}", e)))?;
    let repo = get_scheduler_repo(state, args)?;
    let params = crate::models::scheduler::CreateTemplateParams {
        name: req.name,
        content: req.content,
        description: req.description,
        enabled: req.enabled.unwrap_or(true),
    };
    json_result!(repo.create_template(params))
}

fn dispatch_scheduler_update_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let template: PromptTemplate = serde_json::from_value(args.get("template").cloned().unwrap_or(Value::Null))
        .map_err(|e| WebError::BadRequest(format!("Invalid template: {}", e)))?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.update_template(template))
}

fn dispatch_scheduler_delete_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.delete_template(&id))
}

fn dispatch_scheduler_toggle_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let enabled = args
        .get("enabled")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| WebError::BadRequest("Missing 'enabled' field".into()))?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.toggle_template(&id, enabled))
}

fn dispatch_scheduler_build_prompt(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let template_id = require_string(args, "templateId")?;
    let task_name = require_string(args, "taskName")?;
    let user_prompt = require_string(args, "userPrompt")?;
    let repo = get_scheduler_repo(state, args)?;
    json_result!(repo.build_prompt_with_template(&template_id, &task_name, &user_prompt))
}

// ═══════════════════════════════════════════════════════════════════════════
// Protocol Documents (protocol-mode task files)
// ═══════════════════════════════════════════════════════════════════════════

/// 将 IO 错误转为 WebError（ BadRequest 表达"文件/路径问题"）
fn io_to_web(e: io::Error) -> WebError {
    WebError::BadRequest(format!("Protocol document IO error: {}", e))
}

fn dispatch_scheduler_read_protocol_documents(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let protocol = ProtocolTaskService::read_protocol(&work_dir, &task_path).map_err(io_to_web)?;
    let supplement =
        ProtocolTaskService::read_supplement(&work_dir, &task_path).map_err(io_to_web)?;
    let memory_index =
        ProtocolTaskService::read_memory_index(&work_dir, &task_path).map_err(io_to_web)?;
    let memory_tasks =
        ProtocolTaskService::read_memory_tasks(&work_dir, &task_path).map_err(io_to_web)?;
    to_json(ProtocolDocuments {
        protocol,
        supplement,
        memory_index,
        memory_tasks,
    })
}

fn dispatch_scheduler_build_protocol_prompt(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let protocol =
        ProtocolTaskService::read_protocol(&work_dir, &task_path).map_err(io_to_web)?;
    let supplement =
        ProtocolTaskService::read_supplement(&work_dir, &task_path).map_err(io_to_web)?;
    let memory_index =
        ProtocolTaskService::read_memory_index(&work_dir, &task_path).map_err(io_to_web)?;
    let memory_tasks =
        ProtocolTaskService::read_memory_tasks(&work_dir, &task_path).map_err(io_to_web)?;
    let user_content = ProtocolTaskService::extract_user_content(&supplement);
    let prompt = format!(
        "# 协议任务执行\n\n\
        请按照以下协议文档执行任务。\n\n\
        ---\n\n\
        ## 协议文档\n\n\
        {}\n\n\
        ---\n\n\
        ## 用户补充\n\n\
        {}\n\n\
        ---\n\n\
        ## 记忆索引（当前进度）\n\n\
        {}\n\n\
        ---\n\n\
        ## 任务队列\n\n\
        {}\n\n\
        ---\n\n\
        请按照协议文档的执行规则，先检查用户补充，然后推进主任务，最后更新记忆。",
        protocol,
        if user_content.trim().is_empty() {
            "（暂无用户补充）"
        } else {
            &user_content
        },
        memory_index,
        memory_tasks
    );
    to_json(prompt)
}

fn dispatch_scheduler_update_protocol(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let content = require_string(args, "content")?;
    ProtocolTaskService::update_protocol(&work_dir, &task_path, &content).map_err(io_to_web)?;
    to_json(serde_json::json!({ "ok": true }))
}

fn dispatch_scheduler_update_supplement(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let content = require_string(args, "content")?;
    ProtocolTaskService::update_supplement(&work_dir, &task_path, &content).map_err(io_to_web)?;
    to_json(serde_json::json!({ "ok": true }))
}

fn dispatch_scheduler_update_memory_index(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let content = require_string(args, "content")?;
    ProtocolTaskService::update_memory_index(&work_dir, &task_path, &content).map_err(io_to_web)?;
    to_json(serde_json::json!({ "ok": true }))
}

fn dispatch_scheduler_update_memory_tasks(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let content = require_string(args, "content")?;
    ProtocolTaskService::update_memory_tasks(&work_dir, &task_path, &content).map_err(io_to_web)?;
    to_json(serde_json::json!({ "ok": true }))
}

fn dispatch_scheduler_clear_supplement(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    ProtocolTaskService::clear_supplement(&work_dir, &task_path).map_err(io_to_web)?;
    to_json(serde_json::json!({ "ok": true }))
}

fn dispatch_scheduler_backup_supplement(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let content = require_string(args, "content")?;
    let path =
        ProtocolTaskService::backup_supplement(&work_dir, &task_path, &content).map_err(io_to_web)?;
    to_json(path)
}

fn dispatch_scheduler_backup_document(args: &Value) -> Result<Json<Value>, WebError> {
    let task_path = require_string(args, "taskPath")?;
    let work_dir = require_string(args, "workDir")?;
    let doc_name = require_string(args, "docName")?;
    let content = require_string(args, "content")?;
    let summary = optional_string(args, "summary");
    let path = ProtocolTaskService::backup_document(
        &work_dir,
        &task_path,
        &doc_name,
        &content,
        summary.as_deref(),
    )
    .map_err(io_to_web)?;
    to_json(path)
}

fn dispatch_scheduler_has_supplement_content(args: &Value) -> Result<Json<Value>, WebError> {
    let content = require_string(args, "content")?;
    to_json(ProtocolTaskService::has_supplement_content(&content))
}

fn dispatch_scheduler_needs_backup(args: &Value) -> Result<Json<Value>, WebError> {
    let content = require_string(args, "content")?;
    to_json(ProtocolTaskService::needs_backup(&content))
}

fn dispatch_scheduler_extract_user_content(args: &Value) -> Result<Json<Value>, WebError> {
    let content = require_string(args, "content")?;
    to_json(ProtocolTaskService::extract_user_content(&content))
}

fn dispatch_scheduler_render_protocol_document(args: &Value) -> Result<Json<Value>, WebError> {
    let template: ProtocolTemplate = serde_json::from_value(
        args.get("template").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid template: {}", e)))?;
    let params = optional_string_map(args, "params")?
        .unwrap_or_default();
    to_json(crate::models::scheduler::generate_protocol_document(
        &template,
        &params,
    ))
}

// ═══════════════════════════════════════════════════════════════════════════
// Protocol Templates (builtin + custom)
// ═══════════════════════════════════════════════════════════════════════════

fn get_protocol_template_service(state: &AppState) -> Result<ProtocolTemplateService, WebError> {
    let config_dir = get_config_dir(state)?;
    Ok(ProtocolTemplateService::new(&config_dir))
}

fn dispatch_scheduler_list_protocol_templates(
    state: &AppState,
) -> Result<Json<Value>, WebError> {
    let service = get_protocol_template_service(state)?;
    json_result!(service.list_templates())
}

fn dispatch_scheduler_list_protocol_templates_by_category(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    // category 前端传 lowercase 字符串（与 TaskCategory serde 一致）
    let category_str = require_string(args, "category")?;
    let category: TaskCategory = serde_json::from_value(Value::String(category_str))
        .map_err(|e| WebError::BadRequest(format!("Invalid category: {}", e)))?;
    let service = get_protocol_template_service(state)?;
    json_result!(service.list_templates_by_category(category))
}

fn dispatch_scheduler_get_protocol_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let service = get_protocol_template_service(state)?;
    json_result!(service.get_template(&id))
}

fn dispatch_scheduler_create_protocol_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let params: CreateProtocolTemplateParams = serde_json::from_value(
        args.get("params").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid template params: {}", e)))?;
    let service = get_protocol_template_service(state)?;
    json_result!(service.create_template(params))
}

fn dispatch_scheduler_update_protocol_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let params: CreateProtocolTemplateParams = serde_json::from_value(
        args.get("params").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid template params: {}", e)))?;
    let service = get_protocol_template_service(state)?;
    json_result!(service.update_template(&id, params))
}

fn dispatch_scheduler_delete_protocol_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let service = get_protocol_template_service(state)?;
    json_result!(service.delete_template(&id))
}

fn dispatch_scheduler_toggle_protocol_template(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let enabled = args
        .get("enabled")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| WebError::BadRequest("Missing 'enabled' field".into()))?;
    let service = get_protocol_template_service(state)?;
    json_result!(service.toggle_template(&id, enabled))
}

// ═══════════════════════════════════════════════════════════════════════════
// Integrations
// ═══════════════════════════════════════════════════════════════════════════

async fn dispatch_list_integration_instances(state: &AppState) -> Result<Json<Value>, WebError> {
    let manager = state.integration_manager.lock().await;
    let instances = manager.list_instances().await;
    Ok(Json(serde_json::to_value(instances).map_err(|e| {
        WebError::Internal(format!("Serialization error: {}", e))
    })?))
}

async fn dispatch_list_integration_instances_by_platform(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let platform_str = require_string(args, "platform")?;
    let platform: crate::integrations::types::Platform = platform_str
        .parse()
        .map_err(|e: String| WebError::BadRequest(format!("Invalid platform: {}", e)))?;
    let manager = state.integration_manager.lock().await;
    let instances = manager.list_instances_by_platform(platform).await;
    Ok(Json(serde_json::to_value(instances).map_err(|e| {
        WebError::Internal(format!("Serialization error: {}", e))
    })?))
}

async fn dispatch_get_active_integration_instance(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let platform_str = require_string(args, "platform")?;
    let platform: crate::integrations::types::Platform = platform_str
        .parse()
        .map_err(|e: String| WebError::BadRequest(format!("Invalid platform: {}", e)))?;
    let manager = state.integration_manager.lock().await;
    let instance = manager.get_active_instance(platform).await;
    Ok(Json(serde_json::to_value(instance).map_err(|e| {
        WebError::Internal(format!("Serialization error: {}", e))
    })?))
}

async fn dispatch_get_all_integration_status(state: &AppState) -> Result<Json<Value>, WebError> {
    let manager = state.integration_manager.lock().await;
    let statuses: std::collections::HashMap<String, _> = manager
        .all_status()
        .await
        .into_iter()
        .map(|(p, s)| (p.to_string(), s))
        .collect();
    Ok(Json(serde_json::to_value(statuses).map_err(|e| {
        WebError::Internal(format!("Serialization error: {}", e))
    })?))
}

// ═══════════════════════════════════════════════════════════════════════════
// Context Memory
// ═══════════════════════════════════════════════════════════════════════════


// ═══════════════════════════════════════════════════════════════════════════
// Config helpers
// ═══════════════════════════════════════════════════════════════════════════

async fn dispatch_set_work_dir(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let path: Option<String> = args.get("path")
        .and_then(|v| v.as_str())
        .map(String::from);
    let next_config = {
        let mut store = state.lock_config()?;
        let mut config = store.get().clone();
        config.work_dir = path.map(std::path::PathBuf::from);
        store.update(config).map_err(|e| WebError::Internal(e.to_string()))?;
        store.get().clone()
    };
    let mut registry = state.engine_registry.lock().await;
    registry.refresh_all_configs(next_config);
    drop(registry);
    Ok(Json(serde_json::json!({ "status": "ok" })))
}

async fn dispatch_reset_cli_config(state: &AppState) -> Result<Json<Value>, WebError> {
    let next_config = {
        let mut store = state.lock_config()?;
        let mut config = store.get().clone();
        config.claude_code.cli_path = "claude".to_string();
        store
            .update(config)
            .map_err(|e| WebError::Internal(e.to_string()))?;
        store.get().clone()
    };
    let mut registry = state.engine_registry.lock().await;
    registry.refresh_all_configs(next_config.clone());
    drop(registry);
    // 与桌面 Tauri 命令对齐：直接返回裸 Config（避免前端 configStore 把外层包装写进 config）
    serde_json::to_value(next_config)
        .map(Json)
        .map_err(|e| WebError::Internal(format!("序列化失败: {e}")))
}

/// 写入 Personal Hub session token（供 MCP server 认证 Supabase）
fn dispatch_set_personal_hub_session(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let session_token = args
        .get("sessionToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_default();

    let mut store = state.lock_config()?;
    let mut config = store.get().clone();
    config.personal_hub.session_token = session_token;
    store
        .update(config)
        .map_err(|e| WebError::Internal(e.to_string()))?;

    Ok(Json(serde_json::json!({ "status": "ok" })))
}

/// 读取当前 Personal Hub session token 状态（与前端 Promise<boolean> 对齐）
fn dispatch_get_personal_hub_session_token(state: &AppState) -> Result<Json<Value>, WebError> {
    let store = state.lock_config()?;
    let has_token = !store.get().personal_hub.session_token.is_empty();
    Ok(Json(Value::Bool(has_token)))
}

/// 解析 Remote 前端传入的 ModelProfile（若 apiKey 为哨兵 `__POLARIS_MASKED__`，从后端配置还原真实密钥）
fn resolve_remote_profile_secret(
    state: &AppState,
    mut profile: crate::models::config::ModelProfile,
) -> Result<crate::models::config::ModelProfile, WebError> {
    if profile.api_key == "__POLARIS_MASKED__" {
        let store = state.lock_config()?;
        if let Some(existing) = store.get().model_profiles.iter().find(|p| p.id == profile.id) {
            profile.api_key = existing.api_key.clone();
        }
    }
    Ok(profile)
}

async fn dispatch_test_model_profile_connection(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let profile: crate::models::config::ModelProfile = serde_json::from_value(
        args.get("profile").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid profile: {e}")))?;
    let profile = resolve_remote_profile_secret(state, profile)?;
    json_result!(crate::services::ModelProfileService::test_connection(&profile).await)
}

async fn dispatch_fetch_models_for_profile(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let profile: crate::models::config::ModelProfile = serde_json::from_value(
        args.get("profile").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid profile: {e}")))?;
    let profile = resolve_remote_profile_secret(state, profile)?;
    json_result!(crate::services::ModelProfileService::fetch_models(&profile).await)
}

fn dispatch_agnes_get_config() -> Result<Json<Value>, WebError> {
    json_result!(crate::commands::agnes::agnes_get_config_impl())
}

fn dispatch_agnes_save_config(args: &Value) -> Result<Json<Value>, WebError> {
    let opt = |k: &str| args.get(k).and_then(|v| v.as_str()).map(String::from);
    json_result!(crate::commands::agnes::agnes_save_config_impl(
        opt("apiKey"),
        opt("apiBase"),
        opt("imageModel"),
        opt("videoModel"),
        opt("defaultSize"),
    ))
}

async fn dispatch_agnes_generate_image(args: &Value) -> Result<Json<Value>, WebError> {
    let prompt = require_string(args, "prompt")?;
    let size = args.get("size").and_then(|v| v.as_str()).map(String::from);
    let response_format = args.get("responseFormat").and_then(|v| v.as_str()).map(String::from);
    let images: Option<Vec<String>> = args
        .get("images")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|i| i.as_str().map(String::from)).collect());
    json_result!(
        crate::commands::agnes::agnes_generate_image_impl(prompt, size, images, response_format).await
    )
}

async fn dispatch_agnes_create_video(args: &Value) -> Result<Json<Value>, WebError> {
    let prompt = require_string(args, "prompt")?;
    let u32_opt = |k: &str| args.get(k).and_then(|v| v.as_u64()).map(|n| n as u32);
    let u64_opt = |k: &str| args.get(k).and_then(|v| v.as_u64());
    let str_opt = |k: &str| args.get(k).and_then(|v| v.as_str()).map(String::from);
    let images: Option<Vec<String>> = args
        .get("images")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|i| i.as_str().map(String::from)).collect());
    json_result!(
        crate::commands::agnes::agnes_create_video_impl(
            prompt,
            u32_opt("width"),
            u32_opt("height"),
            u32_opt("numFrames"),
            u32_opt("frameRate"),
            str_opt("image"),
            images,
            str_opt("mode"),
            u64_opt("seed"),
            str_opt("negativePrompt"),
            u64_opt("numInferenceSteps"),
        )
        .await
    )
}

async fn dispatch_agnes_query_video(args: &Value) -> Result<Json<Value>, WebError> {
    let video_id = require_string(args, "videoId")?;
    json_result!(crate::commands::agnes::agnes_query_video_impl(video_id).await)
}

async fn dispatch_add_claude_permission_rules(args: &Value) -> Result<Json<Value>, WebError> {
    let kind = require_string(args, "kind")?;
    let rules: Vec<String> = args
        .get("rules")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|i| i.as_str().map(String::from)).collect())
        .unwrap_or_default();
    json_result!(crate::commands::claude_settings::add_claude_permission_rules(rules, kind).await)
}

async fn dispatch_cli_extract_structured(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let prompt = require_string(args, "prompt")?;
    let schema_json = require_string(args, "schemaJson")?;
    let workspace_dir = args.get("workspaceDir").and_then(|v| v.as_str()).map(String::from);
    let model = args.get("model").and_then(|v| v.as_str()).map(String::from);
    let claude_path = state.lock_config()?.get().resolve_claude_cmd();
    let res = tokio::task::spawn_blocking(move || {
        let svc = crate::services::cli_info_service::CliInfoService::new(claude_path);
        svc.extract_structured(&prompt, &schema_json, workspace_dir.as_deref(), model.as_deref())
    })
    .await
    .map_err(|e| WebError::Internal(format!("extract_structured join error: {e}")))?;
    json_result!(res)
}

// ═══════════════════════════════════════════════════════════════════════════
// File Explorer — delegate to command functions directly
// ═══════════════════════════════════════════════════════════════════════════

async fn dispatch_read_directory(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    json_result!(crate::commands::file_explorer::read_directory(path).await)
}

async fn dispatch_get_file_content(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    json_result!(crate::commands::file_explorer::get_file_content(path).await)
}

async fn dispatch_create_file(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    let content = args.get("content").and_then(|v| v.as_str()).map(String::from);
    json_result!(crate::commands::file_explorer::create_file(path, content).await)
}

async fn dispatch_create_directory(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    json_result!(crate::commands::file_explorer::create_directory(path).await)
}

async fn dispatch_delete_file(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    json_result!(crate::commands::file_explorer::delete_file(path).await)
}

async fn dispatch_rename_file(args: &Value) -> Result<Json<Value>, WebError> {
    let old_path = require_string(args, "oldPath")?;
    let new_name = require_string(args, "newName")?;
    json_result!(crate::commands::file_explorer::rename_file(old_path, new_name).await)
}

async fn dispatch_copy_path(args: &Value) -> Result<Json<Value>, WebError> {
    let source = require_string(args, "source")?;
    let destination = require_string(args, "destination")?;
    json_result!(crate::commands::file_explorer::copy_path(source, destination).await)
}

async fn dispatch_move_path(args: &Value) -> Result<Json<Value>, WebError> {
    let source = require_string(args, "source")?;
    let destination = require_string(args, "destination")?;
    json_result!(crate::commands::file_explorer::move_path(source, destination).await)
}

async fn dispatch_copy_path_to_directory(args: &Value) -> Result<Json<Value>, WebError> {
    let source = require_string(args, "source")?;
    let target_dir = require_string(args, "targetDir")?;
    json_result!(crate::commands::file_explorer::copy_path_to_directory(source, target_dir).await)
}

async fn dispatch_move_path_to_directory(args: &Value) -> Result<Json<Value>, WebError> {
    let source = require_string(args, "source")?;
    let target_dir = require_string(args, "targetDir")?;
    json_result!(crate::commands::file_explorer::move_path_to_directory(source, target_dir).await)
}

async fn dispatch_save_dropped_file_to_directory(args: &Value) -> Result<Json<Value>, WebError> {
    let target_dir = require_string(args, "targetDir")?;
    let file_name = require_string(args, "fileName")?;
    let content_base64 = require_string(args, "contentBase64")?;
    json_result!(crate::commands::file_explorer::save_dropped_file_to_directory(target_dir, file_name, content_base64).await)
}

async fn dispatch_set_file_clipboard(args: &Value) -> Result<Json<Value>, WebError> {
    let paths = args
        .get("paths")
        .and_then(|v| v.as_array())
        .ok_or_else(|| WebError::BadRequest("missing paths".to_string()))?
        .iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect::<Vec<_>>();
    let operation = serde_json::from_value(
        args.get("operation")
            .cloned()
            .ok_or_else(|| WebError::BadRequest("missing operation".to_string()))?,
    )
    .map_err(|e| WebError::BadRequest(e.to_string()))?;
    json_result!(crate::commands::file_clipboard::set_file_clipboard(paths, operation).await)
}

async fn dispatch_get_file_clipboard() -> Result<Json<Value>, WebError> {
    json_result!(crate::commands::file_clipboard::get_file_clipboard().await)
}

async fn dispatch_search_files(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path").or_else(|_| require_string(args, "workDir"))?;
    let query = require_string(args, "query")?;
    let max_results = args.get("maxDepth").or_else(|| args.get("maxResults")).and_then(|v| v.as_u64()).map(|n| n as usize);
    json_result!(crate::commands::file_explorer::search_files(path, query, max_results).await)
}

async fn dispatch_search_file_contents(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path").or_else(|_| require_string(args, "workDir"))?;
    let query = require_string(args, "query")?;
    let case_sensitive = args.get("caseSensitive").and_then(|v| v.as_bool());
    let whole_word = args.get("wholeWord").and_then(|v| v.as_bool());
    let max_results = args.get("maxResults").and_then(|v| v.as_u64()).map(|n| n as usize);
    json_result!(crate::commands::file_explorer::search_file_contents(path, query, case_sensitive, whole_word, max_results).await)
}

async fn dispatch_search_file_contents_detailed(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path").or_else(|_| require_string(args, "workDir"))?;
    let query = require_string(args, "query")?;
    let case_sensitive = args.get("caseSensitive").and_then(|v| v.as_bool());
    let whole_word = args.get("wholeWord").and_then(|v| v.as_bool());
    let max_results = args.get("maxResults").and_then(|v| v.as_u64()).map(|n| n as usize);
    json_result!(crate::commands::file_explorer::search_file_contents_detailed(path, query, case_sensitive, whole_word, max_results).await)
}

async fn dispatch_read_commands(args: &Value) -> Result<Json<Value>, WebError> {
    let work_dir = args.get("workDir").and_then(|v| v.as_str()).map(String::from);
    json_result!(crate::commands::file_explorer::read_commands(work_dir).await)
}

async fn dispatch_download_file_binary(args: &Value) -> Result<Json<Value>, WebError> {
    let path = require_string(args, "path")?;
    json_result!(crate::commands::file_explorer::download_file_binary(path).await)
}

// ═══════════════════════════════════════════════════════════════════════════
// LSP 语言服务器配置（需求库 #030：Web 模式 lsp_config_* 桥接）
//
// 实现走 LspConfigRepository 直读写（config_dir/lsp/servers.json），
// 与桌面端 commands::lsp.rs 同一持久化路径。注意【每次调用构建新鲜仓库实例】
// 而非复用 state.lsp_config 长驻缓存：桌面端（主实例）与本 Web 实例可能同时
// ═══════════════════════════════════════════════════════════════════════════
// LSP 配置管理（统一复用 AppState.lsp_config 共享仓库，与桌面命令同源）
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_lsp_config_list(state: &AppState) -> Result<Json<Value>, WebError> {
    let repo = state
        .lsp_config
        .lock()
        .map_err(|e| WebError::Internal(e.to_string()))?;
    serde_json::to_value(repo.list().to_vec())
        .map(Json)
        .map_err(|e| WebError::Internal(format!("Serialization error: {}", e)))
}

fn dispatch_lsp_config_upsert(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct EntryArgs {
        id: String,
        name: String,
        languages: Vec<String>,
        #[serde(default)]
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default = "default_true")]
        enabled: bool,
        #[serde(default = "default_mode")]
        mode: String,
    }
    fn default_true() -> bool {
        true
    }
    fn default_mode() -> String {
        "lsp".to_string()
    }

    let entry: EntryArgs = serde_json::from_value(args.get("entry").cloned().unwrap_or(Value::Null))
        .map_err(|e| WebError::BadRequest(format!("Invalid entry: {}", e)))?;
    let entry = crate::services::lsp_config_repository::LspServerEntry {
        id: entry.id,
        name: entry.name,
        languages: entry.languages,
        command: entry.command,
        args: entry.args,
        enabled: entry.enabled,
        mode: entry.mode,
    };
    let mut repo = state
        .lsp_config
        .lock()
        .map_err(|e| WebError::Internal(e.to_string()))?;
    repo.upsert(entry)?;
    Ok(Json(Value::Null))
}

fn dispatch_lsp_config_remove(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let mut repo = state
        .lsp_config
        .lock()
        .map_err(|e| WebError::Internal(e.to_string()))?;
    repo.remove(&id)?;
    Ok(Json(Value::Null))
}

fn dispatch_lsp_config_toggle(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let enabled = args
        .get("enabled")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| WebError::BadRequest("Missing required field: enabled".into()))?;
    let mut repo = state
        .lsp_config
        .lock()
        .map_err(|e| WebError::Internal(e.to_string()))?;
    repo.set_enabled(&id, enabled)?;
    Ok(Json(Value::Null))
}

/// 命令存在性校验（与桌面 lsp_check_command 同实现，纯 PATH 探测无 AppHandle 依赖）
fn dispatch_lsp_check_command(args: &Value) -> Result<Json<Value>, WebError> {
    let command = require_string(args, "command")?;
    let resolved = crate::services::lsp::which_command(&command);
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct LspCommandCheck {
        found: bool,
        resolved_path: Option<String>,
    }
    serde_json::to_value(LspCommandCheck {
        found: resolved.is_some(),
        resolved_path: resolved,
    })
    .map(Json)
    .map_err(|e| WebError::Internal(format!("Serialization error: {}", e)))
}

// ── LSP 索引模式（tree-sitter + SQLite，无常驻进程，Web 模式可用）──────────

fn dispatch_lsp_index_references(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        let symbol = require_string(args, "symbol")?;
        let extensions: Vec<String> = args
            .get("extensions")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        // 与桌面命令同语义：性能开关关闭或索引未就绪时回退 regex 扫描
        let enabled = state
            .config_store
            .lock()
            .ok()
            .map(|s| s.get().performance.lsp_index)
            .unwrap_or(false);
        if !enabled {
            return json_result!(crate::services::lsp_index::find_references(&root, &symbol, &extensions));
        }
        let svc = state.lsp_index_service.clone();
        let workspace = std::path::Path::new(&root);
        let _ = svc.open_workspace(workspace);
        let status = svc.status(workspace);
        if status.files > 0 {
            let dirty = parse_dirty_buffers(args);
            json_result!(svc.find_references(workspace, &symbol, 5000, &dirty))
        } else {
            json_result!(crate::services::lsp_index::find_references(&root, &symbol, &extensions))
        }
    }
}

fn dispatch_lsp_index_definition(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        let symbol = require_string(args, "symbol")?;
        let language = require_string(args, "language")?;
        let extensions: Vec<String> = args
            .get("extensions")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let current_file = args.get("currentFile").and_then(|v| v.as_str()).map(String::from);
        let enabled = state
            .config_store
            .lock()
            .ok()
            .map(|s| s.get().performance.lsp_index)
            .unwrap_or(false);
        if !enabled {
            return json_result!(crate::services::lsp_index::find_definition(&root, &symbol, &language, &extensions));
        }
        let svc = state.lsp_index_service.clone();
        let workspace = std::path::Path::new(&root);
        let _ = svc.open_workspace(workspace);
        let status = svc.status(workspace);
        if status.files > 0 {
            let dirty = parse_dirty_buffers(args);
            json_result!(svc.find_definition(workspace, &symbol, current_file.as_deref(), &dirty))
        } else {
            json_result!(crate::services::lsp_index::find_definition(&root, &symbol, &language, &extensions))
        }
    }
}

#[cfg(feature = "lsp-index")]
fn parse_dirty_buffers(args: &Value) -> Vec<crate::services::lsp_index::DirtyBuffer> {
    args.get("liveOverrides")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| serde_json::from_value(v.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

fn dispatch_lsp_index_open(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        // 与桌面命令同语义：性能开关关闭时明确报错（前端 IndexEngineSection 据此提示）
        let enabled = state
            .config_store
            .lock()
            .ok()
            .map(|s| s.get().performance.lsp_index)
            .unwrap_or(false);
        if !enabled {
            return Err(WebError::BadRequest(
                "LSP 智能索引已禁用（performance.lspIndex=false）".into(),
            ));
        }
        let svc = state.lsp_index_service.clone();
        let workspace = std::path::Path::new(&root);
        json_result!(svc.open_workspace(workspace).map(|_| svc.status(workspace)))
    }
}

fn dispatch_lsp_index_close(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        let svc = state.lsp_index_service.clone();
        svc.close_workspace(std::path::Path::new(&root));
        Ok(Json(Value::Null))
    }
}

fn dispatch_lsp_index_rebuild(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        let enabled = state
            .config_store
            .lock()
            .ok()
            .map(|s| s.get().performance.lsp_index)
            .unwrap_or(false);
        if !enabled {
            return Ok(Json(Value::Null));
        }
        let svc = state.lsp_index_service.clone();
        // 后台全量重建：触发失败仅告警（与桌面命令「静默跳过」语义一致，不阻塞响应）
        if let Err(e) = svc.rebuild_full_async(std::path::Path::new(&root)) {
            tracing::warn!("[Web:IPC] lsp_index_rebuild 触发失败: {}", e);
        }
        Ok(Json(Value::Null))
    }
}

fn dispatch_lsp_index_status(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        let svc = state.lsp_index_service.clone();
        let status = svc.status(std::path::Path::new(&root));
        serde_json::to_value(status)
            .map(Json)
            .map_err(|e| WebError::Internal(format!("Serialization error: {}", e)))
    }
}

fn dispatch_lsp_index_update_file(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    #[cfg(not(feature = "lsp-index"))]
    {
        let _ = (state, args);
        Err(WebError::BadRequest(
            "LSP 索引引擎未编译（lsp-index feature 关闭）".into(),
        ))
    }
    #[cfg(feature = "lsp-index")]
    {
        let root = require_string(args, "root")?;
        let abs_path = require_string(args, "absPath")?;
        let enabled = state
            .config_store
            .lock()
            .ok()
            .map(|s| s.get().performance.lsp_index)
            .unwrap_or(false);
        if !enabled {
            return Ok(Json(Value::Null));
        }
        let svc = state.lsp_index_service.clone();
        json_result!(svc.update_file(std::path::Path::new(&root), std::path::Path::new(&abs_path)))
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Requirement
// ═══════════════════════════════════════════════════════════════════════════

fn get_req_repo(state: &AppState, args: &Value) -> Result<crate::services::unified_requirement_repository::UnifiedRequirementRepository, WebError> {
    let config_dir = get_config_dir(state)?;
    // Frontend wraps args in { params: { workspacePath, ... } }
    let wp = args.get("workspacePath")
        .or_else(|| args.get("params").and_then(|p| p.get("workspacePath")))
        .and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()).map(std::path::PathBuf::from);
    let repo = crate::services::unified_requirement_repository::UnifiedRequirementRepository::new(config_dir, wp);
    repo.register_workspace().ok();
    Ok(repo)
}

/// Extract a string field from args, checking both top-level and nested `params`.
fn req_string(args: &Value, key: &str) -> Result<String, WebError> {
    args.get(key).and_then(|v| v.as_str()).map(String::from)
        .or_else(|| args.get("params").and_then(|p| p.get(key)).and_then(|v| v.as_str()).map(String::from))
        .ok_or_else(|| WebError::BadRequest(format!("Missing required field: {}", key)))
}

fn dispatch_list_requirements(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let repo = get_req_repo(state, args)?;
    let scope = match args.get("scope").and_then(|v| v.as_str()).unwrap_or("workspace") {
        "all" => crate::models::requirement::QueryScope::All, _ => crate::models::requirement::QueryScope::Workspace,
    };
    let mut reqs = repo.list_requirements(scope)?;
    if let Some(l) = args.get("limit").and_then(|v| v.as_u64()) { reqs.truncate(l as usize); }
    Ok(Json(serde_json::to_value(reqs).unwrap_or_default()))
}
fn dispatch_create_requirement(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let repo = get_req_repo(state, args)?;
    let title = require_string(args, "title")?;
    let description = args.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let priority = args.get("priority").and_then(|v| v.as_str())
        .and_then(|p| serde_json::from_value(serde_json::Value::String(p.to_string())).ok());
    let tags = args.get("tags").and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>());
    let cp = crate::models::requirement::RequirementCreateParams {
        title, description, priority, tags,
        ..Default::default()
    };
    json_result!(repo.create_requirement(cp))
}
fn dispatch_update_requirement(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = req_string(args, "id")?;
    let repo = get_req_repo(state, args)?;
    let mut u = crate::models::requirement::RequirementUpdateParams::default();
    // Check both top-level and nested params for all fields
    if let Ok(v) = req_string(args, "title") { u.title = Some(v); }
    if let Ok(v) = req_string(args, "description") { u.description = Some(v); }
    if let Some(v) = args.get("status").or_else(|| args.get("params").and_then(|p| p.get("status"))).and_then(|v| v.as_str()) {
        u.status = serde_json::from_value(serde_json::Value::String(v.to_string())).ok();
    }
    if let Some(v) = args.get("priority").or_else(|| args.get("params").and_then(|p| p.get("priority"))).and_then(|v| v.as_str()) {
        u.priority = serde_json::from_value(serde_json::Value::String(v.to_string())).ok();
    }
    if let Some(v) = args.get("tags").or_else(|| args.get("params").and_then(|p| p.get("tags"))) { u.tags = Some(serde_json::from_value(v.clone()).unwrap_or_default()); }
    json_result!(repo.update_requirement(&id, u))
}
fn dispatch_delete_requirement(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = req_string(args, "id")?;
    json_result!(get_req_repo(state, args)?.delete_requirement(&id))
}
fn dispatch_save_requirement_prototype(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = req_string(args, "id")?;
    let html = req_string(args, "html")?;
    json_result!(get_req_repo(state, args)?.save_prototype(&id, &html))
}
fn dispatch_read_requirement_prototype(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    // Frontend sends "prototypePath" for the path to read
    let prototype_path = req_string(args, "prototypePath")?;
    let repo = get_req_repo(state, args)?;
    json_result!(repo.read_prototype(&prototype_path))
}
fn dispatch_requirement_workspace_breakdown(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    json_result!(get_req_repo(state, args)?.get_workspace_breakdown())
}


// ═══════════════════════════════════════════════════════════════════════════
// Terminal
// ═══════════════════════════════════════════════════════════════════════════

fn optional_string(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .map(String::from)
}

fn optional_u16(args: &Value, key: &str) -> Result<Option<u16>, WebError> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }

    let parsed = match value {
        Value::Number(number) => number.as_u64(),
        Value::String(text) if text.trim().is_empty() => return Ok(None),
        Value::String(text) => text.trim().parse::<u64>().ok(),
        _ => None,
    }
    .ok_or_else(|| WebError::BadRequest(format!("Invalid numeric field: {}", key)))?;

    u16::try_from(parsed)
        .map(Some)
        .map_err(|_| WebError::BadRequest(format!("{} is out of range for u16", key)))
}

fn optional_string_map(args: &Value, key: &str) -> Result<Option<HashMap<String, String>>, WebError> {
    let Some(value) = args.get(key) else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }

    serde_json::from_value(value.clone())
        .map(Some)
        .map_err(|error| WebError::BadRequest(format!("Invalid {} map: {}", key, error)))
}

// 根因：TerminalManager::create_session（PTY 会话创建）在 terminal.rs 按
// `not(target_os = "android")` 门控，android target 下方法不存在。本 dispatch
// 函数与该门控精确对齐拆成两份：android 返回显式 4xx，其余平台原实现不变
// （web 独立版 polaris-web 的终端能力不受影响）。
#[cfg(not(target_os = "android"))]
fn dispatch_terminal_create(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let cols = optional_u16(args, "cols")?.unwrap_or(80);
    let rows = optional_u16(args, "rows")?.unwrap_or(24);
    let env = optional_string_map(args, "env")?;

    let manager = state
        .terminal_manager
        .lock()
        .map_err(|error| WebError::Internal(error.to_string()))?;

    json_result!(manager.create_session(
        crate::commands::terminal::TerminalEventSink::Web(state.event_broadcast.clone()),
        optional_string(args, "name"),
        optional_string(args, "cwd"),
        cols,
        rows,
        optional_string(args, "initialCommand"),
        env,
        optional_string(args, "purpose"),
        optional_string(args, "scriptId"),
    ))
}

#[cfg(target_os = "android")]
fn dispatch_terminal_create(_state: &AppState, _args: &Value) -> Result<Json<Value>, WebError> {
    Err(WebError::BadRequest("终端功能仅在桌面端可用".into()))
}

/// 查询聊天会话是否仍在任一引擎中运行。
///
/// Web 端断线重连（resume-gap 兜底恢复）后调用，决定前端是否恢复
/// isStreaming 状态：进程仍在 → 继续等待后续事件；已结束 → 标记完成。
async fn dispatch_is_chat_session_running(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let session_id = require_string(args, "sessionId")?;
    let registry = state.engine_registry.lock().await;
    let running = registry.is_session_active(&session_id);
    Ok(Json(serde_json::json!({ "running": running })))
}

fn dispatch_terminal_write(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let session_id = require_string(args, "sessionId")?;
    let data = require_string(args, "data")?;
    let manager = state
        .terminal_manager
        .lock()
        .map_err(|error| WebError::Internal(error.to_string()))?;
    json_result!(manager.write(&session_id, &data))
}

fn dispatch_terminal_resize(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let session_id = require_string(args, "sessionId")?;
    let cols = optional_u16(args, "cols")?
        .ok_or_else(|| WebError::BadRequest("Missing required field: cols".into()))?;
    let rows = optional_u16(args, "rows")?
        .ok_or_else(|| WebError::BadRequest("Missing required field: rows".into()))?;
    let manager = state
        .terminal_manager
        .lock()
        .map_err(|error| WebError::Internal(error.to_string()))?;
    json_result!(manager.resize(&session_id, cols, rows))
}

fn dispatch_terminal_close(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let session_id = require_string(args, "sessionId")?;
    let manager = state
        .terminal_manager
        .lock()
        .map_err(|error| WebError::Internal(error.to_string()))?;
    json_result!(manager.close_session(&session_id))
}

fn dispatch_terminal_list(state: &AppState) -> Result<Json<Value>, WebError> {
    let manager = state
        .terminal_manager
        .lock()
        .map_err(|error| WebError::Internal(error.to_string()))?;
    json_result!(manager.list_sessions())
}

fn dispatch_terminal_get(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let session_id = require_string(args, "sessionId")?;
    let manager = state
        .terminal_manager
        .lock()
        .map_err(|error| WebError::Internal(error.to_string()))?;
    json_result!(manager.get_session(&session_id))
}

async fn dispatch_terminal_discover_scripts(args: &Value) -> Result<Json<Value>, WebError> {
    let workspace_path = require_string(args, "workspacePath")?;
    json_result!(crate::commands::terminal_script::terminal_discover_scripts(workspace_path).await)
}

#[cfg(feature = "tauri-app")]
fn dispatch_terminal_open_in_external(args: &Value) -> Result<Json<Value>, WebError> {
    let command = require_string(args, "command")?;
    let cwd = args.get("cwd").and_then(|v| v.as_str()).map(|s| s.to_string());
    let env = args.get("env").and_then(|v| {
        v.as_object().map(|obj| obj.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string())).collect())
    });
    json_result!(crate::commands::terminal::terminal_open_in_external(command, cwd, env))
}


// ═══════════════════════════════════════════════════════════════════════════
// Other common commands
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_cli_get_agents(state: &AppState) -> Result<Json<Value>, WebError> {
    let p = state.lock_config()?.get().resolve_claude_cmd();
    let svc = crate::services::cli_info_service::CliInfoService::new(p);
    json_result!(svc.get_agents())
}
fn dispatch_cli_get_auth_status(state: &AppState) -> Result<Json<Value>, WebError> {
    let p = state.lock_config()?.get().resolve_claude_cmd();
    let svc = crate::services::cli_info_service::CliInfoService::new(p);
    json_result!(svc.get_auth_status())
}
fn dispatch_cli_get_version(state: &AppState) -> Result<Json<Value>, WebError> {
    let p = state.lock_config()?.get().resolve_claude_cmd();
    let svc = crate::services::cli_info_service::CliInfoService::new(p);
    json_result!(svc.get_version())
}
fn dispatch_cli_check_installed(args: &Value) -> Result<Json<Value>, WebError> {
    let cli_name = require_string(args, "cliName")?;
    let installed = crate::services::cli_info_service::check_cli_installed(&cli_name);
    Ok(Json(Value::Bool(installed)))
}
fn dispatch_cli_find_paths(args: &Value) -> Result<Json<Value>, WebError> {
    let cli_name = require_string(args, "cliName")?;
    let paths = crate::services::cli_info_service::find_cli_paths(&cli_name);
    Ok(Json(serde_json::to_value(paths).unwrap_or_default()))
}
fn dispatch_cli_get_version_for(args: &Value) -> Result<Json<Value>, WebError> {
    let cli_name = require_string(args, "cliName")?;
    let version = crate::services::cli_info_service::get_cli_version(&cli_name).ok();
    Ok(Json(serde_json::to_value(version).unwrap_or(Value::Null)))
}
async fn dispatch_baidu_translate(args: &Value) -> Result<Json<Value>, WebError> {
    let text = require_string(args, "text")?;
    let app_id = require_string(args, "appId")?;
    let secret_key = require_string(args, "secretKey")?;
    let to = args.get("to").and_then(|v| v.as_str()).map(String::from);
    Ok(Json(serde_json::to_value(crate::commands::translate::baidu_translate(text, app_id, secret_key, to).await).unwrap_or_default()))
}
fn dispatch_find_claude_paths() -> Result<Json<Value>, WebError> {
    Ok(Json(serde_json::to_value(crate::services::config_store::ConfigStore::find_claude_paths()).unwrap_or_default()))
}
fn dispatch_validate_claude_path(args: &Value) -> Result<Json<Value>, WebError> {
    let p = require_string(args, "path")?;
    let res = match crate::services::config_store::ConfigStore::validate_claude_path(p) {
        Ok((valid, error, version)) => serde_json::json!({
            "valid": valid,
            "error": error,
            "version": version,
        }),
        Err(_) => serde_json::json!({
            "valid": false,
            "error": "验证过程中发生错误",
            "version": null,
        }),
    };
    Ok(Json(res))
}
fn dispatch_detect_claude(state: &AppState) -> Result<Json<Value>, WebError> {
    let store = state.lock_config()?;
    Ok(Json(serde_json::to_value(store.detect_claude()).unwrap_or_default()))
}
async fn dispatch_read_claude_settings() -> Result<Json<Value>, WebError> {
    json_result!(crate::commands::claude_settings::read_claude_settings().await)
}
async fn dispatch_get_claude_settings_path() -> Result<Json<Value>, WebError> {
    json_result!(crate::commands::claude_settings::get_claude_settings_path().await)
}
fn dispatch_write_file_absolute(args: &Value) -> Result<Json<Value>, WebError> {
    let p = require_string(args, "path")?;
    let c = require_string(args, "content")?;
    std::fs::write(&p, c).map_err(|e| WebError::Internal(e.to_string()))?;
    Ok(Json(serde_json::json!({ "status": "ok" })))
}
fn dispatch_read_file_absolute(args: &Value) -> Result<Json<Value>, WebError> {
    let p = require_string(args, "path")?;
    let c = std::fs::read_to_string(&p).map_err(|e| WebError::Internal(e.to_string()))?;
    Ok(Json(Value::String(c)))
}

// ═══════════════════════════════════════════════════════════════════════════
// Scheduler: Run & Protocol (web-compatible implementations)
// ═══════════════════════════════════════════════════════════════════════════

async fn dispatch_scheduler_start(state: Arc<AppState>) -> Result<Json<Value>, WebError> {
    use crate::commands::scheduler::SchedulerStatus;
    let pid = std::process::id();

    // 与桌面端同源的启动前判断：锁被持有不代表守护任务还活着。
    // 不健康时释放孤儿锁并继续重新启动。
    if crate::utils::is_holding_lock() {
        let healthy = crate::commands::scheduler::daemon_healthy(&state).await;
        if healthy {
            return Ok(Json(serde_json::to_value(SchedulerStatus {
                is_running: true,
                is_holder: true,
                is_locked_by_other: false,
                pid,
                message: Some("调度器已在运行".to_string()),
            }).unwrap()));
        }
        tracing::warn!("[Scheduler] Web 启动检测到孤儿锁，释放后重新启动");
        let _ = crate::utils::release_held_lock();
    }

    // 性能开关：与桌面端一致，避免 Web 侧绕过 schedulerDaemon 门控
    if !state.config_store.lock().ok().map(|s| s.get().performance.scheduler_daemon).unwrap_or(false) {
        return Ok(Json(serde_json::to_value(SchedulerStatus {
            is_running: false,
            is_holder: false,
            is_locked_by_other: false,
            pid,
            message: Some("调度器守护进程已禁用，请在设置中启用".to_string()),
        }).unwrap()));
    }

    match crate::utils::acquire_and_hold_lock() {
        Ok(true) => {
            let config_dir = state.app_config_dir.get()
                .cloned()
                .unwrap_or_else(|| crate::services::data_root::data_root().config_dir());

            let mut daemon = crate::services::scheduler_daemon::SchedulerDaemon::new(config_dir, None);
            // Web 模式:无 AppHandle,用 start_with_ctx + WS broadcast
            let executor_registry = state.executor_registry.clone();
            let executor_ctx = crate::services::executor::ExecutorContext::from_app_state(&state);
            daemon.start_with_ctx(executor_registry, executor_ctx)
                .map_err(|e| WebError::Internal(format!("启动调度器失败: {}", e)))?;

            let mut scheduler_daemon = state.scheduler_daemon.lock().await;
            *scheduler_daemon = Some(std::sync::Arc::new(daemon));

            Ok(Json(serde_json::to_value(SchedulerStatus {
                is_running: true,
                is_holder: true,
                is_locked_by_other: false,
                pid,
                message: Some("调度器启动成功".to_string()),
            }).unwrap()))
        }
        Ok(false) => Ok(Json(serde_json::to_value(SchedulerStatus {
            is_running: false,
            is_holder: false,
            is_locked_by_other: true,
            pid,
            message: Some("无法启动：其他实例正在运行调度器".to_string()),
        }).unwrap())),
        Err(e) => Err(WebError::Internal(format!("启动调度器失败: {}", e))),
    }
}

async fn dispatch_scheduler_stop(state: &AppState) -> Result<Json<Value>, WebError> {
    use crate::commands::scheduler::SchedulerStatus;
    let pid = std::process::id();

    if !crate::utils::is_holding_lock() {
        return Ok(Json(serde_json::to_value(SchedulerStatus {
            is_running: false,
            is_holder: false,
            is_locked_by_other: crate::utils::get_lock_status().is_locked_by_other,
            pid,
            message: Some("调度器未在运行".to_string()),
        }).unwrap()));
    }

    {
        let mut scheduler_daemon = state.scheduler_daemon.lock().await;
        if let Some(daemon) = scheduler_daemon.take() {
            daemon.stop().ok();
        }
    }

    let _ = crate::utils::release_held_lock();

    Ok(Json(serde_json::to_value(SchedulerStatus {
        is_running: false,
        is_holder: false,
        is_locked_by_other: false,
        pid,
        message: Some("调度器已停止".to_string()),
    }).unwrap()))
}

async fn dispatch_scheduler_run_task(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let workspace_path = args.get("workspacePath").and_then(|v| v.as_str()).map(String::from);
    let workspace_path_buf = workspace_path.filter(|p| !p.trim().is_empty()).map(std::path::PathBuf::from);

    let config_dir = state.app_config_dir.get()
        .cloned()
        .unwrap_or_else(|| crate::services::data_root::data_root().config_dir());

    let repository = crate::services::unified_scheduler_repository::UnifiedSchedulerRepository::new(config_dir, workspace_path_buf);
    let task = repository.update_task_status(&id, crate::models::scheduler::TaskStatus::Running)
        .map_err(|e| WebError::Internal(format!("更新任务状态失败: {}", e)))?;

    Ok(Json(serde_json::to_value(task).unwrap()))
}

async fn dispatch_scheduler_update_run_status(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let id = require_string(args, "id")?;
    let status = require_string(args, "status")?;
    let workspace_path = args.get("workspacePath").and_then(|v| v.as_str()).map(String::from);
    let workspace_path_buf = workspace_path.filter(|p| !p.trim().is_empty()).map(std::path::PathBuf::from);

    let config_dir = state.app_config_dir.get()
        .cloned()
        .unwrap_or_else(|| crate::services::data_root::data_root().config_dir());

    let repository = crate::services::unified_scheduler_repository::UnifiedSchedulerRepository::new(config_dir, workspace_path_buf);
    let task_status = match status.as_str() {
        "success" => crate::models::scheduler::TaskStatus::Success,
        _ => crate::models::scheduler::TaskStatus::Failed,
    };
    let task = repository.update_task_status(&id, task_status)
        .map_err(|e| WebError::Internal(format!("更新任务状态失败: {}", e)))?;

    Ok(Json(serde_json::to_value(task).unwrap()))
}

async fn dispatch_write_claude_settings(args: &Value) -> Result<Json<Value>, WebError> {
    let settings: crate::commands::claude_settings::ClaudeSettings = serde_json::from_value(
        args.get("settings").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("Invalid settings: {}", e)))?;
    crate::commands::claude_settings::write_claude_settings(settings)
        .await
        .map_err(|e| WebError::Internal(format!("Write settings failed: {}", e)))?;
    Ok(Json(serde_json::json!({ "status": "ok" })))
}

// ═══════════════════════════════════════════════════════════════════════════
// File Watcher
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_fs_watch_stop(state: &AppState) -> Result<Json<Value>, WebError> {
    let mut manager = state
        .file_watcher_manager
        .lock()
        .map_err(|e| WebError::Internal(e.to_string()))?;
    manager.stop();
    Ok(Json(serde_json::json!({ "status": "ok" })))
}

// ═══════════════════════════════════════════════════════════════════════════
// Plugin
// ═══════════════════════════════════════════════════════════════════════════

/// 注册插件引擎（前端插件系统 contributes.engines 触发）。
/// 与 Tauri 命令 `register_plugin_engine` 同源，绕开 tauri-app cfg 门控。
async fn dispatch_register_plugin_engine(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let engine = args.get("engine").cloned().ok_or_else(|| {
        WebError::BadRequest("register_plugin_engine 缺少 engine 参数".into())
    })?;
    let parsed: crate::ai::PluginEngineConfig = serde_json::from_value(engine).map_err(|e| {
        WebError::BadRequest(format!("PluginEngineConfig 反序列化失败: {}", e))
    })?;
    let mut registry = state.engine_registry.lock().await;
    registry
        .register_plugin_engine(parsed)
        .map_err(bad_request)?;
    Ok(Json(Value::Null))
}

/// 注销插件引擎。
async fn dispatch_unregister_plugin_engine(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let engine_id = require_string(args, "engineId")?;
    let mut registry = state.engine_registry.lock().await;
    registry
        .unregister_plugin_engine(&engine_id)
        .map_err(bad_request)?;
    Ok(Json(Value::Null))
}
// ═══════════════════════════════════════════════════════════════════════════
// MCP Manager
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_plugin_state_load(state: &AppState) -> Result<Json<Value>, WebError> {
    let service =
        crate::services::plugin_state_service::PluginStateService::new(get_config_dir(state)?);
    json_result!(service.load())
}

fn dispatch_plugin_state_save(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let states: crate::models::plugin_state::PluginStateMap =
        serde_json::from_value(args.get("states").cloned().unwrap_or(Value::Null))
            .map_err(|e| WebError::BadRequest(format!("Invalid plugin states: {}", e)))?;
    let config_dir = get_config_dir(state)?;
    let service =
        crate::services::plugin_state_service::PluginStateService::new(config_dir.clone());
    service.save(&states).map_err(|e| {
        WebError::Internal(format!("Failed to save plugin states: {}", e))
    })?;

    // 后端统一感知：diff 旧状态 → 广播 plugin.lifecycle(state_changed) → 返回变更概览
    let overview = crate::services::plugin_events::handle_plugin_state_change(
        &config_dir,
        &states,
        &state.event_broadcast,
    );
    Ok(Json(serde_json::json!({ "ok": true, "lifecycle": overview })))
}

async fn dispatch_plugin_get_config(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let plugin_id = require_string(args, "pluginId")?;
    // 权限校验（复用 Tauri 命令层同款逻辑）
    check_plugin_config_permission(state, &plugin_id, false)?;
    let value = {
        let store = state.lock_config()?;
        store
            .get()
            .plugins
            .get(&plugin_id)
            .cloned()
            .unwrap_or(Value::Null)
    };
    Ok(Json(value))
}

async fn dispatch_plugin_set_config(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let plugin_id = require_string(args, "pluginId")?;
    let patch = args
        .get("patch")
        .cloned()
        .unwrap_or(Value::Null);
    // 权限校验
    check_plugin_config_permission(state, &plugin_id, true)?;
    let patch_obj = patch.as_object().ok_or_else(|| {
        WebError::BadRequest("插件配置 patch 必须是 JSON 对象".to_string())
    })?;
    let result = {
        let mut store = state.lock_config()?;
        let old_entry = store.get().plugins.get(&plugin_id).cloned();
        let plugins = &mut store.get_mut().plugins;
        let mut current = plugins.get(&plugin_id).cloned().unwrap_or_else(|| {
            serde_json::json!({})
        });
        if let Some(obj) = current.as_object_mut() {
            for (k, v) in patch_obj {
                obj.insert(k.clone(), v.clone());
            }
        }
        plugins.insert(plugin_id.clone(), current.clone());
        if let Err(e) = store.save() {
            match old_entry {
                Some(prev) => {
                    store.get_mut().plugins.insert(plugin_id.clone(), prev);
                }
                None => {
                    store.get_mut().plugins.remove(&plugin_id);
                }
            }
            return Err(WebError::from(e));
        }
        current
    };
    Ok(Json(result))
}

/// Web 模式插件配置权限校验（与 Tauri 命令层逻辑对齐）。
fn check_plugin_config_permission(
    _state: &AppState,
    plugin_id: &str,
    write: bool,
) -> Result<(), WebError> {
    use crate::services::data_root::data_root;
    use crate::services::plugin_service::PluginService;
    let app_config_dir = data_root().config_dir();
    let discovery = PluginService::discover_installed_plugins(&app_config_dir, None);
    let manifest = discovery
        .plugins
        .iter()
        .find(|p| p.id == plugin_id)
        .ok_or_else(|| {
            WebError::BadRequest(format!("插件 {} 未安装，无法校验权限", plugin_id))
        })?;
    let has_perm = if write {
        manifest.permissions.app_config_write.unwrap_or(false)
    } else {
        manifest.permissions.app_config_read.unwrap_or(false)
    };
    if !has_perm {
        let perm = if write { "appConfigWrite" } else { "appConfigRead" };
        return Err(WebError::Forbidden(format!(
            "插件 {} 未声明 {} 权限",
            plugin_id, perm
        )));
    }
    Ok(())
}

// ── Data Root dispatchers ───────────────────────────────────────────────────
// 管理面已上总线（cap.data_root）；仅保留 open_path_in_explorer 平台壳命令

fn dispatch_open_path_in_explorer(args: &Value) -> Result<Json<Value>, WebError> {
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("path 参数缺失".to_string()))?;
    crate::commands::data_root_cmd::open_path_in_explorer_inner(std::path::PathBuf::from(path))
        .map_err(|e| WebError::Internal(format!("open_path 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

// ── Dialog Storage dispatchers ──────────────────────────────────────────────

fn dispatch_dialog_list() -> Result<Json<Value>, WebError> {
    let names = crate::commands::dialog_storage::dialog_list_inner()
        .map_err(|e| WebError::Internal(format!("dialog_list 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(names).unwrap()))
}

fn dispatch_dialog_list_meta() -> Result<Json<Value>, WebError> {
    let entries = crate::commands::dialog_storage::dialog_list_meta_inner()
        .map_err(|e| WebError::Internal(format!("dialog_list_meta 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(entries).unwrap()))
}

fn dispatch_dialog_read(args: &Value) -> Result<Json<Value>, WebError> {
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("name 参数缺失".to_string()))?;
    let content = crate::commands::dialog_storage::dialog_read_inner(name)
        .map_err(|e| WebError::Internal(format!("dialog_read 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(content).unwrap()))
}

fn dispatch_dialog_write(args: &Value) -> Result<Json<Value>, WebError> {
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("name 参数缺失".to_string()))?;
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("content 参数缺失".to_string()))?;
    crate::commands::dialog_storage::dialog_write_inner(name, content)
        .map_err(|e| WebError::Internal(format!("dialog_write 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

fn dispatch_dialog_append(args: &Value) -> Result<Json<Value>, WebError> {    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("name 参数缺失".to_string()))?;
    let meta_line = args.get("metaLine").and_then(|v| v.as_str());
    let lines: Vec<String> = args
        .get("lines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .ok_or_else(|| WebError::BadRequest("lines 参数缺失".to_string()))?;
    crate::commands::dialog_storage::dialog_append_inner(name, meta_line, &lines)
        .map_err(|e| WebError::Internal(format!("dialog_append 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

/// 前端整写的原子合并写入口（阶段 1A⑥，plans/jsonl-single-writer-spec.md §2）
fn dispatch_dialog_consolidate(args: &Value) -> Result<Json<Value>, WebError> {
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("name 参数缺失".to_string()))?;
    let meta_json = args
        .get("metaJson")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("metaJson 参数缺失".to_string()))?;
    let messages_json = args
        .get("messagesJson")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("messagesJson 参数缺失".to_string()))?;
    let result =
        crate::commands::dialog_storage::dialog_consolidate_inner(name, meta_json, messages_json)
            .map_err(|e| WebError::Internal(format!("dialog_consolidate 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(result).unwrap_or(
        serde_json::json!({ "total": 0 }),
    )))
}

fn dispatch_dialog_read_page(args: &Value) -> Result<Json<Value>, WebError> {
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("name 参数缺失".to_string()))?;
    let before_seq = args.get("beforeSeq").and_then(|v| v.as_i64());
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(50) as usize;
    let page = crate::commands::dialog_storage::dialog_read_page_inner(name, before_seq, limit)
        .map_err(|e| WebError::Internal(format!("dialog_read_page 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(page).unwrap()))
}

fn dispatch_dialog_delete(args: &Value) -> Result<Json<Value>, WebError> {
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("name 参数缺失".to_string()))?;
    crate::commands::dialog_storage::dialog_delete_inner(name)
        .map_err(|e| WebError::Internal(format!("dialog_delete 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

// ── Session Messages dispatchers（session-v2 阶段 1b）────────────────────────

/// 解析完整消息条目（camelCase，对齐后端 MessageEntry 反序列化）
fn parse_message_entry(args: &Value) -> Result<crate::services::session_db::MessageEntry, WebError> {
    // 兼容两种载荷：`{ entry: {...} }`（与 Tauri 命令 `message_append(entry)` 对齐）
    // 与顶层平铺 `{ id, conversationId, ... }`（既有前端包装 V2MessageLog 的形状）。
    let payload = args.get("entry").cloned().unwrap_or_else(|| args.clone());
    serde_json::from_value(payload)
        .map_err(|e| WebError::BadRequest(format!("message_append 参数解析失败: {}", e)))
}

fn dispatch_message_append(args: &Value) -> Result<Json<Value>, WebError> {
    let entry = parse_message_entry(args)?;
    let inserted = crate::commands::session_messages::message_append_inner(entry)
        .map_err(|e| WebError::Internal(format!("message_append 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(inserted).unwrap()))
}

fn dispatch_message_revise(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    let content = args
        .get("content")
        .ok_or_else(|| WebError::BadRequest("content 参数缺失".to_string()))?
        .clone();
    let version = crate::commands::session_messages::message_revise_inner(id, content)
        .map_err(|e| WebError::Internal(format!("message_revise 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(version).unwrap()))
}

fn dispatch_message_read(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let after_timestamp = args.get("afterTimestamp").and_then(|v| v.as_i64());
    let limit = args.get("limit").and_then(|v| v.as_i64());
    let msgs = crate::commands::session_messages::message_read_inner(
        conversation_id,
        after_timestamp,
        limit,
    )
    .map_err(|e| WebError::Internal(format!("message_read 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(msgs).unwrap()))
}

fn dispatch_message_read_history(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    let msgs = crate::commands::session_messages::message_read_history_inner(id)
        .map_err(|e| WebError::Internal(format!("message_read_history 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(msgs).unwrap()))
}

fn dispatch_message_get_latest(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    let msg = crate::commands::session_messages::message_get_latest_inner(id)
        .map_err(|e| WebError::Internal(format!("message_get_latest 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(msg).unwrap()))
}

fn dispatch_message_delete_by_conversation(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    crate::commands::session_messages::message_delete_by_conversation_inner(conversation_id)
        .map_err(|e| WebError::Internal(format!("message_delete_by_conversation 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

fn dispatch_message_tombstone_after(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let after_ts = args
        .get("afterTs")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| WebError::BadRequest("afterTs 参数缺失".to_string()))?;
    let n = crate::commands::session_messages::message_tombstone_after_inner(conversation_id, after_ts)
        .map_err(|e| WebError::Internal(format!("message_tombstone_after 失败: {}", e)))?;
    Ok(Json(serde_json::json!({ "tombstoned": n })))
}

fn dispatch_message_revise_undelete(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let after_ts = args
        .get("afterTs")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| WebError::BadRequest("afterTs 参数缺失".to_string()))?;
    let n = crate::commands::session_messages::message_revise_undelete_inner(conversation_id, after_ts)
        .map_err(|e| WebError::Internal(format!("message_revise_undelete 失败: {}", e)))?;
    Ok(Json(serde_json::json!({ "untombstoned": n })))
}

// ── Session State dispatchers（session-v2 阶段 2）────────────────────────────

fn dispatch_session_get_status(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let status = crate::commands::session_state_commands::session_get_status_inner(conversation_id)
        .map_err(|e| WebError::Internal(format!("session_get_status 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(status).unwrap()))
}

fn dispatch_session_request_start(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let device_id = args
        .get("deviceId")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let r = crate::commands::session_state_commands::session_request_start_inner(conversation_id, device_id)
        .map_err(|e| WebError::Internal(format!("session_request_start 失败: {}", e)))?;
    Ok(Json(r))
}

fn dispatch_session_request_interrupt(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let device_id = args
        .get("deviceId")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let r = crate::commands::session_state_commands::session_request_interrupt_inner(conversation_id, device_id)
        .map_err(|e| WebError::Internal(format!("session_request_interrupt 失败: {}", e)))?;
    Ok(Json(r))
}

fn dispatch_session_event_append(args: &Value) -> Result<Json<Value>, WebError> {
    let event: crate::services::session_state::SessionEventEntry = serde_json::from_value(args.clone())
        .map_err(|e| WebError::BadRequest(format!("session_event_append 参数解析失败: {}", e)))?;
    let ok = crate::commands::session_state_commands::session_event_append_inner(event)
        .map_err(|e| WebError::Internal(format!("session_event_append 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(ok).unwrap()))
}

fn dispatch_session_event_read(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let events = crate::commands::session_state_commands::session_event_read_inner(conversation_id)
        .map_err(|e| WebError::Internal(format!("session_event_read 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(events).unwrap()))
}

fn dispatch_session_event_read_after_seq(args: &Value) -> Result<Json<Value>, WebError> {
    let seq = args
        .get("seq")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| WebError::BadRequest("seq 参数缺失".to_string()))?;
    let events = crate::commands::session_state_commands::session_event_read_after_seq_inner(seq)
        .map_err(|e| WebError::Internal(format!("session_event_read_after_seq 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(events).unwrap()))
}

fn dispatch_session_event_current_seq(_args: &Value) -> Result<Json<Value>, WebError> {
    let seq = crate::commands::session_state_commands::session_event_current_seq_inner()
        .map_err(|e| WebError::Internal(format!("session_event_current_seq 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(seq).unwrap()))
}

fn dispatch_session_event_delete_by_conversation(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    crate::commands::session_state_commands::session_event_delete_by_conversation_inner(conversation_id)
        .map_err(|e| WebError::Internal(format!("session_event_delete_by_conversation 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

fn dispatch_session_reconcile(args: &Value) -> Result<Json<Value>, WebError> {
    let conversation_id = args
        .get("conversationId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("conversationId 参数缺失".to_string()))?
        .to_string();
    let client_messages: Vec<crate::services::session_db::MessageEntry> = args
        .get("clientMessages")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let client_running = args
        .get("clientRunning")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let r = crate::commands::session_state_commands::session_reconcile_inner(
        conversation_id,
        client_messages,
        client_running,
    )
    .map_err(|e| WebError::Internal(format!("session_reconcile 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(r).unwrap()))
}

fn dispatch_session_register(args: &Value) -> Result<Json<Value>, WebError> {
    let record: crate::services::session_state::SessionRecord = serde_json::from_value(args.clone())
        .map_err(|e| WebError::BadRequest(format!("session_register 参数解析失败: {}", e)))?;
    let rec = crate::commands::session_state_commands::session_register_inner(record)
        .map_err(|e| WebError::Internal(format!("session_register 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(rec).unwrap()))
}

fn dispatch_session_get(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    let rec = crate::commands::session_state_commands::session_get_inner(id)
        .map_err(|e| WebError::Internal(format!("session_get 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(rec).unwrap()))
}

fn dispatch_session_list(_args: &Value) -> Result<Json<Value>, WebError> {
    let recs = crate::commands::session_state_commands::session_list_inner()
        .map_err(|e| WebError::Internal(format!("session_list 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(recs).unwrap()))
}

fn dispatch_session_append_message(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    let message_id = args
        .get("messageId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("messageId 参数缺失".to_string()))?
        .to_string();
    let expected_version = args
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| WebError::BadRequest("expectedVersion 参数缺失".to_string()))?;
    let rec = crate::commands::session_state_commands::session_append_message_inner(
        id,
        message_id,
        expected_version,
    )
    .map_err(|e| WebError::Internal(format!("session_append_message 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(rec).unwrap()))
}

fn dispatch_session_update_metadata(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    let patch = args.get("patch").cloned().unwrap_or(serde_json::json!({}));
    let expected_version = args
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| WebError::BadRequest("expectedVersion 参数缺失".to_string()))?;
    let rec = crate::commands::session_state_commands::session_update_metadata_inner(
        id,
        patch,
        expected_version,
    )
    .map_err(|e| WebError::Internal(format!("session_update_metadata 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(rec).unwrap()))
}

fn dispatch_session_delete(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?
        .to_string();
    crate::commands::session_state_commands::session_delete_inner(id)
        .map_err(|e| WebError::Internal(format!("session_delete 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

// ── Session Index dispatchers（workspace 级投影，S1）───────────────────────

fn dispatch_session_index_register(args: &Value) -> Result<Json<Value>, WebError> {
    let workspace_key = args
        .get("workspaceKey")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("workspaceKey 参数缺失".to_string()))?
        .to_string();
    let record: crate::services::session_state::SessionRecord =
        serde_json::from_value(args.get("record").cloned().unwrap_or(serde_json::Value::Null))
            .map_err(|e| WebError::BadRequest(format!("record 参数非法: {}", e)))?;
    let proj = crate::commands::session_state_commands::session_index_register_inner(
        workspace_key,
        record,
    )
    .map_err(|e| WebError::Internal(format!("session_index_register 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(proj).unwrap()))
}

fn dispatch_session_index_list(args: &Value) -> Result<Json<Value>, WebError> {
    let workspace_key = args
        .get("workspaceKey")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("workspaceKey 参数缺失".to_string()))?
        .to_string();
    let (sessions, last_seq) =
        crate::commands::session_state_commands::session_index_list_inner(workspace_key)
            .map_err(|e| WebError::Internal(format!("session_index_list 失败: {}", e)))?;
    Ok(Json(serde_json::json!({ "sessions": sessions, "lastSeq": last_seq })))
}

fn dispatch_session_index_list_after(args: &Value) -> Result<Json<Value>, WebError> {
    let workspace_key = args
        .get("workspaceKey")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("workspaceKey 参数缺失".to_string()))?
        .to_string();
    let after_seq = args
        .get("afterSeq")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| WebError::BadRequest("afterSeq 参数缺失".to_string()))?;
    let sessions = crate::commands::session_state_commands::session_index_list_after_inner(
        workspace_key,
        after_seq,
    )
    .map_err(|e| WebError::Internal(format!("session_index_list_after 失败: {}", e)))?;
    Ok(Json(serde_json::json!({ "sessions": sessions })))
}

fn dispatch_session_index_delete(args: &Value) -> Result<Json<Value>, WebError> {
    let workspace_key = args
        .get("workspaceKey")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("workspaceKey 参数缺失".to_string()))?
        .to_string();
    let session_id = args
        .get("sessionId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("sessionId 参数缺失".to_string()))?
        .to_string();
    crate::commands::session_state_commands::session_index_delete_inner(workspace_key, session_id)
        .map_err(|e| WebError::Internal(format!("session_index_delete 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

// ── History Index dispatchers ───────────────────────────────────────────────

fn dispatch_history_query(args: &Value) -> Result<Json<Value>, WebError> {
    let params_value = args.get("params").cloned().unwrap_or_else(|| args.clone());
    let params: crate::services::dialog_index::HistoryQueryParams =
        serde_json::from_value(params_value)
            .map_err(|e| WebError::BadRequest(format!("history_query 参数解析失败: {}", e)))?;
    let result = crate::services::dialog_index::history_query_inner(params)
        .map_err(|e| WebError::Internal(format!("history_query 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(result).unwrap()))
}

fn dispatch_history_search(args: &Value) -> Result<Json<Value>, WebError> {
    let query = args
        .get("query")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("query 参数缺失".to_string()))?;
    let workspace_path = args.get("workspacePath").and_then(|v| v.as_str());
    let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as u32;
    let strict_workspace = args.get("strictWorkspace").and_then(|v| v.as_bool()).unwrap_or(false);
    let result = crate::services::dialog_index::history_search_inner(query, workspace_path, limit, strict_workspace)
        .map_err(|e| WebError::Internal(format!("history_search 失败: {}", e)))?;
    Ok(Json(serde_json::to_value(result).unwrap()))
}

fn dispatch_history_mark(args: &Value) -> Result<Json<Value>, WebError> {
    let id = args
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("id 参数缺失".to_string()))?;
    let marks: crate::services::dialog_index::HistoryMarks =
        serde_json::from_value(args.get("marks").cloned().unwrap_or(Value::Null))
            .map_err(|e| WebError::BadRequest(format!("marks 参数解析失败: {}", e)))?;
    crate::services::dialog_index::history_mark_inner(id, marks)
        .map_err(|e| WebError::Internal(format!("history_mark 失败: {}", e)))?;
    Ok(crate::web::error::ok_response())
}

// ═══════════════════════════════════════════════════════════════════════════
// Usage Statistics — 桥接 Tauri 命令到 Web HTTP 路由
// ═══════════════════════════════════════════════════════════════════════════
//
// 前端 invoke 直接透传 camelCase 参数，这里提取后调用 services::usage_db 的查询方法
// （与 Tauri commands::usage 同源，绕开被 #[cfg(feature="tauri-app")] 门控的 commands 模块）。
// USAGE_DB 全局单例在 create_app_state 中初始化，Web 模式同样会执行该初始化
// （run_web_server → create_app_state），因此这里查询与 Tauri 模式走同一份数据库。

/// 从 args 提取可选 i64 字段（兼容数字与数字字符串）
fn opt_i64(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|v| {
        if v.is_null() {
            None
        } else if let Some(n) = v.as_i64() {
            Some(n)
        } else {
            v.as_str().and_then(|s| s.trim().parse::<i64>().ok())
        }
    })
}

fn dispatch_get_usage_summary(args: &Value) -> Result<Json<Value>, WebError> {
    let db = crate::services::usage_db::get_usage_db()
        .ok_or_else(|| WebError::Internal("用量数据库未初始化".into()))?;
    let start_date = opt_i64(args, "startDate");
    let end_date = opt_i64(args, "endDate");
    let model = optional_string(args, "model");
    let engine_id = optional_string(args, "engineId");
    json_result!(db.get_summary(start_date, end_date, model.as_deref(), engine_id.as_deref()))
}

fn dispatch_get_usage_model_stats(args: &Value) -> Result<Json<Value>, WebError> {
    let db = crate::services::usage_db::get_usage_db()
        .ok_or_else(|| WebError::Internal("用量数据库未初始化".into()))?;
    let start_date = opt_i64(args, "startDate");
    let end_date = opt_i64(args, "endDate");
    let engine_id = optional_string(args, "engineId");
    json_result!(db.get_model_stats(start_date, end_date, engine_id.as_deref()))
}

fn dispatch_get_usage_engine_stats(args: &Value) -> Result<Json<Value>, WebError> {
    let db = crate::services::usage_db::get_usage_db()
        .ok_or_else(|| WebError::Internal("用量数据库未初始化".into()))?;
    let start_date = opt_i64(args, "startDate");
    let end_date = opt_i64(args, "endDate");
    let model = optional_string(args, "model");
    let engine_id = optional_string(args, "engineId");
    json_result!(db.get_engine_stats(start_date, end_date, model.as_deref(), engine_id.as_deref()))
}

fn dispatch_get_usage_daily_trends(args: &Value) -> Result<Json<Value>, WebError> {
    let db = crate::services::usage_db::get_usage_db()
        .ok_or_else(|| WebError::Internal("用量数据库未初始化".into()))?;
    let start_date = opt_i64(args, "startDate");
    let end_date = opt_i64(args, "endDate");
    let model = optional_string(args, "model");
    let engine_id = optional_string(args, "engineId");
    json_result!(db.get_daily_trends(start_date, end_date, model.as_deref(), engine_id.as_deref()))
}

fn dispatch_get_usage_recent_logs(args: &Value) -> Result<Json<Value>, WebError> {
    let db = crate::services::usage_db::get_usage_db()
        .ok_or_else(|| WebError::Internal("用量数据库未初始化".into()))?;
    let limit = opt_i64(args, "limit").unwrap_or(20);
    let offset = opt_i64(args, "offset").unwrap_or(0);
    let start_date = opt_i64(args, "startDate");
    let end_date = opt_i64(args, "endDate");
    let model = optional_string(args, "model");
    let engine_id = optional_string(args, "engineId");
    json_result!(db.get_recent_logs(limit, offset, start_date, end_date, model.as_deref(), engine_id.as_deref()))
}

fn get_mcp_service(state: &AppState) -> Result<crate::services::mcp_manager_service::McpManagerService, WebError> {
    let claude_path = {
        let store = state.lock_config()?;
        store.get().resolve_claude_cmd()
    };
    Ok(crate::services::mcp_manager_service::McpManagerService::new(claude_path))
}

fn dispatch_mcp_list_servers(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let service = get_mcp_service(state)?;
    let workspace_path = require_string(args, "workspacePath").unwrap_or_default();
    json_result!(service.list_servers(&workspace_path))
}

fn dispatch_mcp_health_check(state: &AppState) -> Result<Json<Value>, WebError> {
    let service = get_mcp_service(state)?;
    json_result!(service.health_check())
}

fn dispatch_mcp_health_check_one(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let name = require_string(args, "name")?;
    let service = get_mcp_service(state)?;
    json_result!(service.health_check_one(&name))
}

fn dispatch_mcp_add_server(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let _ = (state, args);
    // MCP add/remove server requires local filesystem access to config files
    Err(WebError::BadRequest("MCP server management requires local runtime".into()))
}

fn dispatch_mcp_remove_server(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let _ = (state, args);
    Err(WebError::BadRequest("MCP server management requires local runtime".into()))
}

// ═══════════════════════════════════════════════════════════════════════════
// Network
// ═══════════════════════════════════════════════════════════════════════════

fn dispatch_get_local_ips() -> Result<Json<Value>, WebError> {
    let interfaces = if_addrs::get_if_addrs()
        .map_err(|e| WebError::Internal(format!("Failed to get network interfaces: {}", e)))?;
    let mut ips: Vec<(String, u32)> = interfaces
        .into_iter()
        .filter(|iface| !iface.is_loopback() && iface.addr.ip().is_ipv4())
        .map(|iface| {
            let ip = iface.addr.ip().to_string();
            let priority = crate::ip_interface_priority(&ip, &iface.name);
            (ip, priority)
        })
        .collect();
    ips.sort_by_key(|(_, p)| *p);
    let result: Vec<String> = ips.into_iter().map(|(ip, _)| ip).collect();
    Ok(Json(serde_json::to_value(result).unwrap_or_default()))
}

async fn dispatch_get_web_server_status(state: &AppState) -> Result<Json<Value>, WebError> {
    Ok(Json(serde_json::to_value(crate::current_web_server_status(state).await).unwrap_or_default()))
}

// ═══════════════════════════════════════════════════════════════════════════
// Executor
// ═══════════════════════════════════════════════════════════════════════════

/// 通用执行器入口 — 任意插件/任务可通过此接口执行任务
async fn dispatch_execute(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let params: crate::services::executor::ExecutorParams = serde_json::from_value(args.clone())
        .map_err(|e| WebError::BadRequest(format!("无效的执行参数: {}", e)))?;

    // 通过 clone_for_web 共享核心能力，使 ChatExecutor 可在 IPC 模式正常工作
    let ctx = crate::services::executor::ExecutorContext::from_ref(state);

    let result = state.executor_registry.execute(params, ctx).await;

    Ok(Json(serde_json::to_value(result).unwrap_or_default()))
}

/// 列出已注册的执行器
fn dispatch_executor_list(state: &AppState) -> Result<Json<Value>, WebError> {
    let executors = state.executor_registry.list();
    Ok(Json(serde_json::to_value(executors).unwrap_or_default()))
}

// ═══════════════════════════════════════════════════════════════════════════
// Contract Router
// ═══════════════════════════════════════════════════════════════════════════

/// 阶段 D（step6）：把已鉴权调用的配置 token 填入 Source::Remote，
/// 替换历史空占位——审计仍只落变体名，不泄露 token。
fn authenticated_remote_token(state: &AppState) -> crate::contracts::Source {
    let token = state
        .clone_config()
        .ok()
        .and_then(|cfg| cfg.web.token)
        .unwrap_or_default();
    crate::contracts::Source::Remote { token }
}

/// 统一转发总线 dispatch（契约第三/四步：前端经 HTTP 调 dispatch 全链路）
///
/// 安全铁律：Web/HTTP 前端调用一律 `Source::Remote`，不可自声明 `Bootstrap`
/// （那是 Core 内部专用）。token 由传输层鉴权后注入，此处阶段 A 空 token 占位。
async fn dispatch_router_dispatch(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let req: RouterDispatchRequest = serde_json::from_value(
        args.get("req").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("无效的 dispatch 请求: {}", e)))?;

    let is_config_patch = req.target == "cap.config"
        && req.payload.get("action").and_then(Value::as_str) == Some("patch");

    let env = crate::contracts::Envelope {
        id: crate::contracts::MsgId(format!("web-{}", uuid::Uuid::new_v4())),
        source: authenticated_remote_token(state),
        target: crate::contracts::CapabilityId(req.target),
        payload: req.payload,
        trace: crate::contracts::TraceId(format!("trace-{}", uuid::Uuid::new_v4())),
    };

    // 性能治理（同 commands/router.rs router_dispatch）：外包 blocking 线程池，
    // 重量级 sync capability 不占 tokio worker（git 写秒级任务尤其受益）。
    // 若 git feature 未编译，cap.git 将以"能力未注册"应答（与旧行为等价）。
    // X5 护栏：DISPATCH_SYNC_TIMEOUT 兜「能力 handler 未返回」的挂死——
    // 只解除调用方阻塞（blocking 线程无法强取消，由能力自行完成）。
    // 楔死取证（2026-10-31）：10s 未返回即点名 target（与 commands/router.rs 同款）。
    // 加固 H-4：select! 包 dispatch + 10s sleep，快路径立即结束 sleep 分支，
    // 不再每条 dispatch 留一个睡 10s 的 task。
    let router = state.router.clone();
    let watchdog_target = env.target.0.clone();
    let dispatch = tokio::task::spawn_blocking(move || router.dispatch(env));
    tokio::pin!(dispatch);
    let reply = match tokio::time::timeout(
        crate::services::router::DISPATCH_SYNC_TIMEOUT,
        async {
            tokio::select! {
                r = &mut dispatch => r,
                _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {
                    tracing::warn!(
                        target = %watchdog_target,
                        "dispatch 10s 未返回（楔死取证：此能力挂住，blocking 池将被占满）"
                    );
                    (&mut dispatch).await
                }
            }
        },
    )
    .await
    {
        Ok(joined) => joined
            .map_err(|e| WebError::Internal(format!("dispatch join error: {}", e)))?
            .map_err(WebError::Internal)?,
        Err(_) => {
            tracing::error!(
                timeout_secs = crate::services::router::DISPATCH_SYNC_TIMEOUT.as_secs(),
                "web dispatch 超时（能力 handler 未返回，放弃等待）"
            );
            return Err(WebError::Internal(format!(
                "dispatch 超时（上限 {}s）：能力 handler 未返回",
                crate::services::router::DISPATCH_SYNC_TIMEOUT.as_secs()
            )));
        }
    };

    let (ok, result, error) = match reply.result {
        Ok(v) => (true, Some(v), None),
        Err(e) => (false, None, Some(e)),
    };

    // v11.3.0：Web/HTTP 端保存配置后补齐与桌面 `config_patch_via_bus` 一致的副作用链：
    // 1. 刷新 EngineRegistry（含默认引擎切换）使配置即时生效，无需重启；
    // 2. 通过 EventBroadcaster 广播 config-changed 事件通知各端。
    if ok && is_config_patch {
        if let Ok(latest_cfg) = state.clone_config() {
            {
                let mut registry = state.engine_registry.lock().await;
                registry.refresh_all_configs(latest_cfg.clone());
                let default_engine = crate::ai::EngineId::parse_any(&latest_cfg.default_engine);
                let _ = registry.set_default(default_engine);
            }
            if let Ok(mut payload) = serde_json::to_value(&latest_cfg) {
                if let Some(web) = payload.as_object_mut().and_then(|o| o.get_mut("web")) {
                    if let Some(tok) = web.get_mut("token") {
                        if tok.is_string() {
                            *tok = Value::String("****".to_string());
                        }
                    }
                }
                let msg = serde_json::json!({
                    "event": "config-changed",
                    "payload": payload,
                });
                let _ = state.event_broadcast.send(msg.to_string());
            }
        }
    }

    Ok(Json(serde_json::json!({
        "msgId": reply.msg_id.0,
        "ok": ok,
        "result": result,
        "error": error,
        "errorDetail": reply.error_detail,
        "trace": reply.trace.0,
    })))
}

/// 权限审批回填（P1-g）：web 前端确认卡 → 批准/拒绝（与桌面 command 同源）
async fn dispatch_respond_permission_request(
    state: &AppState,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let request_id = args
        .get("requestId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| WebError::BadRequest("缺少 requestId".into()))?
        .to_string();
    let approved = args.get("approved").and_then(|v| v.as_bool()).unwrap_or(false);
    let resolved = {
        use crate::contracts::PermissionPromptSink as _;
        state
            .permission_prompt
            .resolve(&request_id, approved)
            .map_err(WebError::Internal)?
    };
    Ok(Json(serde_json::json!({ "resolved": resolved })))
}

/// git_* 前缀命令转发至 cap.git 能力（PR-1：web 双写派发表 `git_dispatch.rs` 摘除）。
///
/// 兼容语义：成功返回裸结果 JSON（与旧 dispatch_git_command 一致，前端 shim 之外
/// 的残留调用方不受影响）；失败走 WebError::Internal（人类可读错误串）。
/// 注意：git feature 未编译时 cap.git 不在总线，dispatch 报"能力未注册"——
/// 与旧"Git support not compiled in"等价（未知能力 → 该域整体缺席）。
async fn dispatch_git_via_bus(
    state: &AppState,
    cmd: &str,
    args: &Value,
) -> Result<Json<Value>, WebError> {
    let action = cmd.strip_prefix("git_").unwrap_or(cmd);
    let mut payload = args.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("action".to_string(), Value::String(action.to_string()));
    }
    let env = crate::contracts::Envelope {
        id: crate::contracts::MsgId(format!("web-git-{}", uuid::Uuid::new_v4())),
        source: authenticated_remote_token(state),
        target: crate::contracts::CapabilityId("cap.git".to_string()),
        payload,
        trace: crate::contracts::TraceId(format!("trace-git-{}", uuid::Uuid::new_v4())),
    };
    // 与 dispatch_router_dispatch 同策略：外包 blocking 线程池（git 写秒级不占 worker）
    let router = state.router.clone();
    let reply = tokio::task::spawn_blocking(move || router.dispatch(env))
        .await
        .map_err(|e| WebError::Internal(format!("dispatch join error: {}", e)))?
        .map_err(WebError::Internal)?;
    match reply.result {
        Ok(v) => Ok(Json(v)),
        Err(e) => Err(WebError::Internal(e)),
    }
}

/// 审计链尾部（第五步阶段 B：契约测试面板审计链块用）
fn dispatch_audit_tail(args: &Value) -> Result<Json<Value>, WebError> {
    let count = args.get("count").and_then(Value::as_u64).unwrap_or(20) as usize;
    let path = crate::services::router::audit_sink::audit_file_path();
    let (lines, total) = crate::services::router::audit_sink::tail_lines(&path, count)
        .map_err(WebError::Internal)?;
    Ok(Json(serde_json::json!({ "lines": lines, "total": total })))
}

/// 审计链校验（逐条重算 sha256 链，篡改定位到行号）
fn dispatch_audit_verify() -> Result<Json<Value>, WebError> {
    let path = crate::services::router::audit_sink::audit_file_path();
    match crate::services::router::audit_sink::verify_chain(&path) {
        Ok(total) => Ok(Json(serde_json::json!({ "ok": true, "brokenLine": Value::Null, "total": total }))),
        Err(broken) => Ok(Json(serde_json::json!({
            "ok": false,
            "brokenLine": broken as u64,
            "total": broken as u64
        }))),
    }
}

/// 统一转发总线流式 dispatch（第六步：cap.ai.chat / cap.stream.echo）
async fn dispatch_router_dispatch_stream(state: &AppState, args: &Value) -> Result<Json<Value>, WebError> {
    let req: crate::commands::router::RouterDispatchRequest = serde_json::from_value(
        args.get("req").cloned().unwrap_or(Value::Null),
    )
    .map_err(|e| WebError::BadRequest(format!("无效的流式 dispatch 请求: {}", e)))?;

    let env = crate::contracts::Envelope {
        id: crate::contracts::MsgId(format!("web-{}", uuid::Uuid::new_v4())),
        source: authenticated_remote_token(state),
        target: crate::contracts::CapabilityId(req.target),
        payload: req.payload,
        trace: crate::contracts::TraceId(format!("trace-{}", uuid::Uuid::new_v4())),
    };

    let ack = state
        .router
        .dispatch_stream(env)
        .map_err(WebError::Internal)?;

    Ok(Json(serde_json::json!({
        "msgId": ack.msg_id.0,
        "trace": ack.trace.0,
    })))
}

/// 列出已注册能力（契约测试面板用）
fn dispatch_router_list_caps(state: &AppState) -> Result<Json<Value>, WebError> {
    let caps = state
        .router
        .list_capabilities()
        .into_iter()
        .map(|id| serde_json::json!({ "id": id.0 }))
        .collect::<Vec<_>>();
    Ok(Json(serde_json::to_value(caps).unwrap_or_default()))
}
