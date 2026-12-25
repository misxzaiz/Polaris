/*! AI 聊天业务核（第七步阶段 A1：自 commands/chat.rs 抽出，传输无关）
 *
 * 全部函数仅依赖 '&crate::AppState' 与回调参数（ChatCallbacks/AppPaths），
 * 不含任何 Tauri 类型；事件经 'broadcast_chat_event'（EventBroadcaster）出站，
 * 桌面 Tauri 事件由 lib.rs 的 chat-event 中继任务镜像（见 step7-consolidation.md）。
 *
 * 入口：cap.ai.chat（dispatch/dispatch_stream）——命令层包装已摘除。
 */

/*! 聊天命令模块
 *
 * 提供统一的 AI 聊天接口，使用 EngineRegistry 管理多种 AI 引擎。
 */

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use std::path::PathBuf;
use std::sync::Arc;

use crate::ai::{
    launcher::{self, McpSessionConfig, McpConfigParams},
};
use crate::ai::{EngineId, ImageAttachment, SessionOptions};
use crate::error::{AppError, Result};
use crate::models::AIEvent;
use crate::state::{PendingQuestion, QuestionAnswer, QuestionOption, QuestionStatus};

use crate::models::config::{FailoverPattern, ProfileMode, ProviderGroup, RouteStrategy};
use crate::services::{FailoverError, ProviderRouter, RouteLogEntry, RouteLogKind, RouteSelection, TriedPair};

// ============================================================================
// 附件相关结构体
// ============================================================================

/// 附件类型
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    /// 附件类型 ("image" | "file")
    #[serde(rename = "type")]
    pub attachment_type: String,
    /// 文件名
    pub file_name: String,
    /// MIME 类型
    pub mime_type: String,
    /// 二进制内容 (base64 data URL，用于图片和二进制文件)
    #[serde(default)]
    pub content: String,
    /// 文本内容（前端直接读取的文本，用于文本/代码文件，避免 base64 膨胀）
    #[serde(default)]
    pub text_content: Option<String>,
}

/// 聊天请求的可选参数
/// 用于减少 start_chat 和 continue_chat 函数的参数数量
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequestOptions {
    /// 工作目录
    #[serde(default)]
    pub work_dir: Option<String>,
    /// 引擎 ID
    #[serde(default)]
    pub engine_id: Option<String>,
    /// 系统提示词（用户自定义，会覆盖默认部分）
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// 追加到默认系统提示词的内容（工作区信息等，始终追加）
    #[serde(default)]
    pub append_system_prompt: Option<String>,
    /// 是否启用 MCP 工具
    #[serde(default)]
    pub enable_mcp_tools: Option<bool>,
    /// 禁用的 MCP server 名称列表
    #[serde(default)]
    pub disabled_mcp_servers: Option<Vec<String>>,
    /// 上下文 ID
    #[serde(default)]
    pub context_id: Option<String>,
    /// 附件列表
    #[serde(default)]
    pub attachments: Option<Vec<Attachment>>,
    /// 关联工作区路径列表（通过 --add-dir 传递给 Claude CLI）
    #[serde(default)]
    pub additional_dirs: Option<Vec<String>>,
    /// CLI Agent 选择
    #[serde(default)]
    pub agent: Option<String>,
    /// 模型选择
    #[serde(default)]
    pub model: Option<String>,
    /// 努力级别
    #[serde(default)]
    pub effort: Option<String>,
    /// 权限模式
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// 允许的工具列表（权限重试时使用）
    #[serde(default)]
    pub allowed_tools: Option<Vec<String>>,
    /// Fork 来源会话 ID（配合 --fork-session 创建分支会话）
    #[serde(default)]
    pub fork_session_id: Option<String>,
    /// 模型 Profile ID（用于查找第三方端点配置）
    #[serde(default)]
    pub model_profile_id: Option<String>,
    /// 供应商选择模式（None = 未显式指定，走旧逻辑：
    /// 有 model_profile_id → 该 Profile；否则若激活了分组 → 分组；否则官方）。
    /// 与 `model_profile_id` 配合构成「官方 / 分组路由 / 指定 Profile」三态。
    #[serde(default)]
    pub profile_mode: Option<ProfileMode>,
    /// 分组路由模式下要使用的供应商分组 ID。
    /// None = 跟随全局 `active_provider_group_id`（默认）；
    /// Some(id) = 显式指定该分组（会话级覆盖，优先于全局激活）。
    /// 非分组路由模式（official/profile）下忽略此字段。
    #[serde(default)]
    pub provider_group_id: Option<String>,
    /// 前端生成的用户消息 ID（透传至 UserMessageEvent，本机回显去重用）
    #[serde(default)]
    pub client_message_id: Option<String>,
    /// 前端预生成的 assistant 消息 ID（用于 turn_persist adopt，消除 id 漂移）。
    ///
    /// 背景：同一轮回复此前会被赋予不同 id（前端 currentMessage 的 generateUUID
    /// 与后端 turn_persist 的 `xxx#axxx`），导致磁盘同内容多 id 并存、读取去重失效。
    /// 前端在 sendMessage 时预生成 assistant id 传给后端，后端 turn_persist
    /// 在 new_turn 时 adopt 它，实现全链路 id 统一。
    #[serde(default)]
    pub assistant_message_id: Option<String>,
    /// 客户端类型（desktop / web / mobile-web / mobile-app），由前端运行环境检测。
    /// 用于环境上下文注入，让 AI 知道用户实际在用哪个端对话（服务端 os/cwd
    /// 是运行时环境，不等于用户环境）。缺省不注入。
    #[serde(default)]
    pub client_type: Option<String>,
    /// 客户端平台描述（windows / android / ios 等），配合 client_type 使用。
    #[serde(default)]
    pub client_platform: Option<String>,
    /// 发起请求的设备 id（前端每安装 UUID，localStorage 持久化）。
    /// 落到用户消息 MessageEntry.device_id，审计 reason"由设备 X 启动"可归因
    /// （阶段 1A⑥ spec §3）。缺省回退 "core"。
    #[serde(default)]
    pub device_id: Option<String>,
}

// ============================================================================
// 辅助函数
// ============================================================================

fn with_additional_disallowed_tools(
    mut session_opts: SessionOptions,
    tools: &[&str],
) -> SessionOptions {
    for tool in tools {
        if !session_opts.disallowed_tools.iter().any(|t| t == tool) {
            session_opts.disallowed_tools.push(tool.to_string());
        }
    }
    session_opts
}

/// 客户端身份注入（start/continue 共用）。
///
/// SimpleAI 经 `environment_context` 注入结构化 `<client>` 段（simple_ai/context.rs）；
/// 其余引擎（Claude 等）无该机制，向 `append_system_prompt` 追加一行客户端事实陈述。
/// 目的：避免模型把服务端 os/cwd 当作用户环境（如 APK 移动端对话被答成
/// 「你在用电脑桌面客户端」——2026-10-25 修复，见 plans/ai-client-context-spec.md）。
fn inject_client_context(
    session_opts: &mut SessionOptions,
    options: &ChatRequestOptions,
    engine_str: &str,
) {
    let Some(ref client_type) = options.client_type else {
        return;
    };
    session_opts.client_type = Some(client_type.clone());
    session_opts.client_platform = options.client_platform.clone();
    if engine_str != "simple-ai" {
        let platform = options.client_platform.as_deref().unwrap_or("unknown");
        let line = format!(
            "\n\nCurrent client: {client_type} ({platform}). The user may be talking from a \
different device than this runtime — answer client/environment questions based on this fact, \
and do not assume the user is on a desktop app."
        );
        match &mut session_opts.append_system_prompt {
            Some(prompt) => prompt.push_str(&line),
            None => session_opts.append_system_prompt = Some(line.trim().to_string()),
        }
    }
}

/// 长期记忆注入（docs/global-memory-kv-sync-spec.md §5）。
///
/// SimpleAI 自己在首轮上下文消息里注入并内置 `memory_*` 工具，这里跳过；
/// 其余引擎（Claude CLI / 插件引擎）向 `append_system_prompt` 追加既有记忆作为背景资料，
/// 并提示可经总线能力 `cap.memory` 读写。关闭或无记忆时不占提示词。
/// 记忆是本地 KV 读，失败只会得到 None，不会阻塞会话启动。
fn inject_memory_context(session_opts: &mut SessionOptions, engine_str: &str, first_message: &str) {
    if engine_str == "simple-ai" {
        return;
    }
    let Some(block) = crate::services::memory::context_block(first_message) else {
        return;
    };
    let text = format!(
        "\n\n{block}\n\n（需要更多背景或要更新记忆时，可经总线能力 cap.memory 的 recall / save / update / forget 动作操作。）"
    );
    match &mut session_opts.append_system_prompt {
        Some(prompt) => prompt.push_str(&text),
        None => session_opts.append_system_prompt = Some(text.trim().to_string()),
    }
}

/// 附件处理结果
struct ProcessedAttachment {
    /// 需要嵌入到消息中的文本段落
    embedded_sections: Vec<String>,
    /// 需要用 Read 工具查看的文件路径（大文件、二进制文件）
    file_references: Vec<String>,
    /// 图片原始数据（用于 stream-json 模式原生传递给模型）
    image_data: Vec<ImageData>,
    /// 图片落盘后的本地路径（供「落盘 + 指向 + AI 决策」路径使用）
    image_paths: Vec<String>,
}

/// 图片原始数据
#[allow(dead_code)]
struct ImageData {
    /// MIME 类型（如 "image/png"）
    media_type: String,
    /// 纯 base64 数据（不含 data: 前缀）
    data: String,
    /// 文件名（日志用）
    file_name: String,
}

/// 处理附件：图片存盘 + 文本嵌入 + 大文件存盘引用
///
/// 策略：
/// - 图片：保存到 .polaris/ → 模型通过 Read 工具查看
/// - 文本/代码文件 (< 30KB)：直接嵌入消息文本
/// - 文本/代码文件 (> 30KB) + 其他二进制：保存到 .polaris/ → 引用路径
fn process_attachments(work_dir: &str, attachments: &[Attachment]) -> Result<ProcessedAttachment> {
    let polaris_dir = PathBuf::from(work_dir).join(".polaris");
    let mut result = ProcessedAttachment {
        embedded_sections: Vec::new(),
        file_references: Vec::new(),
        image_data: Vec::new(),
        image_paths: Vec::new(),
    };

    // 创建 .polaris 目录（如果不存在）
    if !polaris_dir.exists() {
        std::fs::create_dir_all(&polaris_dir)
            .map_err(|e| AppError::ProcessError(format!("创建 .polaris 目录失败: {}", e)))?;
    }

    /// 文本文件嵌入阈值 (30KB)
    const TEXT_EMBED_THRESHOLD: usize = 30 * 1024;

    let mut file_index: usize = 0;

    for attachment in attachments {
        match attachment.attachment_type.as_str() {
            "image" => {
                // 图片：提取纯 base64 数据，用于 stream-json 原生传递
                let (raw_base64, media_type) = if attachment.content.starts_with("data:") {
                    // data URL 格式: "data:image/png;base64,<data>"
                    let parts: Vec<&str> = attachment.content.splitn(2, ",").collect();
                    if parts.len() != 2 {
                        tracing::warn!(
                            "[process_attachments] 无法解析图片 data URL: {}",
                            &attachment.content[..50.min(attachment.content.len())]
                        );
                        continue;
                    }
                    // 从 data URL 中提取 MIME 类型
                    let mime = parts[0]
                        .strip_prefix("data:")
                        .and_then(|s| s.split(';').next())
                        .unwrap_or(&attachment.mime_type)
                        .to_string();
                    (parts[1].to_string(), mime)
                } else if !attachment.content.is_empty() {
                    // 已经是纯 base64
                    (attachment.content.clone(), attachment.mime_type.clone())
                } else {
                    tracing::warn!(
                        "[process_attachments] 图片附件无内容: {}",
                        attachment.file_name
                    );
                    continue;
                };

                tracing::info!(
                    "[process_attachments] 收集图片: {} ({}), base64 长度: {}",
                    attachment.file_name,
                    media_type,
                    raw_base64.len()
                );
                result.image_data.push(ImageData {
                    media_type: media_type.clone(),
                    data: raw_base64.clone(),
                    file_name: attachment.file_name.clone(),
                });

                // 落盘图片到 .polaris/attachments/，供「落盘 + 指向 + AI 决策」路径使用。
                // 图片以 base64 传输，这里解码写回二进制；路径随 image_paths 返回，
                // 由 build_message_with_attachments 生成指引文本告知模型可读文件/调 vision MCP。
                match BASE64_STANDARD.decode(&raw_base64) {
                    Ok(bytes) => {
                        let att_dir = polaris_dir.join("attachments");
                        if std::fs::create_dir_all(&att_dir).is_err() {
                            tracing::warn!(
                                "[process_attachments] 创建 attachments 目录失败: {:?}",
                                att_dir
                            );
                        } else {
                            let ext = guess_image_ext(&media_type, &attachment.file_name);
                            let file_name = format!("img_{}.{}", file_index, ext);
                            let img_path = att_dir.join(&file_name);
                            match std::fs::write(&img_path, &bytes) {
                                Ok(()) => {
                                    tracing::info!(
                                        "[process_attachments] 图片已落盘: {:?} ({} bytes)",
                                        img_path,
                                        bytes.len()
                                    );
                                    result.image_paths.push(img_path.to_string_lossy().to_string());
                                    file_index += 1;
                                }
                                Err(e) => {
                                    tracing::warn!(
                                        "[process_attachments] 图片落盘失败: {:?} ({})",
                                        img_path,
                                        e
                                    );
                                }
                            }
                        }
                    }
                    Err(e) => {
                        tracing::warn!(
                            "[process_attachments] 图片 base64 解码失败，跳过落盘: {} ({})",
                            attachment.file_name,
                            e
                        );
                    }
                }
            }
            "file" => {
                // 文本/代码文件：优先使用前端传递的 textContent
                if let Some(ref text) = attachment.text_content {
                    if text.len() <= TEXT_EMBED_THRESHOLD {
                        // 小文件：直接嵌入消息
                        let ext = attachment.file_name.rsplit('.').next().unwrap_or("txt");
                        result.embedded_sections.push(format!(
                            "📎 [文件: {}]\n```{}\n{}\n```",
                            attachment.file_name, ext, text
                        ));
                        tracing::info!(
                            "[process_attachments] 嵌入文本文件: {} ({} bytes)",
                            attachment.file_name,
                            text.len()
                        );
                    } else {
                        // 大文件：保存到磁盘
                        let ext = attachment.file_name.rsplit('.').next().unwrap_or("txt");
                        let file_name = format!("file_{}.{}", file_index, ext);
                        let file_path = polaris_dir.join(&file_name);

                        std::fs::write(&file_path, text.as_bytes())
                            .map_err(|e| AppError::ProcessError(format!("写入文件失败: {}", e)))?;

                        tracing::info!(
                            "[process_attachments] 保存大文本文件: {:?} ({} bytes)",
                            file_path,
                            text.len()
                        );
                        result.file_references.push(format!(
                            "文件 {} → .polaris/{}",
                            attachment.file_name, file_name
                        ));
                        file_index += 1;
                    }
                } else if !attachment.content.is_empty() {
                    // 有 base64 内容但没有 textContent（二进制文件或旧前端）
                    let base64_data = if attachment.content.starts_with("data:") {
                        let parts: Vec<&str> = attachment.content.splitn(2, ",").collect();
                        if parts.len() == 2 {
                            parts[1]
                        } else {
                            continue;
                        }
                    } else {
                        &attachment.content
                    };

                    let decoded = BASE64_STANDARD.decode(base64_data).map_err(|e| {
                        AppError::ProcessError(format!("解码文件 base64 失败: {}", e))
                    })?;

                    // 尝试作为文本解码
                    if let Ok(text) = String::from_utf8(decoded.clone()) {
                        if text.len() <= TEXT_EMBED_THRESHOLD {
                            let ext = attachment.file_name.rsplit('.').next().unwrap_or("txt");
                            result.embedded_sections.push(format!(
                                "📎 [文件: {}]\n```{}\n{}\n```",
                                attachment.file_name, ext, text
                            ));
                            tracing::info!(
                                "[process_attachments] 嵌入 base64 文本文件: {} ({} bytes)",
                                attachment.file_name,
                                text.len()
                            );
                        } else {
                            let ext = attachment.file_name.rsplit('.').next().unwrap_or("bin");
                            let file_name = format!("file_{}.{}", file_index, ext);
                            let file_path = polaris_dir.join(&file_name);
                            std::fs::write(&file_path, &decoded).map_err(|e| {
                                AppError::ProcessError(format!("写入文件失败: {}", e))
                            })?;
                            result.file_references.push(format!(
                                "文件 {} → .polaris/{}",
                                attachment.file_name, file_name
                            ));
                            file_index += 1;
                        }
                    } else {
                        // 纯二进制：保存到磁盘
                        let ext = attachment.file_name.rsplit('.').next().unwrap_or("bin");
                        let file_name = format!("file_{}.{}", file_index, ext);
                        let file_path = polaris_dir.join(&file_name);
                        std::fs::write(&file_path, &decoded)
                            .map_err(|e| AppError::ProcessError(format!("写入文件失败: {}", e)))?;
                        result.file_references.push(format!(
                            "二进制文件 {} → .polaris/{}",
                            attachment.file_name, file_name
                        ));
                        file_index += 1;
                    }
                } else {
                    tracing::warn!(
                        "[process_attachments] 文件附件无内容: {}",
                        attachment.file_name
                    );
                }
            }
            _ => {
                tracing::warn!(
                    "[process_attachments] 未知附件类型: {}",
                    attachment.attachment_type
                );
            }
        }
    }

    Ok(result)
}

