// Polaris Lite 桌面壳（P0）
//
// 职责（spec：lite/docs/desktop-app-plan.md §三）：
//  1. 选端口（默认 9830，被占递增重试）并 spawn `node server/prod-server.mjs`
//     （env：PORT / HOST=127.0.0.1 / PLITE_DATA_DIR；cwd=lite 仓根，dist 解析 cwd 敏感）；
//  2. 健康检查：轮询 http://127.0.0.1:<port>/healthz 直到就绪（超时 30s）；
//  3. 就绪后把主窗口导航到宿主地址；
//  4. 退出清理（双保险）：
//     a. Windows Job Object（KILL_ON_JOB_CLOSE）：node 及其子孙全部进 Job，
//        壳无论怎么退出（关窗 / 强杀 / 崩溃），内核连带杀光整棵树——根治「壳死了 node 残留」；
//     b. 窗口 Destroyed 事件显式 taskkill /T：正常关窗路径的确定性收尾。
//     （实测坑：仅靠 Destroyed 事件，taskkill /F 强杀壳时 node 会残留——Job Object 才是保底。）
//
// 本壳零业务：不解析 Lite 数据、不代理 API、不做 UI 业务，只做「拉起 + 指路 + 收尾」。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, WebviewWindow};

/// 壳默认端口（spec D1）：固定值便于用户/防火墙预期；被占时在壳内递增探测。
const BASE_PORT: u16 = 9830;
/// 端口探测上限（9830..=9850）。
const PORT_SPAN: u16 = 20;
/// 健康检查轮询间隔。
const POLL_INTERVAL: Duration = Duration::from_millis(400);
/// 健康检查总超时（node 冷启动 + 44 个 server 半边装配）。
const HEALTH_TIMEOUT: Duration = Duration::from_secs(30);

/// 被拉起的 node 子进程句柄；Drop 时兜底 kill（正常路径走 taskkill 杀树）。
static BACKEND: Mutex<Option<Child>> = Mutex::new(None);

/// 进程级 Job（KILL_ON_JOB_CLOSE）：壳死亡时内核杀光 node 树。
/// OnceLock 惰性创建——首次 spawn 前建好，之后所有壳拉起的子进程共用同一 Job。
#[cfg(windows)]
static JOB: std::sync::OnceLock<job::JobHandle> = std::sync::OnceLock::new();

/// 取（或首次创建）进程级 Job。创建失败时返回占位错误——Job 是保底而非主路径，
/// 失败只降级到 Destroyed 事件清理，不阻断宿主启动。
#[cfg(windows)]
fn job_or_init() -> &'static job::JobHandle {
    JOB.get_or_init(|| match job::create_kill_on_close_job() {
        Ok(h) => h,
        Err(reason) => {
            eprintln!("[polaris-lite-desktop] Job 创建失败（{reason}），本次会话退回事件清理兜底");
            // 创建失败也要给一个可用句柄让 get_or_init 返回——用零句柄占位，
            // assign 对零句柄会 OpenProcess 后 Assign 失败，自然落入兜底日志。
            job::JobHandle::placeholder()
        }
    })
}

/// 在回环上找一个可绑端口（connect 探测失败 = 空闲）。
fn find_free_port() -> Option<u16> {
    (BASE_PORT..BASE_PORT + PORT_SPAN).find(|&port| TcpStream::connect(("127.0.0.1", port)).is_err())
}

// ── Windows Job Object：壳死亡 = 内核杀光 node 整棵树 ──────────────────
// 原理：CreateJobObject + JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE，把 node 挂进 Job；
// 壳进程退出（含被 taskkill /F 强杀）时 OS 关闭 Job 句柄 → Job 内全部进程被内核终结。
// 这是唯一对「壳非正常死亡」也生效的保底；Destroyed 事件的 taskkill 只覆盖正常关窗。
#[cfg(windows)]
mod job {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    /// Job 句柄包装：不 CloseHandle（故意持有到壳进程退出——壳活 Job 活，
    /// 壳死内核关 Job → KILL_ON_JOB_CLOSE 杀光树）。
    /// HANDLE 是内核对象引用（非内存指针，不会被 dereference），
    /// AssignProcessToJobObject 本身线程安全，可安全跨线程共享。
    pub struct JobHandle(HANDLE);
    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    impl JobHandle {
        /// 创建失败时的占位句柄（零值）：assign 会失败并落入兜底日志，不 panic。
        pub fn placeholder() -> Self {
            Self(std::ptr::null_mut())
        }
    }

