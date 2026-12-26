/*! 应用状态定义
 *
 * 集中管理全局状态，包括配置存储、会话管理、集成管理器等
 */

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Mutex as AsyncMutex;

use crate::ai::EngineRegistry;
use crate::services::context_core::ContextMemoryStore;
use crate::commands::terminal::TerminalManager;
use crate::integrations::IntegrationManager;
use crate::services::config_store::ConfigStore;
use crate::services::data_root::data_root;
use crate::services::usage_db::init_usage_db;
use crate::services::file_watcher::FileWatcherManager;
use crate::services::lsp::LspManager;
use crate::services::lsp_config_repository::LspConfigRepository;
#[cfg(feature = "lsp-index")]
use crate::services::lsp_index::IndexService;
use crate::services::scheduler_daemon::SchedulerDaemon;
use crate::services::plugin_service::PluginService;
use crate::web::server::WebServerHandle;

/// 单个问题（同一个 MCP call 可包含 1-4 个）
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItem {
    /// 完整问题文本（卡片正文）
    pub question: String,
    /// 短标签（≤12 字，类别 chip）
    pub header: String,
    /// 是否多选
    #[serde(default)]
    pub multi_select: bool,
    /// 选项列表
    pub options: Vec<QuestionOption>,
    /// 是否允许自定义输入
    #[serde(default = "default_allow_custom_input")]
    pub allow_custom_input: bool,
}

fn default_allow_custom_input() -> bool {
    true
}

/// 待回答问题信息（一条对应一个 MCP tool_call）
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingQuestion {
    /// 问题 ID（tool_call 的 callId）
    pub call_id: String,
    /// 会话 ID
    pub session_id: String,
    /// 同一个 call 包含的全部问题（1-4 个，与 MCP schema 对齐）
    pub questions: Vec<QuestionItem>,
    /// 问题状态
    pub status: QuestionStatus,
}

/// 问题选项
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub value: String,
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// 问题状态
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuestionStatus {
    Pending,
    Answered,
}

/// 插件交互卡片状态
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginCardStatus {
    Pending,
    Answered,
    Declined,
}

/// 待回答插件交互卡片
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPluginCard {
    pub interaction_id: String,
    pub session_id: String,
    pub call_id: Option<String>,
    pub plugin_id: String,
    pub card_id: String,
    pub tool_name: String,
    pub payload: serde_json::Value,
    pub status: PluginCardStatus,
    /// 发出来源标记（可选）。`Some("ui.render")` = cap.ui.render 外部入口帧：
    /// 前端对路由 miss 的该类事件做「投递到当前活跃会话」兜底
    /// （plans/cap-ui-render-external-entry-analysis.md 方案 C+来源标记）。
    /// 其余来源（ask_listener MCP 伴生卡片等）不标记，行为不变。
    #[serde(default)]
    pub source: Option<String>,
}

/// 单条子答案
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubAnswer {
    /// 选中的选项值（按 label 文本对齐）
    #[serde(default)]
    pub selected: Vec<String>,
    /// 自定义输入
    #[serde(default)]
    pub custom_input: Option<String>,
    /// 该题是否被单独跳过（部分跳过场景）
    #[serde(default)]
    pub declined: bool,
}

/// 一个 MCP call 的全部答案（与 PendingQuestion.questions 一一对齐）。
///
/// 反序列化时兼容旧版 `{ selected, customInput }` 单题形态：
/// 通过 #[serde(deny_unknown_fields = false)] 默认 + 自定义 deserializer。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAnswer {
    /// 每题答案（顺序对齐 questions）
    #[serde(default)]
    pub answers: Vec<SubAnswer>,
    /// 是否整体跳过（全部 decline）
    #[serde(default)]
    pub declined: bool,
}

// ============================================================================
// PlanMode 相关类型
// ============================================================================

/// 计划审批状态
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PlanApprovalStatus {
    /// 等待审批
    Pending,
    /// 已批准
    Approved,
    /// 已拒绝
    Rejected,
}

/// 待审批计划
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPlan {
    /// 计划 ID
    pub plan_id: String,
    /// 会话 ID
    pub session_id: String,
    /// 计划标题
    pub title: Option<String>,
    /// 计划描述
    pub description: Option<String>,
    /// 审批状态
    pub status: PlanApprovalStatus,
    /// 审批反馈（拒绝时可能有）
    pub feedback: Option<String>,
}

/// 派发任务记录（dispatch_task MCP 工具创建，前端执行并回报状态）
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchedTask {
    /// 派发 ID（MCP 工具生成的 UUID）
    pub dispatch_id: String,
    /// 目标会话 ID（格式：dispatch-{depth}-{shortid}）
    pub session_id: String,
    /// 来源会话 ID（可能为空）
    pub source_session_id: String,
    /// 任务标题
    pub title: String,
    /// 任务提示词
    pub prompt: String,
    /// 目标工作目录（未指定则由前端继承来源会话）
    pub work_dir: Option<String>,
    /// 目标引擎（未指定则由前端继承来源会话）
    pub engine_id: Option<String>,
    /// 派发深度（1 = 普通会话派发，2 = 派发会话再派发；上限 2）
    pub depth: u32,
    /// 队员角色名（按预设派发时记录）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// 解析后的模型 Profile ID；"official" 哨兵 = 显式官方端点
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_profile_id: Option<String>,
    /// 解析后的模型名
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// 角色职责系统提示词（追加注入派发会话）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub append_system_prompt: Option<String>,
    /// 权限模式
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// 状态：pending | running | completed | failed
    pub status: String,
    /// 完成摘要（前端回报，供 check_dispatched_task 返回给来源 AI）
    pub summary: Option<String>,
    /// 最新动作单行摘要（执行中由前端节流回报，check 工具可见）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_activity: Option<String>,
    /// 后端会话 ID（前端启动成功后回报，续派/恢复路径使用）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    /// 结构化结果 schema id（P2-2；设置后完成时做 verdict 提取校验）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_schema: Option<String>,
    /// 所属 NEXUS roster 流水线 id（P2-5；完成时触发波次推进）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roster_id: Option<String>,
    /// 解析出的结构化 verdict（P2-3；completed 且 result_schema 设置时填充）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<serde_json::Value>,
    /// verdict 解析状态：structured | unstructured
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict_status: Option<String>,
    /// verdict 校验失败的自动重试是否已用过(仅一次)
    #[serde(default)]
    pub verdict_retry_done: bool,
    /// 创建时间（Unix 秒）
    pub created_at: i64,
    /// 最后更新时间（Unix 秒）
    pub updated_at: i64,
}

