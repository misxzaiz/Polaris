# polaris-lite 桌面端方案（P0 spec，2026-12-22）

> 定位：Tauri 薄壳 + Lite 宿主侧车 + 桌面能力桥。与 `desktop/`（重型工作台）**长期共存、分工**——Lite 桌面端是轻量日常入口；IDE 级能力（终端 / Git 写 / 浏览器 / 电脑操控）留在 `desktop/`，经 Polaris Link 按需借用。
> 关联：`docs/mobile-app-plan.md`（一仓三档形态）、`docs/mobile-standalone-plan.md`（B2 本机档）、`docs/plugin-contract.md`（双入口契约）、`docs/polaris-link-v1.md`（跨端协议）。

---

## 一、架构

```
┌─ Tauri 薄壳（lite/desktop/，薄，不含业务）─────────────┐
│ 窗口 / 单实例 / 退出杀进程树                              │
│ 后端拉起（node server/prod-server.mjs）+ 健康检查 + 重试  │
│ WebView ──► http://127.0.0.1:<port>（本机档）             │
└──────────────────────────────────────────────────────┘
   │ 同源 /api
┌─ Lite 便携宿主（零契约改动）────────────────────────────┐
│ server/host.mjs + 44 个 server 半边 + dist 前端，原样跑   │
└──────────────────────────────────────────────────────┘
```

三档安装形态（对齐手机版「一仓三档」决策）：
1. **连接档**：只装壳，填远程 Lite Hub 地址 + 账号密码登录（既有 owner 体系）。
2. **本机档**：随包带 Node 运行时 + Lite 便携包（`scripts/make-portable.mjs` 产物），本机 `127.0.0.1` 跑完整宿主。
3. **本机 + 桌面桥**：本机档之上配对 `polaris-web`（P2，见 §四）。

## 二、P0 范围（本 spec 覆盖）

**目标**：`pnpm tauri dev` 起壳 → 自动拉起本机宿主 → 注册 owner → 聊天可用 → 重启壳会话仍在 → 关壳无残留 node 进程。

**交付物**：
- `lite/desktop/src-tauri/`：Tauri 2 薄壳（模板参照 `desktop/polaris-mobile/src-tauri/`）。
- `lite/desktop/build-dist.mjs`：构建脚本（参照 `desktop/polaris-mobile/build-dist.mjs`）。
- `lite/server/prod-server.mjs` 一处小改：`listen` 支持 `HOST` env 绑定（缺省行为不变，生产 9826 不受影响）。

**P0 明确不做**：插件组装向导、打包发布、连接档向导、desktop-bridge 插件、托盘/自启（P1/P2）。

## 三、P0 技术定案

| # | 决策 | 依据 |
|---|---|---|
| D1 | 端口：默认固定 `9830`，被占时递增重试（最多 +20），仍失败报错退出 | agent-runner (`plugins/agent-runner/server.mjs:622`) 与 codebuddy-engine (`plugins/codebuddy-engine/server.mjs:291`) 在装配期读 `PORT` env 做本机回环调用——壳必须在 spawn 前确定端口并传入 env |
| D2 | 后端进程：`std::process::Command` spawn `node server/prod-server.mjs`，env 注入 `PORT` / `HOST=127.0.0.1` / `PLITE_DATA_DIR`；cwd 显式设为 lite 仓根（`prod-server.mjs` dist 解析是 cwd 敏感，手机版 S4 已确认此坑） | `prod-server.mjs:86` `dist = resolve(process.cwd(), 'dist')` |
| D3 | 数据目录（Windows）：`%APPDATA%\Polaris-Lite-Desktop`（dev 用 `Polaris-Lite-Desktop-dev` 隔离） | 对齐 desktop 数据根隔离纪律（env > 锚点 > 默认） |
| D4 | 健康检查：壳内轮询 `http://127.0.0.1:<port>/` 直到 HTTP 响应（不限状态码，任何响应都代表服务已起）或超时（30s）；未就绪时 WebView 显示本地等待页 | Lite 无 `/api/health` 端点；根路径 200 即 SPA index.html，任何响应都证明 listen 成功 |
| D5 | 退出清理：Windows 用 `taskkill /PID <pid> /T /F` 杀进程树 + `Child::kill` 兜底；窗口关闭事件触发 | `desktop/src-tauri/src/lib.rs` 既有收尾模式 + git-core 的 win32 杀进程树先例（`plugins/git-core/server.mjs`） |
| D6 | 前端加载：主窗口先加载本地占位页（壳自带 1 个 HTML），健康检查通过后 Rust 侧 `webview_url` 更新为目标地址 | Tauri 2 `WebviewWindowBuilder` + `window.wry().navigate()` 或 `webview.eval()` |
| D7 | Node 探测：dev 下用 PATH 中的 node；打包后用随包 node（P1） | dev 阶段不引入运行时分发问题 |

## 四、P1/P2 预留（不在本 spec 展开）

- **P1 安装形态选择 + 插件组装**：首启向导三选一；插件预设（最小/标准/全量）经 plugin-manager 既有启停 API 写 `registry.json`（首查项：plugin-manager 写盘路径在安装目录的可写性，必要时加 dataDir 回退）。
- **P1 打包**：复用 `scripts/make-portable.mjs`；Node 官方 win-x64 二进制钉版本随包进 Tauri resources；CI 新增 `ci-lite-desktop.yml`（`lite/desktop/**` 路径触发，Node + Rust + tauri-action）。
- **P2 desktop-bridge 插件**（`lite/plugins/desktop-bridge/`，双入口，抄 git-core 范式）：server 半边用全局 fetch 连 `polaris-web` `/api/link/pair` 配对（参考 `phone/src/app/controller/hostLinkController.ts`）；v1 能力面 = Link 已暴露的 companion 动作（fs / exec / git 读）；根白名单复用 `workspace-roots.json`；审计对齐 git-core JSONL；env 闸 `PLITE_DESKTOP_BRIDGE=0`。

## 五、验证门禁

| 项 | 命令 / 步骤 |
|---|---|
| Lite 服务端回归 | `cd lite && npm run test:fast`（含 `tests/server.test.mjs`） |
| HOST env 单测 | 新增断言：`HOST=127.0.0.1` 时 listen 绑回环（tests/server.test.mjs 扩展） |
| 壳冒烟 | `cd lite/desktop && pnpm tauri dev` → 注册 owner → 聊一轮 → 重启壳会话仍在 → 关壳 `tasklist \| findstr node` 无残留 |
| Rust 门槛 | `cd lite/desktop/src-tauri && cargo check && cargo clippy --lib`（新代码零 warning） |