    pub fn create_kill_on_close_job() -> Result<JobHandle, String> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err("CreateJobObjectW 失败".into());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = windows_sys::Win32::System::JobObjects::SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                return Err("SetInformationJobObject(KILL_ON_JOB_CLOSE) 失败".into());
            }
            Ok(JobHandle(job))
        }
    }

    impl JobHandle {
        /// 把子进程挂进 Job。须在子进程 spawn 后、其退出前调用（node 启动慢，窗口充足）。
        pub fn assign(&self, pid: u32) -> Result<(), String> {
            unsafe {
                let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc.is_null() {
                    return Err(format!("OpenProcess({pid}) 失败"));
                }
                let ok = AssignProcessToJobObject(self.0, proc);
                windows_sys::Win32::Foundation::CloseHandle(proc);
                if ok == 0 {
                    return Err(format!("AssignProcessToJobObject({pid}) 失败"));
                }
                Ok(())
            }
        }
    }
}

/// Windows 杀整棵进程树（node 会 spawn git/引擎 CLI 等子进程，仅 kill pid 会留孤儿）。
#[cfg(windows)]
fn kill_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

#[cfg(not(windows))]
fn kill_tree(pid: u32) {
    let _ = Command::new("kill")
        .args(["-9", &format!("-{pid}")]) // 进程组负号（子进程须 setsid，node 侧未保证，兜底用）
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

/// 健康检查：任何 HTTP 响应都算服务已起（reqwest 无 GET 之外的状态语义）。
async fn wait_healthy(port: u16) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!("http://127.0.0.1:{port}/healthz");
    let started = Instant::now();
    loop {
        if let Ok(resp) = client.get(&url).send().await {
            // /healthz 存在（prod-server.mjs serveStatic 分支），200 即就绪
            if resp.status().as_u16() == 200 {
                return Ok(());
            }
        }
        if started.elapsed() > HEALTH_TIMEOUT {
            return Err(format!("宿主 {url} 在 {}s 内未就绪", HEALTH_TIMEOUT.as_secs()));
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

/// node 可执行文件定位：打包形态 = 便携包内 runtime/node.exe（随包分发，不依赖用户装 Node）；
/// dev = PATH 上的 node。
fn node_executable() -> String {
    let bundled = lite_root().join("runtime").join(if cfg!(windows) { "node.exe" } else { "node" });
    if bundled.exists() {
        return bundled.to_string_lossy().into_owned();
    }
    "node".to_string()
}

/// dev 模式：lite 仓根 = src-tauri/.. 的 ..；node 用 PATH 上的。
/// （打包形态走 node_executable() 的随包 runtime/node。）
fn backend_command(lite_root: &PathBuf) -> Command {
    let mut cmd = Command::new(node_executable());
    cmd.current_dir(lite_root);
    cmd
}

/// 启动本机 Lite 宿主并等待就绪。返回 (port, JoinHandle) 供主流程消费。
fn spawn_backend(lite_root: PathBuf) -> Result<(u16, tokio::task::JoinHandle<Result<(), String>>), String> {
    let port = find_free_port().ok_or_else(|| format!("{}..{} 区间无可用端口", BASE_PORT, BASE_PORT + PORT_SPAN - 1))?;

    // 宿主数据目录 = 壳配置目录（同一 %APPDATA%\Polaris-Lite-Desktop[-dev]）。
    let data_dir = shell_config_dir();

    let mut cmd = backend_command(&lite_root);
    cmd.arg("server/prod-server.mjs")
        .env("PORT", port.to_string())
        .env("HOST", "127.0.0.1")
        .env("PLITE_DATA_DIR", &data_dir)
        // stdio 静默：宿主日志不进壳 stdout（dev 排障时取消 inherit 便于看启动报错）
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let child = cmd.spawn().map_err(|e| format!("启动 node 失败（PATH 上无 node？）：{e}"))?;
    let pid = child.id();
    {
        let mut guard = BACKEND.lock().unwrap();
        *guard = Some(child);
    }

    // 挂 Job Object（KILL_ON_JOB_CLOSE）：壳被强杀/崩溃时内核杀光 node 树。
    // 挂失败不阻断启动（还有 Destroyed 事件兜底），只记 stderr。
    #[cfg(windows)]
    if let Err(reason) = job_or_init().assign(pid) {
        eprintln!("[polaris-lite-desktop] Job 挂载失败（{reason}），退回事件清理兜底");
    }

    // 健康检查在 tokio 侧轮询；失败时杀掉刚 spawn 的进程防孤儿。
    let handle = tokio::spawn(async move {
        if let Err(reason) = wait_healthy(port).await {
            kill_tree(pid);
            BACKEND.lock().unwrap().take();
            return Err(reason);
        }
        Ok(())
    });
    Ok((port, handle))
}

// 向导页（本地 ui/index.html）经 withGlobalTauri 拿到 __TAURI_INTERNALS__，
// 直接 invoke shell_choose——无需额外注入桥脚本（Tauri 2.13 Builder 无
// initialize_script，且向导页是受信本地资源）。
fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![shell_choose])
        .setup(|app| {
            let rt = tauri::async_runtime::handle();
            let window: WebviewWindow = app.get_webview_window("main").ok_or("主窗口缺失")?;

            // 已有配置 → 直接按模式走；无配置 → 停在向导页（ui/index.html）等用户选择。
            if let Some(cfg) = read_shell_config() {
                rt.spawn(async move {
                    run_mode(window, cfg).await;
                });
            }
            Ok(())
        })
        .on_window_event(|_window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(child) = BACKEND.lock().unwrap().take() {
                    let pid = child.id();
                    drop(child); // 先释放句柄再杀树，避免 Windows 句柄竞争
                    kill_tree(pid);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running polaris-lite-desktop");
}

// ── 壳配置（mode + remoteUrl；存壳自身数据目录，与 Lite 宿主 dataDir 分离）────

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "mode")]
enum ShellConfig {
    /// 本机档：拉起随包/PATH 上的 node 跑 Lite 宿主。preset 仅在首次写入时生效。
    #[serde(rename = "local")]
    Local { preset: Option<String> },
    /// 连接档：WebView 直载远程 Lite Hub 地址。
    #[serde(rename = "remote")]
    Remote { url: String },
}

/// 壳自身数据目录（dev 隔离后缀与宿主 dataDir 同纪律）。
fn shell_config_dir() -> PathBuf {
    let appdata = std::env::var("APPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(appdata).join(if cfg!(debug_assertions) {
        "Polaris-Lite-Desktop-dev"
    } else {
        "Polaris-Lite-Desktop"
    })
}

