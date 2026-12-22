# Polaris 全端融合与重构愿景白皮计划书（v2.1）

> **版本**：v2.1（2026-12-21，实勘校准版：同步 Wave 0 已交付进度、校准 `W0-D2`/`W0-D3`/`W0-X1` 代码现场）  
> **适用范围**：`desktop/`（桌面全功能工作台）、`lite/`（轻量插件化 Web 工作台）、`phone/`（本地优先独立手机端）  
> **核心方针**：**取三端精华、大胆取舍去重、按波次单卡闭环**——避免一次性摊大饼导致哪一端都没有做好。
>
> **当前进度快照（Wave 0 ~ Wave 5：36 / 36 全部收官 ✅，已发布 Desktop `v11.4.0` · Lite `lite-v0.5.0` · Phone `phone-v12.1.0`）**：
> - ✅ Wave 0（10/10）：安全止血、鉴权升级、Lite 10 项急救、默认 Supabase 凭据清零
> - ✅ Wave 1（4/4）：Lite 桌面壳层减噪/左右栏折叠、Markdown 嵌套/高亮、首用 30s 模型引导
> - ✅ Wave 2（6/6）：Polaris Link v1 双向桥（Desktop/Lite/Phone）与移动壳温和收敛
> - ✅ Wave 3（6/6）：`packages/{ai-core,chat-ui,map-engine,browser-scripts}` 共享内核 + 跨端记忆/会话/活会话审批
> - ✅ Wave 4（5/5）：Desktop 统一宿主门面、`manifest ∩ grants`、统一注册表底座、沙箱双车道与原生扩展发现
> - ✅ Wave 5（5/5）：Desktop 统一 `router_dispatch`、清理死前端引擎层与隐式 `git_` 拦截、Phone 子控制器模块化
---

## 一、愿景宣言与执行铁律

### 1.1 北极星愿景

> **一个 Polaris，三种形态，一套共享内核与双向协议，各自做最擅长的事。**

- **Desktop（重型本地工作站）**：专注多 CLI 引擎（Claude Code / OpenCode / CodeBuddy）、LSP、PTY、Git 与重工程任务；核心瘦身、插件前端现代化、后端能力全收口到 `RouterBus`。
- **Lite（7×24 个人中枢 Hub + 轻 Web 工作台）**：专注服务端长跑 `agent-runner`、乐观锁会话库、模型密钥中继与浏览器免安装入口；把前端交互打磨到顺手。
- **Phone（唯一主力移动端 + 物理世界手脚）**：守住 ~1MB 纯 Java 原生 Android 壳与离线独立体验；连上 Lite / Desktop 后既当随身遥控与审批端，也向电脑 AI 安全开放手机原生能力（无障碍、通知、相机、剪贴板、无线 ADB）。

### 1.2 六条执行铁律

1. **先做减法，再做整合**：凡已被另一端完全覆盖的死原型/重复壳/冗余插件，先砍掉止损，不背着包袱重构。
2. **取精华不盲抄**：跨端借鉴必须写清**「学什么」与「绝不抄什么」**，避免把 A 端的短板当特性搬进 B 端。
3. **共享纯 TS，壳层各自自治**：`lite` 与 `phone`（及 `desktop` 前端）之间高度同构的纯 TS 逻辑（AI 循环、对话组件、业务内核）抽共享包；原生外壳（Rust/Tauri、Node Server、Android Java）保持各自最佳形态。
4. **先止血，再联通，后深改**：安全洞与阻断级交互 Bug 永远排在架构大重构前面。
5. **单一权威写源**：每个状态、配置、命令面只认一个权威路径，禁止继续维护手工双写镜像。
6. **原子小卡交付**：每张待办卡控制在 **0.5~2 天**、写死「做什么 / 不做什么 / 验收命令」，做完一张验一张，不并行烂尾。

---

## 二、全仓能力盘点与「留 / 合 / 改 / 砍」取舍总表

三端长期独立演进导致全仓存在 **~20 个子系统 2×~3× 重复（合计超 40,000 行重复代码）**。以下为逐域定案：

### 2.1 基础架构与核心能力取舍

| 能力域 | 三端现状（实测） | 取舍定案 | 保留精华 / 清理包袱 |
|---|---|---|---|
| **移动端外壳（4 套 → 1+PWA）** | `phone/android`（33 Java / 18.4k LOC，全栈原生）<br>`lite/android`（Capacitor / 1.5k LOC，含极简无障碍 193 LOC）<br>`desktop/polaris-mobile`（Tauri 空壳 / 734 LOC）<br>`lite/polaris-mobile`（废弃 Node 原型 / 394 LOC） | **砍 3 留 1 + PWA** | **保留** `phone/android` 为唯一主力 Android 壳；`lite` 保留 PWA 给 iOS/临时浏览器。<br>**立即删** `lite/polaris-mobile`；**归档** `desktop/polaris-mobile` 与 `lite/android`（其远程切服能力由 Phone 多主机模式承接，193 行无障碍被 Phone 5.5k 行彻底碾压）。 |
| **插件体系（3 套各自长短）** | Desktop：强后端（OS 进程 + Rust `RouterBus` 哈希链审计 + 原生 MCP/CLI 引擎），弱前端（Blob 词法重写 + 8 个 `window` 全局 + 5 套分裂注册表 + 无 per-plugin 权限）<br>Lite：强前端架构（`importmap` + `manifest ∩ grants` + `Slot/View/Container` + 静态门禁 + `zcode-compat`），弱进程隔离与持久化审计<br>Phone：强沙箱隔离（`SANDBOX_CSP` iframe + `window.polaris` RPC + AI 自愈 + 11 套零 `eval` 模板 + `panel_list/state/act`） | **三取其长、分层融合**<br>（详见第三章专案） | Desktop 前端改造**吸收 Lite 的 `importmap` / 授权交集 / 统一 Slot / 静态门禁 / `zcode-compat`**，并**吸收 Phone 的沙箱 iframe + 模板协议**承接第三方轻面板与 AI 微应用；**坚决保留** Desktop 独立 OS 进程与 Rust `RouterBus` 安全底线。 |
| **AI 循环、SSE、压缩与路由** | 4 套循环、3 套 SSE、3 套压缩（`lite` 已从 `desktop/compact.rs` 移植）、3 套路由（Desktop `provider_router.rs` / Lite `provider-store` / Phone `provider-keys.ts`） | **TS 端合 1，Rust 代理保留** | 抽 **`packages/ai-core`** 统一 `lite` + `phone` 的 SSE、Usage、上下文压缩、OpenAI/Anthropic 适配、多 Key 池故障转移与基础工具循环（净消 ~2.5~3k 行漂移）；Lite 保留服务端 `agent-runner` 编排层；Desktop 保留 Rust `services/proxy/`（4.9k LOC，本地 CLI 协议转译刚需）并修 `SimpleAIEngine` P0。 |
| **MCP / Ask 回调 / 扩展生态** | Desktop：10 个独立 `*_mcp_server.rs`（7.7k LOC）+ `ask_listener.rs`（2.4k LOC）+ 仅部分支持 skills/hooks<br>Lite：`mcp-bridge` + `zcode-compat` + `skill-loader` + `hook-bridge` + `http-gateway`（共 3.7k LOC，完整兼容 Claude/ZCode 生态） | **Desktop 大幅折叠 + 生态对齐** | Desktop 将 10 个业务 `*_mcp_server.rs` 收敛到已有通用 **`bus_mcp_server.rs` + `RouterBus`**（预计直砍 **5,000~6,500 行**重复样板）；Desktop 参照 `lite/zcode-compat` 实现无 `claude` CLI 依赖的原生 `.claude/.zcode/.agents` 发现。 |
| **对话 UX 组件层** | `lite/plugins/chat-lite`（2.3k + 0.9k）与 `phone/src/app`（2.7k）存在 **1:1 复制漂移**（`FloatingOrbs`、`FollowupChips`、`ContextMeter`、`useSessionSwipe`、`InteractiveCard`、`ToolCard`、`HtmlPreviewCard`、`MediaCard`、`markdown`） | **抽共享组件包** | 抽 **`packages/chat-ui`** 由 `lite` 与 `phone` 共用（Desktop 交互卡/预览卡逐步对齐），消灭 ~5,000 行复制粘贴漂移，修一次 Bug 两端同享。 |
| **PC 远控与伴生服务** | Desktop：`polaris-web` + `RouterBus` + `computer_control`（1.5k）<br>Phone：`phone/computer/companion.mjs`（2.7k 独立 Node 守护）<br>Lite：`phone-agent` 反向信令（1.9k） | **协议合一、宿主直出** | 定义 **`Polaris Link v1`**：Lite 和 Desktop 直接挂载 `/api/companion/*` 兼容路由（复用到自家能力层），Phone 无需另起 `companion.mjs` 即可直连（`companion.mjs` 退化为无 Desktop/Lite 时的轻量单机备选）；Phone 反连接入 `phone-agent` 通道。 |
| **内置浏览器** | Desktop：Tauri 子 WebView（8.3k LOC，含 `browser_scripts.rs`）<br>Phone：Android 原生 WebView 池（3.1k LOC，含 Java 内嵌 JS）<br>Lite：`browser-lite` **已删除**（仅剩陈旧文档/注释） | **清残余 + 抽脚本** | 删净 `lite` 里的 `browser-lite` 过期文档与脚本引用；将 Desktop 与 Phone 各自维护在 Rust/Java 字符串里的 DOM 探测/操作 JS 抽为单源 **`packages/browser-scripts`**；原生容器各自保留，Desktop 侧改惰性按需启。 |
| **桌宠系统** | Phone：10.6k LOC 零依赖纯 TS 60fps 骨骼+WebGL+`.zip` 动作包引擎 + Android 全局悬浮<br>Desktop：1.4k LOC 双 `<video>` 轮播窗口<br>Lite：已删除（仅剩 2 个 skill 与注释） | **清 Lite 残余 + 择机复用引擎** | 先清净 `lite` 里的死引用；Desktop 短期**冻结**现视频壳不再加新特性，中长期若需升级直接复用 Phone 抽出的 `@polaris/pet-engine` 共享同一套 `.zip` 动作包，绝不双边各写一套。 |

