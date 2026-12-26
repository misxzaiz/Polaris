//! Polaris Link v1 端点（Desktop `polaris-web` / Tauri Web 兼容层，W2-D1）：
//! - `POST /api/link/pair-code`：需管理员鉴权，生成 6 位 10 分钟一次性配对码
//! - `POST /api/link/pair`：免鉴权（IP 限速），用 6 位码换发 64-hex 高熵 Link Bearer（落盘仅存 sha256 哈希）
//! - `GET /api/link/devices` / `DELETE /api/link/devices/{id}`：管理与吊销已配对设备
//! - `/api/companion/*`：Companion v0.2 兼容接口（含 `X-Polaris-Companion: 0.2.0` 头），
//!   路径严格限制在已注册 `workspaces[]` 根白名单内
//! - `/api/phone-link/*`：反向手机信令通道（Phone 主动外连轮询 + 显式授权 consent + 结果回传）

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::services::data_root::data_root;
use crate::web::auth as web_auth;
use crate::web::rate_limit;
use crate::AppState;

const COMPANION_VERSION: &str = "0.2.0";
const PAIR_CODE_TTL: Duration = Duration::from_secs(600);
const MAX_READ_BYTES: usize = 512 * 1024;
const MAX_EXEC_OUTPUT: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedDevice {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub token_hash: String,
    pub created_at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LinkedDevicesFile {
    version: u32,
    devices: Vec<LinkedDevice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneEndpointState {
    device_id: String,
    name: String,
    kind: String,
    consented: bool,
    capabilities: Vec<String>,
    last_seen_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingPhoneCommand {
    command_id: String,
    action: String,
    payload: Value,
}

#[derive(Default)]
struct LinkRuntime {
    pair_codes: HashMap<String, Instant>,
    phones: HashMap<String, PhoneEndpointState>,
    outbox: HashMap<String, Vec<PendingPhoneCommand>>,
    pending_results: HashMap<String, tokio::sync::oneshot::Sender<Value>>,
}

static LINK_RUNTIME: OnceLock<Mutex<LinkRuntime>> = OnceLock::new();

fn lock_runtime() -> MutexGuard<'static, LinkRuntime> {
    let m = LINK_RUNTIME.get_or_init(|| Mutex::new(LinkRuntime::default()));
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn devices_file_path() -> PathBuf {
    data_root().root().join("link-devices.json")
}

fn load_devices() -> Vec<LinkedDevice> {
    let path = devices_file_path();
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<LinkedDevicesFile>(&raw)
        .map(|f| f.devices)
        .unwrap_or_default()
}

fn save_devices(devices: &[LinkedDevice]) -> std::io::Result<()> {
    let path = devices_file_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(&LinkedDevicesFile {
        version: 1,
        devices: devices.to_vec(),
    })
    .unwrap_or_else(|_| "{}".to_string());
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

/// 校验请求是否持有合法 Link Bearer（用于 `/api/companion/*`、`/api/phone-link/*` 与中间件复用）
pub fn verify_link_bearer(token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let digest = web_auth::sha256_hex(token);
    load_devices()
        .iter()
        .any(|d| subtle::ConstantTimeEq::ct_eq(d.token_hash.as_bytes(), digest.as_bytes()).into())
}

pub(crate) fn authorized_link_or_web(state: &AppState, headers: &HeaderMap) -> bool {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(web_auth::parse_bearer_token);

    if let Some(t) = bearer {
        if verify_link_bearer(t) {
            return true;
        }
    }

    let configured = state
        .clone_config_web()
        .ok()
        .and_then(|c| web_auth::normalize_configured_token(c.web.token));
    match configured {
        None => true,
        Some(raw) => bearer.is_some_and(|t| web_auth::verify_bearer_credential(t, &raw)),
    }
}

fn companion_json(status: StatusCode, val: Value) -> Response {
    let mut res = (status, Json(val)).into_response();
    res.headers_mut().insert(
        header::HeaderName::from_static("x-polaris-companion"),
        HeaderValue::from_static(COMPANION_VERSION),
    );
    res
}

fn collect_workspace_roots(state: &AppState) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(cfg) = state.clone_config_web() {
        for ws in &cfg.workspaces {
            let p = PathBuf::from(&ws.path);
            if let Ok(c) = std::fs::canonicalize(&p) {
                roots.push(c);
            } else if p.exists() {
                roots.push(p);
            }
        }
    }
    if roots.is_empty() {
        if let Ok(cwd) = std::env::current_dir() {
            roots.push(std::fs::canonicalize(&cwd).unwrap_or(cwd));
        }
    }
    roots
}

fn resolve_inside_roots(state: &AppState, raw: Option<&str>) -> Result<PathBuf, Box<Response>> {
    let roots = collect_workspace_roots(state);
    let candidate = match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => {
            let pb = PathBuf::from(p);
            if pb.is_absolute() {
                pb
            } else {
                roots[0].join(pb)
            }
        }
        None => roots[0].clone(),
    };

    // 拒绝显式 `..` 段穿越
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(Box::new(companion_json(
            StatusCode::FORBIDDEN,
            json!({ "error": "Path traversal rejected" }),
        )));
    }

    let check_target = if candidate.exists() {
        std::fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone())
    } else if let Some(parent) = candidate.parent() {
        if parent.exists() {
            let cp = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
            cp.join(candidate.file_name().unwrap_or_default())
        } else {
            candidate.clone()
        }
    } else {
        candidate.clone()
    };

    let allowed = roots.iter().any(|r| check_target.starts_with(r));
    if !allowed {
        return Err(Box::new(companion_json(
            StatusCode::FORBIDDEN,
            json!({ "error": "Path outside registered workspaces" }),
        )));
    }
    Ok(candidate)
}