/// 根据 MIME 类型和文件名猜测图片扩展名（保留用于未来图片导出需求）
#[allow(dead_code)]
fn guess_image_ext(mime_type: &str, file_name: &str) -> String {
    match mime_type {
        "image/png" => "png".to_string(),
        "image/jpeg" | "image/jpg" => "jpg".to_string(),
        "image/gif" => "gif".to_string(),
        "image/webp" => "webp".to_string(),
        "image/bmp" => "bmp".to_string(),
        "image/svg+xml" => "svg".to_string(),
        _ => file_name.rsplit('.').next().unwrap_or("png").to_string(),
    }
}

/// 构建包含附件内容的最终消息
fn build_message_with_attachments(message: &str, processed: &ProcessedAttachment) -> String {
    if processed.embedded_sections.is_empty()
        && processed.file_references.is_empty()
        && processed.image_paths.is_empty()
    {
        return message.to_string();
    }

    let mut parts = Vec::new();

    // 嵌入的文本内容（直接可见）
    if !processed.embedded_sections.is_empty() {
        parts.extend(processed.embedded_sections.clone());
    }

    // 用户原始消息
    if !message.is_empty() {
        parts.push(message.to_string());
    }

    // 文件引用（需要模型用 Read 工具查看）
    if !processed.file_references.is_empty() {
        let refs: Vec<String> = processed
            .file_references
            .iter()
            .map(|r| format!("- {}", r))
            .collect();
        parts.push(format!(
            "用户上传了以下文件，请使用 Read 工具查看它们:\n{}",
            refs.join("\n")
        ));
    }

    // 图片指引（落盘 + 指向 + AI 决策）：模型若支持视觉可 read_file 直读，
    // 否则可调 mcp__image-recognition__recognize_image 识别。绝不盲发图块（避免 400）。
    if !processed.image_paths.is_empty() {
        let img_lines: Vec<String> = processed
            .image_paths
            .iter()
            .map(|p| format!("- {}", p))
            .collect();
        parts.push(format!(
            "用户上传了 {} 张图片，已保存到以下路径：\n{}\n\
             请根据当前模型能力自行决定：\n\
             a) 若你支持视觉（多模态），可用 read_file 直接查看图片内容；\n\
             b) 否则请调用 mcp__image-recognition__recognize_image 工具，\
             传入 image=\"<上述路径>\" 识别图片内容后，把识别结果告诉用户；\n\
             c) 若两者都不可行，请明确告知用户图片无法识别。\n\
             注意：不要把图片 base64 直接嵌入文本（会超长且无效）。",
            processed.image_paths.len(),
            img_lines.join("\n")
        ));
    }

    parts.join("\n\n")
}

/// 图片直通判定（供 start/continue_chat_inner 的直通点使用）。
///
/// 从 `state` 读取配置，按 `profile_id` 找到 `ModelProfile`，用 `vision::resolve_vision_support`
/// 判定该 Profile 是否确定支持视觉。返回 true 才允许把 base64 图块传给引擎。
///
/// 边界：
/// - `profile_id` 为 None（官方/未选 Profile）→ 按引擎默认处理：Claude 家族确定支持，
///   返回 true；否则（无 Profile 可查，模型名未知）保守返回 false（走指向路径）。
/// - Profile 找不到 → 保守 false。
/// - SimpleAI 必须有 Profile（它从 Profile 读 API key），无 Profile 时本来就走不通，
///   保守 false 无副作用。
fn should_direct_send_image(
    state: &crate::AppState,
    profile_id: Option<&str>,
) -> bool {
    let Some(pid) = profile_id else {
        // 未选 Profile：无模型信息可判定。保守返回 false（走指向路径，避免 400）。
        // 注：Claude 官方端点（engine=ClaudeCode, profile=None）实际支持视觉，
        // 但这里拿不到 engine 上下文；官方 Claude 模型名含 "claude" 会走下方
        // Profile 分支（若配置了官方 Profile），或由 model 名兜底。此处保守。
        tracing::info!("[vision] 未指定模型 Profile，跳过图片直通（保守走指向路径）");
        return false;
    };

    let config = match state.clone_config() {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("[vision] 读取配置失败，跳过图片直通: {}", e);
            return false;
        }
    };

    match config.model_profiles.iter().find(|p| p.id == *pid) {
        Some(profile) => {
            let support = crate::ai::vision::resolve_vision_support(profile);
            tracing::info!(
                "[vision] Profile {} 图片能力判定: {:?}",
                profile.id,
                support
            );
            support == crate::ai::vision::VisionSupport::Support
        }
        None => {
            tracing::warn!("[vision] 未找到 Profile {}，跳过图片直通", pid);
            false
        }
    }
}

// ============================================================================
// Transport-agnostic callback types (shared by Tauri commands & HTTP handlers)
// ============================================================================

/// Application paths needed for MCP config resolution, decoupled from Window.
pub struct AppPaths {
    pub config_dir: PathBuf,
    pub resource_dir: Option<PathBuf>,
}

/// Callbacks for chat event emission, abstracting over transport (Tauri Window vs HTTP/WS).
pub struct ChatCallbacks {
    /// Emit a chat-event JSON payload to all connected clients.
    pub emit_event: Arc<dyn Fn(serde_json::Value) + Send + Sync>,
    /// Show a desktop notification when AI reply completes (no-op for web-only clients).
    pub notify_complete: Arc<dyn Fn() + Send + Sync>,
}

