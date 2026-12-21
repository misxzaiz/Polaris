use axum::body::Bytes;
use axum::extract::{ConnectInfo, FromRequestParts, State};
use axum::http::{header, request::Parts, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use serde::Deserialize;

use crate::AppState;
use super::WebError;
use super::super::auth as web_auth;
use super::super::rate_limit;

/// 客户端 IP 提取器：读 ConnectInfo 扩展（需 serve 侧
/// `into_make_service_with_connect_info`），缺失（如单测 oneshot）时为 None。
///
/// 不用 `Option<ConnectInfo<T>>`：axum 0.8 的 Option 提取器改走
/// `OptionalFromRequestParts`，ConnectInfo 未实现该 trait。
pub struct ClientIp(pub Option<IpAddr>);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        Ok(ClientIp(
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map(|c| c.0.ip()),
        ))
    }
}

/// Verify endpoint — confirms whether the caller passed `api_auth` middleware.
///
/// 鉴权唯一权威在 `web::middleware::api_auth`：
/// - 开放模式（`config.web.token` 为 None 或空串）放行到此，返回 `200 {"valid": true}`；
/// - 配置了非空 token 时，缺失或错误的 Bearer 已在中间件阶段返回 `401 Unauthorized`，
///   只有校验通过的请求会到达此处。
pub async fn handle_verify_token(
    state: State<Arc<AppState>>,
) -> Result<impl IntoResponse, WebError> {
    let _ = state.clone_config_web()?;
    Ok(Json(serde_json::json!({ "valid": true })))
}

/// Token verification request body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenVerifyRequest {
    pub token: String,
}

/// Token exchange endpoint — verifies a raw token (or SHA-256 / legacy MD5) against `config.web.token`.
///
/// W0-D2：主返回凭据升级为 SHA-256（`token` 与 `tokenSha256`），同时附带 `tokenMd5` 便于过渡期兼容。
///
/// 限速(P0 安全部署闸,spec §2):失败尝试按 key(XFF 首段 / socket IP)
/// 记入滑动窗口,超限 429 + Retry-After;成功清空该 key 记录。
pub async fn handle_token_exchange(
    state: State<Arc<AppState>>,
    ClientIp(client_ip): ClientIp,
    headers: HeaderMap,
    Json(req): Json<TokenVerifyRequest>,
) -> Result<Response, WebError> {
    let key = rate_limit::rate_limit_key(
        headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()),
        client_ip,
    );
    if let Err(wait_secs) = rate_limit::check_login_allowed(&key) {
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, wait_secs.to_string())],
            Json(serde_json::json!({ "error": "Too many failed attempts, retry later" })),
        )
            .into_response());
    }

    let config = state.clone_config_web()?;

    match web_auth::normalize_configured_token(config.web.token) {
        None => {
            // No token configured — API is open, any token "works".
            rate_limit::clear_login_failures(&key);
            let sha256 = web_auth::sha256_hex(&req.token);
            let md5 = web_auth::md5_hex(&req.token);
            Ok(Json(serde_json::json!({
                "valid": true,
                "token": sha256,
                "tokenSha256": sha256,
                "tokenMd5": md5,
            }))
            .into_response())
        }
        Some(expected_token) => {
            if web_auth::verify_exchange_credential(&req.token, &expected_token) {
                rate_limit::clear_login_failures(&key);
                let expected_sha256 = web_auth::sha256_hex(&expected_token);
                let expected_md5 = web_auth::md5_hex(&expected_token);
                Ok(Json(serde_json::json!({
                    "valid": true,
                    "token": expected_sha256,
                    "tokenSha256": expected_sha256,
                    "tokenMd5": expected_md5,
                }))
                .into_response())
            } else {
                rate_limit::record_login_failure(&key);
                Err(WebError::Unauthorized)
            }
        }
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct TicketRequest {
    #[serde(default)]
    scope: web_auth::TicketScope,
}

/// 一次性短效票据兑换端点：`POST /api/auth/ticket`（受 `api_auth` 中间件保护）。
///
/// 前端通过 `Authorization: Bearer` 换取 30s 一次性 ticket，再用于 `/api/ws?ticket=...`
/// 或 `/api/files/*?ticket=...`，彻底避免长效凭据出现在 URL query 与代理日志中。
pub async fn handle_issue_ticket(
    state: State<Arc<AppState>>,
    body: Bytes,
) -> Result<impl IntoResponse, WebError> {
    let _ = state.clone_config_web()?;
    let scope = if body.is_empty() {
        web_auth::TicketScope::Any
    } else {
        serde_json::from_slice::<TicketRequest>(&body)
            .map(|r| r.scope)
            .map_err(|e| WebError::BadRequest(format!("Invalid ticket request: {}", e)))?
    };

    let (ticket, expires_in) = web_auth::issue_ticket(scope);
    Ok(Json(serde_json::json!({
        "ticket": ticket,
        "expiresIn": expires_in,
        "scope": scope,
    })))
}