### 2.2 20 项重叠业务面板与工具的「复用 / 外移 / 合并」清单

为防止核心仓无限膨胀，遵循 `AGENTS.md` 插件优先原则，对重叠业务模块做明确归口：

| 归口策略 | 模块清单（含现存重复体量） | 具体处理方式 |
|---|---|---|
| **A. 立即安全修复 / 零风险清理** | 1. `personal-hub`（Desktop+Lite 硬编码 Supabase URL/anon key）<br>2. `desktop/src/services/updateService.ts` + `appUpdateService.ts`（双份更新服务）<br>（注：`lite/plugins/image-push` 经代码核查仍承担历史会话 `push_image` 与 `/api/img/*` 渲染，暂保留兼容） | 清空硬编码默认值改为用户必填；合并 Desktop 双份更新服务。 |
| **B. 抽进共享包（三端/双端核心高频能力）** | 1. **长期记忆** `long-memory`（5.2k, 2×）：以 Phone `src/core/memory/` 为唯一核心，取代 Lite 重复实现<br>2. **HTML/交互预览**（2.5k, 3×）：以 Phone `SandboxedAppFrame` + 11 套 `panel-templates` 为统一底座<br>3. **Token 账本**（3.8k, 3×）：统一 `UsageRecord` + 计价聚合器<br>4. **提示词片段 / Slash 变量解析**（5.9k, 3×）：统一 `{{var}}` 解析与注册 Schema<br>5. **语音分句 & TTS/STT 协议**（14.2k, 3×）：抽 `speech-units` 分句与 MiMo/Edge 适配层<br>6. **翻译适配层**（3.1k, 3×）：抽百度/LLM 分块翻译引擎 | 随 Wave 3 按模块逐一抽入 `packages/*`，不一次性全搬。 |
| **C. Lite + Phone 双端共享或外移为外部插件** | 1. **记账** `pocket-ledger`（3.2k, 2×）<br>2. **学习台** `study-buddy`（5.0k, 2×）<br>3. **多角色聊天室** `house / chatroom`（4.4k, 2×）<br>4. **地图出行** `locate-map / map-engine`（3.4k, 2×）<br>5. **个人收藏** `personal-hub`（5.5k, 3×） | 不再在两三个仓里平行开发！优先把纯 TS 核心逻辑（`map-engine` / `ledger` / `study` / `chatroom`）合并单源，并逐步外移为可安装插件（符合技术核心轻量化方向）。 |
| **D. 仅同步 Schema、各自保留运行时** | 1. **定时/主动任务**（10.5k, 3×：Desktop 守护 / Lite cron-agent / Phone ProactiveWorker）<br>2. **文件浏览**（7.2k, 3×）<br>3. **通知中心**（2k, 3×）<br>4. **Git**（Desktop 保留完整 IDE 套件；Lite + `phone/computer` 可共用轻量 `git-core` Node 模块） | 仅统一数据结构与事件语义，避免为强行统一 UI 拖慢主线。 |

---

## 三、专章：Desktop 插件系统现代化改造蓝图（借鉴 Lite + 吸收 Phone + 守住 Desktop 护城河）

Desktop 插件系统目前呈「**强后端、弱前端**」结构性失衡。改造原则：**用 Lite 的前端机制治 Desktop 的前端顽疾，用 Phone 的沙箱机制管非信任面板，同时一根毫毛不动 Desktop 后端的强安全资产**。

### 3.1 从 Lite 借鉴的 5 项核心改造

1. **`importmap` + 标准 ESM Shim 取代 Blob 词法重写**
   - *现状痛点*：`desktop/src/plugin-system/pluginModuleLoader.ts` + `reactImportRewrite.ts` 靠 IPC 读入 50MB 内 JS 源码、手写词法器把 `react` 改成 Blob URL（还漏了 `react-dom` / `createPortal`），外加在 `window` 挂 8+ 个 `__POLARIS_*` 全局变量。
   - *目标改造*：照搬 Lite `externalPlugins.ts` + `esm-shim.mjs`，用 `<script type="importmap">` 统一映射 `react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`；通过本地协议/HTTP URL 加载带内容哈希的插件 ESM，彻底删除 `reactImportRewrite.ts`。
