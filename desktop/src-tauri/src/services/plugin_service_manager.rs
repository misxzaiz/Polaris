//! 插件服务管理器
//!
//! 管理插件声明的后台服务的完整生命周期：
//! - 启动 / 停止 / 重启服务
//! - 健康检查（HTTP probe）
//! - 自动重启（指数退避 + maxRestarts）
//! - 端口分配
//!
//! 设计要点：
//! - 整体放进 `Arc<PluginServiceManager>`，方法签名 `&self`，便于放入 Tauri State 共享。
//! - 内部状态用 `tokio::sync::Mutex` 包裹，所有持锁→await 的路径都先取 clone 再释放锁，
//!   避免跨 await 持锁导致的死锁。
//! - 健康检查通过 `tokio::spawn` 周期任务，仅 HTTP 类型服务才启用。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, watch, Mutex, Notify};

use crate::error::{AppError, Result};
use crate::models::plugin::{DiscoveredPluginManifest, PluginServiceManifestContribution};

/// 停止等待 finalize 的上限：kill(TerminateProcess) + wait 通常毫秒级，
/// 超时说明进程不可杀（系统级卡死），返回时状态可能仍是 Stopping——
/// 状态由 watcher 最终收敛，不无限阻塞调用方。
const STOP_FINALIZE_TIMEOUT: Duration = Duration::from_secs(5);

/// 服务稳定运行时长：超过该值后自然退出，restart_count 清零再计
/// （否则偶发退出累计 3 次后自动重启永久失效——审计 X2-⑤）。
const STABLE_UPTIME_SECS: u64 = 60;

/// healthCheck 连续失败判死阈值：达到后置 Error 并停止探测
/// （进程退出/重启仍由 process_watcher 处理——审计 P1-2）。
const HEALTH_FAIL_THRESHOLD: u32 = 3;

/// 启动宽限期（spec audit-startup-firsttoken-root-cure §D.2，P0-3）：
/// 宿主 setup 完成前后的一段时间内，健康检查失败与进程退出多为
/// 宿主自身忙（审计/引擎初始化）或**多实例同启互踩插件端口**（2026-10-30
/// 生产实证：一天 91 次 auto-restart / 178 次「端口已被其他插件服务占用」，
/// 全部聚簇在启动时刻）——宽限期内不判死、不消耗重启预算，重启统一
/// 延迟到宽限结束后带随机抖动执行，避免多实例同拍继续互踩。
const BOOT_GRACE: Duration = Duration::from_secs(45);

/// 端口分配 bind 探测候选上限（10000-60000 共 5 万个候选，正常几十次内命中）
const PORT_PROBE_MAX_ATTEMPTS: u32 = 256;

/// 服务类型
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServiceType {
    Http,
    Stdio,
    Worker,
}

impl ServiceType {
    // 保留固有方法而非实现 FromStr：本解析是宽松语义（未知值回落 Worker），
    // 与 FromStr 的 Result 失败语义不符（clippy::should_implement_trait）
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "http" => ServiceType::Http,
            "stdio" => ServiceType::Stdio,
            _ => ServiceType::Worker,
        }
    }
}

/// 服务状态
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServiceState {
    Starting,
    Running,
    Stopping,
    Stopped,
    Error,
}

/// 服务状态信息（对外返回）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub service_id: String,
    pub plugin_id: String,
    pub state: ServiceState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uptime: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub restart_count: u32,
}

/// 启动选项（由调用方提供运行时上下文）
#[derive(Debug, Clone, Default)]
pub struct StartContext {
    pub workspace_path: Option<String>,
    pub app_config_dir: Option<String>,
}

/// 管理的服务（内部状态）
///
/// 进程所有权（2026-10-24 审计 X2 修复）：child 由 `spawn_process_watcher`
/// **参数持有**，不再经 map 交接——历史设计 watcher 启动即 `take()` 走 child，
/// `stop_service` 随后 `take()` 恒得 None，kill 分支永远不执行，导致
/// 停止/重启后进程不死（僵尸占端口、双进程并存）。现在「谁持有谁负责杀」：
/// 停止请求经 `stop_signal` 通知 watcher，由 watcher kill + wait + 收尾。
struct ManagedService {
    contribution: PluginServiceManifestContribution,
    plugin_id: String,
    install_path: String,
    ctx: StartContext,
    status: ServiceStatus,
    started_at: Option<Instant>,
    /// 自动重启控制：true 表示进程退出后允许重启
    auto_restart_enabled: bool,
    /// 停止信号（stop_service → watcher；Notify permit 语义，先通知后等待不丢失）
    stop_signal: Arc<Notify>,
    /// 终态信号（watcher → stop_service；终态置 true。watch channel 存值，
    /// 「watcher 先收尾、stop 后订阅」与反序都不丢）
    finalize: watch::Sender<bool>,
}