async fn apply_model_profile_options(
    mut session_opts: SessionOptions,
    profile_id: Option<&String>,
    engine: &EngineId,
    state: &crate::AppState,
    log_scope: &str,
    session_id: &str,
) -> Result<SessionOptions> {
    let Some(profile_id) = profile_id else {
        return Ok(session_opts);
    };

    let config = state
        .clone_config()
        .map_err(AppError::ProcessError)?;
    let profiles = &config.model_profiles;
    let Some(profile) = profiles.iter().find(|p| p.id == *profile_id) else {
        // 用户明确选择了某 Profile，但配置中已不存在（可能已删除或未同步）。
        // 不再静默回退到官方端点（会产生意外费用/答非所选），而是中断并提示用户。
        tracing::warn!(
            "[{}] 未找到模型 Profile: {}，中断请求",
            log_scope,
            profile_id
        );
        return Err(AppError::ClientError(
            "errors:modelProfile.notFoundRuntime".to_string(),
        ));
    };

    tracing::info!(
        "[{}] 使用模型 Profile: {} ({}), wireApi={:?}, targetEngines={:?}, category={:?}",
        log_scope,
        profile.name,
        profile.model,
        profile.wire_api,
        profile.resolve_target_engines(),
        profile.category
    );

    // 检查 Profile 是否适用于当前引擎。
    let expected_engine = match engine {
        EngineId::ClaudeCode => "claude",
        EngineId::SimpleAI => "simple-ai",
        EngineId::OpenCode => "open-code",
        EngineId::Custom(id) => id.as_str(),
    };
    // OpenCode 引擎豁免兼容性校验：opencode 有自己的 provider 体系，model 路由用
    // --model <provider>/<model>，Polaris 的 ModelProfile targetEngines 通常只标了
    // claude/simple-ai，会误伤 opencode 官方免费模型（残留旧 Profile id 时会
    // 误中断请求抛 incompatibleRuntime）。此豁免不删除下方 OpenCode 分支的
    // OPENAI_BASE_URL/API_KEY 注入——Profile 仍可作二阶能力提供端点，只是不再
    // 因 targetEngines 不匹配而拦截。
    let opencode_exempted = engine == &EngineId::OpenCode;
    if !opencode_exempted && !profile.is_for_engine(expected_engine) {
        // 同样不静默跳过：明确告知用户所选 Profile 不适用于当前引擎，引导重新选择。
        tracing::warn!(
            "[{}] Profile {} 不适用于引擎 {:?}（targetEngines={:?}），中断请求",
            log_scope,
            profile.name,
            engine,
            profile.resolve_target_engines()
        );
        return Err(AppError::ClientError(
            "errors:modelProfile.incompatibleRuntime".to_string(),
        ));
    }

    match engine {
        EngineId::ClaudeCode => {
            let wire = profile.wire_api.as_deref();
            let use_openai_proxy = matches!(
                wire,
                Some("openai-chat-completions") | Some("openai-responses")
            );
            let use_anthropic_sanitized_proxy = !use_openai_proxy
                && !crate::services::ModelProfileService::supports_anthropic_server_tool_blocks(
                    profile,
                );
            let use_proxy = use_openai_proxy || use_anthropic_sanitized_proxy;
            if use_proxy {
                let proxy_wire = if use_anthropic_sanitized_proxy {
                    crate::services::proxy::ProxyWireApi::AnthropicMessages
                } else {
                    crate::services::proxy::ProxyWireApi::from_profile_wire_api(wire)
                };
                let custom_headers = profile.custom_headers.clone().unwrap_or_default();
                // 启动本地代理（Chat Completions 或 Responses 线路，由 proxy_wire 决定转换方式）
                tracing::info!(
                    "[{}] Profile {} 使用代理模式（{:?}），启动内嵌代理",
                    log_scope,
                    profile.name,
                    proxy_wire
                );

                match state
                    .proxy_manager
                    .start_proxy(
                        session_id,
                        &profile.id,
                        &profile.base_url,
                        &profile.api_key,
                        proxy_wire,
                        custom_headers,
                    )
                    .await
                {
                    Ok(proxy_addr) => {
                        tracing::info!(
                            "[{}] 代理已启动: {} -> http://{} (session={})",
                            log_scope,
                            profile.name,
                            proxy_addr,
                            session_id
                        );

                        match crate::services::ModelProfileService::write_proxy_settings_overlay(
                            profile, proxy_addr,
                        ) {
                            Ok(path) => {
                                session_opts = session_opts
                                    .with_settings_overlay_path(path.to_string_lossy().to_string());
                            }
                            Err(e) => {
                                tracing::warn!(
                                    "[{}] 生成 proxy settings overlay 失败: {}",
                                    log_scope,
                                    e
                                );
                            }
                        }

                        // 代理模式下 env overrides 只需设置基础覆盖（API key 由代理管理）
                        let mut env_overrides = std::collections::HashMap::new();
                        env_overrides.insert(
                            "ANTHROPIC_BASE_URL".to_string(),
                            format!("http://{}", proxy_addr),
                        );
                        env_overrides.insert(
                            "ANTHROPIC_AUTH_TOKEN".to_string(),
                            "PROXY_MANAGED".to_string(),
                        );
                        // 合并用户自定义环境变量
                        if let Some(custom) = &profile.custom_env {
                            for (k, v) in custom {
                                env_overrides.insert(k.clone(), v.clone());
                            }
                        }
                        session_opts = session_opts.with_env_overrides(env_overrides);
                        if use_anthropic_sanitized_proxy {
                            session_opts = with_additional_disallowed_tools(
                                session_opts,
                                &["WebSearch", "WebFetch"],
                            );
                        }
                    }
                    Err(e) => {
                        tracing::error!("[{}] 启动代理失败: {}", log_scope, e);
                        return Err(crate::error::AppError::ProcessError(format!(
                            "启动模型代理失败: {}",
                            e
                        )));
                    }
                }
            } else {
                // Anthropic Messages 直连模式（原有逻辑）
                match crate::services::ModelProfileService::write_settings_overlay(profile) {
                    Ok(path) => {
                        session_opts = session_opts
                            .with_settings_overlay_path(path.to_string_lossy().to_string());
                    }
                    Err(e) => {
                        tracing::warn!("[{}] 生成 settings overlay 失败: {}", log_scope, e);
                    }
                }

                let env_overrides =
                    crate::services::ModelProfileService::generate_env_overrides(profile);
                session_opts = session_opts.with_env_overrides(env_overrides);
            }
        }
        EngineId::SimpleAI => {
            // SimpleAI 引擎直接使用 profile 的 baseUrl/apiKey/model
            // 通过 env_overrides 传递 profile ID，让 SimpleAI 可以精确查找 Profile
            tracing::info!(
                "[{}] SimpleAI 引擎使用 Profile: {} (id={}, model={}, baseUrl={})",
                log_scope,
                profile.name,
                profile.id,
                profile.model,
                profile.base_url
            );
            let mut env_overrides = std::collections::HashMap::new();
            env_overrides.insert("__simple_ai_profile_id".to_string(), profile.id.clone());
            session_opts = session_opts.with_env_overrides(env_overrides);
        }
        // OpenCode 引擎：注入 OPENAI_BASE_URL/OPENAI_API_KEY 环境变量。
        // opencode 通过环境变量识别 provider 凭据（OpenAI 兼容端点）。
        // 注意：opencode 的模型路由用 --model <provider>/<model>，
        // Profile 端点注入是二阶能力（初版免费模型免 Profile）。
        EngineId::OpenCode => {
            tracing::info!(
                "[{}] OpenCode 引擎使用 Profile: {} (model={}, baseUrl={})",
                log_scope,
                profile.name,
                profile.model,
                profile.base_url
            );
            let mut env_overrides = std::collections::HashMap::new();
            if !profile.base_url.is_empty() {
                env_overrides.insert("OPENAI_BASE_URL".to_string(), profile.base_url.clone());
            }
            if !profile.api_key.is_empty() {
                env_overrides.insert("OPENAI_API_KEY".to_string(), profile.api_key.clone());
            }
            if let Some(custom) = &profile.custom_env {
                for (k, v) in custom {
                    env_overrides.insert(k.clone(), v.clone());
                }
            }
            if !env_overrides.is_empty() {
                session_opts = session_opts.with_env_overrides(env_overrides);
            }
        }
        // 插件引擎（Custom）：复用 Pi 的 provider 配置逻辑。
        // 当引擎 manifest 声明了 providerConfig 时，PluginEngine 会据此
        // 写配置文件（models.yml/models.json）+ 传 --provider/--model；
        // 同时注入 env_overrides 兜底（部分 CLI 也读 env）。
        EngineId::Custom(_) => {
            tracing::info!(
                "[{}] 插件引擎使用 Profile: {} (model={}, wireApi={:?})",
                log_scope,
                profile.name,
                profile.model,
                profile.wire_api
            );

            // 剥离 CLI 私有后缀（如 [1m]），传给 CLI 的必须是纯模型名
            let source_model = session_opts.model.clone()
                .unwrap_or_else(|| profile.model.clone());
            let stripped = crate::ai::engine::simple_ai_protocol::strip_cli_model_suffix(&source_model);
            let clean_model = stripped.base_model.clone().unwrap_or(source_model);

            // 覆盖 session_opts.model 为纯模型名，确保传给 CLI 的 --model 不带后缀
            // （PluginEngine 的 write_provider_config model_id 和 build_command --model 都读这个字段）
            session_opts = session_opts.with_model(clean_model.clone());

            // provider 名称：polaris-<profile_id>，与 Pi 引擎一致
            let provider_name = format!("polaris-{}", profile.id);

            // 构造 pi_provider_config：PluginEngine 据此写配置文件 + 传 CLI 参数。
            // api 字段仅作默认；实际写入时由 manifest 的 providerConfig.apiValue 覆盖
            // （omp 要求 openai-completions，Pi 要求 openai-chat-completions）。
            let ctx_window = profile.context_window.unwrap_or(128000);
            session_opts = session_opts.with_pi_provider_config(
                crate::ai::PiProviderConfig {
                    name: provider_name,
                    base_url: profile.base_url.clone(),
                    api_key: profile.api_key.clone(),
                    api: String::new(), // 由 PluginEngine 按 manifest apiValue 覆盖
                    context_window: ctx_window,
                    max_tokens: 16384,
                }
            );

            // env_overrides 兜底（部分 CLI 也读环境变量）
            let mut env_overrides = std::collections::HashMap::new();
            if let Some(custom) = &profile.custom_env {
                for (k, v) in custom {
                    env_overrides.insert(k.clone(), v.clone());
                }
            }
            if !profile.base_url.is_empty() {
                env_overrides.entry("ANTHROPIC_BASE_URL".to_string())
                    .or_insert_with(|| profile.base_url.clone());
                env_overrides.entry("OPENAI_BASE_URL".to_string())
                    .or_insert_with(|| profile.base_url.clone());
            }
            if !profile.api_key.is_empty() {
                let env_name = match profile.wire_api.as_deref() {
                    Some("openai-chat-completions" | "openai-responses") => "OPENAI_API_KEY",
                    _ => "ANTHROPIC_API_KEY",
                };
                env_overrides.entry(env_name.to_string())
                    .or_insert_with(|| profile.api_key.clone());
                env_overrides.entry("ANTHROPIC_API_KEY".to_string())
                    .or_insert_with(|| profile.api_key.clone());
            }
            if !clean_model.is_empty() {
                env_overrides.insert("ANTHROPIC_MODEL".to_string(), clean_model.clone());
                env_overrides.insert("OPENAI_MODEL".to_string(), clean_model);
            }
            session_opts = session_opts.with_env_overrides(env_overrides);
        }
    }

    // 如果前端传入了模型，优先使用前端选择的模型（Profile 多模型选择）
    // 否则回退到 Profile 默认模型
    let selected_model = session_opts.model.clone().unwrap_or_else(|| profile.model.clone());

    // 如果选了非默认模型，更新日志
    if selected_model != profile.model {
        tracing::info!(
            "[{}] Profile 使用前端选择的模型: {}（Profile 默认: {}）",
            log_scope,
            selected_model,
            profile.model
        );
    }

    Ok(session_opts.with_model(selected_model))
}

// ============================================================================
// 供应商分组路由（P1：切入点 A/B，spawn 级 failover + 会话亲和）
//
// 当 Config.active_provider_group_id 指向一个存在且 active 的分组时，
// 新会话首请求走分组路由：按策略选 Profile，spawn 失败时自动切换到组内
// 下一个 Profile。否则回退单 Profile 旧路径（向后兼容）。
//
// 切入点 C（async error + 首字超时）在 P2 接入 claude.rs。
// ============================================================================

/// 解析当前生效的供应商分组。
///
/// `explicit_group_id`：带外指定的分组 ID（会话级覆盖，来自请求/provider_group_id）。
/// - Some(id) → 优先查找该分组（必须是 active 且非空成员）；找不到返回 None（回退官方）。
/// - None → 跟随全局 `active_provider_group_id`（默认行为）。
///
/// 返回 None 表示不启用分组（走单 Profile 旧路径）。
async fn resolve_active_provider_group(
    state: &crate::AppState,
    explicit_group_id: Option<&str>,
) -> Option<(ProviderGroup, Vec<crate::models::config::ModelProfile>)> {
    let config = state.clone_config().ok()?;
    let group_id = explicit_group_id
        .map(|id| id.to_string())
        .or(config.active_provider_group_id.clone())?;
    let group = config.provider_groups.iter().find(|g| g.id == group_id && g.active)?;
    if group.members.is_empty() {
        return None;
    }
    let profiles = config.model_profiles;
    Some((group.clone(), profiles))
}

/// 解析一次请求应使用的 Profile ID + Key 索引（start / continue 共用）。
///
/// 判定优先级（与 PRD §2.3 契约表一致）：
/// 1. `profile_mode = Official` → 强制官方，忽略一切分组与 model_profile_id；
/// 2. `profile_mode = Profile` → 使用 `model_profile_id`（显式指定，屏蔽分组）；
/// 3. 激活了分组（`route_choice.is_some()`）时：
///    - 首条（无亲和）→ `select_initial` 按策略选首个
///    - 续聊（亲和命中）→ 复用亲和 Profile（同会话跨轮稳定）
///    - 亲和未命中 → `select_initial`
/// 4. 无分组（或没激活）→ 回退全局 `active_model_profile_id`。
///
/// `None` 返回值语义：官方端点（不绑定任何 Profile）。
/// 返回 `Some((profile_id, Option<key_idx>))` 供日志点记录 Key 级信息。
#[allow(clippy::too_many_arguments)]
async fn resolve_profile_id_for_request(
    profile_mode: Option<ProfileMode>,
    model_profile_id: Option<&str>,
    state: &crate::AppState,
    route_choice: &Option<(ProviderGroup, Vec<crate::models::config::ModelProfile>)>,
    session_id: &str,
) -> Option<(String, Option<usize>)> {
    match resolve_profile_target(profile_mode, model_profile_id, route_choice.is_some()) {
        ResolvedTarget::Official => None,
        ResolvedTarget::ExplicitProfile(pid) => Some((pid, None)),
        ResolvedTarget::GlobalActive => state
            .clone_config()
            .ok()
            .and_then(|c| c.active_model_profile_id)
            .map(|pid| (pid, None)),
        ResolvedTarget::Group => {
            let Some((group, profiles)) = route_choice else {
                return None; // 防御：Group 目标但无激活分组
            };
            // 亲和优先（续聊稳定），其次 select_initial
            if let Some((affinity_pid, affinity_key_idx)) = state.provider_router.get_affinity(session_id).await {
                if profiles.iter().any(|p| p.id == affinity_pid) {
                    return Some((affinity_pid, affinity_key_idx));
                }
            }
            state
                .provider_router
                .select_initial(group, profiles, &std::collections::HashSet::new())
                .await
                .map(|s| (s.profile_id, s.key_idx))
        }
    }
}

/// 纯决策：一次请求应解析到的路由目标（不触碰 AppState，便于单测）。
///
/// 用同步纯函数承载 PRD §2.3 的整条优先级链，`resolve_profile_id_for_request`
/// 仅负责把目标映射到具体 Profile（需要 state 的 select_initial / 亲和 / 全局激活）。
#[derive(Debug, Clone, PartialEq)]
enum ResolvedTarget {
    /// 官方端点（不绑定任何 Profile）
    Official,
    /// 显式指定 Profile（model_profile_id 有效）
    ExplicitProfile(String),
    /// 走分组路由（路由目标 = 激活分组）
    Group,
    /// 无分组、未显式 → 回退全局 active_model_profile_id
    GlobalActive,
}

fn resolve_profile_target(
    profile_mode: Option<ProfileMode>,
    model_profile_id: Option<&str>,
    has_active_group: bool,
) -> ResolvedTarget {
    // 1. 强制官方
    if profile_mode == Some(ProfileMode::Official) {
        return ResolvedTarget::Official;
    }
    // 2. 显式指定 Profile（Group 模式除外 —— Group 是显式意图，忽略 model_profile_id）
    if let Some(pid) = model_profile_id {
        if profile_mode != Some(ProfileMode::Group) {
            return ResolvedTarget::ExplicitProfile(pid.to_string());
        }
    }
    // 3. 激活分组 → 分组路由
    if has_active_group {
        return ResolvedTarget::Group;
    }
    // 4. 无分组 → 官方（默认不指定 Profile 时无全局激活即官方）；
    //    有全局 active_model_profile_id 时走 GlobalActive 由调用方回退。
    ResolvedTarget::GlobalActive
}

/// 会话是否已经产生过路由日志（用于续聊轮选择日志去重：
/// 首条已记录 InitialSelect，续聊复用亲和只记 Bound）。
async fn attempt_log_dedup(state: &crate::AppState, session_id: &str) -> bool {
    let logs = state.provider_router.all_logs().await;
    logs.iter()
        .filter(|l| l.session_id.as_deref() == Some(session_id))
        .any(|l| l.kind == RouteLogKind::InitialSelect)
}

/// 记录「分组路由不可用，回退官方」日志。
///
/// `group` 为 Some 时记录真实分组；None 表示「用户指定分组但无激活分组」，
/// group 字段兜底显示 active_provider_group_id（或"未设置分组"提示）。
async fn record_official_fallback(
    state: &crate::AppState,
    group: Option<&ProviderGroup>,
    engine: &EngineId,
    session_id: &str,
) {
    let (group_id, group_name, strategy) = match group {
        Some(g) => (g.id.clone(), g.name.clone(), g.strategy.clone()),
        None => {
            let label = state
                .clone_config()
                .ok()
                .and_then(|c| c.active_provider_group_id)
                .unwrap_or_else(|| "（未设置分组）".to_string());
            ("".to_string(), label, RouteStrategy::Failover)
        }
    };
    state
        .record_route_log(RouteLogEntry {
            seq: 0,
            kind: RouteLogKind::OfficialFallback,
            group_id,
            group_name,
            strategy,
            profile_id: None,
            profile_name: None,
            session_id: Some(session_id.to_string()),
            engine: Some(format!("{:?}", engine)),
            attempt: 0,
            error: Some("用户指定分组路由，但无激活可用分组，已回退官方端点".into()),
            tried: vec![],
            key_idx: None,
            key_count: None,
            ts_ms: 0,
        })
        .await;
}