2. **宿主授权交集（`manifest ∩ grants`）+ 按插件绑定的前端 `HostApi`**
   - *现状痛点*：`window.__POLARIS_HOST_INVOKE__` 和 `__POLARIS_HOST_LISTEN__` 没有 `pluginId` 身份，所有前端插件共享同一张粗粒度命令白名单；`manifest.permissions` 里的 `workspaceRead/Write/network` 仅作声明未拦截。
   - *目标改造*：参照 Lite `policy.ts` + `hostRuntime.ts`，每个插件挂载时由宿主注入**专属绑定身份的 `HostApi`**，前后端能力调用均经过 `manifest ∩ grants` 校验，未获授权的 API 分支直接不暴露（fail-closed）。
3. **统一 `Slot / View / Container` 贡献注册表 + `requires` 拓扑排序**
   - *现状痛点*：UI 贡献散落在 5 套独立注册表（`panelRegistry`、`chatCardRegistry`、`fileExplorerToolbarSlot`、`pluginTabRendererRegistry`、`editorExtensionRegistry`），刷新时 `replaceInstalled()` 全量清空引发面板闪烁。
   - *目标改造*：统一收敛为一个 `ContributionRegistry`（区分固定 `Slot`、自由 `View`、可替换 `Container`、受控 `Extension`），引入 Lite 风格的 `requires` 拓扑排序与增量 diff 更新。
4. **插件静态构建/准入门禁（左移报错）**
   - *现状痛点*：插件样式逃逸（全局 `<style>`）、导出缺失、硬编码密钥都在安装运行后才炸。
   - *目标改造*：把 Lite `build-plugins.mjs --check` 的静态检查（CSS 选择器逃逸检测、导出校验、`sk-` 密钥扫描、暗道全局禁止）抽成共享校验工具，接入 Desktop 插件打包与安装准入阶段。
5. **无 CLI 依赖的原生 CC / ZCode 生态发现**
   - *现状痛点*：`desktop/src-tauri/src/services/plugin_service.rs:166-240` 发现扩展时依赖外部 `claude` CLI。
   - *目标改造*：参照 Lite `zcode-compat/server.mjs`，直接文件系统扫描 `.mcp.json`、`.zcode/`、`.claude/`、`.agents/` 下的 MCP、Skills、Hooks 与 Marketplace。

### 3.2 从 Phone 吸收的 2 项补强

1. **分级 UI 隔离（双车道渲染）**：
   - **信任/IDE 扩展车道**（如 CodeMirror Git Gutter、官方内建扩展）：走上述 `importmap` + 宿主 `HostApi` 直挂 DOM；
   - **非信任第三方/AI 生成微应用车道**：直接复用 Phone 的 **`SANDBOX_CSP` iframe + `window.polaris` postMessage RPC + 一键 `askAiFix` 自愈**，彻底断绝第三方脚本偷窥宿主 DOM 或触发全局白屏的风险。
2. **双向面板控制协议**：引入 `panel_list / panel_state / panel_act`，让 Desktop 的 AI 也能像 Phone 一样实时读取并驱动已打开的插件面板状态。

### 3.3 绝不可盲抄 Lite 的 5 条红线

| 红线 | 原因 |
|---|---|
| ❌ **不可用进程内 Node `server-registry` 替代 `PluginServiceManager`** | Desktop 插件包含 Python / Rust / Node / 外部 CLI 等异构进程，必须保留 OS 级端口探测、健康检查、崩溃指数退避重启与进程隔离。 |
| ❌ **不可降级 Rust `RouterBus` + `PolicyPermission` + `FileAuditSink`** | Lite 的 `CapBus` 是浏览器主线程内存总线（仅 500 条内存审计）；Desktop 的 Rust 总线具备真正的 `Bootstrap/Remote/Plugin` 信任边界与防篡改 SHA-256 落盘审计链。 |
| ❌ **不可抄 Lite 的 `public/grants.json` 与「安装即自动全授权」** | Desktop 面向第三方生态，授权清单必须存 `<DataRoot>`，新装第三方插件默认 **fail-closed + 弹窗显式审批**。 |
| ❌ **不可抄 Lite 的静态 `PLUGIN_LIST` 与启动期单插件失败挂全服** | Desktop 支持用户动态装卸与 junction `dev` 软链，必须坚持单插件隔离降级，绝不阻断主程序启动。 |
| ❌ **不可把所有 Desktop 面板一刀切塞进 iframe** | CodeMirror 编辑器扩展、紧密联动工作区状态的 IDE 面板需要同步宿主集成，沙箱仅用于非信任/AI 生成面板。 |

---

## 四、六波次演进总览（严格控节奏）

| 波次 | 主题 | 目标 |
|---|---|---|
| **Wave 0** | **止血 + 零风险快刀减负** | 堵住 Desktop 鉴权/并发洞 + Supabase 硬编码清理；清零 Lite 10 个阻断交互 Bug；立刻砍掉无争议死代码/重复子项 |
| **Wave 1** | **Lite 交互与性能全面翻新** | 桌面减噪与真实左右栏折叠、面板状态收敛、Markdown 升级、首用引导、流式零抖动 |
| **Wave 2** | **Polaris Link v1 三端最小闭环** | Phone ⇄ Lite ⇄ Desktop 双向互通、6 位码安全配对、归档 `desktop/polaris-mobile` 与 `lite/android` |
| **Wave 3** | **抽共享内核 + 跨端渐进同步** | 建 `packages/{ai-core,chat-ui,browser-scripts}` 消灭 10k+ 行漂移；共享多 Key / 11 套模板 / 长期记忆 / 增量会话与活会话审批 |
| **Wave 4** | **Desktop 插件系统现代化** | 按第三章蓝图落 `importmap` + `manifest ∩ grants` + 统一注册表 + 静态门禁 + 沙箱双车道 + `zcode-compat` |
| **Wave 5** | **Desktop 深度瘦身 & Phone 解耦** | 折叠 10 个 MCP 服务器到 `bus_mcp_server`、清零 `web/api/ipc.rs`、合并后端会话 SQLite、拆前端引擎壳、拆 Phone `controller.ts` |

---

## 五、独立小待办全清单（Atomic Backlog，共 36 张）

> **执行纪律**：每次只认领 **1~2 张**前置已满足的小卡；严格遵守每张卡的「不做边界」；跑通第六章门禁后勾选 `[x]`。

---

### Wave 0：止血 & 零风险快刀减负（10 张）

#### `[x] W0-X1` [全仓清理] 零风险死代码清除与 Supabase 硬编码剥离
- **优先级 / 体量**：P0 / S（0.5 天）｜**前置**：无
- **做什么**：
  1. **安全**：清空 `desktop/src/services/personalHub/supabase.ts` 与 `lite/plugins/personal-hub/supabase.ts` 中硬编码的默认 Supabase URL 与 anon key（改为用户必填）；
  2. 删除已彻底废弃的原型 `lite/polaris-mobile/`（394 LOC）；
  3. 清理 `lite/` 中已删除插件 `browser-lite` 和 `pet-buddy` 的陈旧文档与注释引用；
  4. 合并 `desktop/src/services/updateService.ts` 与 `appUpdateService.ts` 为单一服务。
