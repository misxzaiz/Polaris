use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::extract::State;
use std::sync::Arc;

use crate::AppState;
use super::auth as web_auth;

/// Lightweight request tracing: logs method, path, status code, and duration.
pub async fn request_trace(req: Request<Body>, next: Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let start = std::time::Instant::now();

    let response = next.run(req).await;

    let elapsed = start.elapsed();
    let status = response.status().as_u16();

    if path.starts_with("/api/") {
        if status >= 500 {
            tracing::error!(
                method = %method,
                path = %path,
                status = status,
                elapsed_ms = elapsed.as_millis() as u64,
                "HTTP request"
            );
        } else if status >= 400 {
            tracing::warn!(
                method = %method,
                path = %path,
                status = status,
                elapsed_ms = elapsed.as_millis() as u64,
                "HTTP request"
            );
        } else {
            tracing::debug!(
                method = %method,
                path = %path,
                status = status,
                elapsed_ms = elapsed.as_millis() as u64,
                "HTTP request"
            );
        }
    }

    response
}

/// Paths that skip auth validation (health, auth endpoints).
/// WebSocket auth is handled separately via query parameter in ws_handler.
///
/// Note: In Axum nested routers (.nest("/api", ...)), the prefix is stripped before
/// the inner router processes the request. So /api/ws becomes /ws inside the
/// nested handler. We must match BOTH forms to cover all cases.
fn is_auth_skipped_path(path: &str) -> bool {
    // /api/files/* 由 handler 内部 authorized() 统一鉴权——
    // 它同时支持 Authorization header 与 ?token= query 两种形态。
    // 这里跳过是为了让 <img>/<video> 的 query token 能进入 handler
    //（img/video 无法携带自定义 header）。
    if path.starts_with("/files/")
        || path.starts_with("/api/files/")
        || path.starts_with("/companion/")
        || path.starts_with("/api/companion/")
        || path.starts_with("/phone-link/")
        || path.starts_with("/api/phone-link/")
    {
        return true;
    }

    // 根因修复（W0-D1）：不得跳过 `/api/auth/verify`（及其剥离前缀后的 `/auth/verify`）。
    // 此前此处将其加入免鉴权白名单，而 `handle_verify_token` 又假定中间件已拦截，
    // 导致携带错误或缺失 Authorization 头时仍无条件返回 200 {"valid": true} 的鉴权绕过。
    // 现交由 `api_auth` 作为唯一权威：开放模式（token 为 None/空串）放行返回 valid=true，
    // 配置了非空 token 时必须提供合法 Bearer 凭据，否则统一返回 401。
    matches!(
        path,
        "/api/health"
            | "/health"
            | "/api/ws"
            | "/ws"
            | "/api/auth/token"
            | "/auth/token"
            | "/api/link/pair"
            | "/link/pair"
    )
}

/// API auth middleware — validates `Authorization: Bearer <sha256_or_legacy_md5>` against `config.web.token`.
///
/// Flow:
/// 1. If `config.web.token` is None or empty → API is open (no auth required).
/// 2. If token is set, validate the Bearer credential via `web::auth::verify_bearer_credential`
///    (SHA-256 primary, MD5 legacy transition, constant-time comparison).
/// 3. Skip auth only for `/api/health`, `/api/ws`, `/api/auth/token`, and `/api/files/*`
///    (ws and files perform their own ticket/header/query auth; `/api/auth/verify` and
///    `/api/auth/ticket` are enforced here).
pub async fn api_auth(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let path = req.uri().path();
    if is_auth_skipped_path(path) {
        return next.run(req).await;
    }

    let required = match state.clone_config_web().map(|c| c.web.token) {
        Ok(token_opt) => token_opt,
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "{\"error\":\"Internal error\"}").into_response(),
    };

    // Token 为 None 或空字符串均视为未设置 → API 开放（无鉴权）。
    // Serde 反序列化时 `"token": ""` 会产生 `Some("")`，统一由 web::auth 归一化。
    let Some(raw_token) = web_auth::normalize_configured_token(required) else {
        return next.run(req).await;
    };

    let header = req
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(web_auth::parse_bearer_token);

    let ok = header.is_some_and(|t| web_auth::verify_bearer_credential(t, &raw_token));

    if !ok {
        return (StatusCode::UNAUTHORIZED, axum::Json(serde_json::json!({"error": "Unauthorized"}))).into_response();
    }

    next.run(req).await
}