/// 判定一个 spawn 级错误是否可 failover（自动切换到下一个 Profile）。
///
/// 基于分组配置的 `FailoverPattern` 判定（复用数据模型，非字符串启发式）：
///   - 从 `AppError` 消息中解析出结构化的 `FailoverError`（HTTP 状态码、
///     ConnectionRefused、首字超时、stderr 原文）；
///   - 用 `group.effective_patterns()` 逐一匹配，命中任一即可 failover。
///
/// 不可 failover 的硬错误（与 Profile 无关，切换也不会好转）通过关键词
/// 预过滤排除，避免误切换：
///   - 命令行过长 (os error 206 / 32767 字符) — 上下文过大
///   - "stream-json 数据包含非 UTF-8" — 消息编码错误
///   - "session 已存在" — 会话状态冲突
fn is_failoverable_spawn_err(err: &AppError, group: &ProviderGroup) -> bool {
    let msg = match err {
        AppError::ProcessError(m) => m.as_str(),
        AppError::ConfigError(m) => m.as_str(),
        _ => return false,
    };
    let low = msg.to_lowercase();

    // 不可 failover 的硬错误（优先排除，切 Profile 也不会好）
    if low.contains("32767 字符")
        || low.contains("os error 206")
        || low.contains("命令行参数总长度")
        || low.contains("stream-json 数据包含非 utf-8")
        || low.contains("session 已存在")
    {
        return false;
    }

    // 构造结构化的 FailoverError：从消息中解析 HTTP 状态码，
    // 并把 spawn 级失败视为 ConnectionRefused 候选。
    let foe = FailoverError {
        status: extract_http_status(msg),
        first_token_timeout: low.contains("timed out") || low.contains("timeout"),
        connection_refused: low.contains("connection refused")
            || low.contains("connectionrefused")
            // CLI 起不来 / 代理起不来的典型模式
            || low.contains("no such file or directory")
            || low.contains("command not found")
            || low.contains("启动")
                && (low.contains("进程失败") || low.contains("代理失败")),
        message: msg.to_string(),
    };

    FailoverPattern::matches_any(&foe, &group.effective_patterns())
}

/// 从错误消息文本中提取首个 HTTP 状态码（3 位数字、语义为状态码）。
///
/// 仅匹配 4xx/5xx 段（1xx-3xx 不构成 failover 触发条件），
/// 且要求前后为非数字边界，避免误抓端口号（如 "port 8080"）。
fn extract_http_status(msg: &str) -> Option<u16> {
    let bytes = msg.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        let c = bytes[i];
        // 只从 4 或 5 起始的 3 位数字开始（HTTP 失败状态码段）
        if (c == b'4' || c == b'5')
            && bytes[i + 1].is_ascii_digit()
            && bytes[i + 2].is_ascii_digit()
            && (i + 3 >= bytes.len() || !bytes[i + 3].is_ascii_digit())
            && (i == 0 || !bytes[i - 1].is_ascii_digit())
        {
            let code = ((c - b'0') as u16) * 100
                + ((bytes[i + 1] - b'0') as u16) * 10
                + ((bytes[i + 2] - b'0') as u16);
            return Some(code);
        }
        i += 1;
    }
    None
}

// ============================================================================
// Inner functions (shared business logic)
// ============================================================================

