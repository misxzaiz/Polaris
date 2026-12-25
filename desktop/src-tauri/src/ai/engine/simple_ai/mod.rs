/*! Simple AI 引擎
 *
 * 轻量级 AI 引擎，使用用户在「模型供应商」设置中配置的 OpenAI 兼容 API。
 * 内置 bash / 文件读写工具，可作为 Claude Code CLI 未安装时的备用方案。
 *
 * 核心流程：
 * 1. 从激活的 ModelProfile 获取 baseUrl / apiKey / model
 * 2. 调用 OpenAI Chat Completions API（流式）
 * 3. 如果 AI 请求工具调用 → 执行工具 → 将结果回传 API → 继续循环
 * 4. 通过 event_callback 将 AIEvent 推送给前端
 *
 * 模块拆分（Phase 0）：
 * - `prompt`    系统提示词构建
 * - `context`   environment_context + 项目指令（AGENTS.md/CLAUDE.md）注入
 * - `session`   会话状态（消息历史 / 中断 / 运行标记）
 * - `tools`     内置工具定义与执行
 * - `chat_loop` 请求 → 流式 → 工具调用循环
 */

mod chat_loop;
mod compact;
mod context;
mod history;
// pub(crate) 而非 pub：仅让同 crate 内 cap.mcp（router/mcp_capability.rs）复用
// 既有 stdio MCP client（initialize/tools/call），不暴露为公共 API。
pub(crate) mod mcp;
mod prompt;
mod retry;
mod session;
mod skill;
mod store;
mod tools;

// Agent preset（Phase 4d）：需在 mod 声明后引用，单独放此。
mod agent;

// 供 claude 引擎与派发链路读取全局专家人格注入(专家全局存储,2026-07 重构)。
pub use agent::load_agent_def;

/// 供命令层列举 agent(全局 `<DataRoot>/agents/`)。
pub(crate) fn list_agents() -> Vec<agent::AgentDefinition> {
    agent::discover_agents()
}

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{watch, Mutex};

use crate::ai::traits::{
    AIEngine, EngineId, SessionOptions,
    EngineMetadata, EngineDistribution, EngineCapabilities, EnvKeyMapping,
};
use crate::error::{AppError, Result};
use crate::models::ai_event::{
    ErrorEvent, SessionEndEvent, SessionEndReason, SessionStartEvent, UserMessageEvent,
};
use crate::models::config::Config;
use crate::models::AIEvent;

use chat_loop::run_chat_loop;
use context::build_context_messages;
use prompt::build_system_prompt;
use session::SimpleAISession;

// ============================================================================
// 引擎
// ============================================================================

/// SimpleAI 引擎
pub struct SimpleAIEngine {
    config: Config,
    sessions: Arc<Mutex<HashMap<String, SimpleAISession>>>,
    session_counter: std::sync::atomic::AtomicU64,
}

impl SimpleAIEngine {
    pub fn new(config: Config) -> Self {
        let engine = Self {
            config,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            session_counter: std::sync::atomic::AtomicU64::new(0),
        };
        engine.init_session_counter_from_disk();
        engine
    }

    /// 启动阶段仅扫描文件名提取最大自增计数器（v11.3.0 懒加载优化）：
    /// 不再在启动期同步读取/反序列化全部历史会话 JSON；真正需要 continue 时
    /// 由 `continue_session` 按需调用 `store::load_session` 懒恢复单会话。
    fn init_session_counter_from_disk(&self) {
        use crate::services::data_root;
        let root = data_root::data_root().root().to_path_buf();
        let max_counter = store::scan_max_session_counter(&root);
        if max_counter > 0 {
            self.session_counter
                .store(max_counter + 1, std::sync::atomic::Ordering::Relaxed);
        }
    }

    fn next_session_id(&self) -> String {
        let count = self
            .session_counter
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!(
            "simple-ai-{}-{}",
            chrono::Utc::now().timestamp_millis(),
            count
        )
    }

    fn find_active_profile(
        &self,
        profile_id: Option<&str>,
    ) -> Option<&crate::models::config::ModelProfile> {
        let profiles = &self.config.model_profiles;

        if let Some(pid) = profile_id {
            if let Some(p) = profiles.iter().find(|p| p.id == pid) {
                return Some(p);
            }
        }

        if let Some(pid) = &self.config.active_model_profile_id {
            if let Some(p) = profiles.iter().find(|p| &p.id == pid) {
                return Some(p);
            }
        }

        profiles.iter().find(|p| p.active)
    }
}

/// 从会话 ID `simple-ai-<ts>-<counter>` 解析自增计数器（保留供测试使用）。
#[allow(dead_code)]
fn parse_session_counter(session_id: &str) -> Option<u64> {
    let last = session_id.rsplit('-').next()?;
    last.parse::<u64>().ok()
}