/// 插件服务管理器
pub struct PluginServiceManager {
    services: Mutex<HashMap<String, ManagedService>>,
    allocated_ports: Mutex<Vec<u16>>,
    port_counter: Mutex<u16>,
    /// 宿主自身监听端口（web 服务 / ask_listener 池），插件分配时避让
    /// （审计 P1-1：此前插件端口与宿主端口体系互不感知）。
    reserved_host_ports: Vec<u16>,
    /// 服务状态变更流（前端回推：UI 长期陈旧问题的修复通道，审计 P1-3）。
    /// 无订阅者时 send 的 Err 被忽略。
    status_events: broadcast::Sender<ServiceStatus>,
    /// 管理器构造时刻（≈ `create_app_state` 起点）。
    /// spec §D.2 要求宽限从「宿主 setup 完成」起算，但构造点早于窗口创建/插件
    /// discover 10-15s——单用此值会让宽限提前耗尽。故仅作 setup 未标记时的兜底。
    booted_at: Instant,
    /// 宿主 setup 完成时刻（lib.rs setup 闭包末尾 `mark_setup_done()` 写入）。
    /// `boot_grace_remaining()` 优先以此为准；None（setup 异常未标记）回退 `booted_at`，
    /// 防御性保证宽限不丢失。加固 spec H-1。
    setup_done_at: OnceLock<Instant>,
}

impl PluginServiceManager {
    pub fn new() -> Self {
        Self::with_reserved_ports(Vec::new())
    }

    /// 构造（带宿主保留端口表：分配/声明时避让）
    pub fn with_reserved_ports(reserved_host_ports: Vec<u16>) -> Self {
        let (status_events, _) = broadcast::channel(64);
        Self {
            services: Mutex::new(HashMap::new()),
            allocated_ports: Mutex::new(Vec::new()),
            port_counter: Mutex::new(10000),
            reserved_host_ports,
            status_events,
            booted_at: Instant::now(),
            setup_done_at: OnceLock::new(),
        }
    }

    /// 标记宿主 setup 完成（宽限期真正起算点，spec §D.2 / 加固 H-1）。
    /// lib.rs setup 闭包末尾调用；重复调用以首次为准（幂等）。
    pub fn mark_setup_done(&self) {
        let _ = self.setup_done_at.set(Instant::now());
    }

    /// 启动宽限剩余时长（None = 已过宽限期，spec §D.2）。
    /// 优先用 `setup_done_at`，未标记时回退 `booted_at`（防御性兜底）。
    fn boot_grace_remaining(&self) -> Option<Duration> {
        let anchor = self.setup_done_at.get().unwrap_or(&self.booted_at);
        let elapsed = anchor.elapsed();
        if elapsed < BOOT_GRACE {
            Some(BOOT_GRACE - elapsed)
        } else {
            None
        }
    }

    /// 订阅服务状态变更（接线层转发到前端 `plugin.service.status` 事件）
    pub fn subscribe_status(&self) -> broadcast::Receiver<ServiceStatus> {
        self.status_events.subscribe()
    }

    /// 状态变更广播（fire-and-forget）
    fn publish(&self, status: &ServiceStatus) {
        let _ = self.status_events.send(status.clone());
    }

    /// 端口是否可绑定（OS 级探测：被占/Windows 保留段均 bind 失败——审计 P1-1）
    async fn port_bindable(port: u16) -> bool {
        tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok()
    }

    /// 根据插件列表批量启动（应用启动时使用）
    ///
    /// `plugin_states` 为 `pluginId -> enabled` 的映射；不在 map 中的插件默认按 enabledByDefault 处理。
    pub async fn start_services_for_plugins(
        self: &Arc<Self>,
        plugins: &[DiscoveredPluginManifest],
        plugin_states: &HashMap<String, bool>,
        ctx: StartContext,
    ) -> Vec<ServiceStatus> {
        let mut results = Vec::new();
        for plugin in plugins {
            let enabled = plugin_states
                .get(&plugin.id)
                .copied()
                .unwrap_or(plugin.enabled_by_default);
            if !enabled {
                continue;
            }
            for service in &plugin.contributes.services {
                if !service.auto_start {
                    continue;
                }
                match self
                    .start_service_internal(
                        &plugin.id,
                        service.clone(),
                        plugin.install_path.clone(),
                        ctx.clone(),
                    )
                    .await
                {
                    Ok(status) => results.push(status),
                    Err(e) => {
                        tracing::warn!(
                            plugin_id = %plugin.id,
                            service_id = %service.id,
                            error = %e,
                            "auto-start plugin service failed"
                        );
                    }
                }
            }
        }
        results
    }