- **不做什么**：不改动 `personal-hub` 的正常自配置同步功能，不删除仍承担历史图片卡渲染的 `lite/plugins/image-push/`，不触碰 `phone/`。
- **验收标准**：`git grep` 确认不再存在硬编码 Supabase 凭据；Desktop `pnpm typecheck` 与 Lite `npm run build:plugins && npm test` 全绿。

#### `[x] W0-D1` [Desktop] 修复 `/api/auth/verify` 鉴权绕过漏洞
- **优先级 / 体量**：P0 / S（0.5 天）｜**前置**：无
- **做什么**：修复 `desktop/src-tauri/src/web/middleware.rs:73-74` 免鉴权跳过 `/api/auth/verify` 而 `web/api/auth.rs:37-53` 无条件返回 `{"valid": true}` 的实锤绕过洞。
- **不做什么**：本卡不改动 Token 哈希算法（留给 `W0-D2`）。
- **验收标准**：无/错凭据访问 `/api/auth/verify` 返回 `401`，合法凭据返回 `200`；双 `cargo check` 全绿。

#### `[x] W0-D2` [Desktop] 升级 Web 鉴权、WS 一次性 Ticket 与可配置 CORS
- **优先级 / 体量**：P0 / M（1~2 天）｜**前置**：`W0-D1`（已满足）
- **做什么**：
  1. **单一权威鉴权器**：将散落于 `web/middleware.rs`、`api/auth.rs`、`api/ws.rs`、`api/files.rs` 四处的 `md5_hex` 校验收口进 `web/auth.rs`；顺带修复 `api/ws.rs:62` 漏归一化 `Some("")` 空串 token 的不一致；
  2. **升级 SHA-256（平滑过渡）**：凭据摘要升级为 SHA-256 + 恒定时间比对，过渡期兼容旧 MD5（前端新存/交换优先走 SHA-256，不把已登录客户端或 dev 自发现直接踢下线）；
  3. **30s 一次性防重放 Ticket**：新增 `POST /api/auth/ticket`（需 `Authorization: Bearer`，30s TTL、用后即焚、容量上限），前端 `HttpTransport.connectWs()` 建连前先换 ticket 改走 `/api/ws?ticket=...`，彻底停止在 WS URL 暴露长效凭据；`/api/files/*` 同步支持 `?ticket=`（保留 `fileService.ts` 同步 URL 签名不破坏调用方）；
  4. **务实 CORS 白名单**：核查 `web/router.rs:102-118` 需兼容 ngrok / Tailscale 跨 Origin 隧道，新增可选 `web.allowedOrigins` 白名单配置（配置时严格拒绝非白名单 Origin，留空时保持兼容隧道并仅开放必要方法）；
  5. **修绿既有测试**：同步修正 `web/integration_tests.rs` 中 2 条与当前 axum/handler 行为脱节的 `/api/auth/token` 断言（`auth_middleware_skips_token_exchange`、`auth_token_exchange_missing_field`），并补齐 ticket 消费/重放/过期与 SHA-256 集成测试。
- **不做什么**：不引入多用户/OAuth；不粗暴锁死未配白名单的 ngrok/Tailscale 远程访问。
- **验收标准**：`web::integration_tests::auth_*` 100% 全绿；WS 建连 URL 不再出现长效 token；ticket 二次重放返回 `401`；双 `cargo check`、`cargo clippy --lib`、前端 `pnpm typecheck` 与 transport 单测全绿。

#### `[x] W0-D3` [Desktop] 补齐 `SimpleAIEngine` 会话内存淘汰与启动插表竞态
- **优先级 / 体量**：P0 / S（0.5 天，实勘瘦身）｜**前置**：无
- **现场校准**：实查 `simple_ai/mod.rs:386-479,568-590` 与 `chat_loop.rs:147-164`，原 `docs/simple-ai-issues-analysis.md` 4 项中的 3 项（`turn_lock` 轮次互斥 + `run_done` 串行收尾、单出口 `SessionEnd`、最近一轮 input 压缩+熔断）已在历史版本修复；本卡仅处理实锤残留 2 项：
- **做什么**：
  1. 为 `SimpleAIEngine.sessions`（`HashMap<String, SimpleAISession>`）增加 `last_accessed_at`、空闲 TTL（如 2 小时）与最大内存驻留上限（如 50，跳过 `is_running == true` 活跃会话），并在淘汰前确保已落盘（`continue_session` 已支持 `store::load_session` 按需懒恢复）；
  2. 将 `start_session` 中 `sessions.lock().await.insert(...)` 提前到 `tokio::spawn` 之前，消除刚返回 `session_id` 时立即 `interrupt()` 找不到会话的极短竞态。
- **不做什么**：不重写 `SimpleAIEngine` 协议或改动 Claude/OpenCode 引擎。
- **验收标准**：超限/超期非运行会话被稳定淘汰且重新续聊能从磁盘无缝懒恢复；`start_session` 返回后立刻 `interrupt` 必命中；`cargo check` 与 `--no-default-features` 单测全绿。

#### `[x] W0-D4` [Desktop] 修复最小化左栏消失与关闭进程 3s 硬 `exit(0)`
- **优先级 / 体量**：P1 / M（1 天）｜**前置**：无
- **做什么**：
  1. 定位并修复 `desktop/src/App.tsx:223-233` 被 `[临时禁用]` 的最小化恢复左栏消失问题；
  2. 改造 `desktop/src-tauri/src/lib.rs:1001-1018` 窗口关闭回收流程（优雅停机 + 进程组清理，消除 3s 硬 `exit(0)` 孤儿进程）。
- **不做什么**：不重构整体布局。
- **验收标准**：反复最小化/恢复左栏稳定；退出桌面端无残留插件子进程；`pnpm typecheck` & `cargo check` 通过。

#### `[x] W0-L1` [Lite] 修复聊天输入与流式渲染 3 个阻断级 Bug
- **优先级 / 体量**：P0 / S（0.5~1 天）｜**前置**：无
- **做什么**：
  1. `lite/plugins/chat-lite/markdown.tsx:142-146`：把 `useMemo` 移至 >40k 字符早返回之前，消除 React Hooks 崩溃；
  2. `lite/plugins/chat-lite/ChatInput.tsx:702,723-733`：流式+有草稿改为「停止 + 排队」双按钮并排，解除流式期附件按钮禁用；
  3. `lite/plugins/chat-lite/ChatInput.tsx:350-361`：附件状态按 `activeId` 隔离，杜绝切会话附件串台。
- **不做什么**：不扩展 Markdown 语法（留给 `W1-L3`）。
- **验收标准**：>45k 字流式不崩；流式打字仍可一键停止；切会话附件独立不串台；`npm test` 通过。

#### `[x] W0-L2` [Lite] 修复 `@` 提及弹窗、`/` 表单聚焦与 Portal 统一
- **优先级 / 体量**：P0 / S（0.5 天）｜**前置**：无
- **做什么**：
  1. `ChatInput.tsx:591-610` 的 `.mention-pop` 改 Portal 至 `#plite-overlay-root` 防止被 `overflow: hidden` 裁切；
  2. `chat.css:1788-1808` 替换未定义 token `--panel`/`--accent-dim` 为 `--plite-*`；
  3. `@` 仅在支持成员的房间触发且按光标位替换（弃 `lastIndexOf`）；
  4. 修 `AttachMenu` 双重 Portal，统一挂 `#plite-overlay-root`；修 `SlashPalette.tsx:98` 多 `autoFocus` 只聚焦首项。