fn host_info(state: &AppState) -> Value {
    let roots: Vec<String> = collect_workspace_roots(state)
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    json!({
        "name": "Polaris Desktop",
        "os": std::env::consts::OS,
        "version": COMPANION_VERSION,
        "hostType": "desktop",
        "shell": if cfg!(windows) { "powershell" } else { "sh" },
        "caps": {
            "exec": true,
            "read": true,
            "write": true,
            "edit": true,
            "search": false,
            "git": true,
            "jobs": false,
            "screenshot": false,
            "gui": false
        },
        "roots": roots
    })
}

/// `POST /api/link/pair-code` — 生成 6 位一次性配对码（受 `api_auth` 保护）
pub async fn handle_create_pair_code() -> Response {
    let now = Instant::now();
    let code_num = (uuid::Uuid::new_v4().as_u128() % 900_000) + 100_000;
    let code = format!("{:06}", code_num);
    {
        let mut rt = lock_runtime();
        rt.pair_codes.retain(|_, exp| *exp > now);
        rt.pair_codes.insert(code.clone(), now + PAIR_CODE_TTL);
    }
    companion_json(
        StatusCode::OK,
        json!({ "ok": true, "code": code, "expiresIn": PAIR_CODE_TTL.as_secs() }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub code: String,
    pub device_name: Option<String>,
    pub platform: Option<String>,
}

/// `POST /api/link/pair` — 6 位一次性配对码换发 64-hex Link Bearer（免鉴权、限速）
pub async fn handle_pair_exchange(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PairRequest>,
) -> Response {
    let rl_key = rate_limit::rate_limit_key(
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
        None,
    );
    if let Err(wait_secs) = rate_limit::check_login_allowed(&rl_key) {
        return companion_json(
            StatusCode::TOO_MANY_REQUESTS,
            json!({ "ok": false, "error": format!("Too many attempts, retry in {}s", wait_secs) }),
        );
    }

    let code = req.code.trim();
    let now = Instant::now();
    let valid = {
        let mut rt = lock_runtime();
        rt.pair_codes.retain(|_, exp| *exp > now);
        rt.pair_codes.remove(code).is_some_and(|exp| exp > now)
    };
    if !valid {
        rate_limit::record_login_failure(&rl_key);
        return companion_json(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "error": "Invalid or expired pair code" }),
        );
    }
    rate_limit::clear_login_failures(&rl_key);

    let token = format!("{}{}", web_auth::generate_token(), web_auth::generate_token());
    let device_id = format!("dev_{}", &web_auth::generate_token()[..12]);
    let mut devices = load_devices();
    devices.push(LinkedDevice {
        id: device_id.clone(),
        name: req
            .device_name
            .unwrap_or_else(|| "Polaris Phone".to_string())
            .chars()
            .take(64)
            .collect(),
        platform: req
            .platform
            .unwrap_or_else(|| "android".to_string())
            .chars()
            .take(24)
            .collect(),
        token_hash: web_auth::sha256_hex(&token),
        created_at: now_ms(),
    });
    if let Err(e) = save_devices(&devices) {
        tracing::error!("[PolarisLink] save_devices failed: {}", e);
        return companion_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "ok": false, "error": "Failed to persist linked device" }),
        );
    }

    tracing::info!("[PolarisLink] paired device={}", device_id);
    companion_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "deviceId": device_id,
            "token": token,
            "hostType": "desktop",
            "apiBase": "/api/companion",
            "info": host_info(&state)
        }),
    )
}