/// 全局配置状态
pub struct AppState {
    /// 配置存储
    pub config_store: Arc<Mutex<ConfigStore>>,
    /// 统一存储（RouterBus 契约 Storage 的同一实例：cap.kv / cap.memory / Hub 同步
    /// 端点 / 云同步引擎共用）。Arc 包裹以便 clone_for_web 后共享同一份。
    pub storage: Arc<dyn crate::contracts::Storage>,
    /// 云同步引擎句柄（登录/推送/拉取；装配时创建，Some = 已启用云同步）
    pub cloud_sync: Mutex<Option<Arc<crate::services::cloud_sync::CloudSyncHandle>>>,
    /// 保存会话 ID 到进程 PID 的映射（保留向后兼容）
    /// 使用 PID 而不是 Child，因为 Child 会在读取输出时被消费
    pub sessions: Arc<Mutex<HashMap<String, u32>>>,
    /// 上下文存储
    pub context_store: Arc<Mutex<ContextMemoryStore>>,
    /// 集成管理器 (使用 tokio::sync::Mutex 支持异步操作)
    pub integration_manager: AsyncMutex<IntegrationManager>,
    /// AI 引擎注册表（使用 tokio::sync::Mutex 支持异步操作和共享）
    pub engine_registry: Arc<AsyncMutex<EngineRegistry>>,
    /// 终端管理器
    pub terminal_manager: Mutex<TerminalManager>,
    /// 文件监听管理器
    pub file_watcher_manager: Mutex<FileWatcherManager>,
    /// 待回答问题映射：callId -> PendingQuestion
    pub pending_questions: Arc<Mutex<HashMap<String, PendingQuestion>>>,
    /// AskUserQuestion 应答通道映射：callId -> AskAnswerEntry { sender, questions }
    /// 由 ask_listener 注册，由 answer_question 取出并 send 触发同回合回填
    pub ask_answer_senders:
        Arc<Mutex<HashMap<String, crate::services::ask_listener::AskAnswerEntry>>>,
    /// 待提交表单映射：formId -> FormHold（表单工具生成 hold 时注册，
    /// form_submit 动作提交时取走）。字段原文只在服务端流转。
    pub form_holds: Arc<Mutex<HashMap<String, crate::services::form_flow::FormHold>>>,
    /// 表单应答通道映射：formId -> FormAnswerEntry { sender }
    /// 由 ask_listener 注册（表单拉起时），form_submit 提交回执时 send 唤醒
    pub form_answer_senders:
        Arc<Mutex<HashMap<String, crate::services::ask_listener::FormAnswerEntry>>>,
    /// 待回答插件交互卡片映射：interactionId -> PendingPluginCard
    pub pending_plugin_cards: Arc<Mutex<HashMap<String, PendingPluginCard>>>,
    /// 插件交互卡片应答通道映射：interactionId -> PluginCardAnswerEntry
    pub plugin_card_answer_senders:
        Arc<Mutex<HashMap<String, crate::services::ask_listener::PluginCardAnswerEntry>>>,
    /// 派发任务注册表：dispatchId -> DispatchedTask
    /// 由 ask_listener 的 dispatch 帧创建，前端执行后通过 dispatch_report_status 回报状态
    pub dispatched_tasks: Arc<Mutex<HashMap<String, DispatchedTask>>>,
    /// AskUserQuestion 监听器端口 / token；启动时设置一次。
    /// 用 Arc 包裹 OnceLock 以便在 clone_for_web 后跨 AppState 共享同一份。
    pub ask_listener: Arc<OnceLock<crate::services::ask_listener::AskListenerHandle>>,
    /// 待审批计划映射：planId -> PendingPlan
    pub pending_plans: Arc<Mutex<HashMap<String, PendingPlan>>>,
    /// 调度器守护进程。用 Arc 包裹以便 Web standalone 模式同时持有本地
    /// 关停句柄与 state 槽位，两者共享同一份运行态供健康探测读取。
    pub scheduler_daemon: AsyncMutex<Option<Arc<SchedulerDaemon>>>,
    /// LSP 语言服务器管理器
    pub lsp_manager: Mutex<LspManager>,
    /// LSP 配置持久化
    pub lsp_config: Mutex<LspConfigRepository>,
    /// 轻量索引引擎（tree-sitter + SQLite，每 workspace 独立 DB）
    #[cfg(feature = "lsp-index")]
    pub lsp_index_service: IndexService,
    /// WebSocket 事件广播通道（Web Access Layer）— 带 seq 与重放缓冲
    pub event_broadcast: crate::web::EventBroadcaster,
    /// Tauri AppHandle — set once during setup, used by Web API handlers
    /// to emit events back to the desktop webview (dual emission).
    #[cfg(feature = "tauri-app")]
    pub app_handle: OnceLock<tauri::AppHandle>,
    /// Application config directory — set once during setup from window.path().
    /// Shared by both Tauri commands and Web API handlers for consistent path resolution.
    pub app_config_dir: OnceLock<std::path::PathBuf>,
    /// Application resource directory — set once during setup from window.path().
    pub resource_dir: OnceLock<Option<std::path::PathBuf>>,
    /// Application start instant — used by health check to report uptime.
    pub start_time: Option<std::time::Instant>,
    /// Running web server handle — allows dynamic start/stop without app restart.
    pub web_server_handle: Arc<AsyncMutex<Option<WebServerHandle>>>,
    /// 内嵌代理管理器 — 管理 OpenAI Chat Completions 格式转换代理实例
    pub proxy_manager: Arc<crate::services::ProxyManager>,
    /// 供应商分组路由器 — failover/轮询决策层
    pub provider_router: Arc<crate::services::ProviderRouter>,
    /// 供应商调用统计收集器（持久化累加计数器）
    pub profile_stats_collector: Arc<tokio::sync::Mutex<crate::services::ProfileStatsCollector>>,
    /// 失败调用日志收集器（持久化 JSONL 缓冲）
    pub failed_call_collector: Arc<tokio::sync::Mutex<crate::services::FailedCallCollector>>,
    /// 插件服务管理器 — 管理插件声明的后台服务
    pub plugin_service_manager: Arc<crate::services::plugin_service_manager::PluginServiceManager>,
    /// Prompt 权限审批登记表（P1-g；respond_permission_request 回填入口）
    pub permission_prompt: Arc<crate::services::router::permission_prompt::PermissionPromptRegistry>,
    /// 通用执行器注册表 — 统一管理所有执行器（内置 + 插件自定义）
    pub executor_registry: crate::services::executor::ExecutorRegistry,
    /// 统一转发总线（第三步 RouterBus）— dispatch 唯一入口，共享现有 WS 广播
    /// 通道（event_broadcast），终端命令与 Web API 经同一总线访问契约能力。
    pub router: Arc<crate::services::router::RouterBus>,
}