- **不做什么**：不改写命令注册协议。
- **验收标准**：明暗主题下 `@` 完整显示且不误触邮箱；`/` 多字段命令光标落在第 1 项。

#### `[x] W0-L3` [Lite] 修复移动端与面板导航 4 项失灵交互
- **优先级 / 体量**：P0 / S（1 天）｜**前置**：无
- **做什么**：
  1. `shell-chrome/index.tsx:144-149`：移除 `onTabPointerCancel` 切 tab 逻辑；
  2. `shell-chrome/index.tsx:341-405` + `WorkspaceTree.tsx:322`：窄屏选 `+N` 隐藏面板时顶入可见槽位并在顶栏显示真实面板名；
  3. `MessageStream.tsx:225-236`：手机端「重新生成」在行动面板内直接展示二次确认，不再静默关闭；
  4. `MessageStream.tsx:286` 图片改应用内全屏灯箱（弃被拦的 `window.open('data:...')`）；`notification-center/index.tsx:148` 给 `+N 条通知` 绑定展开收件箱 `onClick`。
- **不做什么**：不改桌面分栏结构（留给 `W1-L1`）。
- **验收标准**：390px 窄屏滑动不误切 tab、隐藏面板标题/高亮准确、重新生成/图片灯箱/通知展开均生效。

#### `[x] W0-L4` [Lite] 修复无限滚动失效、交互卡缺陷与调试内存泄漏
- **优先级 / 体量**：P0 / S（0.5 天）｜**前置**：无
- **做什么**：
  1. `SessionSidebar.tsx:207-218` & `FloatingOrbs.tsx:378-387`：`IntersectionObserver` 依赖改 `[hasMore]`，仅搜索词变更时重置 `visibleCount`；
  2. `InteractiveCard.tsx:59,67-98`：可读回执替代裸 JSON、修正单/多选组件、拦空 `{}` 提交；
  3. `ToolCard.tsx:252-255`：清除残留调试泄漏 `window.__m.push(...)`。
- **不做什么**：不新增卡片种类。
- **验收标准**：>20 会话冷启动可下拉续载，删会话不回顶；交互卡回执清晰；无 `window.__m` 残留。

#### `[x] W0-L5` [Lite] 清除流式每帧全量布局抖动与样式泄漏
- **优先级 / 体量**：P0 / S（1 天）｜**前置**：`W0-L1`
- **做什么**：
  1. 消除 `MessageStream.tsx:508-520` 无依赖 `useEffect` 每 16ms 帧全量 `querySelectorAll` + `getBoundingClientRect()`，改用 `ResizeObserver` 仅观测活跃区；
  2. 为 `MessageRow` 加 `React.memo`，历史定稿消息流式期间零重渲染；
  3. 将泄漏进宿主 `lite/src/styles.css:670,717-737` 的 ~10 个插件选择器收归规范的宿主 overlay/safe-area 契约类。
- **不做什么**：不引入重型虚拟列表库。
- **验收标准**：50 轮会话流式生成时历史消息渲染次数为 0；`npm run build:plugins` CSS 架构门禁全绿。

---

### Wave 1：Lite 交互与视觉深度翻新（4 张）

#### `[x] W1-L1` [Lite] 桌面端壳层减噪与真实左右栏折叠
- **优先级 / 体量**：P1 / M（1 天）｜**前置**：`W0-L3`
- **做什么**：
  1. 桌面端默认隐藏冗余 `FloatingOrbs`（替换为内联确认并修 `PAGE_KEY` 持久化）；
  2. 将 `WorkspaceTree.tsx:320-369` 桌面端死 `×` 改造成**真实右侧面板折叠/展开开关**，同步补左侧栏折叠按钮与快捷键；
  3. 清除 `shell-chrome/chrome.css:67-73` 多余 `padding-right: 88px`。
- **不做什么**：不改移动端抽屉手势。
- **验收标准**：桌面端可一键收放左右栏并持久化，无遮挡悬浮球，tab 条不再白白浪费 88px。

#### `[x] W1-L2` [Lite] 面板双轨状态收敛与移动端景深修复
- **优先级 / 体量**：P1 / M（1~1.5 天）｜**前置**：`W1-L1`
- **做什么**：
  1. 收敛 `SlotOutlet` 与 `WorkspaceTree` 状态职责，补「双击分隔条复位」与「恢复默认布局」；
  2. `lite/src/styles.css:580-587` `.drawer-mask` 启用已有 token `var(--mask-bg)` 替代 `transparent`；
  3. `EmbeddedPanel`（`BlockGroup.tsx:385-399`）折叠时卸载、全屏时不挂载重复双实例。
- **不做什么**：不做复杂多窗 IDE 拖拽网格。
- **验收标准**：刷新后布局与激活面板一致；全屏仅 1 份组件实例；移动端抽屉遮罩层次清晰。

#### `[x] W1-L3` [Lite] 对话流 Markdown 阅读体验与视觉细节统一
- **优先级 / 体量**：P1 / M（1.5 天）｜**前置**：`W0-L1`
- **做什么**：
  1. 升级 `markdown-parse.ts` / `markdown.tsx`：动态懒载代码语法高亮（带语言标+复制）、补齐嵌套列表/任务列表/图片/数学公式；
  2. 修复 `markdown.tsx:150` 纯内容 hash 撞 key（改为位置+类型稳定 key）；
  3. 修正 `ThinkingBlock` 反向折叠箭头、`ToolCard` 硬编码 `#a78bfa` 与 Unicode `˄`/`˅`，统一用 `--plite-*` token 与 SVG。
- **不做什么**：高亮语言包严禁进入首屏主 chunk。
- **验收标准**：重复 `---`/多级列表无 key warning；代码块带高亮；首屏 gzip 增幅 < 15KB。

#### `[x] W1-L4` [Lite] 首次登录零模型引导与输入微交互打磨
- **优先级 / 体量**：P1 / S（1 天）｜**前置**：`W0-L1`
- **做什么**：
  1. 无可用 Provider 时在空态直接渲染内联「30 秒配置模型」快捷卡；
  2. 完善排队条「立即发送 / 编辑 / 删除」及桌面快捷键轻提示。
- **不做什么**：不改 `provider-store.mjs` 存储结构。
- **验收标准**：空数据目录冷启动可在首屏直接完成模型配置并成功对话。

---

### Wave 2：Polaris Link v1 — 三端最小闭环与移动壳收敛（6 张）

#### `[x] W2-X1` [跨端协议] 定稿 `Polaris Link v1` 配对与双向桥规范
- **优先级 / 体量**：P0（Wave 2 门户）/ S（0.5~1 天）｜**前置**：`W0-D2`
- **做什么**：单文件定稿 4 块协议契约：
  1. `POST /api/link/pair { code, deviceName, platform }` → 换发高熵 Bearer + 主机能力集声明；
  2. `POST /api/link/ticket` → 30s 一次性 WS/SSE ticket；
  3. Phone → PC：沿用并规范 `/api/companion/*`（`ping/context/fs/exec/git/jobs/screenshot`）；
  4. PC AI → Phone：沿用 `phone-agent` 反向 SSE + 35s 轮询兜底 + `consent` 授权 `/api/phone-link/*`。
