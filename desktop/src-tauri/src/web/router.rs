use std::sync::Arc;

use axum::routing::{delete, get, post};
use axum::Router;
use axum::http::{HeaderValue, Method};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use crate::AppState;
use super::api;
use super::middleware::{api_auth, request_trace};

/// Resolve the frontend dist directory for static file serving.
///
/// Priority (first match wins):
/// 1. `resource_dir/dist/` — Tauri bundles directory resources as subdirectories
/// 2. `resource_dir/` — Tauri may copy dist *contents* flat into resource_dir
/// 3. Exe-relative paths — production fallback when CWD ≠ install dir
///    a. `<exe_dir>/dist/`
///    b. `<exe_dir>/resources/dist/`
///    c. `<exe_dir>/../dist/`
/// 4. CWD-relative paths — development fallback
///    a. `../dist` (running from src-tauri/)
///    b. `./dist` (running from project root)
fn resolve_dist_dir(state: &AppState) -> std::path::PathBuf {
    // Layer 1: resource_dir (production bundle via Tauri path resolver)
    if let Some(Some(resource_dir)) = state.resource_dir.get().as_ref() {
        // Tauri bundles directory resources as subdirectories: resources/dist/
        let dist = resource_dir.join("dist");
        if dist.is_dir() {
            tracing::info!("[Web] SPA dist resolved via resource_dir/dist: {:?}", dist);
            return dist;
        }
        // Tauri may copy dist *contents* flat into resource_dir (version-dependent behavior)
        let index_html = resource_dir.join("index.html");
        if index_html.exists() {
            tracing::info!("[Web] SPA dist resolved via resource_dir (flat): {:?}", resource_dir);
            return resource_dir.clone();
        }
        tracing::debug!(
            "[Web] resource_dir exists but no dist found. resource_dir={:?}, checked={:?} and {:?}",
            resource_dir, dist, index_html
        );
    } else {
        tracing::debug!("[Web] resource_dir not available (None or unset), trying exe-relative paths");
    }

    // Layer 2: Exe-relative paths (production fallback — CWD may not be install dir)
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            // Check standard locations first
            for candidate in &["dist", "resources/dist"] {
                let path = exe_dir.join(candidate);
                if path.is_dir() {
                    tracing::info!("[Web] SPA dist resolved via exe-relative: {:?}", path);
                    return path;
                }
            }
            
            // CRITICAL: Check Tauri's _up_ directory (MSI bundle format for ../dist)
            // In MSI installations, Tauri bundles "../dist" as "_up_/dist"
            // Example: D:\app\polaris\_up_\dist
            let up_dist = exe_dir.join("_up_/dist");
            if up_dist.is_dir() {
                tracing::info!("[Web] SPA dist resolved via Tauri _up_ path: {:?}", up_dist);
                return up_dist;
            }
            
            // Also try one level up (for Cargo-style layouts)
            if let Some(parent) = exe_dir.parent() {
                let candidate = parent.join("dist");
                if candidate.is_dir() {
                    tracing::info!("[Web] SPA dist resolved via exe-parent-relative: {:?}", candidate);
                    return candidate;
                }
            }
        }
    }

    // Layer 3: CWD-relative paths (development fallback)
    for candidate in ["../dist", "./dist"] {
        let path = std::path::PathBuf::from(candidate);
        if path.is_dir() {
            tracing::info!("[Web] SPA dist resolved via CWD-relative: {:?}", path);
            return path;
        }
    }

    // Last resort: log a detailed error and return a path that will cause ServeDir to 404.
    // This path is intentionally non-existent so the SPA fallback (ServeFile) also 404s,
    // making the failure immediately visible.
    tracing::error!(
        "[Web] CRITICAL: No SPA dist directory found. Web UI will return 404 for all requests. \
         Check that the application is properly installed and the dist/ directory exists. \
         CWD={:?}, exe={:?}",
        std::env::current_dir().ok(),
        std::env::current_exe().ok()
    );
    std::path::PathBuf::from("../dist")
}