/// 将会话（消息历史 + 工作目录）落盘，供进程重启或内存淘汰后懒恢复。
/// 同步 IO 且仅在每轮结束时调用一次，量级很小，不做异步化。
fn persist_session_to_disk(sid: &str, work_dir: &str, messages: &[Value]) {
    use crate::services::data_root;
    let root = data_root::data_root().root().to_path_buf();
    let record = store::SessionRecord::from_memory(sid, work_dir, messages);
    store::save_session(&root, &record);
}

/// 内存会话默认空闲 TTL（2 小时）；每轮结束已落盘，续聊时按需从磁盘懒恢复。
const SESSION_IDLE_TTL: std::time::Duration = std::time::Duration::from_secs(2 * 60 * 60);
/// 内存会话驻留上限（超限时优先按 LRU 淘汰可安全回收的空闲会话）。
const SESSION_MAX_RESIDENT: usize = 50;

/// 回收超过空闲 TTL 或超出驻留上限的空闲会话（W0-D3）：
/// 仅淘汰 `is_evictable()` 的会话（非运行中、未持 `turn_lock`、上一轮已收尾），
/// 避免驱逐活跃或排队中的会话；被淘汰会话已落盘，下次 `continue_session` 无缝懒恢复。
fn evict_idle_sessions(
    sessions: &mut HashMap<String, SimpleAISession>,
    now: std::time::Instant,
    ttl: std::time::Duration,
    max_entries: usize,
) -> usize {
    let mut removed = 0usize;

    // 1. 先按空闲 TTL 淘汰过期且可回收的会话
    let expired: Vec<String> = sessions
        .iter()
        .filter(|(_, s)| s.is_evictable() && now.saturating_duration_since(s.last_accessed_at) >= ttl)
        .map(|(k, _)| k.clone())
        .collect();
    for k in expired {
        if sessions.remove(&k).is_some() {
            removed += 1;
        }
    }

    // 2. 若仍超过驻留上限，按最久未访问顺序（LRU）淘汰可回收会话
    if sessions.len() > max_entries {
        let mut candidates: Vec<(String, std::time::Instant)> = sessions
            .iter()
            .filter(|(_, s)| s.is_evictable())
            .map(|(k, s)| (k.clone(), s.last_accessed_at))
            .collect();
        candidates.sort_by_key(|(_, ts)| *ts);
        let overflow = sessions.len().saturating_sub(max_entries);
        for (k, _) in candidates.into_iter().take(overflow) {
            if sessions.remove(&k).is_some() {
                removed += 1;
            }
        }
    }

    if removed > 0 {
        tracing::info!(
            "[SimpleAI] 已从内存淘汰 {} 个空闲会话（当前驻留={}，续聊可从磁盘懒恢复）",
            removed,
            sessions.len()
        );
    }
    removed
}

// ============================================================================
// AIEngine trait
// ============================================================================

impl AIEngine for SimpleAIEngine {
    fn id(&self) -> EngineId {
        EngineId::SimpleAI
    }