    /// 启动单个服务（命令入口）
    pub async fn start_service(
        self: &Arc<Self>,
        plugin_id: &str,
        contribution: PluginServiceManifestContribution,
        plugin_install_path: String,
        ctx: StartContext,
    ) -> Result<ServiceStatus> {
        self.start_service_internal(plugin_id, contribution, plugin_install_path, ctx)
            .await
    }

    async fn start_service_internal(
        self: &Arc<Self>,
        plugin_id: &str,
        contribution: PluginServiceManifestContribution,
        plugin_install_path: String,
        ctx: StartContext,
    ) -> Result<ServiceStatus> {
        let service_key = make_key(plugin_id, &contribution.id);

        // 已在 Running/Starting 则直接返回（Starting 也挡：防自动重启退避窗口内
        // 的并发 start 双拉进程——审计 X2-⑥，历史只挡 Running）
        {
            let services = self.services.lock().await;
            if let Some(existing) = services.get(&service_key) {
                if matches!(
                    existing.status.state,
                    ServiceState::Running | ServiceState::Starting
                ) {
                    return Ok(snapshot_status(existing));
                }
            }
        }

        // 分配端口（P1-1：bind 探测 + 避让宿主端口 + 冲突显式报错，不再静默双启动）
        let port = match contribution.port {
            Some(p) => {
                self.reserve_port(p).await.map_err(|e| {
                    AppError::ProcessError(format!("服务 {} 端口冲突: {}", contribution.id, e))
                })?;
                p
            }
            None => self.allocate_port().await.map_err(|e| {
                AppError::ProcessError(format!("服务 {} 端口分配失败: {}", contribution.id, e))
            })?,
        };

        let args = build_args(&contribution, &plugin_install_path, port, &ctx);

        tracing::info!(
            plugin_id = %plugin_id,
            service_id = %contribution.id,
            cmd = %contribution.command,
            args = ?args,
            cwd = %plugin_install_path,
            port,
            "spawning plugin service"
        );

        // 起进程
        let mut command = Command::new(&contribution.command);
        command
            .args(&args)
            .current_dir(&plugin_install_path)
            .kill_on_drop(true);

        // Windows 下隐藏 console（Tokio Command 自带 creation_flags）
        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let child = match command.spawn() {
            Ok(c) => c,
            Err(e) => {
                // spawn 失败：端口已分配但无进程，回滚防泄漏
                self.release_port(port).await;
                return Err(AppError::ProcessError(format!(
                    "Failed to start service {} (command='{}'): {}",
                    contribution.id, contribution.command, e
                )));
            }
        };

        let pid = child.id().unwrap_or(0);

        // P1-2：声明了 http healthCheck 的服务以 Starting 起步，首次探测成功才
        // 翻 Running（此前 spawn 即 Running，无就绪门槛）
        let has_http_health = contribution.health_check.is_some()
            && contribution.service_type.to_lowercase() == "http";
        let initial_state = if has_http_health {
            ServiceState::Starting
        } else {
            ServiceState::Running
        };

        let status = ServiceStatus {
            service_id: contribution.id.clone(),
            plugin_id: plugin_id.to_string(),
            state: initial_state,
            port: Some(port),
            pid: Some(pid),
            uptime: Some(0),
            last_error: None,
            restart_count: 0,
        };

        let stop_signal = Arc::new(Notify::new());
        let (finalize, _finalize_rx) = watch::channel(false);

        // 写入 map，然后立即把 child 移交 watcher（map 不持有进程句柄）
        {
            let mut services = self.services.lock().await;
            // restart_count 规则（审计 X2-⑤）：
            // - Starting（自动重启窗口，watcher 递增后转拉起）→ 保留计数
            // - 其余（用户手动 start/restart，前态 Stopped/Error）→ 清零重计
            let restart_count = match services.get(&service_key) {
                Some(m) if m.status.state == ServiceState::Starting => m.status.restart_count,
                _ => 0,
            };
            let mut status_with_history = status.clone();
            status_with_history.restart_count = restart_count;
            services.insert(
                service_key.clone(),
                ManagedService {
                    contribution: contribution.clone(),
                    plugin_id: plugin_id.to_string(),
                    install_path: plugin_install_path.clone(),
                    ctx: ctx.clone(),
                    status: status_with_history,
                    started_at: Some(Instant::now()),
                    auto_restart_enabled: contribution.restart_on_failure,
                    stop_signal: stop_signal.clone(),
                    finalize,
                },
            );
        }

        // 启动进程监视任务（持有 child：等退出 → 触发重启或停止收尾；响应停止信号）
        self.spawn_process_watcher(
            plugin_id.to_string(),
            contribution.id.clone(),
            child,
            stop_signal,
        );

        // 启动健康检查任务（仅 http 型；Starting→Running 门控 + 连续失败判死）
        if has_http_health {
            self.spawn_health_check(plugin_id.to_string(), contribution.id.clone());
        }

        // P1-3：状态回推
        let services = self.services.lock().await;
        let snapshot = services
            .get(&service_key)
            .map(snapshot_status)
            .unwrap_or_else(|| status.clone());
        self.publish(&snapshot);
        Ok(snapshot)
    }

