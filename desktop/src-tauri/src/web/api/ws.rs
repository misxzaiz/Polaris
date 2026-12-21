use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{State, Query, ws::{WebSocket, WebSocketUpgrade, Message}};
use axum::response::IntoResponse;
use serde::Deserialize;
use tokio::sync::broadcast;

use crate::AppState;
use super::super::auth as web_auth;

/// Server sends a WebSocket ping frame every this interval.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
/// Close the connection if no frame (pong or otherwise) received within this window.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize, Debug)]
pub(crate) struct WsAuthParams {
    /// 推荐：通过 `POST /api/auth/ticket` 换取的 30s 一次性短效票据（用后即焚）。
    ticket: Option<String>,
    /// 兼容过渡：旧客户端 query 传入的凭据摘要（SHA-256 或旧 MD5）。
    token: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum ClientMessage {
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "subscribe")]
    Subscribe { events: Vec<String> },
    #[serde(rename = "unsubscribe")]
    Unsubscribe { events: Vec<String> },
    /// 断线重连后补发请求：客户端上报最后收到的事件 seq，
    /// 服务端从重放缓冲补发 seq > lastSeq 的事件。
    #[serde(rename = "resume")]
    Resume {
        #[serde(rename = "lastSeq")]
        last_seq: u64,
    },
}

/// Maximum allowed WebSocket frame size (1 MB).
const MAX_FRAME_SIZE: usize = 1024 * 1024;
/// Maximum allowed total WebSocket message size (4 MB).
const MAX_MESSAGE_SIZE: usize = 4 * 1024 * 1024;

/// Validate WebSocket auth params against `config.web.token`.
///
/// 鉴权顺序（W0-D2）：
/// 1. 开放模式（`config.web.token` 为 `None` 或空串 `Some("")`）放行（修复此前未归一化空串的漂移）；
/// 2. 优先消费一次性 `?ticket=`（30s TTL、用后即焚）；
/// 3. 未传 ticket 时兼容回退 `?token=`（经 `web::auth::verify_bearer_credential` 验 SHA-256/MD5）。
fn validate_ws_token(query: &WsAuthParams, state: &AppState) -> Result<(), u16> {
    let required = match state.clone_config_web().map(|c| c.web.token) {
        Ok(token_opt) => token_opt,
        Err(_) => return Err(500),
    };

    // No token configured (None or empty string) — open mode
    let Some(raw_token) = web_auth::normalize_configured_token(required) else {
        // 批 7（审计 1.9 完整形态前的缓解）：开放模式每次连接告警——部署在
        // 0.0.0.0 且无 token 时，局域网内任意设备可订阅全部 chat-event 明文。
        // 不在此处强制拒绝（会破坏现有局域网使用），以告警提示配置 token；
        // 绑定回环的部署（host=127.0.0.1）无暴露面，不告警。
        if !state.clone_config_web().map(|c| c.web.host).unwrap_or_default()
            .split(',').map(str::trim)
            .all(|h| h == "127.0.0.1" || h == "localhost" || h == "::1" || h.is_empty())
        {
            tracing::warn!(
                "[WS] 未配置访问 token 且服务绑定非回环地址——局域网内任意设备可连接并读取全部会话事件。建议在配置 web.token 启用鉴权"
            );
        }
        return Ok(());
    };

    // 1. 优先消费一次性 ticket（传了 ticket 但无效/已过期/已重放时直接拒绝，不回退）
    if let Some(ticket) = query.ticket.as_deref().filter(|t| !t.is_empty()) {
        return if web_auth::consume_ticket(ticket, web_auth::TicketScope::Ws) {
            Ok(())
        } else {
            Err(401)
        };
    }

    // 2. 过渡期兼容 ?token=<sha256_or_md5>
    let provided = match &query.token {
        Some(t) if !t.is_empty() => t,
        _ => return Err(401),
    };

    if web_auth::verify_bearer_credential(provided, &raw_token) {
        Ok(())
    } else {
        Err(401)
    }
}

/// WebSocket upgrade handler — validates token from query parameter, then initiates the connection.
/// Browser WebSocket API doesn't support custom headers, so auth token is passed as `?token=<md5>`.
pub(crate) async fn ws_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<WsAuthParams>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    // Validate token before upgrading
    if let Err(_status) = validate_ws_token(&query, &state) {
        return (axum::http::StatusCode::UNAUTHORIZED, axum::Json(serde_json::json!({"error": "Unauthorized"}))).into_response();
    }

    ws.max_frame_size(MAX_FRAME_SIZE)
        .max_message_size(MAX_MESSAGE_SIZE)
        .on_upgrade(move |socket| handle_ws_connection(socket, state))
}