fn shell_config_path() -> PathBuf {
    shell_config_dir().join("shell-config.json")
}

fn read_shell_config() -> Option<ShellConfig> {
    let file = shell_config_path();
    let raw = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_shell_config(cfg: &ShellConfig) -> Result<(), String> {
    let dir = shell_config_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(shell_config_path(), json).map_err(|e| e.to_string())
}

/// 向导页 `shell_choose(mode, url, preset)` 的 Rust 端：
/// 持久化配置并立即执行对应模式（本机拉起 / 远程跳转）。
#[tauri::command]
async fn shell_choose(app: tauri::AppHandle, mode: String, url: Option<String>, preset: Option<String>) -> Result<serde_json::Value, String> {
    let cfg = match (mode.as_str(), url) {
        ("local", _) => ShellConfig::Local { preset: preset.filter(|p| ["minimal", "standard", "full"].contains(&p.as_str())) },
        ("remote", Some(u)) if u.starts_with("http://") || u.starts_with("https://") => ShellConfig::Remote { url: u },
        _ => return Ok(serde_json::json!({ "error": "mode 必须是 local/remote；remote 需 http(s) 地址" })),
    };
    write_shell_config(&cfg)?;

    let window = app.get_webview_window("main").ok_or("主窗口缺失")?;
    tauri::async_runtime::spawn(async move {
        run_mode(window, cfg).await;
    });
    Ok(serde_json::json!({ "ok": true }))
}

/// 按配置执行：本机档拉宿主（就绪后跳转），连接档直接跳远程。
async fn run_mode(window: WebviewWindow, cfg: ShellConfig) {
    match cfg {
        ShellConfig::Local { preset } => {
            // 预设组装（仅首次）：dataDir 无 registry 时按预设生成启停表。
            // 已有 registry = 用户此后在面板里调过，不覆盖（单一权威：面板 > 向导）。
            if let Some(p) = &preset {
                if let Err(reason) = apply_preset(p) {
                    eprintln!("[polaris-lite-desktop] 预设组装失败（{reason}），按默认全量启动");
                }
            }
            match spawn_backend(lite_root()) {
                Ok((port, health)) => match health.await {
                    Ok(Ok(())) => {
                        let url: tauri::Url = format!("http://127.0.0.1:{port}/")
                            .parse()
                            .expect("合法 URL");
                        let _ = window.navigate(url);
                    }
                    Ok(Err(reason)) => show_fatal(&window, &reason),
                    Err(join_err) => show_fatal(&window, &format!("健康检查任务异常退出：{join_err}")),
                },
                Err(reason) => show_fatal(&window, &reason),
            }
        }
        ShellConfig::Remote { url } => {
            let target: tauri::Url = url.parse().map_err(|e| format!("地址不合法：{e}")).expect("已校验 http(s)");
            let _ = window.navigate(target);
        }
    }
}

// ── 插件预设组装（P1-3）───────────────────────────────────────────────
// 以 lite 仓根（dev）/便携包（打包）的 dist/plugins/registry.json 为底本，
// 按预设改 enabled 后写 <dataDir>/plugins/registry.json——这正是 P1-1 落地的
// dataDir 权威链路（host 装配 + 静态投影 + plugin-manager 读取都以它优先）。
// 仅首次（dataDir 无 registry）执行；用户面板调过后不再覆盖。

/// 标准预设：对话 + 会话 + 文件 + bash + git + 引擎 + 管理（Lite 日常主力面）。
const PRESET_STANDARD: &[&str] = &[
    "config-manager", "chat-lite", "model-admin", "real-engine", "mock-auth",
    "chat-store", "kv-store", "agent-runner", "file-browser", "agent-bash",
    "agent-files", "html-preview", "git-core", "git-panel", "plugin-manager",
    "plugin-market", "theme-switcher", "system-prompt", "long-memory",
    "starter-suggestions", "interactive-cards", "ai-events", "app-doctor",
    "app-updater", "token-ledger", "cap-panel", "ai-console", "chat-commands",
];
/// 最小预设：仅对话链路（能开箱聊起来）。
const PRESET_MINIMAL: &[&str] = &[
    "config-manager", "chat-lite", "model-admin", "real-engine", "mock-auth",
    "chat-store", "kv-store", "agent-runner", "plugin-manager", "theme-switcher",
    "interactive-cards", "ai-events", "app-updater", "cap-panel",
];

fn apply_preset(preset: &str) -> Result<(), String> {
    let data_registry = shell_config_dir().join("plugins").join("registry.json");
    if data_registry.exists() {
        return Ok(()); // 用户已组装过（面板权威），不覆盖
    }
    let base = lite_root().join("dist").join("plugins").join("registry.json");
    let raw = std::fs::read_to_string(&base).map_err(|e| format!("读底本 {base:?} 失败：{e}"))?;
    let mut registry: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("底本不是合法 JSON：{e}"))?;
    let allow: Option<&[&str]> = match preset {
        "full" => None, // 全量 = 底本原样（构建期 enabled 即默认）
        "standard" => Some(PRESET_STANDARD),
        "minimal" => Some(PRESET_MINIMAL),
        _ => return Err(format!("未知预设：{preset}")),
    };
    if let (Some(allow), Some(list)) = (allow, registry.get_mut("plugins").and_then(|p| p.as_array_mut())) {
        for entry in list.iter_mut() {
            let id = entry.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if let Some(obj) = entry.as_object_mut() {
                obj.insert("enabled".into(), serde_json::json!(allow.contains(&id.as_str())));
            }
        }
    }
    let dir = data_registry.parent().ok_or("路径无父目录")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::write(&data_registry, serde_json::to_string_pretty(&registry).unwrap_or_default())
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// lite 仓根定位：dev = lite/desktop/src-tauri 的上两级；打包形态 = 随包便携包根。
fn lite_root() -> PathBuf {    // dev：tauri dev 的 cwd 就是 src-tauri。
    let dev_root = std::env::current_dir()
        .ok()
        .and_then(|c| c.ancestors().nth(2).map(PathBuf::from));
    if let Some(root) = dev_root.filter(|r| r.join("server").join("prod-server.mjs").exists()) {
        return root;
    }
    // 打包形态：exe 同级的 portable/（build-dist.mjs 布局，P1-4 落地）。
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let portable = dir.join("portable");
            if portable.join("server").join("prod-server.mjs").exists() {
                return portable;
            }
        }
    }
    PathBuf::from(".")
}

/// 致命错误兜底页：壳阶段失败时导航到内联 data URL（不依赖任何本地资源）。
fn show_fatal(window: &WebviewWindow, reason: &str) {
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\"><body style=\"font-family:system-ui;padding:40px\"><h2>宿主启动失败</h2><pre style=\"white-space:pre-wrap\">{}</pre></body>",
        reason.replace('<', "&lt;")
    );
    let url = format!("data:text/html;charset=utf-8,{}", urlencoding_simple(&html));
    let url: tauri::Url = url.parse().expect("data URL 合法");
    let _ = window.navigate(url);
}

/// 极简 percent-encoding（仅做 data URL 转义，不引入依赖）。
fn urlencoding_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