pub async fn start_chat_inner(
    message: String,
    options: ChatRequestOptions,
    state: &crate::AppState,
    callbacks: ChatCallbacks,
    app_paths: &AppPaths,
) -> Result<String> {
    tracing::info!(
        "[start_chat_inner] 消息长度: {} 字符, 附件数: {:?}",
        message.len(),
        options.attachments.as_ref().map(|a| a.len())
    );

    // 后端消息持久化：登记本轮用户请求（多数引擎不回显 user 事件，故不能依赖事件路径）。
    // 落库时机：请求时立即写伪会话 + 轮次首事件到达时按 context_id 认领迁移
    // （见 turn_persist::record_user_request，B1.e/B1.h）。
    crate::services::turn_persist::record_user_request(
        &message,
        options.client_message_id.as_deref(),
        options.assistant_message_id.as_deref(),
        options.context_id.as_deref(),
        options.device_id.as_deref(),
    );

    let processed =
        if let (Some(ref dir), Some(ref atts)) = (&options.work_dir, &options.attachments) {
            if !atts.is_empty() {
                process_attachments(dir, atts)?
            } else {
                ProcessedAttachment {
                    embedded_sections: Vec::new(),
                    file_references: Vec::new(),
                    image_data: Vec::new(),
                    image_paths: Vec::new(),
                }
            }
        } else {
            ProcessedAttachment {
                embedded_sections: Vec::new(),
                file_references: Vec::new(),
                image_data: Vec::new(),
                image_paths: Vec::new(),
            }
        };

    let final_message = build_message_with_attachments(&message, &processed);
    tracing::info!(
        "[start_chat_inner] 消息长度: {}, 图片数: {}, 文件引用数: {}",
        final_message.len(),
        processed.image_data.len(),
        processed.file_references.len()
    );

    let default_engine = || {
        state
            .clone_config()
            .ok()
            .and_then(|config| {
                let s = config.default_engine.trim();
                if s.is_empty() { None } else { Some(EngineId::parse_any(s)) }
            })
            .unwrap_or(EngineId::ClaudeCode)
    };

    let engine = match &options.engine_id {
        Some(id) => {
            let parsed = EngineId::parse_any(id);
            tracing::info!("[start_chat_inner] 解析引擎: '{}' -> {:?}", id, parsed);
            parsed
        }
        None => default_engine(),
    };

    tracing::info!("[start_chat_inner] 使用引擎: {:?}", engine);

    // 统一 MCP 配置准备
    let enable_mcp = options.enable_mcp_tools.unwrap_or(false);
    let mcp_config: McpSessionConfig = if enable_mcp {
        if let Some(dir) = options.work_dir.as_deref().filter(|d| !d.trim().is_empty()) {
            let ask_route_session_id = options.context_id.as_deref().and_then(|id| {
                id.strip_prefix("session-")
                    .map(str::to_string)
                    .or_else(|| id.starts_with("dispatch-").then(|| id.to_string()))
            });
            launcher::prepare_mcp_config(McpConfigParams {
                engine_id: &engine,
                work_dir: dir,
                config_dir: &app_paths.config_dir,
                resource_dir: app_paths.resource_dir.as_deref(),
                app_root: PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap(),
                ask_listener: state.ask_listener.get().cloned(),
                ask_route_session_id,
                disabled_mcp_servers: options.disabled_mcp_servers.as_deref().unwrap_or(&[]),
            })?
        } else {
            McpSessionConfig::default()
        }
    } else {
        McpSessionConfig::default()
    };

    let engine_str = engine.as_str();
    let ctx_id = options.context_id.clone();
    // 批 4a（协议定稿，裁决方案 B4.a）：本轮 turnId——信封层标识，前端跨轮
    // 异步回调（interrupt 兜底定时器等）与后续幂等水位消费；旧前端忽略未知字段
    // 天然兼容。
    let turn_id = format!("turn-{}", uuid::Uuid::new_v4());
    let emit_ref = callbacks.emit_event.clone();
    let notify_ref = callbacks.notify_complete.clone();
    // 修复（2026-10-24，跨端跟随实测）：见闭包内注释——首事件补写 session_start
    let lifecycle_start_logged = std::sync::atomic::AtomicBool::new(false);
    let lifecycle_start_flag = std::sync::Arc::new(lifecycle_start_logged);
    let event_callback = move |event: AIEvent| {
        // 阶段 4 批次 4：dispatch 链路附加写入 session_events（影子，失败不阻断）。
        // 修复（2026-10-24，跨端跟随实测）：Claude 等 CLI 引擎不发 SessionStart 事件，
        // 真实会话在 lifecycle 中没有 start 记录——跨端跟随发现不了它、启动清 running
        // 与「会话已在运行中」仲裁也失真。改为：本请求首个事件到达时以事件的真实
        // session_id 补写 session_start（标志防重；发过 SessionStart 的引擎不双写）。
        {
            use std::sync::atomic::Ordering;
            let sid = event.session_id();
            if !sid.is_empty() && !lifecycle_start_flag.swap(true, Ordering::SeqCst) {
                append_session_event(
                    sid,
                    crate::services::session_state::SessionEventType::SessionStart,
                    None,
                    None,
                );
            }
        }
        // SessionStart/SessionEnd 的 session_id 即引擎会话 ID（conversation_id）。
        match &event {
            AIEvent::SessionStart(start) => {
                // session_start 已由闭包开头首事件补写覆盖（标志互斥），不再重复写
                let _ = &start.session_id;
            }
            AIEvent::SessionEnd(end) => {
                let reason = end.reason.as_ref().map(|r| match r {
                    crate::models::SessionEndReason::Completed => "completed".to_string(),
                    crate::models::SessionEndReason::Aborted => "aborted".to_string(),
                    crate::models::SessionEndReason::Error => "error".to_string(),
                });
                append_session_event(
                    &end.session_id,
                    crate::services::session_state::SessionEventType::SessionEnd,
                    reason.clone(),
                    None,
                );
                // --- hook: ai.session.end（会话结束）---
                // 数据 {sessionId, engineId, reason}；sessionId 为引擎真实会话 id。
                // 插件可做会话级清理 / 记录。
                let _ = crate::services::hook_registry::dispatch_hooks(
                    "ai.session.end",
                    serde_json::json!({
                        "sessionId": end.session_id,
                        "engineId": engine_str,
                        "reason": reason,
                    }),
                );
            }
            _ => {}
        }
        // 后端消息持久化（旁路，失败不阻断）：累加当前轮 + 轮末兜底归档。
        // context_id 随闭包捕获传入：轮次首事件按请求归属认领用户消息（B1.e）。
        crate::services::turn_persist::observe_ctx(&event, &engine_str, ctx_id.as_deref());
        // 事件到达时刻（epoch ms），供前端计算 TTFT 与生成速率（TPS）。
        // 仅给有流式时序意义的事件打戳，其余事件保持原序列化路径，不增加开销。
        let now_ms = || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        };
        // 为 session_start 事件注入 engineId，确保前端自动创建会话时绑定正确引擎；
        // 流式时序事件注入 receivedAtMs。本回调是所有引擎（claude / opencode / pi /
        // simple_ai / 插件引擎）的唯一汇聚点，在此打戳即覆盖全引擎，
        // 无需改各引擎代码或 event_parser。
        let enriched = match &event {
            AIEvent::SessionStart(_) => serde_json::to_value(&event).ok().map(|mut v| {
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("engineId".to_string(), serde_json::Value::String(engine_str.to_string()));
                    obj.insert("receivedAtMs".to_string(), serde_json::Value::from(now_ms()));
                }
                v
            }),
            AIEvent::SessionEnd(_) | AIEvent::CliInit(_) | AIEvent::Usage(_) | AIEvent::Token(_)
            | AIEvent::Thinking(_) | AIEvent::AssistantMessage(_) => serde_json::to_value(&event).ok().map(|mut v| {
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("receivedAtMs".to_string(), serde_json::Value::from(now_ms()));
                }
                v
            }),
            _ => None,
        };
        let event_json = if let Some(ref cid) = ctx_id {
            if let Some(ref enriched) = enriched {
                serde_json::json!({ "contextId": cid, "turnId": turn_id, "payload": enriched })
            } else {
                serde_json::json!({ "contextId": cid, "turnId": turn_id, "payload": event })
            }
        } else if let Some(ref enriched) = enriched {
            serde_json::json!({ "contextId": "main", "turnId": turn_id, "payload": enriched })
        } else {
            serde_json::json!({ "contextId": "main", "turnId": turn_id, "payload": event })
        };
        tracing::debug!(
            "[start_chat_inner] 发送事件: {}",
            event_json.to_string().chars().take(200).collect::<String>()
        );
        emit_ref(event_json);
        if matches!(event, AIEvent::SessionEnd(_)) {
            notify_ref();
        }
    };

    let engine_str_for_session = engine.as_str();
    let ctx_id_for_session = options.context_id.clone();
    let emit_ref2 = callbacks.emit_event.clone();
    let session_id_update_callback = move |new_session_id: String| {
        let event_json = if let Some(ref cid) = ctx_id_for_session {
            serde_json::json!({ "contextId": cid, "payload": { "type": "session_start", "sessionId": new_session_id, "engineId": engine_str_for_session } })
        } else {
            serde_json::json!({ "contextId": "main", "payload": { "type": "session_start", "sessionId": new_session_id, "engineId": engine_str_for_session } })
        };
        emit_ref2(event_json);
    };

    let mut session_opts = SessionOptions::new(event_callback);
    session_opts.on_session_id_update = Some(Arc::new(session_id_update_callback));

    if let Some(ref dir) = options.work_dir {
        session_opts = session_opts.with_work_dir(dir.clone());
    }
    if let Some(ref prompt) = options.system_prompt {
        session_opts = session_opts.with_system_prompt(prompt.clone());
    }
    if let Some(ref prompt) = options.append_system_prompt {
        session_opts = session_opts.with_append_system_prompt(prompt.clone());
    }
    if let Some(ref id) = options.client_message_id {
        session_opts.client_message_id = Some(id.clone());
    }
    inject_client_context(&mut session_opts, &options, &engine.as_str());
    inject_memory_context(&mut session_opts, &engine.as_str(), &message);
    // 统一 MCP 注入
    launcher::inject_mcp_into_session_opts(&mut session_opts, &engine, &mcp_config);
    if let Some(ref dirs) = options.additional_dirs {
        session_opts.additional_dirs = dirs.clone();
    }
    if let Some(ref agent) = options.agent {
        session_opts = session_opts.with_agent(agent.clone());
    }
    if let Some(ref model) = options.model {
        session_opts = session_opts.with_model(model.clone());
    }
    if let Some(ref effort) = options.effort {
        session_opts = session_opts.with_effort(effort.clone());
    }
    if let Some(ref permission_mode) = options.permission_mode {
        session_opts = session_opts.with_permission_mode(permission_mode.clone());
    }
    if let Some(ref tools) = options.allowed_tools {
        if !tools.is_empty() {
            session_opts = session_opts.with_allowed_tools(tools.clone());
        }
    }
    if let Some(ref fork_sid) = options.fork_session_id {
        session_opts.fork_session_id = Some(fork_sid.clone());
    }
    if !processed.image_data.is_empty() {
        // 图片直通判定：仅当 Profile 显式声明支持或模型名命中已知视觉模型时，
        // 才把 base64 图块传给引擎。否则（unknown/unsupported）跳过直通，
        // 走「落盘 + 指向 + AI 决策」路径（图片已由 build_message_with_attachments
        // 生成指引文本注入 user 消息），避免把图块发给不支持的模型导致 400。
        if should_direct_send_image(state, options.model_profile_id.as_deref()) {
            let images: Vec<ImageAttachment> = processed
                .image_data
                .iter()
                .map(|img| ImageAttachment {
                    media_type: img.media_type.clone(),
                    data: img.data.clone(),
                })
                .collect();
            tracing::info!(
                "[start_chat_inner] 传递 {} 张图片给引擎（stream-json 模式）",
                images.len()
            );
            session_opts = session_opts.with_image_attachments(images);
        } else {
            tracing::info!(
                "[start_chat_inner] 模型不支持/未声明视觉，跳过图片直通（走落盘+指向路径），共 {} 张图",
                processed.image_data.len()
            );
        }
    }

    // 为当前会话生成一个临时 session_id，传给 start_proxy 作为代理索引。
    // 避免按 profile_id 索引代理时跨会话互相干扰。
    let session_id = uuid::Uuid::new_v4().to_string();

    // --- hook: ai.session.start（会话启动）---
    // 数据 {sessionId, engineId}；此时 session_id 为临时 id（引擎真实会话 id
    // 在首个事件到达后才有，见 session_state）。插件可做会话级注入 / 记录。
    let _ = crate::services::hook_registry::dispatch_hooks(
        "ai.session.start",
        serde_json::json!({
            "sessionId": session_id,
            "engineId": engine.as_str(),
        }),
    );

    // ──────────────────────────────────────────────────────
    // 供应商分组路由（切入点 A/B：spawn 级 failover）
    //
    // base_opts（含 callback / 工作目录 / 系统提示词 / MCP / 图片等）是请求级
    // 常量，不随 Profile 变化，构建一次后每次重试 Clone 复用；Profile 特定
    // 字段（settings_overlay_path / env_overrides 等）由
    // apply_model_profile_options 在本轮 Profile 上覆盖。
    //
    // 切入点 C（async error + 首字超时）在 P2 接入 claude.rs。
    // ──────────────────────────────────────────────────────
    let route_choice = resolve_active_provider_group(state, options.provider_group_id.as_deref()).await;
    let max_attempts: usize = if let Some((g, _)) = route_choice.as_ref() {
        g.max_failover_attempts.max(1) as usize
    } else {
        1
    };

    // 分组路由模式下，若 session_opts.model 未设置（用户未选模型），
    // 用分组的 default_model 填充，实现组级默认模型（与单 Profile 的 model 字段语义一致）。
    if session_opts.model.is_none() {
        if let Some((ref group, _)) = route_choice {
            if let Some(ref default_model) = group.default_model {
                if !default_model.is_empty() {
                    session_opts = session_opts.with_model(default_model.clone());
                    tracing::info!(
                        "[start_chat_inner] 使用分组默认模型: {}",
                        default_model
                    );
                }
            }
        }
    }

    let mut final_session_id: Option<String> = None;

    // 已尝试的 (Profile ID, Key Index) 列表（failover 时跳过）。仅分组路由下使用。
    let mut tried_pairs: Vec<TriedPair> = Vec::new();

    // profile_mode 显式「官方」时直接闭锁分组：不进入 failover 循环，
    // 单轮 apply(None) → CLI 走官方端点。这与 PRD 契约一致（强制官方）。
    let force_official = options.profile_mode == Some(ProfileMode::Official);
    let force_group = options.profile_mode == Some(ProfileMode::Group);

    // 跟踪本轮路由选择（含 key_idx），供 ApplyFailed / SpawnFailed / Bound 日志点使用。
    let mut current_route_selection: Option<RouteSelection> = None;

    for attempt in 0..max_attempts {
        let chosen_profile_id: Option<String> = if force_official {
            // 官方：不使用任何 Profile（不分组）
            None
        } else if let Some(ref pid) = options.model_profile_id {
            if force_group {
                // 契约保护：Group 模式下忽略显式 model_profile_id（前端不传，防御）。
                None
            } else {
                // 用户显式指定：始终用用户的 Profile（不分组）
                Some(pid.clone())
            }
        } else if let Some((group, profiles)) = &route_choice {
            // 分组路由：
            //   - 首轮（attempt==0 或 tried 为空）用 select_initial（按策略选首个）；
            //   - failover 重试轮用 select_next（跳过已尝试的 Profile）。
            //   注意：RoundRobin 策略下 select_next 不推进游标，避免重试导致轮询跳号。
            let pick = if attempt == 0 || tried_pairs.is_empty() {
                state
                    .provider_router
                    .select_initial(group, profiles, &std::collections::HashSet::new())
                    .await
            } else {
                state
                    .provider_router
                    .select_next(
                        group,
                        &tried_pairs,
                        profiles,
                        &std::collections::HashSet::new(),
                    )
                    .await
            };
            // 跟踪本轮路由选择（含 key_idx），供后续失败/绑定日志点使用。
            current_route_selection = pick.clone();
            // 记录本轮尝试的 Profile+Key（用于后续 select_next 跳过）
            if let Some(ref s) = pick {
                if !tried_pairs.iter().any(|t| t.profile_id == s.profile_id && t.key_idx == s.key_idx) {
                    tried_pairs.push(TriedPair::new(&s.profile_id, s.key_idx));
                }
            }
            // 埋点：记录首轮选择 / failover 切换日志
            if let Some(ref s) = pick {
                let kind = if attempt == 0 {
                    RouteLogKind::InitialSelect
                } else {
                    RouteLogKind::FailoverSwitch
                };
                let key_count = ProviderRouter::member_key_count(
                    group.members.iter().find(|m| m.profile_id == s.profile_id).unwrap()
                );
                state
                    .record_route_log(RouteLogEntry {
                        seq: 0,
                        kind,
                        group_id: group.id.clone(),
                        group_name: group.name.clone(),
                        strategy: group.strategy.clone(),
                        profile_id: Some(s.profile_id.clone()),
                        profile_name: profiles.iter().find(|p| p.id == s.profile_id).map(|p| p.name.clone()),
                        session_id: Some(session_id.clone()),
                        engine: Some(format!("{:?}", engine)),
                        attempt,
                        error: None,
                        tried: tried_pairs.iter().map(|t| t.profile_id.clone()).collect(),
                        key_idx: s.key_idx,
                        key_count: if key_count > 0 { Some(key_count) } else { None },
                        ts_ms: 0,
                    })
                    .await;
            }
            pick.map(|s| s.profile_id)
        } else {
            // 无激活分组：
            //   - force_group（用户显式要分组但没配）→ 回退官方（None）；
            //   - 否则走单 Profile 旧路径：回退到全局 active
            if force_group {
                None
            } else {
                state
                    .clone_config()
                    .ok()
                    .and_then(|c| c.active_model_profile_id)
            }
        };

        // 用户显式要求分组路由，但当前没有激活的可用分组 → 回退官方并记录日志。
        if force_group && route_choice.is_none() {
            tracing::warn!(
                "[start_chat_inner] 用户指定分组路由，但无激活分组，回退官方端点 (attempt {}/{})",
                attempt + 1,
                max_attempts
            );
            record_official_fallback(state, None, &engine, &session_id).await;
            break;
        }

        // 若分组路由本轮未选出 Profile（组内已全部尝试过），提前终止
        if chosen_profile_id.is_none() && route_choice.is_some() && attempt > 0 {
            tracing::warn!(
                "[start_chat_inner] 分组内所有 Profile 均已尝试且不可用 (attempt {}/{})",
                attempt + 1,
                max_attempts
            );
            if let Some((group, _)) = &route_choice {
                state
                    .record_route_log(RouteLogEntry {
                        seq: 0,
                        kind: RouteLogKind::AllUnavailable,
                        group_id: group.id.clone(),
                        group_name: group.name.clone(),
                        strategy: group.strategy.clone(),
                        profile_id: None,
                        profile_name: None,
                        session_id: Some(session_id.clone()),
                        engine: Some(format!("{:?}", engine)),
                        attempt,
                        error: Some("组内所有 Profile 均已尝试且不可用".into()),
                        tried: tried_pairs.iter().map(|t| t.profile_id.clone()).collect(),
                        key_idx: None,
                        key_count: None,
                        ts_ms: 0,
                    })
                    .await;
            }
            break;
        }

        // 本回合用的 opts：从 base Clone，让 Profile 特定字段覆盖
        let session_opts_for_this_attempt = session_opts.clone();

        // 切入点 A 失败门控（应用 Profile 参数失败）
        let session_opts_for_this_attempt = match apply_model_profile_options(
            session_opts_for_this_attempt,
            chosen_profile_id.as_ref(),
            &engine,
            state,
            "start_chat_inner",
            &session_id,
        )
        .await
        {
            Ok(o) => o,
            Err(e) if attempt + 1 < max_attempts
                && route_choice.is_some()
                && is_failoverable_spawn_err(&e, &route_choice.as_ref().unwrap().0) =>
            {
                tracing::warn!(
                    "[start_chat_inner] Profile 应用失败 (attempt {}/{}): {}",
                    attempt + 1,
                    max_attempts,
                    e
                );
                if let Some((group, _)) = &route_choice {
                    state
                        .record_route_log(RouteLogEntry {
                            seq: 0,
                            kind: RouteLogKind::ApplyFailed,
                            group_id: group.id.clone(),
                            group_name: group.name.clone(),
                            strategy: group.strategy.clone(),
                            profile_id: chosen_profile_id.clone(),
                            profile_name: None,
                            session_id: Some(session_id.clone()),
                            engine: Some(format!("{:?}", engine)),
                            attempt,
                            error: Some(format!("{:?}", e)),
                            tried: tried_pairs.iter().map(|t| t.profile_id.clone()).collect(),
                            key_idx: current_route_selection.as_ref().and_then(|rs| rs.key_idx),
                            key_count: None,
                            ts_ms: 0,
                        })
                        .await;
                }
                continue;
            }
            Err(e) => return Err(e),
        };

        // spawn
        let mut registry = state.engine_registry.lock().await;
        match registry.start_session(Some(engine.clone()), &final_message, session_opts_for_this_attempt) {
            Ok(temp_id) => {
                // 成功：绑定会话亲和
                if let Some(ref pid) = chosen_profile_id {
                    state
                        .provider_router
                        .bind_affinity(&temp_id, pid, None)
                        .await;
                    tracing::info!(
                        "[start_chat_inner] 会话 {} 绑定 Profile {} (attempt {})",
                        temp_id,
                        pid,
                        attempt + 1
                    );
                    // 埋点：成功绑定
                    if let Some((group, _)) = &route_choice {
                        state
                            .record_route_log(RouteLogEntry {
                                seq: 0,
                                kind: RouteLogKind::Bound,
                                group_id: group.id.clone(),
                                group_name: group.name.clone(),
                                strategy: group.strategy.clone(),
                                profile_id: Some(pid.clone()),
                                profile_name: None,
                                session_id: Some(session_id.clone()),
                                engine: Some(format!("{:?}", engine)),
                                attempt,
                                error: None,
                                tried: tried_pairs.iter().map(|t| t.profile_id.clone()).collect(),
                                key_idx: current_route_selection.as_ref().and_then(|rs| rs.key_idx),
                                key_count: None,
                                ts_ms: 0,
                            })
                            .await;
                    }
                }
                final_session_id = Some(temp_id);
                break;
            }
            Err(e) if attempt + 1 < max_attempts
                && route_choice.is_some()
                && is_failoverable_spawn_err(&e, &route_choice.as_ref().unwrap().0) =>
            {
                // 切入点 B：spawn 级失败，切换到下一个 Profile
                tracing::warn!(
                    "[start_chat_inner] spawn 失败 (attempt {}/{}, 已尝试 {} 个 Profile): {}",
                    attempt + 1,
                    max_attempts,
                    tried_pairs.len(),
                    e
                );
                // 埋点：spawn 失败
                if let Some((group, _)) = &route_choice {
                    state
                        .record_route_log(RouteLogEntry {
                            seq: 0,
                            kind: RouteLogKind::SpawnFailed,
                            group_id: group.id.clone(),
                            group_name: group.name.clone(),
                            strategy: group.strategy.clone(),
                            profile_id: chosen_profile_id.clone(),
                            profile_name: None,
                            session_id: Some(session_id.clone()),
                            engine: Some(format!("{:?}", engine)),
                            attempt,
                            error: Some(format!("{:?}", e)),
                            tried: tried_pairs.iter().map(|t| t.profile_id.clone()).collect(),
                            key_idx: current_route_selection.as_ref().and_then(|rs| rs.key_idx),
                            key_count: None,
                            ts_ms: 0,
                        })
                        .await;
                }
                // 清理本回合的代理（防止端口泄漏）
                state.proxy_manager.stop_proxy(&session_id).await;
                continue;
            }
            Err(e) => return Err(e),
        }
    }

    final_session_id.ok_or_else(|| {
        AppError::ProcessError(
            "供应商分组内所有 Profile 均不可用，请检查端点配置后重试".to_string(),
        )
    })
}