- **不做什么**：不自建公网中继云（跨网用 Tailscale / TLS 反代）。
- **验收标准**：三端共享同一份请求/响应 JSON Schema 与错误码表，全程零 URL query 明文 token。

#### `[x] W2-L1` [Lite] Lite Server 挂载 `/api/companion/*` 兼容适配插件
- **优先级 / 体量**：P1 / M（1 天）｜**前置**：`W2-X1`
- **做什么**：新增薄插件 `companion-bridge`，复用到 Lite 既有鉴权/文件/执行能力，暴露 `/api/link/pair` + `/api/companion/*` + 6 位配对码/QR 生成。
- **不做什么**：不重写底层文件与进程执行器。
- **验收标准**：Phone 通过 6 位配对码直连 Lite，跑通 `ping/fs/exec/jobs`。

#### `[x] W2-D1` [Desktop] Desktop `polaris-web` 挂载 `/api/companion/*` 兼容适配层
- **优先级 / 体量**：P1 / M（1~1.5 天）｜**前置**：`W2-X1`、`W0-D2`
- **做什么**：在 `desktop/src-tauri/src/web/` 挂载 `/api/link/pair` 与 `/api/companion/*`，内部全部走 `RouterBus`（`cap.fs`/`cap.bash`/`cap.git`），继承权限门与哈希链审计。
- **不做什么**：不新增旧 Tauri command，不绕过 `RouterBus`。
- **验收标准**：Phone 无需另起 `companion.mjs` 即可直连操作 Desktop 工作区，所有调用进入审计日志；双 `cargo check` 全绿。

#### `[x] W2-P1` [Phone] 升级多主机列表 `hosts[]` 与安全配对流程
- **优先级 / 体量**：P1 / M（1 天）｜**前置**：`W2-X1`
- **做什么**：
  1. `settings.computer` 升级为 `hosts: HostProfile[]`（支持同时绑定 Desktop / Lite / 独立 Companion 并按会话切换，旧配置自动迁移）；
  2. 支持扫码 / 6 位配对码换票，淘汰 `polaris-phone://computer?t=` 明文传长效 token。
- **不做什么**：本卡不做会话同步（留给 `W3-X4`）。
- **验收标准**：多主机切换与旧配置迁移单测全绿；`npm run typecheck && npm test` 通过。

#### `[x] W2-P2` [Phone + Lite/Desktop] 打通「电脑 AI 调用手机」反向能力通道
- **优先级 / 体量**：P1 / M（2 天）｜**前置**：`W2-P1`、`W2-L1`（或 `W2-D1`）
- **做什么**：
  1. `phone/` 新增独立 `phone-link-client.ts`（不写入 `controller.ts`）：显式授权开启后由 Phone 主动外连主机（SSE + 35s 轮询），`LocalServer.java` 死守 `127.0.0.1`；
  2. 首批受控暴露 5 个高价值工具：`phone_screenshot`、`phone_act`、`phone_notifications`、`phone_clipboard`、`phone_notify`；
  3. Lite 复用 `phone-agent`，Desktop 经 `bus_mcp_server` 暴露同名 MCP 工具。
- **不做什么**：严禁默认静默开启远控，必须有常驻状态条与一键断连。
- **验收标准**：电脑 AI 成功调手机截屏/读通知；Phone 一键关授权后主机立即报错拒绝。

#### `[x] W2-X2` [移动壳收敛] 归档 `desktop/polaris-mobile` 并停止投入 `lite/android`
- **优先级 / 体量**：P2 / S（0.5~1 天）｜**前置**：`W2-P1`、`W2-P2`
- **做什么**：
  1. 清理 `desktop/src/services/transport/index.ts:168` 死调用 `get_server_config` 与 `MobileConnectionGate.tsx:148` `md5Hex` 竞态，正式归档 `desktop/polaris-mobile`；
  2. 在 `lite/android` 移除重复的 `PolarisAccessService.java`（193 LOC），定位文档明确 `phone/` 为唯一原生 Android 客户端、`lite/` 仅保留 PWA。
- **不做什么**：不破坏 Desktop 与 Lite 的浏览器远程 Web 访问。
- **验收标准**：Android APK 构建、签名、发布链路完全收敛至 `phone/` 单点。

---

### Wave 3：取精华抽共享内核 & 跨端渐进同步（6 张）

#### `[x] W3-X1` [共享内核] 建 `packages/ai-core`，统一 `lite` + `phone` AI 底层与多 Key 容灾
- **优先级 / 体量**：P1 / M（2 天）｜**前置**：Wave 0~1 完成
- **做什么**：
  1. 从 `phone/src/core/` 与 `lite/plugins/{shared,engine-kit}` 抽离零依赖纯 TS 包 **`packages/ai-core`**：`sse`、`usage`、`context-compact`、`provider-keys`（多 Key 池 + 状态码分层冷却 + 首包后禁切护栏）、`providers/{openai,anthropic}`；
  2. 接入 `phone/` 与 `lite/plugins/real-engine/` + `server/provider-store.mjs`，净删 ~2,500 行漂移重复代码。
- **不做什么**：不强迫三端合并 `node_modules` 或更换包管理器（保持纯源码/独立构建导入）；不动 Desktop Rust `services/proxy/`。
- **验收标准**：`phone` 与 `lite` 共跑同一套 429/401/断流重连单测矩阵全绿。

#### `[x] W3-X2` [共享 UI] 建 `packages/chat-ui` + 共享 11 套无 `eval` 交互面板模板
- **优先级 / 体量**：P1 / M（2 天）｜**前置**：`W1-L3`
- **做什么**：
  1. 抽离 `lite` 与 `phone` 1:1 复制漂移的核心对话组件（`FollowupChips`、`ContextMeter`、`InteractiveCard`、`HtmlPreviewCard`、`SandboxedAppFrame`、`panel-templates` 11 套模板 + `SAFE_EXPR_RUNTIME`）至 **`packages/chat-ui`**；
  2. Lite 新增 `panel-template` Artifact 渲染器，Desktop `cap.ui.render` 对齐同一模板 JSON Schema。
- **不做什么**：不引入 `eval`/`new Function`；不强行把 Desktop 整个 `ChatInput`（2,197 行）塞进共享包。
- **验收标准**：同一份 `templateId: "dashboard"` JSON 在三端零报错渲染；Lite 与 Phone 消除重复预览/交互卡实现。

#### `[x] W3-X3` [共享脚本] 建 `packages/browser-scripts` 并推进高频业务单源化（第一批）
- **优先级 / 体量**：P2 / M（1.5 天）｜**前置**：`W3-X1`
- **做什么**：
  1. 将 Desktop `commands/browser_scripts.rs` 与 Phone `BrowserEngine.java` 里手写的 DOM 探测/操作 JS 抽为单源 `packages/browser-scripts`；
  2. 收敛首批高复用纯 TS 业务内核：`token-ledger`（统一 `UsageRecord` + 计价）与 `map-engine`（合并 `lite/plugins/locate-map/lib/map-engine.mjs` 与 `phone/src/core/map-engine.ts`）。
- **不做什么**：不一次搬运全部 20 个业务面板（`pocket-ledger` / `study-buddy` / `house` 留作后续独立外移卡）。
- **验收标准**：Desktop 与 Phone 浏览器注入脚本来自同一文件构建产物；地图与 Token 统计单测全绿。