    /// 停止单个服务
    ///
    /// X2 修复后的语义：本方法**不直接 kill**（不持有 child）；置 Stopping +
    /// 关自动重启 → 经 `stop_signal` 通知 watcher（child 持有者）执行
    /// kill + wait + 收尾（含端口释放，时序保证「进程真退出后才释放端口」，
    /// 杜绝僵尸占端口后的再分配冲突），并在 finalize 通道上等待收尾完成
    /// （上限 `STOP_FINALIZE_TIMEOUT`）。
    pub async fn stop_service(
        self: &Arc<Self>,
        plugin_id: &str,
        service_id: &str,
    ) -> Result<ServiceStatus> {
        let service_key = make_key(plugin_id, service_id);

        let stopped_snapshot = || ServiceStatus {
            service_id: service_id.to_string(),
            plugin_id: plugin_id.to_string(),
            state: ServiceState::Stopped,
            port: None,
            pid: None,
            uptime: None,
            last_error: None,
            restart_count: 0,
        };

        let (stop_signal, mut finalize_rx) = {
            let mut services = self.services.lock().await;
            match services.get_mut(&service_key) {
                Some(managed) => {
                    // 已是终态（进程必已退出，端口已由 watcher 收尾释放）
                    if matches!(
                        managed.status.state,
                        ServiceState::Stopped | ServiceState::Error
                    ) {
                        return Ok(snapshot_status(managed));
                    }
                    managed.auto_restart_enabled = false; // 阻止后续自动重启
                    managed.status.state = ServiceState::Stopping;
                    let snap = snapshot_status(managed);
                    self.publish(&snap);
                    (managed.stop_signal.clone(), managed.finalize.subscribe())
                }
                None => return Ok(stopped_snapshot()),
            }
        };

        // 通知 watcher 停止（Notify permit 语义：watcher 尚未进入 select 也无妨）
        stop_signal.notify_one();

        // 等 watcher 收尾（终态置 true / 通道关闭）；上限 STOP_FINALIZE_TIMEOUT。
        // 超时不代表失败——极退避窗口内的停止由 watcher 退避后复查收敛（见
        // spawn_process_watcher），此处不无限阻塞调用方。
        let _ = tokio::time::timeout(STOP_FINALIZE_TIMEOUT, async {
            loop {
                if *finalize_rx.borrow_and_update() {
                    break;
                }
                if finalize_rx.changed().await.is_err() {
                    break; // watcher 结束（通道关闭），读最终状态即可
                }
            }
        })
        .await;

        let mut services = self.services.lock().await;
        if let Some(managed) = services.get_mut(&service_key) {
            return Ok(snapshot_status(managed));
        }
        Ok(stopped_snapshot())
    }

    /// 停止指定插件的所有服务
    pub async fn stop_services_for_plugin(
        self: &Arc<Self>,
        plugin_id: &str,
    ) -> Result<Vec<ServiceStatus>> {
        let service_ids: Vec<String> = {
            let services = self.services.lock().await;
            services
                .values()
                .filter(|m| m.plugin_id == plugin_id)
                .map(|m| m.contribution.id.clone())
                .collect()
        };

        let mut result = Vec::new();
        for sid in service_ids {
            if let Ok(s) = self.stop_service(plugin_id, &sid).await {
                result.push(s);
            }
        }
        Ok(result)
    }

    /// 重启服务
    pub async fn restart_service(
        self: &Arc<Self>,
        plugin_id: &str,
        service_id: &str,
    ) -> Result<ServiceStatus> {
        // 取出 contribution / install_path / ctx 备用
        let saved = {
            let services = self.services.lock().await;
            services
                .get(&make_key(plugin_id, service_id))
                .map(|m| (m.contribution.clone(), m.install_path.clone(), m.ctx.clone()))
        };

        let (contribution, install_path, ctx) = match saved {
            Some(v) => v,
            None => {
                return Err(AppError::ProcessError(format!(
                    "Service {}/{} not registered",
                    plugin_id, service_id
                )));
            }
        };

        self.stop_service(plugin_id, service_id).await?;
        self.start_service(plugin_id, contribution, install_path, ctx)
            .await
    }

    /// 获取所有服务状态
    pub async fn list_status(&self) -> Vec<ServiceStatus> {
        let services = self.services.lock().await;
        services.values().map(snapshot_status).collect()
    }

    /// 获取单个服务状态
    pub async fn get_status(
        &self,
        plugin_id: &str,
        service_id: &str,
    ) -> Option<ServiceStatus> {
        let services = self.services.lock().await;
        services.get(&make_key(plugin_id, service_id)).map(snapshot_status)
    }