pub async fn continue_chat_inner(
    session_id: String,
    message: String,
    options: ChatRequestOptions,
    state: &crate::AppState,
    callbacks: ChatCallbacks,
    app_paths: &AppPaths,
) -> Result<()> {
    tracing::info!(
        "[continue_chat_inner] 继续会话: {}, 附件数: {:?}",
        session_id,
        options.attachments.as_ref().map(|a| a.len())
    );

    let processed = if let (Some(dir), Some(atts)) = (&options.work_dir, &options.attachments) {
        if !atts.is_empty() {
            process_attachments(dir, atts)?
        } else {
            ProcessedAttachment {
                embedded_sections: Vec::new(),
                file_references: Vec::new(),
                image_data: Vec::new(),
                image_paths: Vec::new(),
            }
        }
    } else {
        ProcessedAttachment {
            embedded_sections: Vec::new(),
            file_references: Vec::new(),
            image_data: Vec::new(),
            image_paths: Vec::new(),
        }
    };

    let final_message = build_message_with_attachments(&message, &processed);

    let engine = options
        .engine_id
        .as_ref()
        .map(|id| EngineId::parse_any(id))
        .ok_or_else(|| AppError::ValidationError("必须提供有效的 engine_id".to_string()))?;

    tracing::info!("[continue_chat_inner] 使用引擎: {:?}", engine);

    // 统一 MCP 配置准备
    let enable_mcp = options.enable_mcp_tools.unwrap_or(false);
    let mcp_config: McpSessionConfig = if enable_mcp {
        if let Some(dir) = options.work_dir.as_deref().filter(|d| !d.trim().is_empty()) {
            let ask_route_session_id = options.context_id.as_deref().and_then(|id| {
                id.strip_prefix("session-")
                    .map(str::to_string)
                    .or_else(|| id.starts_with("dispatch-").then(|| id.to_string()))
            });
            launcher::prepare_mcp_config(McpConfigParams {
                engine_id: &engine,
                work_dir: dir,
                config_dir: &app_paths.config_dir,
                resource_dir: app_paths.resource_dir.as_deref(),
                app_root: PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap(),
                ask_listener: state.ask_listener.get().cloned(),
                ask_route_session_id,
                disabled_mcp_servers: options.disabled_mcp_servers.as_deref().unwrap_or(&[]),
            })?
        } else {
            McpSessionConfig::default()
        }
    } else {
        McpSessionConfig::default()
    };

    let engine_str = engine.as_str();
    let ctx_id = options.context_id.clone();
    // 批 4a（协议定稿，裁决方案 B4.a）：本轮 turnId——信封层标识，前端跨轮
    // 异步回调（interrupt 兜底定时器等）与后续幂等水位消费；旧前端忽略未知字段
    // 天然兼容。
    let turn_id = format!("turn-{}", uuid::Uuid::new_v4());
    let emit_ref = callbacks.emit_event.clone();
    let notify_ref = callbacks.notify_complete.clone();
    // 修复（2026-10-24，跨端跟随实测）：见闭包内注释——首事件补写 session_start
    let lifecycle_start_logged = std::sync::atomic::AtomicBool::new(false);
    let lifecycle_start_flag = std::sync::Arc::new(lifecycle_start_logged);
    let event_callback = move |event: AIEvent| {
        // 阶段 4 批次 4：dispatch 链路附加写入 session_events（影子，失败不阻断）。
        // 修复（2026-10-24，跨端跟随实测）：Claude 等 CLI 引擎不发 SessionStart 事件，
        // 真实会话在 lifecycle 中没有 start 记录——跨端跟随发现不了它、启动清 running
        // 与「会话已在运行中」仲裁也失真。改为：本请求首个事件到达时以事件的真实
        // session_id 补写 session_start（标志防重；发过 SessionStart 的引擎不双写）。
        {
            use std::sync::atomic::Ordering;
            let sid = event.session_id();
            if !sid.is_empty() && !lifecycle_start_flag.swap(true, Ordering::SeqCst) {
                append_session_event(
                    sid,
                    crate::services::session_state::SessionEventType::SessionStart,
                    None,
                    None,
                );
            }
        }
        // SessionStart/SessionEnd 的 session_id 即引擎会话 ID（conversation_id）。
        match &event {
            AIEvent::SessionStart(start) => {
                // session_start 已由闭包开头首事件补写覆盖（标志互斥），不再重复写
                let _ = &start.session_id;
            }
            AIEvent::SessionEnd(end) => {
                let reason = end.reason.as_ref().map(|r| match r {
                    crate::models::SessionEndReason::Completed => "completed".to_string(),
                    crate::models::SessionEndReason::Aborted => "aborted".to_string(),
                    crate::models::SessionEndReason::Error => "error".to_string(),
                });
                append_session_event(
                    &end.session_id,
                    crate::services::session_state::SessionEventType::SessionEnd,
                    reason.clone(),
                    None,
                );
                // --- hook: ai.session.end（会话结束）---
                // 数据 {sessionId, engineId, reason}；sessionId 为引擎真实会话 id。
                // 插件可做会话级清理 / 记录。
                let _ = crate::services::hook_registry::dispatch_hooks(
                    "ai.session.end",
                    serde_json::json!({
                        "sessionId": end.session_id,
                        "engineId": engine_str,
                        "reason": reason,
                    }),
                );
            }
            _ => {}
        }
        // 后端消息持久化（旁路，失败不阻断）：累加当前轮 + 轮末兜底归档。
        // context_id 随闭包捕获传入：轮次首事件按请求归属认领用户消息（B1.e）。
        crate::services::turn_persist::observe_ctx(&event, &engine_str, ctx_id.as_deref());
        // 事件到达时刻（epoch ms），供前端计算 TTFT 与生成速率（TPS）。
        // 仅给有流式时序意义的事件打戳，其余事件保持原序列化路径，不增加开销。
        let now_ms = || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        };
        // 为 session_start 事件注入 engineId，确保前端自动创建会话时绑定正确引擎；
        // 流式时序事件注入 receivedAtMs。本回调是所有引擎（claude / opencode / pi /
        // simple_ai / 插件引擎）的唯一汇聚点，在此打戳即覆盖全引擎，
        // 无需改各引擎代码或 event_parser。
        let enriched = match &event {
            AIEvent::SessionStart(_) => serde_json::to_value(&event).ok().map(|mut v| {
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("engineId".to_string(), serde_json::Value::String(engine_str.to_string()));
                    obj.insert("receivedAtMs".to_string(), serde_json::Value::from(now_ms()));
                }
                v
            }),
            AIEvent::SessionEnd(_) | AIEvent::CliInit(_) | AIEvent::Usage(_) | AIEvent::Token(_)
            | AIEvent::Thinking(_) | AIEvent::AssistantMessage(_) => serde_json::to_value(&event).ok().map(|mut v| {
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("receivedAtMs".to_string(), serde_json::Value::from(now_ms()));
                }
                v
            }),
            _ => None,
        };
        let event_json = if let Some(ref cid) = ctx_id {
            if let Some(ref enriched) = enriched {
                serde_json::json!({ "contextId": cid, "turnId": turn_id, "payload": enriched })
            } else {
                serde_json::json!({ "contextId": cid, "turnId": turn_id, "payload": event })
            }
        } else if let Some(ref enriched) = enriched {
            serde_json::json!({ "contextId": "main", "turnId": turn_id, "payload": enriched })
        } else {
            serde_json::json!({ "contextId": "main", "turnId": turn_id, "payload": event })
        };
        tracing::debug!(
            "[continue_chat_inner] 发送事件: {}",
            event_json.to_string().chars().take(200).collect::<String>()
        );
        emit_ref(event_json);
        if matches!(event, AIEvent::SessionEnd(_)) {
            notify_ref();
        }
    };

    let engine_str_for_session = engine.as_str();
    let ctx_id_for_session = options.context_id.clone();
    let emit_ref2 = callbacks.emit_event.clone();
    let session_id_update_callback = move |new_session_id: String| {
        let event_json = if let Some(ref cid) = ctx_id_for_session {
            serde_json::json!({ "contextId": cid, "payload": { "type": "session_start", "sessionId": new_session_id, "engineId": engine_str_for_session } })
        } else {
            serde_json::json!({ "contextId": "main", "payload": { "type": "session_start", "sessionId": new_session_id, "engineId": engine_str_for_session } })
        };
        emit_ref2(event_json);
    };

    let mut session_opts = SessionOptions::new(event_callback);
    session_opts.on_session_id_update = Some(Arc::new(session_id_update_callback));

    // 后端权威：续聊的用户消息在此落库（会话 ID 已知，且不依赖客户端在线）
    crate::services::turn_persist::record_user_message(
        &session_id,
        &message,
        options.client_message_id.as_deref(),
        options.assistant_message_id.as_deref(),
        options.device_id.as_deref(),
    );

    if let Some(ref dir) = options.work_dir {
        session_opts = session_opts.with_work_dir(dir.clone());
    }
    if let Some(ref prompt) = options.system_prompt {
        session_opts = session_opts.with_system_prompt(prompt.clone());
    }
    if let Some(ref prompt) = options.append_system_prompt {
        session_opts = session_opts.with_append_system_prompt(prompt.clone());
    }
    if let Some(ref id) = options.client_message_id {
        session_opts.client_message_id = Some(id.clone());
    }
    inject_client_context(&mut session_opts, &options, &engine.as_str());
    inject_memory_context(&mut session_opts, &engine.as_str(), &message);
    // 统一 MCP 注入
    launcher::inject_mcp_into_session_opts(&mut session_opts, &engine, &mcp_config);
    if let Some(ref dirs) = options.additional_dirs {
        session_opts.additional_dirs = dirs.clone();
    }
    if let Some(ref agent) = options.agent {
        session_opts = session_opts.with_agent(agent.clone());
    }
    if let Some(ref model) = options.model {
        session_opts = session_opts.with_model(model.clone());
    }
    if let Some(ref effort) = options.effort {
        session_opts = session_opts.with_effort(effort.clone());
    }
    if let Some(ref permission_mode) = options.permission_mode {
        session_opts = session_opts.with_permission_mode(permission_mode.clone());
    }
    if let Some(ref tools) = options.allowed_tools {
        if !tools.is_empty() {
            session_opts = session_opts.with_allowed_tools(tools.clone());
        }
    }
    if !processed.image_data.is_empty() {
        // 图片直通判定（同 start）：仅确定支持视觉的 Profile 才直通图块，否则走指向路径。
        if should_direct_send_image(state, options.model_profile_id.as_deref()) {
            let images: Vec<ImageAttachment> = processed
                .image_data
                .iter()
                .map(|img| ImageAttachment {
                    media_type: img.media_type.clone(),
                    data: img.data.clone(),
                })
                .collect();
            tracing::info!(
                "[continue_chat_inner] 传递 {} 张图片给引擎（stream-json 模式）",
                images.len()
            );
            session_opts = session_opts.with_image_attachments(images);
        } else {
            tracing::info!(
                "[continue_chat_inner] 模型不支持/未声明视觉，跳过图片直通（走落盘+指向路径），共 {} 张图",
                processed.image_data.len()
            );
        }
    }

    // ──────────────────────────────────────────────────────
    // 先杀掉本会话的旧 CLI 进程，再处理代理。
    // 仅对 CLI 类引擎（Claude/Simple AI/插件引擎）生效：它们每轮会 spawn 新进程,
    // 旧进程若有 in-flight 请求在等上游响应,代理端口被关闭时会收到
    // ConnectionRefused(见 99770ad8)。先 try_interrupt_all 杀旧进程,
    // 确保无 in-flight 请求后再安全切换代理。
    // ──────────────────────────────────────────────────────
    // SimpleAI 显式跳过:它的会话是单进程复用,中断走 watch::channel latch,
    // 一旦拨到 true 不可逆 —— 后续 continue 会在 run_chat_loop 首个检查点
    // 立即 SessionEnd 不输出任何内容(即"无法继续对话"根因)。
    // SimpleAI 的 continue 是复用同一会话追加消息,无需也不应先中断。
    // 注意:用户主动点"停止"走 interrupt_chat_inner,该路径仍会对 SimpleAI
    // 调 try_interrupt_all,本处只收窄 continue 路径,不影响主动停止。
    // ──────────────────────────────────────────────────────
    {
        let mut registry = state.engine_registry.lock().await;
        let is_resident = matches!(engine, EngineId::SimpleAI);
        if !is_resident {
            // B2.e（审计 3.3 错配可观测）：engineId 错配（scheduler 自动建/历史恢复
            // 缺 engineId/fork）时，此处 try_interrupt_all 会命中 SimpleAI 的不可逆
            // latch，误杀正在流式的会话。渐进路线先加告警不删兜底（裁决方案甲 2）：
            // 命中即 warn + 进度事件，错配频率可观测后再决定拆除方式。
            let mismatch = registry
                .get(&EngineId::SimpleAI)
                .map(|e| e.has_active_session(&session_id))
                .unwrap_or(false);
            if mismatch {
                tracing::warn!(
                    "[continue_chat_inner] engineId 错配：engine={:?} 但 SimpleAI 会话 {} 正在运行，续聊前置中断兜底将中断它",
                    engine,
                    session_id
                );
                let ctx = options
                    .context_id
                    .clone()
                    .unwrap_or_else(|| "main".to_string());
                let warn_ev = AIEvent::Progress(crate::models::ai_event::ProgressEvent::new(
                    &session_id,
                    "⚠️ 检测到引擎标识错配，续聊前置中断可能误杀进行中的会话（已记录）",
                ));
                (callbacks.emit_event)(serde_json::json!({
                    "contextId": ctx,
                    "payload": warn_ev,
                }));
            }
            registry.try_interrupt_all(&session_id);
        }
    }

    // ──────────────────────────────────────────────────────
    // 供应商分组路由（切入 continue 路径）
    //
    // continue_chat_inner 在续聊时与 start_chat_inner 保持同样的选路能力：
    //   - 有显式 model_profile_id（用户指定 Profile）→ 用该 Profile；
    //   - 否则若激活了分组 → 分组路由：
    //       · 会话亲和表命中（首条曾绑定）→ 复用同一 Profile（同会话跨轮稳定）；
    //       · 否则按策略 select_initial 选首个；
    //   - 否则回退官方（apply_model_profile_options 传 None 原样返回）。
    //
    // 续聊不做 failover loop（P1 切入点在 start 路径已实现），但由于会话亲和，
    // 续聊与首条保持在同一个 Profile，首条的高可用能力即可覆盖整条会话链路。
    // ──────────────────────────────────────────────────────
    let route_choice = resolve_active_provider_group(state, options.provider_group_id.as_deref()).await;
    // 与 start_chat_inner 的判定优先级一致：profile_mode 显式指定优先，
    // 向前兼容（profile_mode=None）时 model_profile_id 优先于分组。
    // 返回值包含 (profile_id, Option<key_idx>)，用于日志记录 Key 级信息。
    let chosen_profile: Option<(String, Option<usize>)> = resolve_profile_id_for_request(
        options.profile_mode,
        options.model_profile_id.as_deref(),
        state,
        &route_choice,
        &session_id,
    )
    .await;
    let chosen_profile_id: Option<String> = chosen_profile.as_ref().map(|(pid, _)| pid.clone());
    let continue_key_idx: Option<usize> = chosen_profile.as_ref().and_then(|(_, ki)| *ki);
    if let Some((group, profiles)) = &route_choice {
        if let Some(ref pid) = chosen_profile_id {
            // 记录续聊轮的选择日志（InitialSelect / Bound），供路由日志面板追踪。
            let kind = if attempt_log_dedup(state, &session_id).await {
                RouteLogKind::Bound
            } else {
                RouteLogKind::InitialSelect
            };
            state
                .record_route_log(RouteLogEntry {
                    seq: 0,
                    kind,
                    group_id: group.id.clone(),
                    group_name: group.name.clone(),
                    strategy: group.strategy.clone(),
                    profile_id: Some(pid.clone()),
                    profile_name: profiles
                        .iter()
                        .find(|p| &p.id == pid).map(|p| p.name.clone())
                        .or_else(|| Some(pid.clone())),
                    session_id: Some(session_id.clone()),
                    engine: Some(format!("{:?}", engine)),
                    attempt: 0,
                    error: None,
                    tried: vec![],
                    key_idx: continue_key_idx,
                    key_count: None,
                    ts_ms: 0,
                })
                .await;
        }
    } else if options.profile_mode == Some(ProfileMode::Group) {
        // 用户显式选「分组路由」但无激活分组：记录日志并回退官方（无 group 可用）。
        record_official_fallback(state, None, &engine, &session_id).await;
    }

    session_opts = apply_model_profile_options(
        session_opts,
        chosen_profile_id.as_ref(),
        &engine,
        state,
        "continue_chat_inner",
        &session_id,
    )
    .await?;

    let mut registry = state.engine_registry.lock().await;

    // 按指定引擎续接会话
    match registry.continue_session(engine.clone(), &session_id, &final_message, session_opts.clone()) {
        Ok(()) => Ok(()),
        Err(primary_err) => {
            // 兜底：指定引擎续接失败时，遍历所有引擎尝试（与 try_interrupt_all 模式一致）
            tracing::warn!(
                "[continue_chat_inner] 指定引擎 {:?} 续接失败，尝试遍历所有引擎: {}",
                engine,
                primary_err
            );
            if registry.try_continue_all(&engine, &session_id, &final_message, session_opts) {
                Ok(())
            } else {
                Err(primary_err)
            }
        }
    }
}