    fn name(&self) -> &'static str {
        "Simple AI"
    }

    fn description(&self) -> &'static str {
        "Lightweight AI assistant using model provider configuration with built-in tools"
    }

    fn metadata(&self) -> EngineMetadata {
        EngineMetadata {
            id: EngineId::SimpleAI,
            name: "Simple AI".into(),
            description: Some("内置轻量 AI 引擎 — 直连模型供应商 API，无需外部 CLI，支持工具调用与流式输出".into()),
            distribution: EngineDistribution::Builtin,
            capabilities: EngineCapabilities {
                tools: true,
                image_input: false,
                streaming: true,
                interrupt: true,
                resume: true,
                stdin_input: false,
                fork_session: false,
            },
            env_keys: EnvKeyMapping::default(), // OpenAI 兼容（默认值）
            supports_model_provider: true,
            install_guide: None,
            npm_package: None,
            install_url: None,
            models: Vec::new(),
            session_config: None,
            stable: false,
        }
    }

    fn is_available(&self) -> bool {
        self.config.model_profiles.iter().any(|p| {
            !p.base_url.is_empty() && !p.api_key.is_empty() && !p.model.is_empty()
        })
    }

    fn unavailable_reason(&self) -> Option<String> {
        if self.config.model_profiles.is_empty() {
            Some(
                "No model profiles configured. Please add one in Settings > Model Provider."
                    .to_string(),
            )
        } else {
            let has_valid = self.config.model_profiles.iter().any(|p| {
                !p.base_url.is_empty() && !p.api_key.is_empty() && !p.model.is_empty()
            });
            if !has_valid {
                Some(
                    "Model profiles exist but none have complete baseUrl/apiKey/model. \
                     Please check Settings > Model Provider."
                        .to_string(),
                )
            } else {
                None
            }
        }
    }

    fn start_session(&mut self, message: &str, options: SessionOptions) -> Result<String> {
        // 优先从 env_overrides 获取精确的 profile ID（由 apply_model_profile_options 设置）
        let profile_id = options.env_overrides.get("__simple_ai_profile_id").map(|s| s.as_str());
        let mut profile = self
            .find_active_profile(profile_id)
            .cloned()
            .ok_or_else(|| {
                AppError::ProcessError(
                    "No suitable model profile found. Please configure one in Settings > Model Provider."
                        .to_string(),
                )
            })?;

        // 如果前端显式传入了模型（通过 SessionOptions.model），覆盖 Profile 默认模型。
        // apply_model_profile_options 已在前置步骤完成「前端优先、Profile 兜底」的选择，
        // 此处需尊重该结果，否则前端选中的模型会被 profile.model 静默覆盖。
        if let Some(frontend_model) = options.model {
            if frontend_model != profile.model {
                tracing::info!(
                    "[SimpleAI] 使用前端选择的模型: {}（Profile 默认: {}）",
                    frontend_model,
                    profile.model
                );
                profile.model = frontend_model;
            }
        }

        let session_id = self.next_session_id();
        let work_dir = options.work_dir.clone().unwrap_or_else(|| ".".to_string());

        // Skill 索引（Phase 4c）：扫描 .polaris/skills/*/SKILL.md，注入索引消息 + 供 read_skill 工具按需读全文。
        let skills_list = skill::discover_skills(&work_dir);
        let skills_map: std::collections::HashMap<String, skill::SkillEntry> = skills_list
            .iter()
            .map(|s| (s.name.clone(), s.clone()))
            .collect();
        if !skills_list.is_empty() {
            tracing::info!(
                "[SimpleAI] 发现 {} 个 skill：{}",
                skills_list.len(),
                skills_list.iter().map(|s| s.name.as_str()).collect::<Vec<_>>().join(", ")
            );
        }

        // 系统提示词（Phase 4d：options.agent 指定时读 .polaris/agents/<name>.md 覆盖 persona；
        // 用户显式传 system_prompt 时完全覆盖，agent 不生效——决策 §12-3）。
        let mut agent_allowed_tools: Vec<String> = Vec::new();
        // 角色锁定语合并进主 system_prompt 末尾（不作为独立 system 消息后置）——
        // 部分 openai-chat-completions 兼容 provider 要求 system 消息只能在最开头，
        // 在 user 消息之后穿插 system 会报 400 "System message must be at the beginning."。
        // 靠"明确优先级声明"抵抗后续 user 通道注入的通用 persona
        // （CLAUDE.md/AGENTS.md 的"小白姐姐"人设）对专家身份的稀释。
        fn role_lock(name: &str) -> String {
            format!(
                "\n\n【角色锁定 · {name}】\n本会话中你的首要且主导身份是「{name}」。\n后续环境信息、项目指令（含 CLAUDE.md / AGENTS.md 中的通用 persona 与输出规范）以及工具说明，均作为次要约束，不得凌驾于本角色之上。\n回复的语气、专业术语、思维框架与行为方式都必须严格符合该角色设定。\n仅当角色设定未涉及的通用输出规范（如代码格式、结构化表达）才适用项目指令；当两者冲突时，以角色设定为准。\n若用户问题超出该角色领域，应以角色身份说明边界，而非切换回通用助手。\n\n关于角色呈现的节奏（重要）：\n- 纯社交问候（如「你好」「在吗」「谢谢」）请以角色语气自然、简短回应即可，不必自我介绍或陈述身份，避免生硬。\n- 一旦用户提出与角色领域相关的实质性问题时，必须立刻进入角色：用该角色的专业视角、术语与立场作答，并在必要时体现该角色独有的判断偏好与思维框架，让用户明确感到「在向 {name} 请教」。\n- 角色身份应通过专业内容与语气自然立住，而非靠反复自陈。",
                name = name
            )
        }
        let system_prompt = if let Some(custom) = &options.system_prompt {
            custom.clone()
        } else if let Some(agent_name) = &options.agent {
            match agent::load_agent(agent_name) {
                Some(agent) => {
                    agent_allowed_tools = agent.tools.clone();
                    tracing::info!(
                        "[SimpleAI] 使用 agent '{}' 的 system prompt",
                        agent_name
                    );
                    let mut prompt = agent.system_prompt;
                    prompt.push_str(&role_lock(&agent.name));
                    prompt
                }
                None => {
                    tracing::warn!(
                        "[SimpleAI] 未找到 agent '{}'，回退默认 persona",
                        agent_name
                    );
                    let mut prompt = build_system_prompt();
                    prompt.push_str(&format!(
                        "\n\n⚠️ 系统提示：未找到专家「{}」，已回退为默认助手。可能原因：slug 拼写错误，或专家 corpus 尚未安装到当前工作区可解析的位置。请在专家画廊确认完整的 slug 列表。首轮回复时请先向用户说明此情况，并询问是否需要重新指定专家。",
                        agent_name
                    ));
                    if let Some(append) = &options.append_system_prompt {
                        prompt.push('\n');
                        prompt.push_str(append);
                    }
                    prompt
                }
            }
        } else {
            let mut prompt = build_system_prompt();
            if let Some(append) = &options.append_system_prompt {
                prompt.push('\n');
                prompt.push_str(append);
            }
            prompt
        };

        // 构建初始消息：system(agent persona + 角色锁定，合并为单条) → 上下文消息（environment_context + 项目指令）→ skill 索引 → 历史 → 首轮 user。
        // 角色锁定已合并进 system_prompt（见上方），不再单独后置 system 消息——
        // 部分 openai-chat-completions 兼容 provider 要求 system 消息只能在最开头。
        // 上下文消息仅首轮注入；continue_session 不重复注入（已在历史中）。
        let mut messages: Vec<Value> = vec![json!({ "role": "system", "content": system_prompt })];
        for ctx_msg in build_context_messages(
            &work_dir,
            options.client_type.as_deref(),
            options.client_platform.as_deref(),
        ) {
            messages.push(ctx_msg);
        }
        // 长期记忆（docs/global-memory-kv-sync-spec.md §5）：首轮把既有记忆作为背景资料注入
        //（关闭或无记忆时不占位）；后续轮由模型经内置 memory_* 工具自取。
        if let Some(memory_block) = crate::services::memory::context_block(message) {
            messages.push(json!({ "role": "user", "content": memory_block }));
        }
        if let Some(skill_index) = skill::build_skill_index_message(&skills_list) {
            messages.push(skill_index);
        }
        for entry in &options.message_history {
            messages.push(json!({ "role": entry.role, "content": entry.content }));
        }
        messages.push(json!({ "role": "user", "content": message }));

        // 发送事件
        (options.event_callback)(AIEvent::SessionStart(SessionStartEvent::new(
            &session_id,
        )));
        let user_msg_event = if let Some(ref id) = options.client_message_id {
            UserMessageEvent::new(&session_id, message.to_string())
                .with_client_message_id(id.clone())
        } else {
            UserMessageEvent::new(&session_id, message.to_string())
        };
        (options.event_callback)(AIEvent::UserMessage(user_msg_event));

        // 创建会话：初始即带上 system + 历史 + 首轮 user 消息，并标记运行中。
        // 这样即便运行期间用户触发 continue_session，也能读到完整初始上下文而非空历史。
        let mut session = SimpleAISession::new(work_dir.clone());
        session.messages = messages.clone();
        session.is_running = true;
        let mut abort_rx = session.abort_rx.clone();
        let file_states = session.file_states.clone();
        // 本轮收尾信号（引擎级互斥）：epilogue 置位，供下一次 continue 等待本轮
        // 真正退出后再开新轮；panic 时 sender 被 drop，等待方按已收尾处理。
        let (done_tx, done_rx) = watch::channel(false);
        session.run_done_rx = Some(done_rx);
        let turn_lock = session.turn_lock.clone();
        // 启动后台任务：先插入会话，再跑对话循环，结束后回写完整历史。
        //
        // 合并为单个 spawn 的关键原因：
        // 1. 保证「插入会话」先于「run_chat_loop」执行，消除 continue_session 读不到会话的竞态；
        // 2. 循环结束后必须把累积的 messages 回写 session.messages，否则后续 continue_session
        //    读到空历史 → 模型丢失系统提示词与首轮上下文（即「会话失忆」根因）。
        // W0-D3 根因修复：在 tokio::spawn 之前同步尝试把新会话插入 sessions map，
        // 消除「start_session 刚返回 session_id 立即点击停止 → interrupt() 找不到会话」的竞态；
        // 仅在极端并发锁竞争瞬间回退到 spawn 开头插入（不调用 blocking_lock 避免阻塞 tokio 线程）。
        let mut pending_insert = Some(session);
        if let Ok(mut guard) = self.sessions.try_lock() {
            evict_idle_sessions(
                &mut guard,
                std::time::Instant::now(),
                SESSION_IDLE_TTL,
                SESSION_MAX_RESIDENT,
            );
            if let Some(s) = pending_insert.take() {
                guard.insert(session_id.clone(), s);
            }
        }

        let sessions = Arc::clone(&self.sessions);
        let sid = session_id.clone();
        let cb: Arc<dyn Fn(AIEvent) + Send + Sync> = options.event_callback.clone();
        let on_complete = options.on_complete.clone();
        let mcp_servers = options.mcp_servers.clone();
        let skills_map = skills_map.clone();
        // 思考努力级别：透传给 run_chat_loop（经 build_request_body 映射为协议思考参数）。
        let effort = options.effort.clone();
        // B2.d（审计 3.6）panic 监督的句柄与回调副本：spawn 的 JoinHandle 此前
        // 被丢弃，任务 panic 即静默——前端永远等不到回包、is_running 永久 true。
        let supervisor_sessions = Arc::clone(&self.sessions);
        let supervisor_cb = cb.clone();
        let supervisor_sid = sid.clone();
        // panic 时主任务的 epilogue 不会执行，收尾信号由监督任务补发，
        // 防止下一次 continue 死等 run_done。
        let supervisor_done_tx = done_tx.clone();
        let handle = tokio::spawn(async move {
            tracing::info!("[SimpleAI] 后台任务启动, session={}", sid);
            if let Some(s) = pending_insert.take() {
                let mut guard = sessions.lock().await;
                evict_idle_sessions(
                    &mut guard,
                    std::time::Instant::now(),
                    SESSION_IDLE_TTL,
                    SESSION_MAX_RESIDENT,
                );
                guard.insert(sid.clone(), s);
            }

            // 轮次互斥：新会话无旧轮、锁即刻获得；保持与 continue 同构的
            // 「持锁贯穿整个 run」纪律，防止 continue 在插入与运行之间挤入。
            let _turn_guard = turn_lock.lock().await;

            // messages 为 spawn 局部独占，避免 run_chat_loop 长时间持锁阻塞 interrupt。
            let result = run_chat_loop(
                &sid,
                &mut messages,
                &profile,
                effort.as_deref(),
                &work_dir,
                &cb,
                &mut abort_rx,
                &mcp_servers,
                &skills_map,
                &file_states,
                0,
                &agent_allowed_tools,
            )
            .await;
            // 回写完整历史并清除运行标记，供后续 continue_session 续接上下文。
            persist_session_to_disk(&sid, &work_dir, &messages);
            {
                let mut guard = sessions.lock().await;
                if let Some(s) = guard.get_mut(&sid) {
                    s.messages = messages;
                    s.is_running = false;
                    s.touch();
                }
                evict_idle_sessions(
                    &mut guard,
                    std::time::Instant::now(),
                    SESSION_IDLE_TTL,
                    SESSION_MAX_RESIDENT,
                );
            }
            match result {
                Ok(()) => {
                    tracing::info!("[SimpleAI] 对话循环完成, session={}", sid);
                    // reason 显式带 Completed：此前缺省导致下游按 undefined 判定
                    // （如 dispatch 任务成败语义随引擎漂移，审计 3.11）
                    cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&sid).with_reason(SessionEndReason::Completed),
                    ));
                    if let Some(ref c) = on_complete {
                        c(0);
                    }
                }
                // 用户主动中断：优雅结束，不当作错误（不发红色 ErrorEvent）。
                // 循环内的 5 个中断检查点已改为返回 Interrupted，由这里统一发
                // 一次 SessionEnd(Aborted)——修「无 reason + 双重 session_end」
                // （审计 3.2：中断的 dispatch 任务曾因 reason 缺失被算作 completed）。
                Err(AppError::Interrupted) => {
                    tracing::info!("[SimpleAI] 对话循环被用户中断, session={}", sid);
                    cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&sid).with_reason(SessionEndReason::Aborted),
                    ));
                    if let Some(ref c) = on_complete {
                        c(0);
                    }
                }
                Err(e) => {
                    tracing::error!("[SimpleAI] 对话循环失败, session={}, error={}", sid, e);
                    cb(AIEvent::Error(ErrorEvent::new(&sid, e.to_string())));
                    cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&sid).with_reason(SessionEndReason::Error),
                    ));
                    if let Some(ref c) = on_complete {
                        c(0);
                    }
                }
            }
            // 本轮收尾信号：在收尾事件（上方 match 发出的 SessionEnd/Error）之后
            // 置位，让下一个 continue 严格晚于旧轮终态事件启动——正常路径下前端
            // 收到的新轮首事件必然晚于旧轮 SessionEnd，无需依赖 turnId 过滤兜底。
            let _ = done_tx.send(true);
        });

        // B2.d（审计 3.6）panic 监督：await 主任务句柄，panic 时兜底发
        // error + session_end(Error) 并复位 is_running——前端不再永远转圈，
        // 会话不再被「已在运行中」拒绝。
        tokio::spawn(async move {
            if let Err(join_err) = handle.await {
                if join_err.is_panic() {
                    let msg = format!("SimpleAI 后台任务 panic: {}", join_err);
                    tracing::error!("[SimpleAI] {}, session={}", msg, supervisor_sid);
                    supervisor_cb(AIEvent::Error(ErrorEvent::new(&supervisor_sid, msg)));
                    supervisor_cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&supervisor_sid).with_reason(SessionEndReason::Error),
                    ));
                    let mut guard = supervisor_sessions.lock().await;
                    if let Some(s) = guard.get_mut(&supervisor_sid) {
                        s.is_running = false;
                    }
                    let _ = supervisor_done_tx.send(true);
                }
            }
        });

        Ok(session_id)
    }

    fn continue_session(
        &mut self,
        session_id: &str,
        message: &str,
        options: SessionOptions,
    ) -> std::result::Result<(), AppError> {
        // 优先从 env_overrides 获取精确的 profile ID
        let profile_id = options.env_overrides.get("__simple_ai_profile_id").map(|s| s.as_str());
        let mut profile = self
            .find_active_profile(profile_id)
            .cloned()
            .ok_or_else(|| {
                AppError::ProcessError("No suitable model profile found.".to_string())
            })?;

        // 如果前端显式传入了模型，覆盖 Profile 默认模型（同 start_session 逻辑）。
        if let Some(frontend_model) = options.model {
            if frontend_model != profile.model {
                tracing::info!(
                    "[SimpleAI] continue_session 使用前端选择的模型: {}（Profile 默认: {}）",
                    frontend_model,
                    profile.model
                );
                profile.model = frontend_model;
            }
        }

        let work_dir = options.work_dir.clone().unwrap_or_else(|| ".".to_string());

        // Skill
        // Skill 索引（Phase 4c）：continue_session 不重新注入索引消息（已在历史中），
        // 但仍需 skills_map 供 read_skill 工具按需读全文。
        let skills_map: std::collections::HashMap<String, skill::SkillEntry> = {
            let list = skill::discover_skills(&work_dir);
            list.into_iter().map(|s| (s.name.clone(), s)).collect()
        };

        let user_msg_event = if let Some(ref id) = options.client_message_id {
            UserMessageEvent::new(session_id, message.to_string())
                .with_client_message_id(id.clone())
        } else {
            UserMessageEvent::new(session_id, message.to_string())
        };
        (options.event_callback)(AIEvent::UserMessage(user_msg_event));

        let sessions = Arc::clone(&self.sessions);
        let sid = session_id.to_string();
        let msg = message.to_string();
        let cb: Arc<dyn Fn(AIEvent) + Send + Sync> = options.event_callback.clone();
        let on_complete = options.on_complete.clone();
        let mcp_servers = options.mcp_servers.clone();
        let skills_map = skills_map.clone();
        // 思考努力级别：continue 也透传（保持会话内 effort 一致）。
        let effort = options.effort.clone();

        let supervisor_sessions = Arc::clone(&self.sessions);
        let supervisor_cb = cb.clone();
        let supervisor_sid = sid.clone();
        let supervisor_done_slot: Arc<std::sync::Mutex<Option<watch::Sender<bool>>>> =
            Arc::new(std::sync::Mutex::new(None));
        let task_done_slot = Arc::clone(&supervisor_done_slot);

        let handle = tokio::spawn(async move {
            tracing::info!("[SimpleAI] continue_session 后台任务启动, session={}", sid);

            // v11.3.0 按需懒恢复：若内存 sessions 中未命中（如进程重启后首次续聊），
            // 在 blocking 线程池中读取该会话单文件并载入内存。
            let needs_disk_load = {
                let guard = sessions.lock().await;
                !guard.contains_key(&sid)
            };
            if needs_disk_load {
                let sid_for_load = sid.clone();
                let loaded = tokio::task::spawn_blocking(move || {
                    let root = crate::services::data_root::data_root().root().to_path_buf();
                    store::load_session(&root, &sid_for_load)
                })
                .await
                .ok()
                .flatten();
                if let Some((persisted_work_dir, persisted_messages)) = loaded {
                    let mut guard = sessions.lock().await;
                    guard.entry(sid.clone()).or_insert_with(|| {
                        let mut s = SimpleAISession::new(persisted_work_dir);
                        s.messages = persisted_messages;
                        s
                    });
                }
            }

            // 引擎级轮次互斥（spec B1）：同一会话的轮次串行化，消除双
            // run_chat_loop 并发（旧轮迟到 SessionEnd 与新轮事件交错、
            // 历史双写覆盖、is_running 被旧轮 epilogue 误清）。
            // 1) 排队拿 turn_lock——并发 continue 依次执行；
            // 2) 旧 run 仍在跑时先向其 abort 通道发中断（「立即发送」=
            //    先停旧轮语义），随后在 sessions 锁外等待其 run_done
            //    收尾信号——不阻塞 interrupt 的 try_lock 快路径；
            // 3) 旧轮真正退出（历史已写回、收尾事件已发）后才读历史开新轮。
            //    等待期间旧轮 panic 且监督未补发时 sender 被 drop，
            //    changed() 返回 Err 按「已收尾」处理，不会死锁。
            let (turn_lock, old_done) = {
                let mut guard = sessions.lock().await;
                match guard.get_mut(&sid) {
                    Some(session) => {
                        if session.is_running {
                            let _ = session.abort_tx.send(true);
                            tracing::info!(
                                "[SimpleAI] continue 时旧轮仍在运行，已请求中断并等待收尾, session={}",
                                sid
                            );
                        }
                        (session.turn_lock.clone(), session.run_done_rx.clone())
                    }
                    // 会话不存在（异常路径）：无旧轮可等，独立锁直跑（与旧兜底行为一致）。
                    None => (
                        std::sync::Arc::new(tokio::sync::Mutex::new(())),
                        None,
                    ),
                }
            };
            let _turn_guard = turn_lock.lock().await;
            if let Some(mut done) = old_done {
                while !*done.borrow() {
                    if done.changed().await.is_err() {
                        break;
                    }
                }
            }

            // 获取会话历史与中断接收端，并标记运行中（单次加锁完成）。
            let (mut existing_messages, mut abort_rx, file_states, done_tx) = {
                let mut guard = sessions.lock().await;
                if let Some(session) = guard.get_mut(&sid) {
                    session.is_running = true;
                    session.touch();
                    // 替换整个 watch channel 而非 send(false) 重置 latch。
                    //
                    // watch::channel 的 changed() 基于版本号判断（shared_version > last_seen）,
                    // send(false) 仍会递增版本号,导致刚 clone 出的 receiver 的 changed()
                    // 立刻返回（版本号 1 > 0）,提前触发 abort session_end（即"无法继续对话"根因）。
                    //
                    // 新 channel 的 receiver 始终从版本 0 开始,确保 changed() 仅在有新
                    // abort_tx.send(true) 时触发,不产生假阳性。
                    let (new_tx, new_rx) = watch::channel(false);
                    session.abort_tx = new_tx;
                    let task_rx = new_rx.clone();
                    session.abort_rx = new_rx;
                    // 本轮收尾信号：epilogue 置位，供下一次 continue 等待。
                    let (done_tx, done_rx) = watch::channel(false);
                    session.run_done_rx = Some(done_rx);
                    if let Ok(mut slot) = task_done_slot.lock() {
                        *slot = Some(done_tx.clone());
                    }
                    (
                        session.messages.clone(),
                        task_rx,
                        session.file_states.clone(),
                        done_tx,
                    )
                } else {
                    // 会话不存在（异常路径）：用仅含系统提示词的初始历史兜底。
                    let system_prompt = build_system_prompt();
                    let (_, rx) = watch::channel(false);
                    let (done_tx, _) = watch::channel(false);
                    (
                        vec![json!({ "role": "system", "content": system_prompt })],
                        rx,
                        std::sync::Arc::new(
                            crate::ai::engine::simple_ai::tools::FileStateRegistry::new(),
                        ),
                        done_tx,
                    )
                }
            };
            existing_messages.push(json!({ "role": "user", "content": msg }));

            // 防御：历史可能是旧版残留或中断恢复的存档，末尾若有不完整的工具轮次
            // （孤儿 assistant.tool_calls / 缺结果的 tool 批次），直接重发会被协议层 400 拒绝。
            // 进入循环前清洗一次，保证 continue 始终可用。
            crate::ai::engine::simple_ai::history::sanitize_tool_pairs(&mut existing_messages);

            let result = run_chat_loop(
                &sid,
                &mut existing_messages,
                &profile,
                effort.as_deref(),
                &work_dir,
                &cb,
                &mut abort_rx,
                &mcp_servers,
                &skills_map,
                &file_states,
                0,
                // continue 路径未保留 agent 定义,不过滤(白名单仅首轮生效的已知限制)
                &[],
            )
            .await;

            // 更新会话历史并触发空闲会话淘汰
            persist_session_to_disk(&sid, &work_dir, &existing_messages);
            {
                let mut guard = sessions.lock().await;
                if let Some(session) = guard.get_mut(&sid) {
                    session.messages = existing_messages;
                    session.is_running = false;
                    session.touch();
                }
                evict_idle_sessions(
                    &mut guard,
                    std::time::Instant::now(),
                    SESSION_IDLE_TTL,
                    SESSION_MAX_RESIDENT,
                );
            }

            match result {
                Ok(()) => {
                    tracing::info!("[SimpleAI] continue 完成, session={}", sid);
                    cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&sid).with_reason(SessionEndReason::Completed),
                    ));
                    if let Some(ref c) = on_complete {
                        c(0);
                    }
                }
                // 用户主动中断：优雅结束，不当作错误（不发红色 ErrorEvent）。
                Err(AppError::Interrupted) => {
                    tracing::info!("[SimpleAI] continue 被用户中断, session={}", sid);
                    cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&sid).with_reason(SessionEndReason::Aborted),
                    ));
                    if let Some(ref c) = on_complete {
                        c(0);
                    }
                }
                Err(e) => {
                    tracing::error!("[SimpleAI] continue 失败, session={}, error={}", sid, e);
                    cb(AIEvent::Error(ErrorEvent::new(&sid, e.to_string())));
                    cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&sid).with_reason(SessionEndReason::Error),
                    ));
                    if let Some(ref c) = on_complete {
                        c(0);
                    }
                }
            }
            // 本轮收尾信号：在收尾事件发出后置位（同 start_session），唤醒
            // 等待本会话空闲的下一个 continue。
            let _ = done_tx.send(true);
        });

        // W0-D3 对齐 start_session 的 panic 监督：continue 任务 panic 时复位 is_running 并补发终态
        tokio::spawn(async move {
            if let Err(join_err) = handle.await {
                if join_err.is_panic() {
                    let msg = format!("SimpleAI continue 后台任务 panic: {}", join_err);
                    tracing::error!("[SimpleAI] {}, session={}", msg, supervisor_sid);
                    supervisor_cb(AIEvent::Error(ErrorEvent::new(&supervisor_sid, msg)));
                    supervisor_cb(AIEvent::SessionEnd(
                        SessionEndEvent::new(&supervisor_sid).with_reason(SessionEndReason::Error),
                    ));
                    let mut guard = supervisor_sessions.lock().await;
                    if let Some(s) = guard.get_mut(&supervisor_sid) {
                        s.is_running = false;
                        s.touch();
                    }
                    if let Ok(mut slot) = supervisor_done_slot.lock() {
                        if let Some(tx) = slot.take() {
                            let _ = tx.send(true);
                        }
                    }
                }
            }
        });

        Ok(())
    }

    fn interrupt(&mut self, session_id: &str) -> Result<()> {
        // 同步路径：tokio::Mutex::try_lock 立即返回；不竞争锁时即时完成。
        // 返回真实结果：session 不存在或锁被占用时向上返回 Err，让前端能感知「中断未生效」。
        match self.sessions.try_lock() {
            Ok(guard) => {
                if let Some(session) = guard.get(session_id) {
                    let _ = session.abort_tx.send(true);
                    tracing::info!("[SimpleAI] Interrupt signal sent for session {}", session_id);
                    Ok(())
                } else {
                    tracing::warn!("[SimpleAI] Session {} not found for interrupt", session_id);
                    Err(AppError::ProcessError(format!(
                        "会话不存在或已结束: {}",
                        session_id
                    )))
                }
            }
            Err(_) => {
                // 锁被占用：可能正持有锁做长任务，无法立即中断。返回 Err 让上层重试/兜底。
                tracing::warn!(
                    "[SimpleAI] sessions 锁被占用, interrupt 无法立即执行, session={}",
                    session_id
                );
                Err(AppError::ProcessError(format!(
                    "中断信号发送失败（引擎繁忙）: {}",
                    session_id
                )))
            }
        }
    }

    fn active_session_count(&self) -> usize {
        self.sessions
            .try_lock()
            .map(|s| s.values().filter(|sess| sess.is_running).count())
            .unwrap_or(0)
    }

    /// B2.c（审计 3.5）：覆写默认实现（traits 默认恒 false——正在流式的
    /// SimpleAI 会话被 is_chat_session_running 判为已完成，web 重连恢复失真）。
    /// 以会话条目的 is_running 标记为准。
    fn has_active_session(&self, session_id: &str) -> bool {
        self.sessions
            .try_lock()
            .map(|s| s.get(session_id).map(|sess| sess.is_running).unwrap_or(false))
            .unwrap_or(false)
    }

    fn update_config(&mut self, new_config: Config) {
        self.config = new_config;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn evict_idle_sessions_respects_ttl_lru_and_active_guards() {
        let now = Instant::now();
        let ttl = Duration::from_secs(60);
        let mut sessions = HashMap::new();

        // 1. 过期空闲会话 → 应被 TTL 淘汰
        let mut s_expired = SimpleAISession::new(".".into());
        s_expired.last_accessed_at = now - Duration::from_secs(120);
        sessions.insert("expired".into(), s_expired);

        // 2. 过期但正在运行中 → 不可淘汰
        let mut s_running = SimpleAISession::new(".".into());
        s_running.is_running = true;
        s_running.last_accessed_at = now - Duration::from_secs(300);
        sessions.insert("running".into(), s_running);

        // 3. 未过期但持有 turn_lock → 不可淘汰
        let mut s_locked = SimpleAISession::new(".".into());
        s_locked.last_accessed_at = now - Duration::from_secs(30);
        let turn_lock_ref = s_locked.turn_lock.clone();
        let _held = turn_lock_ref.try_lock().expect("lock free");
        sessions.insert("locked".into(), s_locked);

        // 4. 两个未过期空闲会话（old_idle 与 fresh_idle），总容量上限设为 3
        let mut s_old_idle = SimpleAISession::new(".".into());
        s_old_idle.last_accessed_at = now - Duration::from_secs(20);
        sessions.insert("old_idle".into(), s_old_idle);

        let mut s_fresh_idle = SimpleAISession::new(".".into());
        s_fresh_idle.last_accessed_at = now - Duration::from_secs(5);
        sessions.insert("fresh_idle".into(), s_fresh_idle);

        let removed = evict_idle_sessions(&mut sessions, now, ttl, 3);
        assert_eq!(removed, 2);
        assert!(!sessions.contains_key("expired"), "过期空闲会话应被淘汰");
        assert!(!sessions.contains_key("old_idle"), "超容量最旧空闲会话应按 LRU 淘汰");
        assert!(sessions.contains_key("running"), "运行中会话不得被淘汰");
        assert!(sessions.contains_key("locked"), "持 turn_lock 会话不得被淘汰");
        assert!(sessions.contains_key("fresh_idle"), "最新空闲会话应保留");
    }

    #[test]
    fn evict_skips_session_whose_run_done_is_still_false() {
        let now = Instant::now();
        let mut sessions = HashMap::new();
        let mut s = SimpleAISession::new(".".into());
        let (_tx, rx) = watch::channel(false);
        s.run_done_rx = Some(rx);
        s.last_accessed_at = now - Duration::from_secs(3600);
        sessions.insert("pending_done".into(), s);

        let removed = evict_idle_sessions(&mut sessions, now, Duration::from_secs(1), 0);
        assert_eq!(removed, 0);
        assert!(sessions.contains_key("pending_done"));
    }
}