    /// 停止所有服务（应用退出时使用；W0-D4：并发下发并等待，避免单服务慢停吃光全局退出超时）
    pub async fn stop_all(self: &Arc<Self>) {
        let keys: Vec<(String, String)> = {
            let services = self.services.lock().await;
            services
                .values()
                .map(|m| (m.plugin_id.clone(), m.contribution.id.clone()))
                .collect()
        };
        if keys.is_empty() {
            return;
        }
        let mut join_set = tokio::task::JoinSet::new();
        for (pid, sid) in keys {
            let mgr = Arc::clone(self);
            join_set.spawn(async move {
                let _ = mgr.stop_service(&pid, &sid).await;
            });
        }
        while join_set.join_next().await.is_some() {}
    }

    // === 内部 ===

    /// 健康检查任务：周期发 GET 请求（P1-2 状态机化）：
    /// - Starting 门控：首次探测成功翻 Running（spawn 不再直接等于就绪）；
    /// - 连续失败 ≥HEALTH_FAIL_THRESHOLD → 置 Error 并停止探测
    ///   （进程退出/自动重启仍由 process_watcher 独立处理）。
    fn spawn_health_check(self: &Arc<Self>, plugin_id: String, service_id: String) {
        let manager = self.clone();
        let key = make_key(&plugin_id, &service_id);

        tokio::spawn(async move {
            // 给进程一个初始预热时间
            tokio::time::sleep(Duration::from_secs(2)).await;

            let mut consecutive_failures: u32 = 0;

            loop {
                // 取必要参数 + 检查是否仍在运行
                let probe = {
                    let services = manager.services.lock().await;
                    let m = match services.get(&key) {
                        Some(m) => m,
                        None => return, // 服务已被移除
                    };
                    // Stopped/Error 终态（watcher 收尾）→ 探针退出
                    if matches!(
                        m.status.state,
                        ServiceState::Stopped | ServiceState::Stopping
                    ) {
                        return;
                    }
                    let port = m.status.port.unwrap_or(0);
                    let path = m
                        .contribution
                        .health_check
                        .clone()
                        .unwrap_or_else(|| "/".to_string());
                    let timeout_ms = m.contribution.health_check_timeout.unwrap_or(3000);
                    (port, path, timeout_ms)
                };

                let (port, path, timeout_ms) = probe;
                let url = format!("http://127.0.0.1:{}{}", port, path);

                let client_result = reqwest::Client::builder()
                    .timeout(Duration::from_millis(timeout_ms))
                    .build();

                let ok = if let Ok(client) = client_result {
                    matches!(client.get(&url).send().await, Ok(resp) if resp.status().is_success())
                } else {
                    false
                };

                if ok {
                    consecutive_failures = 0;
                    let mut services = manager.services.lock().await;
                    if let Some(m) = services.get_mut(&key) {
                        if m.status.state == ServiceState::Starting {
                            m.status.state = ServiceState::Running;
                            m.status.last_error = None;
                            let snap = snapshot_status(m);
                            drop(services);
                            manager.publish(&snap);
                            tracing::info!(
                                plugin_id = %plugin_id,
                                service_id = %service_id,
                                "plugin service health check passed, Starting → Running"
                            );
                            continue;
                        }
                    }
                } else if manager.boot_grace_remaining().is_some() {
                    // 启动宽限（spec §D.2，P0-3）：宿主 setup 窗口内的健康失败
                    // 多为宿主自身忙或多实例端口互踩——不判死、探针不退出、
                    // 计数归零（宽限后重新累计 HEALTH_FAIL_THRESHOLD 连败）。
                    consecutive_failures = 0;
                    let mut services = manager.services.lock().await;
                    if let Some(m) = services.get_mut(&key) {
                        m.status.last_error =
                            Some(format!("health check failed during boot grace: {}", url));
                    }
                    drop(services);
                    tracing::warn!(
                        plugin_id = %plugin_id,
                        service_id = %service_id,
                        "plugin service health check failed during boot grace, skipping unhealthy marking"
                    );
                } else {
                    consecutive_failures += 1;
                    let mut services = manager.services.lock().await;
                    if let Some(m) = services.get_mut(&key) {
                        m.status.last_error =
                            Some(format!("health check failed ({}): {}", consecutive_failures, url));
                        if consecutive_failures >= HEALTH_FAIL_THRESHOLD
                            && m.status.state != ServiceState::Error
                        {
                            m.status.state = ServiceState::Error;
                            let snap = snapshot_status(m);
                            drop(services);
                            manager.publish(&snap);
                            tracing::error!(
                                plugin_id = %plugin_id,
                                service_id = %service_id,
                                consecutive_failures,
                                "plugin service unhealthy, marked Error (process lifecycle stays with process_watcher)"
                            );
                            return;
                        }
                    }
                }

                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });
    }

    /// 进程退出监视（X2 修复后的形态，2026-10-24 审计）：
    /// - **参数持有 child**（不经 map 交接）——「谁持有谁负责杀」；
    /// - `select!` 同时等「停止信号」与「进程退出」（tokio `Child::wait`
    ///   cancel-safe，取消后重建 future 无泄漏）；
    /// - 所有终态路径统一收尾：置终态 → **进程真退出后才释放端口** →
    ///   finalize 通道置 true（唤醒等待中的 stop_service）；
    /// - 自动重启退避 sleep 后**复查停止意图**：停止请求落在退避窗口内时
    ///   收敛为 Stopped，而不是继续拉起。
    fn spawn_process_watcher(
        self: &Arc<Self>,
        plugin_id: String,
        service_id: String,
        mut child: Child,
        stop_signal: Arc<Notify>,
    ) {
        let manager = self.clone();
        let key = make_key(&plugin_id, &service_id);

        tokio::spawn(async move {
            // 两条出路：用户请求停止（杀进程树 + wait） / 进程自然退出
            let (user_stop, exit_note) = tokio::select! {
                _ = stop_signal.notified() => {
                    kill_child_tree(&mut child).await;
                    (true, "stopped by user".to_string())
                }
                res = child.wait() => {
                    let msg = match &res {
                        Ok(status) => format!("exited with {:?}", status),
                        Err(e) => format!("wait failed: {}", e),
                    };
                    tracing::info!(
                        plugin_id = %plugin_id,
                        service_id = %service_id,
                        "plugin service process {}",
                        msg
                    );
                    (false, msg)
                }
            };

            // 锁内只改状态/取决策数据（文件头纪律：持锁不跨 await 做副作用）
            // decision = (待释放端口, 重启参数)
            let decision = {
                let mut services = manager.services.lock().await;
                let m = match services.get_mut(&key) {
                    Some(m) => m,
                    None => return, // 记录已被移除，无需收尾
                };
                let port = m.status.port.take();

                if user_stop || !m.auto_restart_enabled {
                    m.status.state = ServiceState::Stopped;
                    m.status.pid = None;
                    m.status.uptime = None;
                    m.started_at = None;
                    (port, None)
                } else if manager.boot_grace_remaining().is_some() {
                    // 启动宽限内的退出（spec §D.2，P0-3）：退出是环境性的
                    // （多实例端口互踩/宿主忙），不消耗 max_restarts 预算
                    // （计数不增），仍进重启队列——延迟由下方退避处统一
                    // 扩展到宽限结束 + 抖动。
                    m.status.state = ServiceState::Starting;
                    m.status.pid = None;
                    m.status.last_error = Some(exit_note);
                    (
                        port,
                        Some((
                            m.plugin_id.clone(),
                            m.contribution.clone(),
                            m.install_path.clone(),
                            m.ctx.clone(),
                            m.status.restart_count,
                        )),
                    )
                } else {
                    // 稳定运行 ≥STABLE_UPTIME_SECS 后自然退出 → 计数清零再计
                    let uptime = m
                        .started_at
                        .map(|t| t.elapsed().as_secs())
                        .unwrap_or(0);
                    if uptime >= STABLE_UPTIME_SECS {
                        m.status.restart_count = 0;
                    }
                    if m.status.restart_count >= m.contribution.max_restarts {
                        m.status.state = ServiceState::Error;
                        m.status.pid = None;
                        m.status.uptime = None;
                        m.started_at = None;
                        m.status.last_error = Some(format!(
                            "Exceeded max restarts ({})",
                            m.contribution.max_restarts
                        ));
                        tracing::error!(
                            plugin_id = %m.plugin_id,
                            service_id = %m.contribution.id,
                            "plugin service exceeded max restarts"
                        );
                        (port, None)
                    } else {
                        m.status.restart_count += 1;
                        m.status.state = ServiceState::Starting;
                        m.status.pid = None;
                        m.status.last_error = Some(exit_note);
                        (
                            port,
                            Some((
                                m.plugin_id.clone(),
                                m.contribution.clone(),
                                m.install_path.clone(),
                                m.ctx.clone(),
                                m.status.restart_count,
                            )),
                        )
                    }
                }
            };

            // 锁外副作用：释放端口（进程已退出，此刻释放安全——修复「端口先释放
            // 而进程未死，新服务 bind 失败却被标 Running」的错序）
            if let Some(p) = decision.0 {
                manager.release_port(p).await;
            }

            // 重启路径（进入 Starting）：回推状态（终态路径在各自分支 publish）
            if decision.1.is_some() {
                let services = manager.services.lock().await;
                if let Some(m) = services.get(&key) {
                    let snap = snapshot_status(m);
                    drop(services);
                    manager.publish(&snap);
                }
            }

            // 非重启终态（用户停止 / 自动重启关闭 / 超限 Error）：finalize 通知后结束
            let Some((pid, contribution, install_path, ctx, attempt)) = decision.1 else {
                let services = manager.services.lock().await;
                if let Some(m) = services.get(&key) {
                    let _ = m.finalize.send(true);
                    let snap = snapshot_status(m);
                    drop(services);
                    manager.publish(&snap);
                }
                return;
            };

            // 指数退避
            let delay_secs = std::cmp::min(2u64.pow(attempt.min(6)), 60);
            // 启动宽限（spec §D.2，P0-3）：宽限内的重启延迟到宽限结束 +
            // 随机抖动。抖动掺入进程级纳秒（三实例的决策时刻天然错开），
            // 避免多实例同拍重启继续互踩插件端口——那正是宽限期存在的原因。
            let delay_secs = match manager.boot_grace_remaining() {
                Some(remain) => {
                    let id_salt: u64 = pid.bytes().map(|b| b as u64).sum();
                    let nanos = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.subsec_nanos() as u64)
                        .unwrap_or(0);
                    remain.as_secs() + ((nanos ^ id_salt) % 15)
                }
                None => delay_secs,
            };
            // W0-D4：退避等待同时监听 stop_signal，应用退出/手动停机立即唤醒不再白等
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(delay_secs)) => {}
                _ = stop_signal.notified() => {}
            }

            // 退避窗口内收到停止请求（stop_service 已置 auto_restart_enabled=false）
            // → 收敛为 Stopped + finalize，不再拉起
            let still_enabled = {
                let services = manager.services.lock().await;
                services
                    .get(&key)
                    .map(|m| m.auto_restart_enabled)
                    .unwrap_or(false)
            };
            if !still_enabled {
                tracing::info!(
                    plugin_id = %pid,
                    service_id = %contribution.id,
                    "stop requested during restart backoff, giving up auto-restart"
                );
                let mut services = manager.services.lock().await;
                if let Some(m) = services.get_mut(&key) {
                    m.status.state = ServiceState::Stopped;
                    m.status.pid = None;
                    m.status.uptime = None;
                    m.started_at = None;
                    let _ = m.finalize.send(true);
                    let snap = snapshot_status(m);
                    drop(services);
                    manager.publish(&snap);
                }
                return;
            }

            tracing::info!(
                plugin_id = %pid,
                service_id = %contribution.id,
                attempt,
                "auto-restarting plugin service"
            );

            if let Err(e) = manager
                .start_service_internal(&pid, contribution.clone(), install_path, ctx)
                .await
            {
                tracing::error!(
                    plugin_id = %pid,
                    service_id = %contribution.id,
                    error = %e,
                    "auto-restart failed"
                );
                let mut services = manager.services.lock().await;
                if let Some(m) = services.get_mut(&key) {
                    m.status.state = ServiceState::Error;
                    m.status.last_error = Some(e.to_string());
                    let _ = m.finalize.send(true);
                    let snap = snapshot_status(m);
                    drop(services);
                    manager.publish(&snap);
                }
            }
        });
    }

    /// 分配端口（P1-1）：计数器候选 → 跳过本管理器已分配/宿主保留端口 →
    /// OS bind 探测（被占/Windows 保留段自动跳过）→ 记账返回。
    /// 探测循环上限 PORT_PROBE_MAX_ATTEMPTS，超限显式报错（不再无限绕圈）。
    async fn allocate_port(&self) -> std::result::Result<u16, String> {
        let mut counter = self.port_counter.lock().await;
        let mut ports = self.allocated_ports.lock().await;
        for _ in 0..PORT_PROBE_MAX_ATTEMPTS {
            let port = *counter;
            *counter = if *counter >= 60000 {
                10000
            } else {
                *counter + 1
            };
            if ports.contains(&port) || self.reserved_host_ports.contains(&port) {
                continue;
            }
            // 探测期间持有 port 锁：分配本就串行化（互斥），且避免两路并发
            // 同时探测同一端口的竞态。tokio Mutex 持锁跨 await 无 std 死锁风险。
            if !Self::port_bindable(port).await {
                continue;
            }
            ports.push(port);
            return Ok(port);
        }
        Err(format!(
            "连续 {} 个候选端口均不可绑定",
            PORT_PROBE_MAX_ATTEMPTS
        ))
    }

    /// 预留 manifest 声明的固定端口（P1-1）：查重（本管理器内冲突）+ 避让
    /// 宿主端口 + OS bind 探测，冲突显式报错（此前静默记账、可双启动）。
    async fn reserve_port(&self, port: u16) -> std::result::Result<(), String> {
        {
            let ports = self.allocated_ports.lock().await;
            if ports.contains(&port) {
                return Err(format!(
                    "端口 {} 已被其他插件服务占用",
                    port
                ));
            }
            if self.reserved_host_ports.contains(&port) {
                return Err(format!("端口 {} 与宿主服务端口冲突", port));
            }
        }
        if !Self::port_bindable(port).await {
            return Err(format!(
                "端口 {} 已被外部进程占用（非本管理器分配）",
                port
            ));
        }
        let mut ports = self.allocated_ports.lock().await;
        // 双检：探测窗口内可能被并发 reserve 抢占
        if ports.contains(&port) {
            return Err(format!("端口 {} 已被其他插件服务占用", port));
        }
        ports.push(port);
        Ok(())
    }

    async fn release_port(&self, port: u16) {
        let mut ports = self.allocated_ports.lock().await;
        ports.retain(|&p| p != port);
    }
}