pub async fn interrupt_chat_inner(
    session_id: String,
    engine_id: Option<String>,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[interrupt_chat_inner] 中断会话: {} (engine_id hint: {:?})",
        session_id,
        engine_id
    );
    let engine = engine_id.as_ref().map(|id| EngineId::parse_any(id));
    let mut registry = state.engine_registry.lock().await;

    // 优先按前端给出的 engine_id 路由;失败时回退遍历所有引擎.
    //
    // 背景: per-session 多引擎改造后,前端 metadata.engineId 与后端实际启动会话所用
    // 引擎在边角路径(scheduler 自动创建、history 恢复缺失 engineId、fork)下可能错配.
    // 早期实现仅在 engine_id == None 时才走 try_interrupt_all,导致错配场景下中断
    // 直接报错,前端吞错后 UI 假装已停,但进程实际仍在运行.此处增加兜底:
    //   1. 指定的引擎能找到 session    -> 命中,直接成功
    //   2. 指定的引擎找不到/未注册     -> 降级到 try_interrupt_all,日志记录
    //   3. 所有引擎都找不到             -> 返回 "未找到会话"
    if let Some(engine) = engine {
        match registry.interrupt(&engine, &session_id) {
            Ok(()) => {}
            Err(primary_err) => {
                tracing::warn!(
                    "[interrupt_chat_inner] 指定引擎 {} 中断失败 ({}), 回退到全引擎兜底",
                    engine,
                    primary_err
                );
                if !registry.try_interrupt_all(&session_id) {
                    return Err(AppError::ProcessError(format!(
                        "未找到会话: {} (尝试引擎 {} 失败且全引擎兜底未命中: {})",
                        session_id, engine, primary_err
                    )));
                }
                tracing::info!(
                    "[interrupt_chat_inner] 通过全引擎兜底成功中断 session: {}",
                    session_id
                );
            }
        }
    } else if !registry.try_interrupt_all(&session_id) {
        return Err(AppError::ProcessError(format!(
            "未找到会话: {}",
            session_id
        )));
    }
    // B2.h（审计 3.10）：晚到 stop——对已自然结束的会话，kill 死 PID 也被当
    // 成功（taskkill 非零仍视为已处理），此前无条件补写 aborted 会把事件日志
    // 里的 completed 改写成 aborted。先查权威状态，非 running 不补写。
    let already_ended = crate::commands::session_state_commands::session_get_status_inner(
        session_id.clone(),
    )
    .map(|s| !s.running)
    .unwrap_or(false);
    if already_ended {
        tracing::info!(
            "[interrupt_chat_inner] 会话已结束，跳过 aborted 补写（晚到 stop 不覆盖 completed）: {}",
            session_id
        );
        return Ok(());
    }
    // 阶段 4 批次 4：中断成功 → 写 session_end(reason=aborted)（影子写入，失败不阻断）
    append_session_event(
        &session_id,
        crate::services::session_state::SessionEventType::SessionEnd,
        Some("aborted".to_string()),
        None,
    );
    tracing::info!("[interrupt_chat_inner] 会话已中断: {}", session_id);
    Ok(())
}

// ============================================================================
// Tauri Commands - 聊天
// ============================================================================

/// 将 chat 事件包装为 WS envelope 后广播。
///
/// 前端 HTTP 传输层（httpTransport）按顶层 `event` 字段路由事件，
/// 未包 envelope 的裸事件会被 Web 客户端静默丢弃 —— 桌面端发起的会话
/// 在手机/浏览器端将完全看不到流式输出。格式与 `web::api::chat::dual_emit`
/// 的 WebSocket 分支保持一致。
fn broadcast_chat_event(tx: &crate::web::EventBroadcaster, event: &serde_json::Value) {
    let ws_msg = serde_json::json!({
        "event": "chat-event",
        "payload": event,
    });
    let _ = tx.send(ws_msg.to_string());
}

fn wrap_session_routed_event(session_id: &str, payload: serde_json::Value) -> serde_json::Value {
    if session_id.trim().is_empty() {
        payload
    } else {
        serde_json::json!({
            "contextId": format!("session-{}", session_id),
            "payload": payload,
        })
    }
}

// ============================================================================
// 阶段 4 批次 4：dispatch 链路附加 session_events 写入（影子运行）
// ============================================================================

/// 后端内部路径的设备标识（dispatch 链路由后端自身触发，无前端 deviceId）
const SESSION_EVENT_DEVICE_ID: &str = "core";

/// 追加一条 session_state 事件（影子写入；失败仅告警不阻断主流程）。
///
/// 依据 `07-阶段4实施方案.md` 批次 4：`router_dispatch_stream` start/continue 时
/// 写 `session_start`，session_end 时写 `session_end`（带 reason）。旧业务路径零改动，
/// 事件日志仅作后端权威状态的输入，不参与引擎控制流。
pub fn append_session_event(
    conversation_id: &str,
    event_type: crate::services::session_state::SessionEventType,
    reason: Option<String>,
    error_message: Option<String>,
) {
    if conversation_id.trim().is_empty() {
        return
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(|_| 0);
    let event = crate::services::session_state::SessionEventEntry {
        id: format!(
            "core-{}-{}",
            event_type.as_str(),
            uuid::Uuid::new_v4()
        ),
        conversation_id: conversation_id.to_string(),
        event_type,
        timestamp: ts,
        device_id: SESSION_EVENT_DEVICE_ID.to_string(),
        seq: 0, // 占位；由底层 next_seq 分配
        reason,
        error_message,
    };
    // seq 分配与写入封装在命令层 inner（next_seq + append_event 事务一致）
    let _ = crate::commands::session_state_commands::session_event_append_with_seq_inner(&event);
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCardResponse {
    #[serde(default)]
    pub result: serde_json::Value,
    #[serde(default)]
    pub declined: bool,
}

/// 注册待回答问题
///
/// 当收到 ask_user_question 工具调用时调用此函数
pub fn register_pending_question(
    session_id: String,
    call_id: String,
    header: String,
    multi_select: bool,
    options: Vec<QuestionOption>,
    allow_custom_input: bool,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[register_pending_question] 注册问题: session={}, call={}, header={}",
        session_id,
        call_id,
        header
    );

    let question = PendingQuestion {
        call_id: call_id.clone(),
        session_id,
        questions: vec![crate::state::QuestionItem {
            question: header.clone(),
            header,
            multi_select,
            options,
            allow_custom_input,
        }],
        status: QuestionStatus::Pending,
    };

    let mut pending = state
        .pending_questions
        .lock()
        .map_err(|e| AppError::Unknown(e.to_string()))?;
    pending.insert(call_id, question);

    Ok(())
}

/// 回答问题
///
/// 用户提交答案后调用此函数。会做两件事：
///   1. 取出 ask_listener 注册的 oneshot::Sender，触发同回合 tool_result 回填
///   2. emit `question_answered` 让前端把卡片切到已答态
pub async fn answer_question(
    session_id: String,
    call_id: String,
    answer: QuestionAnswer,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[answer_question] 回答问题: session={}, call={}, sub_answers={}, declined={}",
        session_id,
        call_id,
        answer.answers.len(),
        answer.declined,
    );

    // 1. 取出 ask_listener 注册的 oneshot::Sender，把答案推回 MCP companion。
    //    如果没有 sender（旧路径未走 MCP），则降级为只做事件广播。
    if let Some(entry) = state.take_ask_answer_sender(&call_id) {
        let outcome = crate::services::ask_listener::build_outcome_for_multiple_answers(
            &entry,
            answer.answers.clone(),
            answer.declined,
        );
        if entry.sender.send(outcome).is_err() {
            tracing::warn!("[answer_question] oneshot 接收端已关闭: {}", call_id);
        }
    } else {
        tracing::debug!(
            "[answer_question] 无 ask_listener sender，按 legacy 路径处理: {}",
            call_id
        );
        // legacy 路径：无 ask_listener 引擎，问题回答走通用流程
        tracing::debug!(
            "[answer_question] legacy 路径下无引擎可提交答案: {}",
            call_id
        );
    }

    // 2. 清理 pending_questions（ask_listener 也会清理，这里做幂等）
    {
        let mut pending = state
            .pending_questions
            .lock()
            .map_err(|e| AppError::Unknown(e.to_string()))?;
        pending.remove(&call_id);
    }

    // 3. emit `question_answered`，前端把卡片切到 answered
    let first = answer.answers.first().cloned().unwrap_or_default();
    let event = serde_json::json!({
        "type": "question_answered",
        "sessionId": session_id,
        "questionId": call_id,
        "callId": call_id,  // 兼容字段
        "answers": answer.answers,
        "declined": answer.declined,
        // 兼容字段：旧 answer 单题摘要
        "answer": {
            "selected": first.selected,
            "customInput": first.custom_input,
        },
    });

    let routed_event = wrap_session_routed_event(&session_id, event);

    // Dual emission: also broadcast to WebSocket clients
    broadcast_chat_event(&state.event_broadcast, &routed_event);

    tracing::info!("[answer_question] 答案已提交，事件已发送");

    Ok(())
}

/// 回答插件交互卡片。
///
/// 取出 ask_listener 注册的 oneshot::Sender，将结果回填给插件 MCP server，
/// 再广播 `plugin_card_answered` 让前端卡片切换到已处理状态。
pub async fn respond_plugin_card(
    session_id: String,
    interaction_id: String,
    response: PluginCardResponse,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[respond_plugin_card] 回答插件卡片: session={}, interaction={}, declined={}",
        session_id,
        interaction_id,
        response.declined,
    );

    {
        let mut pending = state
            .pending_plugin_cards
            .lock()
            .map_err(|e| AppError::Unknown(e.to_string()))?;
        if let Some(card) = pending.get(&interaction_id) {
            if card.session_id != session_id {
                return Err(AppError::ValidationError(format!(
                    "session_id mismatch: expected {}, got {}",
                    card.session_id, session_id
                )));
            }
        }
        pending.remove(&interaction_id);
    }

    let result = response.result.clone();
    let outcome = if response.declined {
        crate::services::ask_listener::PluginCardOutcome::declined()
    } else {
        crate::services::ask_listener::PluginCardOutcome::answer(result.clone())
    };
    if let Some(entry) = state.take_plugin_card_answer_sender(&interaction_id) {
        if entry.sender.send(outcome).is_err() {
            tracing::warn!(
                "[respond_plugin_card] oneshot 接收端已关闭: {}",
                interaction_id
            );
        }
    } else {
        tracing::debug!(
            "[respond_plugin_card] 无 plugin card sender，按事件广播处理: {}",
            interaction_id
        );
    }

    let event = serde_json::json!({
        "type": "plugin_card_answered",
        "sessionId": session_id,
        "interactionId": interaction_id,
        "declined": response.declined,
        "result": result,
    });
    let routed_event = wrap_session_routed_event(&session_id, event);
    broadcast_chat_event(&state.event_broadcast, &routed_event);

    Ok(())
}