async fn handle_ws_connection(mut socket: WebSocket, state: Arc<AppState>) {
    let mut rx = state.event_broadcast.subscribe();
    // Empty set = receive all events (backward compatible default)
    let mut subscriptions: HashSet<String> = HashSet::new();
    let mut last_activity = Instant::now();
    let mut heartbeat_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
    // First tick completes immediately; skip it.
    heartbeat_interval.tick().await;

    tracing::info!("WS client connected");

    loop {
        tokio::select! {
            msg = socket.recv() => {
                last_activity = Instant::now();
                match msg {
                    Some(Ok(Message::Ping(data))) => {
                        if socket.send(Message::Pong(data)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        break;
                    }
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<ClientMessage>(&text) {
                            Ok(ClientMessage::Ping) => {
                                if socket.send(Message::Text(
                                    r#"{"type":"pong"}"#.into(),
                                )).await.is_err() {
                                    break;
                                }
                            }
                            Ok(ClientMessage::Subscribe { events }) => {
                                let count = events.len();
                                for event in &events {
                                    subscriptions.insert(event.clone());
                                }
                                tracing::info!(count, total = subscriptions.len(), "WS client subscribed to events");
                            }
                            Ok(ClientMessage::Unsubscribe { events }) => {
                                let count = events.len();
                                for event in &events {
                                    subscriptions.remove(event);
                                }
                                tracing::info!(count, total = subscriptions.len(), "WS client unsubscribed from events");
                            }
                            Ok(ClientMessage::Resume { last_seq }) => {
                                if handle_resume(&mut socket, &state, last_seq, &subscriptions).await.is_err() {
                                    break;
                                }
                            }
                            Err(e) => {
                                tracing::debug!("Ignoring malformed WS message: {}", e);
                            }
                        }
                    }
                    _ => {}
                }
            }
            event = rx.recv() => {
                match event {
                    Ok(msg) => {
                        if !should_send(&msg, &subscriptions) {
                            continue;
                        }
                        if socket.send(Message::Text(msg.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        // 根因修复（2026-10-24，审计 1.7 缺口1）：消费慢触发 Lagged 时
                        // 客户端仍在线、却已漏收事件——此前仅 warn 后继续，客户端既不知道
                        // 丢了事件、也不会发起 resume。改为下发 resync-suggest 控制帧，
                        // 客户端据此走与 resume-gap 相同的全量恢复兜底。
                        tracing::warn!("WS client lagged behind by {} messages, suggesting resync", n);
                        if socket
                            .send(Message::Text(r#"{"type":"resync-suggest"}"#.into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        tracing::info!("WS client disconnected: broadcast channel closed");
                        break;
                    }
                }
            }
            _ = heartbeat_interval.tick() => {
                // Check idle timeout first
                if last_activity.elapsed() > IDLE_TIMEOUT {
                    tracing::info!("WS client disconnected: idle timeout");
                    break;
                }
                // Send WebSocket ping frame as keep-alive
                if socket.send(Message::Ping(vec![].into())).await.is_err() {
                    break;
                }
            }
        }
    }
}

/// 处理客户端的 resume 请求：从重放缓冲补发错过的事件。
///
/// 流程：
/// 1. `resume-start` — 告知客户端补发开始，附带 `gap` 标记（缓冲是否完整覆盖）。
/// 2. 逐条补发 seq > lastSeq 且匹配订阅过滤的事件（与实时事件同构，客户端按 seq 去重）。
/// 3. `resume-complete` — 附带服务端当前最新 seq，客户端据此对齐。
///
/// 返回 Err 表示 socket 已断开，调用方应退出连接循环。
async fn handle_resume(
    socket: &mut WebSocket,
    state: &Arc<AppState>,
    last_seq: u64,
    subscriptions: &HashSet<String>,
) -> Result<(), ()> {
    let replay = state.event_broadcast.replay_after(last_seq);
    let latest_seq = state.event_broadcast.current_seq();
    let total = replay.events.len();

    tracing::info!(
        last_seq,
        latest_seq,
        buffered = total,
        gap = replay.gap,
        "WS client requested resume"
    );

    let start_msg = serde_json::json!({
        "type": "resume-start",
        "gap": replay.gap,
        "count": total,
    });
    if socket.send(Message::Text(start_msg.to_string().into())).await.is_err() {
        return Err(());
    }

    let mut sent = 0usize;
    for event in replay.events {
        if !should_send(&event, subscriptions) {
            continue;
        }
        if socket.send(Message::Text(event.into())).await.is_err() {
            return Err(());
        }
        sent += 1;
    }

    let complete_msg = serde_json::json!({
        "type": "resume-complete",
        "gap": replay.gap,
        "latestSeq": latest_seq,
        "replayed": sent,
    });
    if socket.send(Message::Text(complete_msg.to_string().into())).await.is_err() {
        return Err(());
    }

    tracing::info!(sent, latest_seq, "WS resume replay finished");
    Ok(())
}

/// Check if a broadcast event matches the subscription filter.
/// Empty subscriptions = send everything (backward compatible).
fn should_send(event_json: &str, subscriptions: &HashSet<String>) -> bool {
    if subscriptions.is_empty() {
        return true;
    }
    // Fast path: extract "event" field via string scan, avoiding full JSON parse.
    match extract_event_type(event_json) {
        Some(event_type) => subscriptions.contains(event_type),
        None => true, // Unparseable → send anyway to avoid dropping messages
    }
}

/// Extract the value of the top-level `"event"` field without full JSON deserialization.
/// Event names are simple ASCII identifiers (e.g. "chat-event") so escaped quotes
/// are not a concern. Tolerates whitespace around the colon (`"event" : "x"`).
fn extract_event_type(json: &str) -> Option<&str> {
    let marker = r#""event""#;
    let pos = json.find(marker)?;
    let rest = json[pos + marker.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    if !rest.starts_with('"') { return None; }
    let value = &rest[1..];
    let end = value.find('"')?;
    Some(&value[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_send_no_subscriptions() {
        let subs = HashSet::new();
        assert!(should_send(r#"{"event":"chat-event","payload":{}}"#, &subs));
    }

    #[test]
    fn test_should_send_matching_subscription() {
        let mut subs = HashSet::new();
        subs.insert("chat-event".to_string());
        assert!(should_send(r#"{"event":"chat-event","payload":{}}"#, &subs));
    }

    #[test]
    fn test_should_send_non_matching_subscription() {
        let mut subs = HashSet::new();
        subs.insert("chat-event".to_string());
        assert!(!should_send(r#"{"event":"session-event","payload":{}}"#, &subs));
    }

    #[test]
    fn test_should_send_invalid_json() {
        let mut subs = HashSet::new();
        subs.insert("chat-event".to_string());
        assert!(should_send("not json", &subs));
    }

    #[test]
    fn test_extract_event_type_basic() {
        assert_eq!(extract_event_type(r#"{"event":"chat-event","payload":{}}"#), Some("chat-event"));
    }

    #[test]
    fn test_extract_event_type_with_spaces() {
        assert_eq!(extract_event_type(r#"{"event" : "session-event" ,"payload":{}}"#), Some("session-event"));
    }

    #[test]
    fn test_extract_event_type_missing() {
        assert_eq!(extract_event_type(r#"{"payload":{}}"#), None);
    }

    #[test]
    fn test_extract_event_type_non_string_value() {
        assert_eq!(extract_event_type(r#"{"event":123}"#), None);
    }

    #[test]
    fn test_should_send_multiple_subscriptions() {
        let mut subs = HashSet::new();
        subs.insert("chat-event".to_string());
        subs.insert("session-event".to_string());
        assert!(should_send(r#"{"event":"session-event","payload":{}}"#, &subs));
        assert!(!should_send(r#"{"event":"unknown-event","payload":{}}"#, &subs));
    }

    #[test]
    fn test_deserialize_subscribe() {
        let msg: ClientMessage = serde_json::from_str(
            r#"{"type":"subscribe","events":["chat-event","session-event"]}"#
        ).unwrap();
        match msg {
            ClientMessage::Subscribe { events } => {
                assert_eq!(events, vec!["chat-event", "session-event"]);
            }
            _ => panic!("Expected Subscribe"),
        }
    }

    #[test]
    fn test_deserialize_unsubscribe() {
        let msg: ClientMessage = serde_json::from_str(
            r#"{"type":"unsubscribe","events":["chat-event"]}"#
        ).unwrap();
        match msg {
            ClientMessage::Unsubscribe { events } => {
                assert_eq!(events, vec!["chat-event"]);
            }
            _ => panic!("Expected Unsubscribe"),
        }
    }

    #[test]
    fn test_deserialize_ping() {
        let msg: ClientMessage = serde_json::from_str(
            r#"{"type":"ping"}"#
        ).unwrap();
        matches!(msg, ClientMessage::Ping);
    }

    #[test]
    fn test_deserialize_resume() {
        let msg: ClientMessage = serde_json::from_str(
            r#"{"type":"resume","lastSeq":42}"#
        ).unwrap();
        match msg {
            ClientMessage::Resume { last_seq } => assert_eq!(last_seq, 42),
            _ => panic!("Expected Resume"),
        }
    }
}