pub async fn handle_list_devices() -> Response {
    let list: Vec<Value> = load_devices()
        .into_iter()
        .map(|d| {
            json!({
                "id": d.id,
                "name": d.name,
                "platform": d.platform,
                "createdAt": d.created_at
            })
        })
        .collect();
    companion_json(StatusCode::OK, json!({ "ok": true, "devices": list }))
}

pub async fn handle_revoke_device(AxumPath(id): AxumPath<String>) -> Response {
    let before = load_devices();
    let after: Vec<LinkedDevice> = before.iter().filter(|d| d.id != id).cloned().collect();
    let removed = before.len().saturating_sub(after.len());
    if removed > 0 {
        let _ = save_devices(&after);
    }
    companion_json(StatusCode::OK, json!({ "ok": true, "removed": removed }))
}

// ============================================================================
// Companion v0.2 兼容面（/api/companion/*）
// ============================================================================

pub async fn handle_companion_ping(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    companion_json(StatusCode::OK, host_info(&state))
}

#[derive(Debug, Deserialize)]
pub struct CwdQuery {
    pub cwd: Option<String>,
}

pub async fn handle_companion_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<CwdQuery>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let cwd = match resolve_inside_roots(&state, q.cwd.as_deref()) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let mut docs = Vec::new();
    for name in ["AGENTS.md", "CLAUDE.md"] {
        let p = cwd.join(name);
        if let Ok(content) = std::fs::read_to_string(&p) {
            let trimmed: String = content.chars().take(16_000).collect();
            docs.push(json!({ "name": name, "path": p.to_string_lossy(), "content": trimmed }));
        }
    }
    let roots: Vec<String> = collect_workspace_roots(&state)
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    companion_json(
        StatusCode::OK,
        json!({
            "cwd": cwd.to_string_lossy(),
            "shell": if cfg!(windows) { "powershell" } else { "sh" },
            "roots": roots,
            "docs": docs
        }),
    )
}

#[derive(Debug, Deserialize)]
pub struct FsListQuery {
    pub path: Option<String>,
    pub depth: Option<usize>,
}

fn collect_entries(dir: &Path, depth: usize, level: usize, out: &mut Vec<Value>) {
    if out.len() >= 500 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for ent in rd.flatten() {
        if out.len() >= 500 {
            break;
        }
        let name = ent.file_name().to_string_lossy().to_string();
        if matches!(name.as_str(), ".git" | "node_modules" | "target" | "dist") {
            continue;
        }
        let path = ent.path();
        let Ok(md) = ent.metadata() else {
            continue;
        };
        let is_dir = md.is_dir();
        let modified = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(json!({
            "name": name,
            "path": path.to_string_lossy(),
            "kind": if is_dir { "dir" } else { "file" },
            "size": if is_dir { 0 } else { md.len() },
            "modified": modified
        }));
        if is_dir && level < depth {
            collect_entries(&path, depth, level + 1, out);
        }
    }
}

pub async fn handle_companion_fs_list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<FsListQuery>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let dir = match resolve_inside_roots(&state, q.path.as_deref()) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let depth = q.depth.unwrap_or(1).clamp(1, 3);
    let mut out = Vec::new();
    collect_entries(&dir, depth, 1, &mut out);
    companion_json(StatusCode::OK, Value::Array(out))
}

#[derive(Debug, Deserialize)]
pub struct FsReadQuery {
    pub path: String,
}