/// 获取待回答问题列表
pub fn get_pending_questions(
    session_id: Option<String>,
    state: &crate::AppState,
) -> Result<Vec<PendingQuestion>> {
    let pending = state
        .pending_questions
        .lock()
        .map_err(|e| AppError::Unknown(e.to_string()))?;

    let questions: Vec<PendingQuestion> = pending
        .values()
        .filter(|q| {
            if let Some(ref sid) = session_id {
                &q.session_id == sid
            } else {
                true
            }
        })
        .filter(|q| matches!(q.status, QuestionStatus::Pending))
        .cloned()
        .collect();

    Ok(questions)
}

/// 清除已回答的问题
pub fn clear_answered_questions(state: &crate::AppState) -> Result<usize> {
    let mut pending = state
        .pending_questions
        .lock()
        .map_err(|e| AppError::Unknown(e.to_string()))?;

    let initial_count = pending.len();
    pending.retain(|_, q| matches!(q.status, QuestionStatus::Pending));
    let removed = initial_count - pending.len();

    tracing::info!("[clear_answered_questions] 清除了 {} 个已回答问题", removed);

    Ok(removed)
}

// ============================================================================
// PlanMode 相关命令
// ============================================================================

use crate::models::PlanApprovalResultEvent;
use crate::state::{PendingPlan, PlanApprovalStatus};

/// 注册待审批计划
///
/// 当收到 plan_approval_request 事件时调用此函数
pub fn register_pending_plan(
    session_id: String,
    plan_id: String,
    title: Option<String>,
    description: Option<String>,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[register_pending_plan] 注册计划: session={}, plan={}, title={:?}",
        session_id,
        plan_id,
        title
    );

    let plan = PendingPlan {
        plan_id: plan_id.clone(),
        session_id,
        title,
        description,
        status: PlanApprovalStatus::Pending,
        feedback: None,
    };

    let mut pending = state
        .pending_plans
        .lock()
        .map_err(|e| AppError::Unknown(e.to_string()))?;
    pending.insert(plan_id, plan);

    Ok(())
}

/// 批准计划
///
/// 用户批准计划后调用此函数
pub async fn approve_plan(
    session_id: String,
    plan_id: String,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[approve_plan] 批准计划: session={}, plan={}",
        session_id,
        plan_id
    );

    // 更新计划状态并移除已处理的条目（避免内存泄漏）
    {
        let mut pending = state
            .pending_plans
            .lock()
            .map_err(|e| AppError::Unknown(e.to_string()))?;

        if pending.remove(&plan_id).is_some() {
            tracing::info!("[approve_plan] 已移除待处理计划: {}", plan_id);
        } else {
            tracing::warn!("[approve_plan] 计划不存在: {}", plan_id);
        }
    }

    // 发送事件通知前端计划已批准
    let event = PlanApprovalResultEvent::new(&session_id, &plan_id, true);

    // B3（审计 1.3）：此前硬编码 contextId="main"，前端路由必丢（本端靠乐观
    // 更新掩盖，另一端的审批卡永远停在待处理态）。改按引擎 conversationId
    // 寻址，前端按 conversationId 反查投递到发起会话。
    let payload = wrap_session_routed_event(&session_id, serde_json::json!(event));

    // Dual emission: also broadcast to WebSocket clients
    broadcast_chat_event(&state.event_broadcast, &payload);

    tracing::info!("[approve_plan] 计划已批准，事件已发送");

    Ok(())
}

/// 拒绝计划
///
/// 用户拒绝计划后调用此函数
pub async fn reject_plan(
    session_id: String,
    plan_id: String,
    feedback: Option<String>,
    state: &crate::AppState,
) -> Result<()> {
    tracing::info!(
        "[reject_plan] 拒绝计划: session={}, plan={}, feedback={:?}",
        session_id,
        plan_id,
        feedback
    );

    // 更新计划状态并移除已处理的条目（避免内存泄漏）
    {
        let mut pending = state
            .pending_plans
            .lock()
            .map_err(|e| AppError::Unknown(e.to_string()))?;

        if pending.remove(&plan_id).is_some() {
            tracing::info!("[reject_plan] 已移除待处理计划: {}", plan_id);
        } else {
            tracing::warn!("[reject_plan] 计划不存在: {}", plan_id);
        }
    }

    // 发送事件通知前端计划已拒绝
    let event = PlanApprovalResultEvent::new(&session_id, &plan_id, false)
        .with_feedback(feedback.unwrap_or_default());

    // B3（审计 1.3）：同 approve_plan——去硬编码 main，按 conversationId 寻址
    let payload = wrap_session_routed_event(&session_id, serde_json::json!(event));

    // Dual emission: also broadcast to WebSocket clients
    broadcast_chat_event(&state.event_broadcast, &payload);

    tracing::info!("[reject_plan] 计划已拒绝，事件已发送");

    Ok(())
}

/// 获取待审批计划列表
pub fn get_pending_plans(
    session_id: Option<String>,
    state: &crate::AppState,
) -> Result<Vec<PendingPlan>> {
    let pending = state
        .pending_plans
        .lock()
        .map_err(|e| AppError::Unknown(e.to_string()))?;

    let plans: Vec<PendingPlan> = pending
        .values()
        .filter(|p| {
            if let Some(ref sid) = session_id {
                &p.session_id == sid
            } else {
                true
            }
        })
        .filter(|p| matches!(p.status, PlanApprovalStatus::Pending))
        .cloned()
        .collect();

    Ok(plans)
}

/// 清除已处理的计划
pub fn clear_processed_plans(state: &crate::AppState) -> Result<usize> {
    let mut pending = state
        .pending_plans
        .lock()
        .map_err(|e| AppError::Unknown(e.to_string()))?;

    let initial_count = pending.len();
    pending.retain(|_, p| matches!(p.status, PlanApprovalStatus::Pending));
    let removed = initial_count - pending.len();

    tracing::info!("[clear_processed_plans] 清除了 {} 个已处理计划", removed);

    Ok(removed)
}

// ============================================================================
// stdin 输入相关命令
// ============================================================================

/// 向会话发送输入
///
/// 通过 stdin 向运行中的会话发送输入数据
pub async fn send_input(
    session_id: String,
    input: String,
    state: &crate::AppState,
) -> Result<bool> {
    tracing::info!(
        "[send_input] 向会话 {} 发送输入: {} bytes",
        session_id,
        input.len()
    );

    let mut registry = state.engine_registry.lock().await;
    registry.send_input(&session_id, &input)
}

#[cfg(test)]
mod route_failover_tests {
    use super::*;
    use crate::models::config::{
        FailoverPattern, GroupMember, ProviderGroup, RouteStrategy,
    };

    fn group_with_defaults(members: Vec<GroupMember>) -> ProviderGroup {
        ProviderGroup {
            id: "g".into(),
            name: "g".into(),
            strategy: RouteStrategy::Failover,
            members,
            failover_on: vec![],
            first_token_timeout_secs: None,
            max_failover_attempts: 3,
            active: true,
            default_model: None,
            target_engines: vec![],
            description: None,
            category: None,
        }
    }

    // === extract_http_status ===

    #[test]
    fn extract_status_4xx_5xx() {
        assert_eq!(extract_http_status("error 401 unauthorized"), Some(401));
        assert_eq!(extract_http_status("HTTP 502 bad gateway"), Some(502));
        assert_eq!(extract_http_status("got 429 too many requests"), Some(429));
    }

    #[test]
    fn extract_status_skips_port_numbers() {
        // "8080" 是 4 位，不应被抓为状态码
        assert_eq!(extract_http_status("port 8080 connection refused"), None);
        // "808" 虽是 3 位但 8 开头不在 4xx/5xx 段
        assert_eq!(extract_http_status("binding 808 failed"), None);
    }

    #[test]
    fn extract_status_digit_boundary() {
        // 前后须为非数字边界
        assert_eq!(extract_http_status("port 5000 err"), None); // 500 后有 0，是 5000
        assert_eq!(extract_http_status("code=403"), Some(403));
    }

    // === is_failoverable_spawn_err ===

    #[test]
    fn failover_on_401_with_default_patterns() {
        let g = group_with_defaults(vec![GroupMember {
            profile_id: "p".into(),
            priority: 0,
            weight: 1,
            keys: None,
            key_strategy: RouteStrategy::RoundRobin,
            key_weights: None,
        }]);
        let err = AppError::ProcessError("请求失败 401 Unauthorized".into());
        assert!(is_failoverable_spawn_err(&err, &g));
    }

    #[test]
    fn failover_on_connection_refused() {
        let g = group_with_defaults(vec![GroupMember {
            profile_id: "p".into(),
            priority: 0,
            weight: 1,
            keys: None,
            key_strategy: RouteStrategy::RoundRobin,
            key_weights: None,
        }]);
        let err = AppError::ProcessError("启动 Claude 进程失败: Connection refused".into());
        assert!(is_failoverable_spawn_err(&err, &g));
    }

    #[test]
    fn no_failover_on_hard_error_command_too_long() {
        let g = group_with_defaults(vec![GroupMember {
            profile_id: "p".into(),
            priority: 0,
            weight: 1,
            keys: None,
            key_strategy: RouteStrategy::RoundRobin,
            key_weights: None,
        }]);
        let err = AppError::ProcessError("命令行参数总长度超过 32767 字符".into());
        assert!(!is_failoverable_spawn_err(&err, &g));
    }

    #[test]
    fn no_failover_on_session_exists() {
        let g = group_with_defaults(vec![GroupMember {
            profile_id: "p".into(),
            priority: 0,
            weight: 1,
            keys: None,
            key_strategy: RouteStrategy::RoundRobin,
            key_weights: None,
        }]);
        let err = AppError::ProcessError("session 已存在".into());
        assert!(!is_failoverable_spawn_err(&err, &g));
    }

    #[test]
    fn custom_failover_patterns_respected() {
        // 用户自定义只匹配 "api key invalid" stderr 模式
        let g = ProviderGroup {
            failover_on: vec![FailoverPattern::StderrContains {
                pattern: "api key invalid".into(),
            }],
            ..group_with_defaults(vec![GroupMember {
                profile_id: "p".into(),
                priority: 0,
                weight: 1,
                keys: None,
                key_strategy: RouteStrategy::RoundRobin,
                key_weights: None,
            }])
        };
        // 命中自定义模式
        assert!(is_failoverable_spawn_err(
            &AppError::ProcessError("Error: API KEY INVALID".into()),
            &g
        ));
        // 不在自定义模式里 → 即使是 401 也不 failover（用户显式限定模式集）
        assert!(!is_failoverable_spawn_err(
            &AppError::ProcessError("401 unauthorized".into()),
            &g
        ));
    }

    // === resolve_profile_target（ProfileMode 三态决策，PRD B1-B5） ===

    #[test]
    fn b1_official_forces_official_even_with_active_group_and_profile() {
        // B1: profile_mode=Official + 激活分组 + 有 model_profile_id → 强制官方
        let target = resolve_profile_target(
            Some(ProfileMode::Official),
            Some("pid-A"),
            true, // 有激活分组
        );
        assert_eq!(target, ResolvedTarget::Official);
    }

    #[test]
    fn b2_group_without_active_group_falls_back_to_global_active() {
        // B2: profile_mode=Group + 无激活分组 → 回退全局 active Profile
        let target = resolve_profile_target(Some(ProfileMode::Group), None, false);
        assert_eq!(target, ResolvedTarget::GlobalActive);
    }

    #[test]
    fn b3_missing_mode_with_model_profile_id_prefers_profile_over_group() {
        // B3: profile_mode=None + model_profile_id=A + 激活分组 → 用 A（向前兼容显式 Profile）
        let target = resolve_profile_target(None, Some("pid-A"), true);
        assert_eq!(target, ResolvedTarget::ExplicitProfile("pid-A".into()));
    }

    #[test]
    fn b4_missing_mode_without_profile_uses_group() {
        // B4: profile_mode=None + 无 model_profile_id + 激活分组 → 走分组
        let target = resolve_profile_target(None, None, true);
        assert_eq!(target, ResolvedTarget::Group);
    }

    #[test]
    fn b5_profile_mode_profile_with_model_profile_id_uses_that_profile() {
        // B5: profile_mode=Profile + model_profile_id=A → 用 A
        let target = resolve_profile_target(Some(ProfileMode::Profile), Some("pid-A"), true);
        assert_eq!(target, ResolvedTarget::ExplicitProfile("pid-A".into()));
    }

    #[test]
    fn group_mode_ignores_model_profile_id() {
        // 契约保护：profile_mode=Group + model_profile_id=A → 忽略 A，走分组
        let target = resolve_profile_target(Some(ProfileMode::Group), Some("pid-A"), true);
        assert_eq!(target, ResolvedTarget::Group);
    }

    #[test]
    fn missing_mode_without_profile_without_group_uses_global_active() {
        // profile_mode=None + 无 model_profile_id + 无激活分组 → 回退全局 active
        let target = resolve_profile_target(None, None, false);
        assert_eq!(target, ResolvedTarget::GlobalActive);
    }
}