impl Default for PluginServiceManager {
    fn default() -> Self {
        Self::new()
    }
}

/// 终止插件子进程及其整个子进程树（W0-D4）：
/// Windows 下 `child.start_kill()` 仅 TerminateProcess 直接子进程，
/// 经 `cmd /c` / `node` / `uv` 拉起的孙进程会变孤儿，故先 `taskkill /T /F /PID` 清理整棵树。
async fn kill_child_tree(child: &mut Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let mut cmd = tokio::process::Command::new("taskkill");
        cmd.args(["/T", "/F", "/PID", &pid.to_string()]);
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        let _ = tokio::time::timeout(Duration::from_millis(1500), cmd.output()).await;
    }
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(1500), child.wait()).await;
}

fn make_key(plugin_id: &str, service_id: &str) -> String {
    format!("{}::{}", plugin_id, service_id)
}

fn snapshot_status(m: &ManagedService) -> ServiceStatus {
    let mut s = m.status.clone();
    if let Some(started_at) = m.started_at {
        if s.state == ServiceState::Running {
            s.uptime = Some(started_at.elapsed().as_secs());
        }
    }
    s
}

fn build_args(
    contribution: &PluginServiceManifestContribution,
    plugin_install_path: &str,
    port: u16,
    ctx: &StartContext,
) -> Vec<String> {
    // 规范化插件目录，避免双反斜杠混合分隔符在 node 路径解析时打架
    let normalized_dir = PathBuf::from(plugin_install_path)
        .to_string_lossy()
        .to_string();
    let workspace = ctx.workspace_path.clone().unwrap_or_default();
    let config_dir = ctx.app_config_dir.clone().unwrap_or_default();

    contribution
        .args_template
        .iter()
        .map(|arg| {
            arg.replace("{{port}}", &port.to_string())
                .replace("{{serviceId}}", &contribution.id)
                .replace("{{pluginDir}}", &normalized_dir)
                .replace("{{workspacePath}}", &workspace)
                .replace("{{appConfigDir}}", &config_dir)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// H-1：mark_setup_done 后，宽限从标记时刻起算（非构造时刻）。
    /// 构造后立即 mark，剩余应接近完整 BOOT_GRACE（允许少量调度抖动）。
    #[test]
    fn boot_grace_anchors_to_setup_done_marker() {
        let mgr = PluginServiceManager::new();

        // 未标记前：宽限从 booted_at（构造时刻）起算，剩余 ≤ BOOT_GRACE
        let before = mgr.boot_grace_remaining();
        assert!(before.is_some(), "构造后未过宽限应有剩余");
        assert!(
            before.unwrap() <= BOOT_GRACE,
            "剩余不应超过完整宽限"
        );

        // 标记 setup 完成
        mgr.mark_setup_done();

        // 标记后：剩余应基于 mark 时刻，接近完整 BOOT_GRACE
        let after = mgr.boot_grace_remaining().expect("标记后仍在宽限内");
        assert!(
            after > before.unwrap(),
            "mark 后剩余应大于未标记时（anchor 推迟到 mark 时刻）"
        );
        // 容忍 ~50ms 抖动
        let lower_bound = BOOT_GRACE.checked_sub(Duration::from_millis(50)).unwrap();
        assert!(
            after >= lower_bound,
            "标记后剩余应接近完整 BOOT_GRACE（实际 {:?}，下界 {:?}）",
            after,
            lower_bound
        );
    }

    /// H-1：mark_setup_done 幂等——重复调用以首次为准。
    #[test]
    fn mark_setup_done_is_idempotent() {
        let mgr = PluginServiceManager::new();
        mgr.mark_setup_done();
        let first = mgr.boot_grace_remaining();

        // 推进一点时间
        std::thread::sleep(Duration::from_millis(20));
        mgr.mark_setup_done(); // 二次标记，应被忽略
        let second = mgr.boot_grace_remaining();

        // 二次标记后 anchor 不变 → 剩余应比首次略小（时间推进了）
        assert!(
            second < first,
            "二次 mark 应被忽略，anchor 不变，剩余应随时间递减"
        );
    }
}