pub async fn handle_companion_fs_read(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<FsReadQuery>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let path = match resolve_inside_roots(&state, Some(&q.path)) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let Ok(md) = std::fs::metadata(&path) else {
        return companion_json(StatusCode::NOT_FOUND, json!({ "error": "File not found" }));
    };
    if !md.is_file() {
        return companion_json(StatusCode::BAD_REQUEST, json!({ "error": "Not a file" }));
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return companion_json(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "Read failed" }));
    };
    let truncated = bytes.len() > MAX_READ_BYTES;
    let slice = if truncated { &bytes[..MAX_READ_BYTES] } else { &bytes };
    let content = String::from_utf8_lossy(slice).to_string();
    let mtime_ms = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    companion_json(
        StatusCode::OK,
        json!({
            "path": path.to_string_lossy(),
            "size": md.len(),
            "mtimeMs": mtime_ms,
            "encoding": "utf8",
            "content": content,
            "truncated": truncated
        }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsWriteReq {
    pub path: String,
    pub content: String,
}

pub async fn handle_companion_fs_write(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<FsWriteReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let path = match resolve_inside_roots(&state, Some(&req.path)) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("polaris-tmp");
    if let Err(e) = std::fs::write(&tmp, req.content.as_bytes()).and_then(|_| std::fs::rename(&tmp, &path)) {
        return companion_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("Write failed: {}", e) }),
        );
    }
    let mtime_ms = std::fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    tracing::info!("[PolarisLink] fs/write path={:?} bytes={}", path, req.content.len());
    companion_json(
        StatusCode::OK,
        json!({ "path": path.to_string_lossy(), "bytes": req.content.len(), "mtimeMs": mtime_ms }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsEditReq {
    pub path: String,
    pub old_string: String,
    pub new_string: String,
    pub replace_all: Option<bool>,
    pub expected_mtime_ms: Option<u64>,
}

pub async fn handle_companion_fs_edit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<FsEditReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let path = match resolve_inside_roots(&state, Some(&req.path)) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let Ok(md) = std::fs::metadata(&path) else {
        return companion_json(StatusCode::NOT_FOUND, json!({ "error": "File not found" }));
    };
    let cur_mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if let Some(exp) = req.expected_mtime_ms {
        if cur_mtime.abs_diff(exp) > 5 {
            return companion_json(StatusCode::CONFLICT, json!({ "error": "File modified externally" }));
        }
    }
    let Ok(src) = std::fs::read_to_string(&path) else {
        return companion_json(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "Read failed" }));
    };
    if req.old_string.is_empty() || !src.contains(&req.old_string) {
        return companion_json(StatusCode::BAD_REQUEST, json!({ "error": "oldString not found" }));
    }
    let (replaced, count) = if req.replace_all.unwrap_or(false) {
        let n = src.matches(&req.old_string).count();
        (src.replace(&req.old_string, &req.new_string), n)
    } else {
        (src.replacen(&req.old_string, &req.new_string, 1), 1)
    };
    if let Err(e) = std::fs::write(&path, replaced.as_bytes()) {
        return companion_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("Edit write failed: {}", e) }),
        );
    }
    let next_mtime = std::fs::metadata(&path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    companion_json(
        StatusCode::OK,
        json!({
            "ok": true,
            "path": path.to_string_lossy(),
            "bytes": replaced.len(),
            "mtimeMs": next_mtime,
            "replacements": count
        }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionExecReq {
    pub cmd: String,
    pub cwd: Option<String>,
    pub timeout_ms: Option<u64>,
    pub exec_id: Option<String>,
}

pub async fn handle_companion_exec(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CompanionExecReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let cmd_str = req.cmd.trim().to_string();
    if cmd_str.is_empty() {
        return companion_json(StatusCode::BAD_REQUEST, json!({ "error": "cmd is required" }));
    }
    let cwd = match resolve_inside_roots(&state, req.cwd.as_deref()) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(20_000).clamp(1000, 60_000));
    let started = Instant::now();
    let mut command = if cfg!(windows) {
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-Command", &cmd_str]);
        #[cfg(windows)]
        c.creation_flags(0x08000000);
        c
    } else {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.args(["-c", &cmd_str]);
        c
    };
    command.current_dir(&cwd);
    tracing::info!("[PolarisLink] exec cwd={:?} cmd={}", cwd, cmd_str);

    match tokio::time::timeout(timeout, command.output()).await {
        Ok(Ok(out)) => {
            let stdout_full = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr_full = String::from_utf8_lossy(&out.stderr).to_string();
            let truncated = stdout_full.len() > MAX_EXEC_OUTPUT || stderr_full.len() > MAX_EXEC_OUTPUT;
            let stdout: String = stdout_full.chars().take(MAX_EXEC_OUTPUT).collect();
            let stderr: String = stderr_full.chars().take(MAX_EXEC_OUTPUT).collect();
            companion_json(
                StatusCode::OK,
                json!({
                    "execId": req.exec_id.unwrap_or_else(|| format!("ex_{}", now_ms())),
                    "exitCode": out.status.code().unwrap_or(-1),
                    "stdout": stdout,
                    "stderr": stderr,
                    "truncated": truncated,
                    "durationMs": started.elapsed().as_millis() as u64,
                    "timedOut": false,
                    "aborted": false
                }),
            )
        }
        Ok(Err(e)) => companion_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": format!("Exec failed: {}", e) }),
        ),
        Err(_) => companion_json(
            StatusCode::OK,
            json!({
                "execId": req.exec_id.unwrap_or_else(|| format!("ex_{}", now_ms())),
                "exitCode": -1,
                "stdout": "",
                "stderr": "Command timed out",
                "truncated": false,
                "durationMs": started.elapsed().as_millis() as u64,
                "timedOut": true,
                "aborted": false
            }),
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionGitReq {
    pub action: String,
    pub cwd: Option<String>,
    pub limit: Option<u32>,
    pub staged: Option<bool>,
}

pub async fn handle_companion_git(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CompanionGitReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let cwd = match resolve_inside_roots(&state, req.cwd.as_deref()) {
        Ok(p) => p,
        Err(r) => return *r,
    };
    let limit_arg = format!("-n{}", req.limit.unwrap_or(15).min(50));
    let args: Vec<&str> = match req.action.as_str() {
        "status" => vec!["status", "--short", "--branch"],
        "branches" => vec!["branch", "-a"],
        "log" => vec!["log", &limit_arg, "--oneline"],
        "diff" => {
            if req.staged.unwrap_or(false) {
                vec!["diff", "--cached"]
            } else {
                vec!["diff"]
            }
        }
        _ => {
            return companion_json(
                StatusCode::BAD_REQUEST,
                json!({ "error": format!("Unsupported git action: {}", req.action) }),
            );
        }
    };
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(&args).current_dir(&cwd);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    match tokio::time::timeout(Duration::from_secs(15), cmd.output()).await {
        Ok(Ok(out)) => {
            let text = if out.stdout.is_empty() {
                String::from_utf8_lossy(&out.stderr).to_string()
            } else {
                String::from_utf8_lossy(&out.stdout).to_string()
            };
            let truncated = text.len() > MAX_EXEC_OUTPUT;
            let output: String = text.chars().take(MAX_EXEC_OUTPUT).collect();
            companion_json(
                StatusCode::OK,
                json!({ "action": req.action, "output": output, "truncated": truncated }),
            )
        }
        _ => companion_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "git command failed or timed out" }),
        ),
    }
}

// ============================================================================
// 反向手机信令通道（/api/phone-link/*，同构 Lite phone-agent）
// ============================================================================

pub async fn handle_phone_hello(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    companion_json(StatusCode::OK, json!({ "ok": true }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneConsentReq {
    pub device_id: String,
    pub allow: bool,
    pub name: Option<String>,
    pub kind: Option<String>,
}

pub async fn handle_phone_consent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PhoneConsentReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    if req.kind.as_deref() == Some("desktop") {
        return companion_json(StatusCode::FORBIDDEN, json!({ "ok": false, "code": "DESKTOP_NOT_ENDPOINT" }));
    }
    let mut rt = lock_runtime();
    if !req.allow {
        rt.phones.remove(&req.device_id);
        rt.outbox.remove(&req.device_id);
        return companion_json(StatusCode::OK, json!({ "ok": true, "consented": false }));
    }
    let entry = rt.phones.entry(req.device_id.clone()).or_insert(PhoneEndpointState {
        device_id: req.device_id.clone(),
        name: req.name.clone().unwrap_or_else(|| "Polaris Phone".to_string()),
        kind: req.kind.clone().unwrap_or_else(|| "phone".to_string()),
        consented: true,
        capabilities: Vec::new(),
        last_seen_ms: now_ms(),
    });
    entry.consented = true;
    entry.last_seen_ms = now_ms();
    companion_json(StatusCode::OK, json!({ "ok": true, "consented": true }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneRegisterReq {
    pub device_id: String,
    pub name: Option<String>,
    pub kind: Option<String>,
    pub capabilities: Option<Vec<String>>,
}

pub async fn handle_phone_register(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PhoneRegisterReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let mut rt = lock_runtime();
    let Some(entry) = rt.phones.get_mut(&req.device_id) else {
        return companion_json(
            StatusCode::OK,
            json!({ "ok": false, "consentRequired": true, "code": "CONSENT_REQUIRED" }),
        );
    };
    if !entry.consented {
        return companion_json(
            StatusCode::OK,
            json!({ "ok": false, "consentRequired": true, "code": "CONSENT_REQUIRED" }),
        );
    }
    if let Some(n) = req.name {
        entry.name = n;
    }
    if let Some(k) = req.kind {
        entry.kind = k;
    }
    if let Some(caps) = req.capabilities {
        entry.capabilities = caps.into_iter().take(32).collect();
    }
    entry.last_seen_ms = now_ms();
    companion_json(StatusCode::OK, json!({ "ok": true, "registered": true }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceQuery {
    pub device_id: String,
}

pub async fn handle_phone_poll(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<DeviceQuery>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let mut rt = lock_runtime();
    let registered = if let Some(entry) = rt.phones.get_mut(&q.device_id) {
        entry.last_seen_ms = now_ms();
        entry.consented
    } else {
        false
    };
    let cmds = rt.outbox.remove(&q.device_id).unwrap_or_default();
    companion_json(
        StatusCode::OK,
        json!({
            "deviceId": q.device_id,
            "registered": registered,
            "serverTime": now_ms(),
            "commands": cmds
        }),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneResultReq {
    pub command_id: String,
    pub ok: bool,
    pub data: Option<Value>,
    pub error: Option<String>,
}

pub async fn handle_phone_result(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PhoneResultReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let tx = { lock_runtime().pending_results.remove(&req.command_id) };
    if let Some(tx) = tx {
        let _ = tx.send(json!({ "ok": req.ok, "data": req.data, "error": req.error }));
    }
    companion_json(StatusCode::OK, json!({ "ok": true }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneCommandReq {
    pub device_id: Option<String>,
    pub action: String,
    pub payload: Option<Value>,
    pub timeout_ms: Option<u64>,
}

pub async fn handle_phone_command(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PhoneCommandReq>,
) -> Response {
    if !authorized_link_or_web(&state, &headers) {
        return companion_json(StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" }));
    }
    let command_id = format!("pcmd_{}", &web_auth::generate_token()[..12]);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let target_id = {
        let mut rt = lock_runtime();
        let target = match &req.device_id {
            Some(id) => rt.phones.get(id).cloned(),
            None => rt.phones.values().find(|p| p.consented).cloned(),
        };
        let Some(phone) = target.filter(|p| p.consented) else {
            return companion_json(
                StatusCode::FORBIDDEN,
                json!({ "ok": false, "code": "PHONE_NOT_CONSENTED", "error": "No consented phone connected" }),
            );
        };
        if !phone.capabilities.is_empty() && !phone.capabilities.contains(&req.action) {
            return companion_json(
                StatusCode::FORBIDDEN,
                json!({ "ok": false, "code": "CAP_NOT_DECLARED", "error": "Action not declared by phone" }),
            );
        }
        rt.outbox
            .entry(phone.device_id.clone())
            .or_default()
            .push(PendingPhoneCommand {
                command_id: command_id.clone(),
                action: req.action.clone(),
                payload: req.payload.unwrap_or_else(|| json!({})),
            });
        rt.pending_results.insert(command_id.clone(), tx);
        phone.device_id
    };

    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(30_000).clamp(500, 120_000));
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => companion_json(
            StatusCode::OK,
            json!({ "ok": true, "deviceId": target_id, "commandId": command_id, "result": result }),
        ),
        _ => {
            lock_runtime().pending_results.remove(&command_id);
            companion_json(
                StatusCode::GATEWAY_TIMEOUT,
                json!({ "ok": false, "error": "Phone did not reply in time", "commandId": command_id }),
            )
        }
    }
}