#### `[x] W3-X4` [共享内核] 抽提「动静分离长期记忆引擎」并打通三端记忆同步
- **优先级 / 体量**：P1 / M（2 天）｜**前置**：`W2-L1`、`W3-X1`
- **做什么**：
  1. 将 `phone/src/core/memory/` 抽入 `packages/ai-core/memory`（替代 `lite/plugins/long-memory` 2,051 行平行实现）；
  2. 在 Lite Hub 暴露 `/api/sync/memory`（按 `item.id` + `updatedAt` + tombstone 增量合并）；
  3. 铁律：`kind === 'secret'` 永远标记本地专属，拒绝出端同步与 Prompt 注入。
- **不做什么**：不做整库覆盖导入导出。
- **验收标准**：Phone 新增偏好同步后 Lite/Desktop 立即生效；离线双端改不同项合并无损；抓包确认 `secret` 绝不出端。

#### `[x] W3-X5` [跨端同步] 打通「会话增量同步 + 媒体按需懒拉」
- **优先级 / 体量**：P1 / L（2~3 天）｜**前置**：`W2-P1`、`W3-X4`
- **做什么**：
  1. 以 Lite `chat-store` 的 `baseVersion` 乐观锁 + `sinceIndex` + `prefixFingerprint` 作为三端统一增量会话同步协议；
  2. Phone 附件/截图改为「本地存原图 + 同步走内容 Hash `/api/blob/:hash` 懒拉」，根治内联 base64 撑爆同步与 24MB 备份上限；
  3. 同步链路继承 Phone `DataSentinel` 防误覆盖守卫（空端绝不能覆盖非空 Hub）。
- **不做什么**：第一版不做同毫秒协同 CRDT 文本编辑。
- **验收标准**：离线多轮对话重连后仅增量传输；图片附件不随 JSON 重复传 base64。

#### `[x] W3-X6` [跨端接力] 活会话实时观看与跨端工具审批
- **优先级 / 体量**：P2 / M（2 天）｜**前置**：`W3-X5`
- **做什么**：
  1. Phone 接入 Lite `agent-runner` 的 `GET /api/agent/events`（`Last-Event-Id` 续传）与 `POST /api/agent/approve`/`interactive`；
  2. Desktop `cap.ai.chat` 暴露等价轻量只读流 + 审批/追问端点，让 Phone 远程看管正在跑的 Claude Code / OpenCode 任务。
- **不做什么**：不把 Desktop 重型编辑器/Git 面板搬到手机。
- **验收标准**：电脑触发审批 → 手机端弹卡放行 → 电脑继续跑且审批卡自动消退。

---

### Wave 4：Desktop 插件系统现代化改造（参考 Lite + 补 Phone 沙箱，5 张）

#### `[x] W4-DP1` [Desktop 插件] 用 `importmap` + 标准 ESM Shim 替换 Blob 词法重写
- **优先级 / 体量**：P1 / M（1.5~2 天）｜**前置**：无（可独立推进）
- **做什么**：
  1. 参考 Lite `externalPlugins.ts` + `esm-shim.mjs`，为 Desktop 注入 `<script type="importmap">` 统一映射 `react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`；
  2. 改由本地资源协议/HTTP 带哈希 URL 加载外部插件 ESM，淘汰 `pluginModuleLoader.ts` 的 50MB IPC 读取 + `reactImportRewrite.ts` 自定义词法重写，并逐步收缩 `window.__POLARIS_*` 全局变量。
- **不做什么**：不改变外部插件 `plugin.json` 基本字段，保持现有 `Polaris-plugin` 已发布包平滑兼容（或提供兼容加载回退）。
- **验收标准**：使用 `createPortal` / `useReducer` 的外部插件零报错加载；`reactImportRewrite.ts` 可下线；`pnpm typecheck && pnpm test:run` 全绿。

#### `[x] W4-DP2` [Desktop 插件] 落地前端 per-plugin `HostApi` 与 `<DataRoot>/grants.json` 授权交集
- **优先级 / 体量**：P1 / M（1.5 天）｜**前置**：`W4-DP1`
- **做什么**：
  1. 参考 Lite `policy.ts` + `hostRuntime.ts`，按插件身份注入绑定 `pluginId` 的 `HostApi`，取代所有插件共享同一粗粒度白名单的 `window.__POLARIS_HOST_INVOKE__`；
  2. 在 `<DataRoot>/grants.json` 落地 `manifest ∩ grants` 授权表——**遵守红线**：内置/官方签名可走默认基线，第三方新装默认 **fail-closed + 显式授权弹窗**，绝不抄 Lite 安装即自动全授权。
- **不做什么**：不动 Rust `RouterBus` 的 `PolicyPermission` 与 `FileAuditSink`（前端与后端形成双层纵深防御）。
- **验收标准**：未获某项 `cap.*` 授权的插件连对应 API 都拿不到且调用被拒绝并落审计日志。

#### `[x] W4-DP3` [Desktop 插件] 收敛 5 套分裂 UI 注册表为统一 `ContributionRegistry`
- **优先级 / 体量**：P2 / M（2 天）｜**前置**：`W4-DP1`
- **做什么**：参照 Lite `slotRegistry.ts`，将 `panelRegistry`、`chatCardRegistry`、`fileExplorerToolbarSlot`、`pluginTabRendererRegistry`、`editorExtensionRegistry` 收敛至统一 `ContributionRegistry`（`Slot / View / Container / Extension`），支持 `requires` 拓扑排序与增量 diff 更新，淘汰 `replaceInstalled()` 全量清空重建。
- **不做什么**：不破坏现有面板显示位置与 `contributes.views[].icon` 四类值域兼容。
- **验收标准**：热刷新/启停单个插件时其他已打开面板零闪烁、不丢状态。

#### `[x] W4-DP4` [Desktop 插件] 引入沙箱 iframe 双车道与静态门禁工具
- **优先级 / 体量**：P2 / M（1.5~2 天）｜**前置**：`W4-DP2`、`W3-X2`
- **做什么**：
  1. 为非信任第三方轻面板与 AI 生成微应用接入 Phone 同款 **`SANDBOX_CSP` iframe + `window.polaris` RPC + `panel_list/state/act`** 双车道（IDE 编辑器扩展仍走原生车道）；
  2. 将 Lite `build-plugins.mjs --check` 的静态校验（CSS 逃逸检测、`sk-` 密钥扫描、暗道全局检测）抽成共享脚本，接入 `Polaris-plugin` 打包与 Desktop 安装准入。
- **不做什么**：不把 CodeMirror 编辑器扩展塞进 iframe。
- **验收标准**：恶意/崩溃第三方微应用仅局限在自身 iframe 内且不污染宿主 CSS/DOM；带 `sk-` 或逃逸 CSS 的包在校验阶段直接拦截。