/// Build CORS layer (W0-D2):
/// - 若配置了非空 `web.allowed_origins` 白名单：严格仅放行白名单内 Origin（去除尾斜杠，过滤无效值）；
/// - 若未配置白名单：保持 `Any` 以兼容 ngrok / Tailscale 等跨 Origin 隧道访问。
fn build_cors_layer(allowed_origins: &[String]) -> CorsLayer {
    let parsed: Vec<HeaderValue> = allowed_origins
        .iter()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .filter_map(|s| match HeaderValue::from_str(s) {
            Ok(v) => Some(v),
            Err(e) => {
                tracing::warn!("[Web][CORS] 忽略非法 allowedOrigins 项 '{}': {}", s, e);
                None
            }
        })
        .collect();

    let base = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers(tower_http::cors::Any);

    if parsed.is_empty() {
        base.allow_origin(tower_http::cors::Any)
    } else {
        tracing::info!("[Web][CORS] 已启用 Origin 白名单（{} 项）", parsed.len());
        base.allow_origin(AllowOrigin::list(parsed))
    }
}

/// Build the complete axum Router with API routes, auth middleware, CORS, and SPA fallback.
pub fn create_router(state: Arc<AppState>) -> Router {
    let dist_dir = resolve_dist_dir(&state);
    tracing::info!("[Web] SPA dist directory resolved to: {:?}", dist_dir);
    let allowed_origins = state
        .clone_config_web()
        .map(|c| c.web.allowed_origins)
        .unwrap_or_default();
    let cors = build_cors_layer(&allowed_origins);

    let api_routes = Router::new()
        // Chat
        // Settings
        .route("/settings", get(api::settings::handle_get_settings).patch(api::settings::handle_update_settings))
        // Auth
        .route("/auth/verify", get(api::auth::handle_verify_token))
        .route("/auth/token", post(api::auth::handle_token_exchange))
        .route("/auth/ticket", post(api::auth::handle_issue_ticket))
        // Polaris Link v1（配对 + Companion v0.2 兼容层 + 反向手机信令，W2-D1）
        .route("/link/pair-code", post(api::link::handle_create_pair_code))
        .route("/link/pair", post(api::link::handle_pair_exchange))
        .route("/link/ticket", post(api::auth::handle_issue_ticket))
        .route("/link/devices", get(api::link::handle_list_devices))
        .route("/link/devices/{id}", delete(api::link::handle_revoke_device))
        .route("/companion/ping", get(api::link::handle_companion_ping))
        .route("/companion/context", get(api::link::handle_companion_context))
        .route("/companion/fs/list", get(api::link::handle_companion_fs_list))
        .route("/companion/fs/read", get(api::link::handle_companion_fs_read))
        .route("/companion/fs/write", post(api::link::handle_companion_fs_write))
        .route("/companion/fs/edit", post(api::link::handle_companion_fs_edit))
        .route("/companion/exec", post(api::link::handle_companion_exec))
        .route("/companion/git", post(api::link::handle_companion_git))
        .route("/phone-link/hello", get(api::link::handle_phone_hello))
        .route("/phone-link/consent", post(api::link::handle_phone_consent))
        .route("/phone-link/register", post(api::link::handle_phone_register))
        .route("/phone-link/poll", get(api::link::handle_phone_poll))
        .route("/phone-link/result", post(api::link::handle_phone_result))
        .route("/phone-link/command", post(api::link::handle_phone_command))
        // 跨端同步 Hub（docs/global-memory-kv-sync-spec.md §6）：记忆与 KV 的 roam 档
        // 增量同步，供 Phone/Lite 等配对设备拉取与合并（修复 Phone→Desktop 断链）
        .route("/sync/memory", get(api::sync::handle_sync_memory_get).post(api::sync::handle_sync_memory_post))
        .route("/sync/kv", get(api::sync::handle_sync_kv_get).post(api::sync::handle_sync_kv_post))
        // Health
        .route("/health", get(api::health::handle_health))
        // File preview static serving (media preview in Web mode)
        .route("/files/{*path}", get(api::files::handle_file_request))
        // WebSocket
        .route("/ws", get(api::ws::ws_handler))
        // Catch-all IPC bridge: dispatches unmatched /api/* paths to Tauri command handlers
        .fallback(api::ipc::handle_ipc_bridge);

    let index_html = dist_dir.join("index.html");

    Router::new()
        // Auth middleware only applies to /api/* routes (SPA static files are public)
        .nest("/api", api_routes.layer(axum::middleware::from_fn_with_state(state.clone(), api_auth)))
        // SPA fallback: serve static files for non-/api paths — no auth needed
        .fallback_service(
            ServeDir::new(&dist_dir)
                .not_found_service(ServeFile::new(&index_html))
        )
        .layer(axum::middleware::from_fn(request_trace))
        .layer(cors)
        .with_state(state)
}
