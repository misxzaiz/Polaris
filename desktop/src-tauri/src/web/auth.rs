//! Web 远程访问统一鉴权核心与一次性短效 Ticket 存储（W0-D2 单一权威）。
//!
//! 职责收口：
//! 1. 统一 Bearer / Token 交换 / WS / Files 四处鉴权校验，消除散落重复的 `md5_hex` 与空串归一化漂移；
//! 2. 主凭据摘要升级为 SHA-256（恒定时间比对），过渡期兼容旧 MD5 客户端与 dev 自发现；
//! 3. 提供 30s TTL、用后即焚的一次性高熵 Ticket（`POST /api/auth/ticket` 签发），
//!    让 `/api/ws` 与 `/api/files/*` 不再在 URL query 中暴露长效凭据。

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// 一次性票据默认有效期（秒）
pub const TICKET_TTL_SECS: u64 = 30;
const TICKET_TTL: Duration = Duration::from_secs(TICKET_TTL_SECS);
/// 票据表容量上限（防恶意刷票撑爆内存）
const TICKET_MAP_CAP: usize = 2048;

/// Generate a random 32-char hex token (UUID v4, simple format without hyphens).
pub fn generate_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// 归一化配置中的 `web.token`：`None` 或 `Some("")` 均视作未配置（开放模式）。
pub fn normalize_configured_token(token: Option<String>) -> Option<String> {
    token.filter(|t| !t.is_empty())
}

/// 从 `Authorization: Bearer <value>` 头提取非空凭据。
pub fn parse_bearer_token(header: &str) -> Option<&str> {
    let header = header.trim();
    header
        .strip_prefix("Bearer ")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
}

/// 计算小写十六进制 SHA-256（主鉴权摘要算法）。
pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

/// 计算小写十六进制 MD5（过渡期向后兼容旧客户端 / 旧 dev 发现文件）。
pub fn md5_hex(input: &str) -> String {
    format!("{:x}", md5::compute(input.as_bytes()))
}

fn ct_str_eq(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

/// 校验 Bearer / query 凭据（SHA-256 为主，过渡期兼容 MD5；恒定时间比对）。
pub fn verify_bearer_credential(provided: &str, raw_token: &str) -> bool {
    if provided.is_empty() || raw_token.is_empty() {
        return false;
    }
    let expected_sha256 = sha256_hex(raw_token);
    let expected_md5 = md5_hex(raw_token);
    let eq_sha = ct_str_eq(provided, &expected_sha256);
    let eq_md5 = ct_str_eq(provided, &expected_md5);
    eq_sha | eq_md5
}

/// 校验 `/api/auth/token` 交换入参：接受明文 token、SHA-256 或兼容 MD5。
pub fn verify_exchange_credential(provided: &str, raw_token: &str) -> bool {
    if provided.is_empty() || raw_token.is_empty() {
        return false;
    }
    let eq_raw = ct_str_eq(provided, raw_token);
    let eq_digest = verify_bearer_credential(provided, raw_token);
    eq_raw | eq_digest
}

/// 一次性短效票据作用域
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TicketScope {
    Ws,
    File,
    #[default]
    Any,
}

#[derive(Debug, Clone)]
struct TicketEntry {
    scope: TicketScope,
    expires_at: Instant,
}

#[derive(Default)]
struct TicketStore {
    tickets: HashMap<String, TicketEntry>,
}

static TICKET_STORE: OnceLock<Mutex<TicketStore>> = OnceLock::new();

fn lock_tickets() -> MutexGuard<'static, TicketStore> {
    let mutex = TICKET_STORE.get_or_init(|| Mutex::new(TicketStore::default()));
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn prune_expired(store: &mut TicketStore, now: Instant) {
    store.tickets.retain(|_, entry| entry.expires_at > now);
}

fn generate_ticket_id() -> String {
    // 双 UUID v4 拼接提供 244-bit CSPRNG 熵（64-hex），防猜测且无新增依赖
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// 签发一枚一次性短效票据（30s TTL，用后即焚）。
pub fn issue_ticket(scope: TicketScope) -> (String, u64) {
    let ticket = issue_ticket_internal(scope, TICKET_TTL);
    (ticket, TICKET_TTL_SECS)
}

fn issue_ticket_internal(scope: TicketScope, ttl: Duration) -> String {
    let mut store = lock_tickets();
    let now = Instant::now();
    prune_expired(&mut store, now);

    if store.tickets.len() >= TICKET_MAP_CAP {
        if let Some(oldest_key) = store
            .tickets
            .iter()
            .min_by_key(|(_, entry)| entry.expires_at)
            .map(|(k, _)| k.clone())
        {
            store.tickets.remove(&oldest_key);
        }
    }

    let ticket = generate_ticket_id();
    store.tickets.insert(
        ticket.clone(),
        TicketEntry {
            scope,
            expires_at: now + ttl,
        },
    );
    ticket
}

/// 消费一次性票据：验证存在、未过期且作用域匹配后立即销毁（拒绝二次重放）。
pub fn consume_ticket(ticket: &str, expected_scope: TicketScope) -> bool {
    if ticket.is_empty() {
        return false;
    }
    let mut store = lock_tickets();
    let now = Instant::now();
    prune_expired(&mut store, now);

    let Some(entry) = store.tickets.remove(ticket) else {
        return false;
    };
    if entry.expires_at <= now {
        return false;
    }
    entry.scope == TicketScope::Any || entry.scope == expected_scope
}

#[cfg(test)]
pub fn issue_ticket_with_ttl(scope: TicketScope, ttl: Duration) -> String {
    issue_ticket_internal(scope, ttl)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generate_token_is_32_hex_chars() {
        let token = generate_token();
        assert_eq!(token.len(), 32);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn generate_token_is_unique() {
        let a = generate_token();
        let b = generate_token();
        assert_ne!(a, b);
    }

    #[test]
    fn verify_bearer_accepts_sha256_and_legacy_md5() {
        let raw = "secret-token-2026";
        assert!(verify_bearer_credential(&sha256_hex(raw), raw));
        assert!(verify_bearer_credential(&md5_hex(raw), raw));
        assert!(!verify_bearer_credential(raw, raw));
        assert!(!verify_bearer_credential("wrong", raw));
        assert!(!verify_bearer_credential("", raw));
    }

    #[test]
    fn ticket_is_single_use_and_scope_checked() {
        let (ws_ticket, ttl) = issue_ticket(TicketScope::Ws);
        assert_eq!(ttl, TICKET_TTL_SECS);
        assert_eq!(ws_ticket.len(), 64);

        // 作用域不匹配时消耗掉并拒绝（防止探测复用）
        assert!(!consume_ticket(&ws_ticket, TicketScope::File));
        assert!(!consume_ticket(&ws_ticket, TicketScope::Ws));

        let (t2, _) = issue_ticket(TicketScope::Ws);
        assert!(consume_ticket(&t2, TicketScope::Ws));
        // 二次重放必须被拒
        assert!(!consume_ticket(&t2, TicketScope::Ws));

        let (any_ticket, _) = issue_ticket(TicketScope::Any);
        assert!(consume_ticket(&any_ticket, TicketScope::File));
    }

    #[test]
    fn expired_ticket_is_rejected() {
        let t = issue_ticket_with_ttl(TicketScope::Ws, Duration::from_millis(1));
        std::thread::sleep(Duration::from_millis(10));
        assert!(!consume_ticket(&t, TicketScope::Ws));
    }
}