#### `[x] W4-DP5` [Desktop 插件] 移植 `zcode-compat` 原生扩展发现，去除 `claude` CLI 依赖
- **优先级 / 体量**：P2 / S（1 天）｜**前置**：无
- **做什么**：参照 `lite/plugins/zcode-compat/server.mjs`，升级 `desktop/src-tauri/src/services/plugin_service.rs:166-240` 与 `plugin_skills.rs`，直接扫描 `.mcp.json`、`.claude/`、`.zcode/`、`.agents/` 发现 MCP / Skills / Hooks / Marketplace，不再强依赖本机 `PATH` 上的 `claude` CLI。
- **不做什么**：不改动 Claude Code 引擎本身的执行链路。
- **验收标准**：在未安装 `claude` CLI 的纯净环境下，Desktop 仍可正确发现并加载工作区与用户级 MCP/Skills/Hooks。

---

### Wave 5：Desktop 深度瘦身 & Phone 解耦（滚动还债，5 张）

#### `[x] W5-D1` [Desktop] 折叠 10 个独立 `*_mcp_server.rs`（7.7k LOC）到通用 `bus_mcp_server`
- **优先级 / 体量**：P1 / L（分批，每批 1~2 天）｜**前置**：`W4-DP5`（可选）
- **做什么**：将 `agnes / ask / browser / computer / dispatch / personal_hub / prd_preview / requirements / scheduler` 等独立 MCP 服务器逐步迁移为基于 `bus_mcp_server.rs` + `RouterBus`（按启用 `cap.*` 动态投影 MCP 工具列表），同步瘦身 2,439 行的 `ask_listener.rs` 私有 TCP 桥。
- **不做什么**：不一次性全切（首批迁 `personal_hub` + `requirements` + `scheduler` 3 个跑通范式，验证无回退再迁其余）；每次改 MCP schema 必重编 `polaris-mcp`。
- **验收标准**：首批净删 ≥ 1,500 行 Rust 样板代码；`cargo build --bin polaris-mcp` 与 Claude/SimpleAI 调用工具全链路冒烟通过。

#### `[x] W5-D2` [Desktop] 启动 `web/api/ipc.rs`（3,604 行）清零计划（按域分批迁 RouterBus）
- **优先级 / 体量**：P1 / M（2 天/批）｜**前置**：`W0-D2`
- **做什么**：
  1. 把 `lib.rs:130` 的 `config_patch_via_bus` 副作用收进 `cap.config` 内部，消除桌面/Web 漂移；
  2. 第一批将 `file_explorer`（17）+ `lsp`（16）+ `terminal`（8）迁上 `RouterBus`，每迁完一域**立即删** `commands/*.rs`、`lib.rs` 注册与 `web/api/ipc.rs` 对应分支。
- **不做什么**：不一口气改全量 220 个分支。
- **验收标准**：`web/api/ipc.rs` 净减 ≥ 800 行；桌面与 `polaris-web` 行为完全一致；双 `cargo check` 全绿。

#### `[x] W5-D3` [Desktop] 后端会话存储合二为一（终结四层多写）
- **优先级 / 体量**：P1 / L（2~3 天）｜**前置**：`W0-D3`
- **做什么**：
  1. 合并 `session_db.rs`（`messages.db`）与 `session_state.rs`（`state.db`）为单一 SQLite + 统一 `SCHEMA_VERSION` 迁移表；
  2. 确立后端 SQLite 为唯一写入真源，JSONL 退化为按需导出/外部兼容视图；
  3. 拆除前端 `conversationStore`（3,122 行）里的文本指纹去重胶水（`assistantTextFp`）。
- **不做什么**：不破坏旧 JSONL 会话的只读打开与导入。
- **验收标准**：新消息写入收敛为后端单写者；断线刷新零重复/丢失。

#### `[x] W5-D4` [Desktop] 拆除前端残留引擎壳、重型域惰性隔离与编译净化
- **优先级 / 体量**：P2 / M（分项各 1~1.5 天）｜**前置**：`W5-D2`、`W5-D3`
- **做什么**：
  1. `ClaudeCodeEngine` 完全收口至后端 `EngineRegistry` 后，删除 `desktop/src/engines/` + 冗余 `src/ai-runtime/`（~7.6k LOC）；
  2. 完成 `GitPanel`（`HistoryTab.tsx` 2,049 行）切至 `polaris-git` 并删 `transport/index.ts` `git_*` shim；将 `commands/browser.rs`（4,049 行）与 `integrations/manager.rs`（1,882 行）从冷启动热路径剥离；
  3. 清理 `--no-default-features` 未使用告警，摘掉 `lib.rs:1-5` 掩盖 rustc ICE 的 `#![cfg_attr(not(feature = "tauri-app"), allow(warnings))]`。
- **不做什么**：保留 CodeMirror 与 PTY 终端核心体验。
- **验收标准**：`polaris-web` 无 `allow(warnings)` 零报错过编译；冷启动不再拉起未启用重型域。

#### `[x] W5-P1` [Phone] 拆解 11,351 行 `controller.ts`（模块化收官）
- **优先级 / 体量**：P2 / M（2 天）｜**前置**：`W2-P2`、`W3-X5`
- **做什么**：保持 `store.ts` 零依赖 `useSyncExternalStore` 接口不变，从 `phone/src/app/controller.ts` 拆出 `hostLinkController`、`syncController`、`pluginController`、`backupController` 四个独立子控制器。
- **不做什么**：不引入 Redux/Zustand 等重依赖。
- **验收标准**：`controller.ts` 聚焦核心对话编排；`npm run typecheck && npm test` 全绿。

---

## 六、单卡验证门禁速查表

每完成一张卡片必须实跑对应端验证命令，如实汇报结果（禁止口头跳检）：

| 端 | 目录 | 必跑验证命令 |
|---|---|---|
| **Desktop 前端** | `desktop/` | `pnpm typecheck && pnpm lint && pnpm test:run` |
| **Desktop 后端** | `desktop/src-tauri/` | `cargo check && cargo clippy --lib && cargo check --no-default-features --bin polaris-web --bin polaris-mcp`（动 MCP schema 另跑 `cargo build --bin polaris-mcp`） |
| **Lite** | `lite/` | `npm run build:plugins && npm run build && npm test`（加关键交互手测 / E2E） |
| **Phone** | `phone/` | `npm run typecheck && npm test`（动原生 Java 壳另跑 `npm run apk` 实机冒烟） |

---

## 七、当前推进节奏（Desktop 优先，单卡闭环）

当前已完成 `W0-D1`、`W0-L1`、`W0-L2`，建议按以下顺序先把 **Desktop Wave 0** 彻底清干净，再切回 Lite 剩余 3 张急救卡（`W0-L3`~`W0-L5`）：

1. **`W0-D2`（P0 / 1~2 天，紧接 W0-D1 收口安全债）**：统一 Web 鉴权器 + SHA-256 + `POST /api/auth/ticket` 一次性 WS 票据 + 可配置 CORS + 修绿全部鉴权集成测试；
2. **`W0-D3`（P0 / 0.5 天，轻快收尾）**：补 `SimpleAIEngine.sessions` 空闲 TTL/容量淘汰 + 修复 `start_session` 延迟插 map 竞态；
3. **`W0-X1`（P0 / 0.5 天，零风险清理）**：清空 `desktop` 与 `lite` `personal-hub` 硬编码默认 Supabase 凭据、合并 Desktop 双更新服务、删除废弃 `lite/polaris-mobile/`；
4. **`W0-D4`（P1 / 1 天，Desktop 稳定性收尾）**：解决最小化恢复左栏消失与关闭窗口 3s 硬 `exit(0)` 子进程回收。