/// 创建应用状态
pub fn create_app_state(
    config_store: ConfigStore,
    engine_registry: Arc<AsyncMutex<EngineRegistry>>,
    integration_manager: IntegrationManager,
) -> AppState {
    let config_dir = data_root().config_dir();

    // Arc 化配置存储，供 RouterBus 的 cap.config 与 AppState 共享同一实例
    let config_store_arc: Arc<Mutex<ConfigStore>> = Arc::new(Mutex::new(config_store));

    // 初始化用量数据库全局单例（proxy handler 通过 record_usage 全局函数访问）
    {
        let db_path = data_root().dialogs_dir().join("usage.db");
        match crate::services::usage_db::UsageDb::open(db_path) {
            Ok(db) => {
                init_usage_db(db);
                tracing::info!("[UsageDb] 用量数据库已初始化");
            }
            Err(e) => {
                tracing::warn!("[UsageDb] 初始化失败，用量统计不可用: {}", e);
            }
        }
    }

    // 创建内置执行器注册表并注册插件声明的执行器
    let mut executor_registry = crate::services::executor::create_builtin_registry();
    {
        // 发现已安装插件（User scope），注册其 contributes.executors
        let discovery = PluginService::discover_installed_plugins(&config_dir, None);
        for error in &discovery.errors {
            tracing::warn!("[ExecutorRegistry] 插件发现诊断 {}: {}", error.path, error.error);
        }
        let executor_states =
            crate::services::plugin_state_service::PluginStateService::new(config_dir.clone())
                .load()
                .unwrap_or_default();
        crate::services::executor::register_plugin_executors(
            &mut executor_registry,
            &discovery.plugins,
            &executor_states,
        );
    }

    // 统一转发总线（第三步 RouterBus）：复用现有 WS 广播通道 + 契约 SqliteStorage。
    // cap.kv / cap.todo 经 ctx.storage() 读写 <DataRoot>/stores/*.db。
    // 第五步：PolicyPermission 权限 gate（config.json permissions 段覆盖，缺省全放行
    // 与历史 StaticPermission 等价）+ FileAuditSink 审计落盘（tamper-evident 哈希链）。
    let state_context_store: Arc<Mutex<ContextMemoryStore>> = Arc::new(Mutex::new(ContextMemoryStore::new()));
    let event_broadcast = crate::web::EventBroadcaster::new(256);
    // 插件服务管理器：router block 的 cap.pluginDiscovery 需要注入，AppState 构造也需要
    // （plugin_uninstall_with_cleanup 会先停 PluginServiceManager 服务）；提前创建一次共享。
    // P1-1（2026-10-24 审计）：注入宿主保留端口（web 服务 + ask_listener 池），
    // 插件分配/声明端口时避让，不再与宿主端口体系互不感知。
    let reserved_host_ports = {
        let web_port = config_store_arc.lock().unwrap().get().web.port;
        let mut reserved = vec![web_port];
        reserved.extend_from_slice(crate::services::ask_listener::ASK_LISTENER_PORT_POOL);
        reserved
    };
    let plugin_service_manager = Arc::new(
        crate::services::plugin_service_manager::PluginServiceManager::with_reserved_ports(
            reserved_host_ports,
        ),
    );
    // 统一存储（RouterBus 契约 Storage 的同一实例）：cap.kv / cap.memory /
    // Hub 同步端点 / 云同步引擎共用；同时注入 AppState.storage 与记忆进程级句柄。
    let storage: Arc<dyn crate::contracts::Storage> = Arc::new(
        crate::services::storage::SqliteStorage::new(&config_dir)
            .expect("SqliteStorage 初始化失败"),
    );
    crate::services::memory::set_storage(Arc::clone(&storage));

    let router = {
        use crate::contracts::Router as _; // dispatch / register_handle / subscribe
        use crate::services::router::{
            BashCapability, EventAdapter, FileAuditSink, FsCapability, KvCapability, MemoryCapability, PolicyPermission,
            ContextCapability, ConfigCapability, DataRootCapability, HttpCapability,
            PluginDiscoveryCapability, PluginServiceManagerCapability, PromptSnippetCapability,
            RouterBus, StreamEchoCapability, TodoCapability, audit_sink, prompt_snippet_capability,
        };
        use crate::services::hook_registry::{HookSystem, put_hook_system};
        use crate::services::router::HookCapability;

    let adapter = Arc::new(EventAdapter::from_broadcaster(event_broadcast.clone()));
        // cap.hook 需要复用 EventAdapter 作为 hook 事件广播通道：
        // 先 clone 供 HookSystem 注入，原 adapter 移交 RouterBus。
        let hook_adapter = adapter.clone();

        // 权限 gate：config.json `permissions.rules` 覆盖（装配时载入，缺省全放行）
        let initial_permissions = config_store_arc
            .lock()
            .unwrap()
            .get()
            .permissions
            .clone();
        // ui_control_enabled 一并载入：关闭（默认）时策略层追加 Plugin 源对 cap.ui*/
        // cap.self.mutate* 的 deny，补齐 polaris-dispatch(cap_dispatch) 旁路——
        // 前端挂载门只摘 polaris-bus（见 conversationStoreUtils.getDisabledPluginMcpServers）。
        let ui_control_enabled = config_store_arc
            .lock()
            .unwrap()
            .get()
            .ui_control_enabled;
        let policy_permission =
            PolicyPermission::from_config(initial_permissions.as_ref(), ui_control_enabled);
        // P1-f（X9/X7）：注入 web 鉴权 token——「token 匹配的 Remote」放行
        // cap.pluginServiceManager（Web 模式插件服务管理），未鉴权 Remote 不变。
        policy_permission.set_web_token(config_store_arc.lock().unwrap().get().web.token.clone());
        let permission = Arc::new(policy_permission);

        // 审计通道：Bootstrap 直管 JSONL（<DataRoot>/audit/dispatch.jsonl），
        // 打开失败不阻塞启动（审计缺失可见可查，不允许崩溃主流程）
        let audit: Option<Arc<dyn crate::contracts::AuditSink>> = {
            let audit_path = audit_sink::audit_file_path();
            // P0-1（spec audit-startup-firsttoken-root-cure §A.2）：超大旧式单文件
            // 先归档再打开——3GB 全量扫描曾是启动 16s 空洞的根源；改名失败
            // （被其他实例占用等）静默跳过，尾读续链本身已 O(1)。
            // 加固 H-5：按 ArchiveOutcome 落可区分日志（归档成功/未超限/rename 失败）。
            match audit_sink::archive_oversized_legacy(&audit_path, 64 * 1024 * 1024) {
                audit_sink::ArchiveOutcome::Archived(dst) => {
                    tracing::info!("[AuditSink] 超大旧式审计文件已归档: {}", dst.display());
                }
                audit_sink::ArchiveOutcome::RenameFailed => {
                    tracing::warn!(
                        "[AuditSink] 超大旧式审计文件归档失败（多实例占用/权限），本次跳过，下次启动再试"
                    );
                }
                audit_sink::ArchiveOutcome::NotOversized => {}
            }
            match FileAuditSink::open_async(&audit_path, 64 * 1024 * 1024) {
                Ok(sink) => {
                    tracing::info!(
                        "[AuditSink] dispatch 审计已接线（异步批量落盘 + 64MB 轮转，尾读 {} 行续链）",
                        sink.count()
                    );
                    Some(Arc::new(sink))
                }
                Err(e) => {
                    tracing::warn!("[AuditSink] 审计通道打开失败，dispatch 审计暂不落盘: {}", e);
                    None
                }
            }
        };

        let perm_for_config = permission.clone();
        let bus = Arc::new(RouterBus::new(
            adapter,
            permission,
            Some(storage.clone()),
            audit,
        ));
        // cap.hook —— 基础 hook 机制（P1）：进程级 HookSystem 注入。
        // 插桩点（AI 会话/工具循环）经 dispatch_hooks 广播 hook:<id> 事件 + 逐回调
        // dispatch；cap.hook 提供注册/卸载/列出/手动派发。全局单例（desktop/web/MCP
        // 三端各自装配一次），装配后顽固不改。broadcaster 复用 EventAdapter（事件总线
        // 同通道），router 复用 RouterBus（回调 cap 权限+审计同源）。
        put_hook_system(HookSystem::new(Some(bus.clone()), Some(hook_adapter)));
        let _ = bus.register_handle(Box::new(HookCapability));
        // P3 工具注入门：装配时从 state.json 载入全局镜像（mcpToolGates）。
        // 引擎层 from_servers 按 (plugin_id, tool_name) 查全局过滤；set_plugin_tools
        // 写 state.json 后重读再 put 保持实时。缺省全放行（spec §6 向后兼容）。
        {
            use crate::services::plugin_state_service::PluginStateService;
            use crate::services::mcp_tool_gates::put_mcp_tool_gates;
            let gates_map = PluginStateService::new(config_dir.clone())
                .load()
                .unwrap_or_default()
                .into_iter()
                .map(|(plugin_id, state)| {
                    let tools = state
                        .mcp_tool_gates
                        .into_iter()
                        .collect::<std::collections::HashMap<_, _>>();
                    (plugin_id, tools)
                })
                .collect::<std::collections::HashMap<_, _>>();
            put_mcp_tool_gates(gates_map);
        }
        let _ = bus.register_handle(Box::new(KvCapability));
        // cap.memory —— 长期记忆（docs/global-memory-kv-sync-spec.md §5）：AI 与面板读写记忆，
        // 与 cap.kv 同库（memory.* 前缀），经同一条同步链路漫游。
        let _ = bus.register_handle(Box::new(MemoryCapability));
        // cap.http —— 通用 HTTP 转发（替代插件自启 node 代理：relay-devkit 的
        // server.js / __proxy 迁此。插件面板（主窗口 Bootstrap）与 AI（Plugin，
        // bus_dispatch 白名单）均经此触达。SSRF 校验见 http_capability.rs）
        let _ = bus.register_handle(Box::new(HttpCapability));
        // cap.todo —— 第四步闭环替换第一块：真实业务域（经 ctx.storage() 读写
        // <DataRoot>/stores/todo.db，旧命令层已全部移除，本 capability 是唯一入口）
        let _ = bus.register_handle(Box::new(TodoCapability));
        // cap.bash —— 宿主级 shell 命令执行（任务后台运行 + 会话解耦：任务归宿主，
        // 不随 AI 会话结束而终止；run/status/log/wait/kill/list 六个动作）。
        // 远程默认拒绝（管理面域，见 policy_permission.rs 默认规则表）。
        let _ = bus.register_handle(Box::new(BashCapability::new()));
        // cap.fs —— 文件系统只读访问（list / getFileInfo / exists）。
        // 文件浏览器读取类操作统一走总线（AI/插件经 cap_dispatch/bus_dispatch 可触达，
        // 权限+审计同源）；写操作（创建/删除/重命名）仍走既有 tauri command 通道。
        let _ = bus.register_handle(Box::new(FsCapability));
        // cap.prompt_snippet —— 第四步迁移第二块：快捷片段唯一入口。
        // 装配时一次性只读导入旧 prompt-snippets.json（domain 为空才导入，旧文件保留）
        match prompt_snippet_capability::import_legacy_store(
            storage.as_ref(),
            &config_dir.join("prompt-snippets.json"),
        ) {
            Ok(n) if n > 0 => tracing::info!("[cap.prompt_snippet] 已从旧 prompt-snippets.json 导入 {} 条片段", n),
            Ok(_) => {}
            Err(e) => tracing::warn!("[cap.prompt_snippet] 旧片段导入失败（跳过，不阻塞启动）: {}", e),
        }
        let _ = bus.register_handle(Box::new(PromptSnippetCapability));
        // cap.context —— 第七步阶段 B1：上下文唯一入口（内存存储同源）
        let _ = bus.register_handle(Box::new(ContextCapability::new(state_context_store.clone())));
        // cap.data_root —— 第七步阶段 C：数据根管理唯一入口（抽核自命令层，
        // open_path_in_explorer 属平台壳命令保留在命令层）。管理面域：远程收紧规则
        // `cap.data_root* remote deny` 在 config.json permissions.rules 注入。
        let _ = bus.register_handle(Box::new(DataRootCapability));
        // cap.git —— git 面板 vNext PR-1：git 域动作唯一入口（前端 git_* 经
        // transport shim → router_dispatch → cap.git；Web 双写派发表已删）。
        // 破坏性动作对 Plugin 来源加临时护栏；完整权限矩阵 PR-2a。
        #[cfg(feature = "git")]
        let _ = bus.register_handle(Box::new(crate::services::router::GitCapability));
        // cap.pluginDiscovery —— 第七步阶段 C：插件发现/安装/卸载/市场管理唯一入口。
        // 注入 config_store（claude CLI 路径）+ config_dir + plugin_service_manager
        let _ = bus.register_handle(Box::new(PluginDiscoveryCapability::new(
            config_store_arc.clone(),
            config_dir.clone(),
            plugin_service_manager.clone(),
        )));
        // cap.pluginServiceManager —— 第七步阶段 C：插件服务管理入口。
        // 注入 plugin_service_manager（进程拉起/状态）+ config_dir（StartContext）。
        // 管理面域：远程收紧规则 `cap.plugin_* remote deny` 同批覆盖。
        let _ = bus.register_handle(Box::new(PluginServiceManagerCapability::new(
            plugin_service_manager.clone(),
            config_dir.clone(),
        )));
        // cap.config —— 第八步：系统配置统一入口。
        // on_patch：
        // 1. 级联激活 Profile 凭证写 Claude settings.json；
        // 2. 热更新 PolicyPermission（uiControlEnabled / permissions / web.token），保存即生效无需重启。
        let _ = bus.register_handle(Box::new(ConfigCapability::new(
            config_store_arc.clone(),
            Box::new(move |config: &crate::models::config::Config| {
                crate::services::ModelProfileService::cascade_active_profile_to_claude(config);
                perm_for_config.reload_from_config(
                    config.permissions.as_ref(),
                    config.ui_control_enabled,
                    config.web.token.clone(),
                );
            }),
        )));
        // 第六步：流式能力（平行表，走 dispatch_stream）
        // cap.stream.echo —— 骨架 demo（验证泵任务 → EventAdapter → WS 全链路）
        let _ = bus.register_streaming(Arc::new(StreamEchoCapability));
        // cap.help —— 总线能力索引（AI 发现全部 cap.* 的入口）。
        // 数据源为各能力 describe() 自描述，本能力只做聚合（index/show）。
        let _ = bus.register_handle(Box::new(crate::services::router::HelpCapability::new(
            bus.clone(),
        )));
        // cap.ui.theme / cap.ui.chat —— AI 控制界面（主题配色 / 对话渲染配置）。
        // 无状态能力：只校验 + 审计 + describe；效果经引擎 tool_call_start 事件落前端 store
        // （前端消费点：eventHandler.ts 的 case 'tool_call_start' → consumeCapUiDispatch）。
        // 注册在共享 state（三端同源：桌面 tauri / headless polaris-web / MCP server），
        // 与 lib.rs setup 的注册幂等并存（RouterBus 重复注册无害）。
        let _ = bus.register_handle(Box::new(crate::services::router::UiThemeCapability));
        let _ = bus.register_handle(Box::new(crate::services::router::UiChatCapability));
        // cap.registry —— 运行时动态能力注册表（AI 自拓展能力的入口）。
        // 注入 bus 引用（注册/卸载/遍历动态 cap）；持久化走 ctx.storage()（kv 域）。
        // Bootstrap 立即重装配持久化的动态能力，使重启后 cap_list 仍可见。
        let registry_cap = crate::services::router::RegistryCapability::new(bus.clone());
        {
            use crate::contracts::Router as _;
            use crate::services::router::RealContext;
            // 重装配：用真实 storage 构造一次性 Context，读取持久化的动态能力清单。
            let bootstrap_ctx = RealContext::new(
                crate::contracts::Source::Bootstrap,
                Some(storage.clone()),
                serde_json::Value::Null,
                None,
            );
            let persisted = registry_cap.load_persisted(&bootstrap_ctx);
            for config in persisted {
                // 防撞 id：若该 id 已被内置/先前装配注册，跳过重建（避免 handles 出现
                // 两条同 id 句柄，dispatch 按 .find() 取序不定）。正常路径不会发生，
                // 仅防御持久化脏数据（旧版注册过 cap.kv 等内置 id）。
                if bus.is_registered(&crate::contracts::CapabilityId(config.id.clone())) {
                    tracing::warn!(
                        "[cap.registry] 持久化能力 {} 与既有能力撞 id，跳过重建",
                        config.id
                    );
                    continue;
                }
                match bus.register_handle(Box::new(
                    crate::services::router::DynamicCapability::new(config.clone(), bus.clone()),
                )) {
                    Ok(_) => tracing::info!(
                        "[cap.registry] 重启已重建动态能力: {} → {}",
                        config.id,
                        config.summary
                    ),
                    Err(e) => tracing::warn!(
                        "[cap.registry] 重建动态能力 {} 失败（跳过）: {}",
                        config.id,
                        e
                    ),
                }
            }
        }
        let _ = bus.register_handle(Box::new(registry_cap));
        // cap.ui.input —— AI 即时调节输入区（悬浮层参数 / 上下文条 / 动态横幅）。
        // 与 cap.ui.theme/chat 同架构位：无状态转发 + 前端 inputUIStore 为真相。
        let _ = bus.register_handle(Box::new(crate::services::router::UiInputCapability));
        // cap.self.inspect —— AI 透视自身（运行状态/存储占用/能力索引/健康自检）。
        // 纯只读聚合，复用 cap.help / cap.data_root 同源数据；装配时记启动时刻。
        crate::services::router::mark_self_boot();
        let _ = bus.register_handle(Box::new(crate::services::router::SelfInspectCapability::new(
            bus.clone(),
        )));
        // cap.self.mutate —— AI 改造自身 UI（具名插槽组件注入/替换/移除）。
        // 与 cap.ui.input 同架构位：无状态校验 + 前端 uiSlotStore 为真相。
        let _ = bus.register_handle(Box::new(crate::services::router::SelfMutateCapability));
        // cap.mcp —— 前端点对点调用插件 MCP 工具（AI 连续语音播报的声音后端）。
        // 复用 `resolve_workspace_mcp_runtime_service`（插件贡献 stdio server 解析链，
        // 含 {{pluginDir}}/{{appConfigDir}} 模板替换），取已启用插件 server 快照注入。
        // workspace_path 以 config_dir 占位：mimo-tts 等插件的 command/args 不依赖
        // {{workspacePath}}，对依赖它的 server 由调用方传真实 workspace 再解析（后续扩展）。
        {
            use crate::contracts::Router as _;
            use crate::services::mcp_config_service::resolve_workspace_mcp_runtime_service;
            use std::path::Path;
            let mcp_servers = resolve_workspace_mcp_runtime_service(
                config_dir.clone(),
                None,
                config_dir.clone(),
                Path::new(&config_dir),
                None,
                None,
            )
            .ok()
            .map(|(service, _)| {
                service
                    .resolved_simple_ai_servers(&config_dir.to_string_lossy(), &[])
                    .into_iter()
                    // 排除无归属兜底（binary 无 plugin_id）；内置插件（polaris.computer 等）与外部插件统一纳入
                    .filter(|s| s.plugin_id != "polaris.builtin")
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
            tracing::info!(
                "[cap.mcp] 注册 {} 个插件 MCP server（内置 + 外部，含 mimo-tts）",
                mcp_servers.len()
            );
            // Arc 共享注册：cap.voice 委托 cap.mcp 时复用同一实例（不复制 client 注册表、
            // 不第二次拉起插件进程——AGENTS.md「唯一权威，禁止多写路径」）。
            let mcp_cap: std::sync::Arc<dyn crate::contracts::Capability> = std::sync::Arc::new(
                crate::services::router::McpCapability::with_servers(
                    mcp_servers,
                    Some(config_dir.clone()),
                )
                .with_broadcaster(event_broadcast.clone()),
            );
            let _ = bus.register_handle_arc(mcp_cap.clone());

            // cap.voice —— 无限畅听电台资产层：合成（持久缓存）/ 音色库 / 内容库。
            // 委托 cap.mcp 合成（薄委托，不持有 client）；存储 <dataRoot>/voice/ 单写路径。
            let _ = bus.register_handle(Box::new(
                crate::services::router::VoiceCapability::new(
                    data_root().voice_dir(),
                    mcp_cap,
                ),
            ));
        }
        // cap.ai.chat —— 第七步阶段 A2 起在 lib.rs 装配点注册（需 Arc<AppState>）
        bus
    };

    // P2-c：L2 覆盖白名单（config.capOverride.allow）注入
    {
        let allow = config_store_arc.lock().unwrap().get().cap_override.allow.clone();
        router.set_override_allowlist(allow);
    }
    // P2-d：进程级 RouterBus 注册（插件 cap 贡献装配点用）+ 启动期同步
    {
        crate::services::plugin_capability_assembly::put_router_bus(router.clone());
        let discovery = PluginService::discover_installed_plugins(&config_dir, None);
        let states = crate::services::plugin_state_service::PluginStateService::new(
            config_dir.clone(),
        )
        .load()
        .unwrap_or_default();
        let registered = crate::services::plugin_capability_assembly::sync_plugin_contributions(
            &router,
            &discovery.plugins,
            &states,
        );
        if !registered.is_empty() {
            tracing::info!("[PluginCapAssembly] 启动期同步插件贡献: {:?}", registered);
        }
    }

    // P1-g：Prompt 裁决的用户审批出口（非阻塞批准 + 重试模式）。
    // router block 内的 adapter 已 move 进 RouterBus，此处包同一底层
    // EventBroadcaster 的新 EventAdapter（广播同源：都进 event_broadcast），
    // 仅用于审批事件 broadcast（registry 无 in-proc 订阅者，无分叉问题）。
    let permission_prompt = Arc::new(
        crate::services::router::permission_prompt::PermissionPromptRegistry::new(
            Arc::new(crate::services::router::EventAdapter::from_broadcaster(
                event_broadcast.clone(),
            )),
        ),
    );
    router.set_prompt_sink(permission_prompt.clone());

    AppState {
        config_store: config_store_arc.clone(),
        storage: storage.clone(),
        cloud_sync: Mutex::new(Some(Arc::new(crate::services::cloud_sync::CloudSyncHandle::new(
            config_store_arc.clone(),
            storage.clone(),
        )))),
        sessions: Arc::new(Mutex::new(HashMap::new())),
        context_store: state_context_store.clone(),
        integration_manager: AsyncMutex::new(integration_manager),
        engine_registry,
            terminal_manager: Mutex::new(TerminalManager::new()),
            file_watcher_manager: Mutex::new(FileWatcherManager::new()),
        pending_questions: Arc::new(Mutex::new(HashMap::new())),
        ask_answer_senders: Arc::new(Mutex::new(HashMap::new())),
        form_holds: Arc::new(Mutex::new(HashMap::new())),
        form_answer_senders: Arc::new(Mutex::new(HashMap::new())),
        pending_plugin_cards: Arc::new(Mutex::new(HashMap::new())),
        plugin_card_answer_senders: Arc::new(Mutex::new(HashMap::new())),
        dispatched_tasks: Arc::new(Mutex::new(HashMap::new())),
        ask_listener: Arc::new(OnceLock::new()),
        pending_plans: Arc::new(Mutex::new(HashMap::new())),
        scheduler_daemon: AsyncMutex::new(None),
        lsp_manager: Mutex::new(LspManager::new()),
        lsp_config: Mutex::new(LspConfigRepository::new(&config_dir)),
        #[cfg(feature = "lsp-index")]
        lsp_index_service: IndexService::new(),
        event_broadcast,
        #[cfg(feature = "tauri-app")]
        app_handle: OnceLock::new(),
        app_config_dir: OnceLock::new(),
        resource_dir: OnceLock::new(),
        start_time: Some(std::time::Instant::now()),
        web_server_handle: Arc::new(AsyncMutex::new(None)),
        proxy_manager: Arc::new(crate::services::ProxyManager::new()),
        provider_router: Arc::new(crate::services::ProviderRouter::new()),
        profile_stats_collector: {
            let path = data_root().root().join("provider-stats.json");
            let collector = crate::services::ProfileStatsCollector::load_from_disk(&path);
            tracing::info!("[ProfileStatsCollector] 已加载，共 {} 个 Profile 统计", collector.snapshot().profiles.len());
            Arc::new(tokio::sync::Mutex::new(collector))
        },
        failed_call_collector: {
            let path = data_root().root().join("provider-failed-calls.jsonl");
            let collector = crate::services::FailedCallCollector::load_from_disk(&path);
            tracing::info!("[FailedCallCollector] 已加载，共 {} 条失败日志", collector.list(&Default::default()).len());
            Arc::new(tokio::sync::Mutex::new(collector))
        },
        plugin_service_manager: plugin_service_manager.clone(),
        executor_registry,
        router,
        permission_prompt,
    }
}

impl AppState {
    /// Clone the current config by briefly acquiring the config_store lock.
    /// Consolidates the lock-clone-drop pattern used in multiple web handlers.
    pub fn clone_config(&self) -> Result<crate::models::config::Config, String> {
        let store = self.config_store.lock()
            .map_err(|e| e.to_string())?;
        Ok(store.get().clone())
    }

    /// Clone shared Arc fields for the web server.
    ///
    /// Non-shared fields (integration_manager, terminal_manager, etc.) get fresh
    /// empty instances — the web server never accesses them.
    pub fn clone_for_web(&self) -> AppState {
        // Carry over app_config_dir if set, fallback to DataRoot
        let config_dir = self.app_config_dir.get()
            .cloned()
            .unwrap_or_else(|| data_root().config_dir());

        // Carry over app_handle if already set
        #[cfg(feature = "tauri-app")]
        let app_handle = {
            let lock = OnceLock::new();
            if let Some(handle) = self.app_handle.get() {
                let _ = lock.set(handle.clone());
            }
            lock
        };

        // Carry over resource_dir if set
        let resource_dir = OnceLock::new();
        if let Some(rd) = self.resource_dir.get() {
            let _ = resource_dir.set(rd.clone());
        }

        AppState {
            config_store: self.config_store.clone(),
            storage: self.storage.clone(),
            cloud_sync: Mutex::new(self.cloud_sync.lock().unwrap().clone()),
            sessions: self.sessions.clone(),
            context_store: self.context_store.clone(),
            integration_manager: AsyncMutex::new(IntegrationManager::new()),
            engine_registry: self.engine_registry.clone(),
        terminal_manager: Mutex::new(TerminalManager::new()),
            file_watcher_manager: Mutex::new(FileWatcherManager::new()),
            pending_questions: self.pending_questions.clone(),
            ask_answer_senders: self.ask_answer_senders.clone(),
            form_holds: self.form_holds.clone(),
            form_answer_senders: self.form_answer_senders.clone(),
            pending_plugin_cards: self.pending_plugin_cards.clone(),
            plugin_card_answer_senders: self.plugin_card_answer_senders.clone(),
            dispatched_tasks: self.dispatched_tasks.clone(),
            ask_listener: self.ask_listener.clone(),
            pending_plans: self.pending_plans.clone(),
            scheduler_daemon: AsyncMutex::new(None),
            lsp_manager: Mutex::new(LspManager::new()),
            lsp_config: Mutex::new(LspConfigRepository::new(&config_dir)),
            #[cfg(feature = "lsp-index")]
            lsp_index_service: self.lsp_index_service.clone(),
            event_broadcast: self.event_broadcast.clone(),
            #[cfg(feature = "tauri-app")]
            app_handle,
            app_config_dir: {
                let lock = OnceLock::new();
                let _ = lock.set(config_dir);
                lock
            },
            resource_dir,
            start_time: self.start_time,
            web_server_handle: self.web_server_handle.clone(),
            proxy_manager: self.proxy_manager.clone(),
            provider_router: self.provider_router.clone(),
            profile_stats_collector: self.profile_stats_collector.clone(),
            failed_call_collector: self.failed_call_collector.clone(),
            plugin_service_manager: self.plugin_service_manager.clone(),
            executor_registry: self.executor_registry.clone(),
            router: self.router.clone(),
            permission_prompt: self.permission_prompt.clone(),
        }
    }

    /// 记录路由日志到 ProviderRouter 环形缓冲 + 同步更新统计收集器和失败日志。
    ///
    /// 这是所有 `record_log` 调用点的统一入口，确保统计面板数据与路由日志一致。
    pub async fn record_route_log(&self, entry: crate::services::RouteLogEntry) -> crate::services::RouteLogEntry {
        // 1. 记录到环形缓冲（路由日志面板）
        let entry = self.provider_router.record_log(entry).await;

        // 2. 更新统计收集器（计数器）
        {
            let mut collector = self.profile_stats_collector.lock().await;
            collector.record(&entry);
            // 写盘（计数器操作极轻，同步写盘性能可接受）
            let path = data_root().root().join("provider-stats.json");
            collector.save_to_disk(&path);
        }

        // 3. 更新失败日志收集器（如果是失败事件）
        {
            let mut collector = self.failed_call_collector.lock().await;
            collector.record(&entry);
            // 写盘
            let path = data_root().root().join("provider-failed-calls.jsonl");
            collector.save_to_disk(&path);
        }

        entry
    }

    // ===== 派发任务注册表 =====

    /// 持久化文件路径（app_config_dir 未设置时返回 None，跳过持久化）
    fn dispatched_tasks_path(&self) -> Option<std::path::PathBuf> {
        self.app_config_dir
            .get()
            .map(|dir| dir.join("dispatch_tasks.json"))
    }

    /// 注册表持久化上限（按 updated_at 保留最近 N 条，活跃任务因时间戳新天然保留）
    const MAX_PERSISTED_DISPATCHED_TASKS: usize = 100;

    /// 将注册表落盘（写入失败仅告警，不影响主流程）。
    /// 同时对内存表做同规则裁剪，防止长期运行无限增长。
    pub fn persist_dispatched_tasks(&self) {
        let Some(path) = self.dispatched_tasks_path() else {
            return;
        };
        let tasks: Vec<DispatchedTask> = {
            let Ok(mut map) = self.dispatched_tasks.lock() else {
                return;
            };
            if map.len() > Self::MAX_PERSISTED_DISPATCHED_TASKS {
                let mut all: Vec<_> = map.values().cloned().collect();
                all.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
                let keep: std::collections::HashSet<String> = all
                    .iter()
                    .take(Self::MAX_PERSISTED_DISPATCHED_TASKS)
                    .map(|t| t.dispatch_id.clone())
                    .collect();
                map.retain(|id, _| keep.contains(id));
            }
            let mut all: Vec<_> = map.values().cloned().collect();
            all.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
            all
        };

        let write = || -> std::io::Result<()> {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let temp = path.with_extension("json.tmp");
            let content = serde_json::to_string_pretty(&tasks)
                .map_err(std::io::Error::other)?;
            std::fs::write(&temp, content)?;
            std::fs::rename(&temp, &path)?;
            Ok(())
        };
        if let Err(error) = write() {
            tracing::warn!("[Dispatch] 注册表落盘失败: {}", error);
        }
    }

    /// 启动时加载注册表。上一次运行中未结束的任务（pending/running）已随进程
    /// 退出而中断，标记为 failed 并注明原因。
    pub fn load_dispatched_tasks(&self) {
        let Some(path) = self.dispatched_tasks_path() else {
            return;
        };
        let content = match std::fs::read_to_string(&path) {
            Ok(content) => content,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => {
                tracing::warn!("[Dispatch] 注册表读取失败: {}", error);
                return;
            }
        };
        let tasks: Vec<DispatchedTask> = match serde_json::from_str(&content) {
            Ok(tasks) => tasks,
            Err(error) => {
                tracing::warn!("[Dispatch] 注册表解析失败，忽略历史记录: {}", error);
                return;
            }
        };

        let Ok(mut map) = self.dispatched_tasks.lock() else {
            return;
        };
        for mut task in tasks {
            if matches!(task.status.as_str(), "pending" | "running") {
                task.status = "failed".to_string();
                if task.summary.is_none() {
                    task.summary = Some("应用重启，任务已中断".to_string());
                }
                task.latest_activity = None;
            }
            map.entry(task.dispatch_id.clone()).or_insert(task);
        }
        tracing::info!("[Dispatch] 已加载 {} 条历史派发记录", map.len());
    }

    /// 插入新的派发任务记录
    pub fn insert_dispatched_task(&self, task: DispatchedTask) {
        if let Ok(mut tasks) = self.dispatched_tasks.lock() {
            tasks.insert(task.dispatch_id.clone(), task);
        }
        self.persist_dispatched_tasks();
    }

    /// 通用更新派发任务（返回 false 表示记录不存在）；自动刷新 updated_at
    pub fn update_dispatched_task<F: FnOnce(&mut DispatchedTask)>(
        &self,
        dispatch_id: &str,
        mutate: F,
    ) -> bool {
        let updated = {
            let Ok(mut tasks) = self.dispatched_tasks.lock() else {
                return false;
            };
            match tasks.get_mut(dispatch_id) {
                Some(task) => {
                    mutate(task);
                    task.updated_at = chrono::Utc::now().timestamp();
                    true
                }
                None => false,
            }
        };
        if updated {
            self.persist_dispatched_tasks();
        }
        updated
    }

    /// 删除派发任务记录（任务中心"删除记录"）
    pub fn delete_dispatched_task(&self, dispatch_id: &str) -> bool {
        let removed = self
            .dispatched_tasks
            .lock()
            .map(|mut tasks| tasks.remove(dispatch_id).is_some())
            .unwrap_or(false);
        if removed {
            self.persist_dispatched_tasks();
        }
        removed
    }

    /// 列出全部派发任务（按 updated_at 降序）
    pub fn list_dispatched_tasks(&self) -> Vec<DispatchedTask> {
        let mut tasks: Vec<DispatchedTask> = self
            .dispatched_tasks
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default();
        tasks.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
        tasks
    }

    /// 更新派发任务状态（返回 false 表示记录不存在）
    pub fn update_dispatched_task_status(
        &self,
        dispatch_id: &str,
        status: &str,
        summary: Option<String>,
    ) -> bool {
        self.update_dispatched_task(dispatch_id, |task| {
            task.status = status.to_string();
            if summary.is_some() {
                task.summary = summary;
            }
        })
    }

    /// 查询派发任务记录
    pub fn get_dispatched_task(&self, dispatch_id: &str) -> Option<DispatchedTask> {
        self.dispatched_tasks
            .lock()
            .ok()
            .and_then(|tasks| tasks.get(dispatch_id).cloned())
    }

    /// 活跃（pending/running）派发任务数。忽略超过 30 分钟未更新的陈旧记录，
    /// 避免前端异常退出导致并发额度被永久占用。
    pub fn active_dispatched_task_count(&self) -> usize {
        const STALE_SECS: i64 = 30 * 60;
        let now = chrono::Utc::now().timestamp();
        self.dispatched_tasks
            .lock()
            .map(|tasks| {
                tasks
                    .values()
                    .filter(|t| {
                        matches!(t.status.as_str(), "pending" | "running")
                            && now - t.updated_at < STALE_SECS
                    })
                    .count()
            })
            .unwrap_or(0)
    }
}

// P1-3（2026-10-24 审计）：插件服务状态回推前端——PSM broadcast → RouterBus
// EventAdapter（kind=plugin.service.status，直达前端 transport.listen）。
// 此前后端自动重启/Error 只改内存状态，UI 长期陈旧。
// 独立 helper：须在 tokio runtime 上下文内调用（桌面 setup / web block_on），
// 不能在 create_app_state（Builder 构造期、runtime 之外）里 spawn。
pub fn spawn_plugin_status_forwarder(state: &AppState) {
    let status_router = state.router.clone();
    let mut status_rx = state.plugin_service_manager.subscribe_status();
    tokio::spawn(async move {
        loop {
            match status_rx.recv().await {
                Ok(status) => {
                    status_router.emit_event(
                        "plugin.service.status",
                        serde_json::to_value(&status).unwrap_or(serde_json::Value::Null),
                    );
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(lagged = n, "plugin service status subscriber lagged");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}
