# Polaris

> 全端多引擎 AI 工作台 —— 涵盖 **Desktop 桌面全功能工作台**、**Lite 轻量插件化 Web 工作台** 与 **Phone 本地优先独立手机端**，统一收纳在同一个仓库内持续演进。

---

## 三端形态总览

Polaris 针对不同使用场景提供三种独立构建、各自自治的形态，可按需选择或组合使用：

| 形态 | 目录 | 当前版本 | 核心定位与适用场景 | 技术栈 | 文档 |
|---|---|---|---|---|---|
| **Polaris Desktop** | [`desktop/`](desktop/) | `v11.3.0` | **全功能桌面工作台**：多引擎 CLI（Claude Code / Simple AI / OpenCode 等）、多会话网格、CodeMirror 6 编辑器、Git、终端、内置浏览器、MCP 工具链，并自带 `0.0.0.0` + Token 远程 Web 访问与无 GUI 独立 Web 服务 | Tauri 2 + Rust + React 19 + TypeScript + pnpm | [桌面端文档](desktop/README.md) · [Web 部署指南](docs/deployment/README.md) |
| **Polaris Lite** | [`lite/`](lite/) | `v0.4.7` | **零业务微核轻量 Web 工作台**：核心零业务、一切皆插件（UI + Server 双入口），无需 Rust/桌面壳，浏览器即开即用，手机与电脑端均友好，适合轻量化自托管与快速扩展 | Node.js 22+ + React 18 + Vite + SQLite | [Lite 文档](lite/README.md) |
| **Polaris Phone** | [`phone/`](phone/) | `v11.5.0` | **本地优先独立 Android AI 助手**：约 1 MB 纯 Java 原生壳，无需电脑与自建后端，直连 OpenAI / Anthropic 协议，内置 13 个离线工作台面板与 Phone Use 手机自动化，支持可选配对电脑伴生服务 | Pure Java Android + React 18 + Vite 5 + Node Companion | [Phone 文档](phone/README.md) |

---

## 仓库目录结构

```text
Polaris/
├── desktop/           # Polaris Desktop（Tauri 2 桌面客户端 + 内置远程 Web / 独立 polaris-web）
├── lite/              # Polaris Lite（零业务微核 + 双入口插件架构 Web 工作台）
├── phone/             # Polaris Phone（纯 Java 1MB Android 壳 + 本地优先 AI 助手与电脑伴生服务）
├── polaris-mobile/    # Desktop 伴生移动端壳（复用 desktop/dist）
├── docs/              # 公共打包部署与架构文档
├── plugins/docs/      # 插件开发规范
└── .github/workflows/ # 三端按路径隔离的 CI 与分级 Release 工作流
```

> 三个子项目各自维护独立的 `package.json`、锁文件与构建链路，互不干扰。

---

## 快速开始

### 1. Polaris Desktop（桌面端 + 远程 Web）

环境要求：**Node.js >= 20**、**pnpm 10**、**Rust stable**（使用 Claude Code 等 CLI 引擎时需安装对应 CLI）。

```bash
cd desktop
pnpm install

# 启动原生桌面开发模式
pnpm run tauri:dev

# 桌面开发 + 开启 0.0.0.0:9829 远程 Web 访问（默认开发 Token: 98279829++）
pnpm run tauri:dev:web

# 构建正式桌面安装包
pnpm run tauri:build       # Linux / macOS
pnpm run tauri:build:win   # Windows

# 打包无 GUI 独立 Web 服务（服务器 / WSL 部署）
pnpm run package:web
```

### 2. Polaris Lite（轻量插件化 Web 版）

环境要求：**Node.js >= 22.13**（无需 Rust 或桌面构建环境）。

```bash
cd lite
npm install
npm run build:plugins
npm run build
npm start
```

开发模式（端口 `5000`，默认开发账号 `root / 1234`）：

```bash
cd lite
npm run dev:standalone
```

### 3. Polaris Phone（本地优先独立手机端）

环境要求：**Node.js >= 22.18**；打包 Android APK 额外需要 **JDK 17+**、**Android SDK (API 35)** 与 **Gradle 8.13+**。

```bash
cd phone
npm install

# 桌面浏览器开发模式（http://localhost:5180）
npm run dev

# 类型检查与单元测试
npm run typecheck && npm test

# 构建 Android APK（输出 phone/release/polaris-phone-<version>.apk）
npm run apk

# 可选：在电脑上启动零依赖伴生服务，供手机按需连接操作电脑
node computer/companion.mjs --pair
```

---

## 让 AI 帮你安装与启动（复制即用）

把下面提示词发给任意 AI 编程助手（Claude Code / Cursor / Codex / GitHub Copilot 等），并指明你想运行的端（`desktop` / `lite` / `phone`）：

```text
请帮我克隆 https://github.com/misxzaiz/Polaris 并按我的需求启动对应端：
- 如果我要轻量 Web 版（推荐最快体验）：进入 lite/ 目录，确认 Node.js >= 22.13，执行 npm install && npm run build:plugins && npm run build && npm start；
- 如果我要完整桌面工作台：进入 desktop/ 目录，确认 Node.js >= 20、pnpm 与 Rust 工具链，执行 pnpm install && pnpm run tauri:dev:web；
- 如果我要独立手机端：进入 phone/ 目录，确认 Node.js >= 22.18，执行 npm install && npm run dev（或 npm run apk 打安装包）。
启动后把访问地址与端口告诉我。
```

---

## 版本发布与 Tag 规范

三端共享本仓库 Releases，通过 Tag 前缀清晰隔离，同时保障桌面端内置自动更新（`releases/latest/download/latest.json`）始终指向桌面最新正式版：

| 端 | Tag 规范 | 说明 |
|---|---|---|
| **Desktop (+ Web / Mobile)** | `v*`（如 `v11.3.0`） | 桌面安装包、无 GUI 独立 Web 包与 `latest.json` 更新清单 |
| **Lite** | `lite-v*`（如 `lite-v0.5.0`） | Polaris Lite 便携分发包（不覆盖桌面 `latest`） |
| **Phone** | `phone-v*`（如 `phone-v11.5.0`） | Polaris Phone Android APK（不覆盖桌面 `latest`） |

**发布说明**由 [`scripts/release-notes.sh`](scripts/release-notes.sh) 在打包时自动生成：正文只保留产品简介、下载/安装指引与一行变更概览，提交记录默认折叠且只统计对应子目录。修改该脚本或发布工作流时，`Release Notes Smoke` 会在 ubuntu / windows / macos 上先行验证。

---

## 社区

[linux.do](https://linux.do/) - 讨论与反馈

## 致谢

本项目在开发和灵感阶段参考或使用了以下服务与工具，特此感谢：

- [sensenova(商汤)](https://platform.sensenova.cn/)
- [Claude Code](https://github.com/anthropics/claude-code)
- [Codex (OpenAI)](https://github.com/openai/codex)
- [iFlow(白月光)](https://cli.iflow.cn/?)
- [百度翻译](https://fanyi-api.baidu.com/)
- [cc-switch](https://github.com/farion1231/cc-switch)
- [CodeG](https://github.com/xintaofei/codeg)
- [GLM (智谱)](https://open.bigmodel.cn/)
- [OpenAI](https://chatgpt.com/)
- [DeepSeek](https://platform.deepseek.com/)
- [Ruoli](https://ruoli.dev/)
- [Agnes](https://agnes-ai.com/)
- [agency-agents-zh](https://github.com/jnMetaCode/agency-agents-zh)
- [OpenMinis](https://github.com/OpenMinis/OpenMinis)（设备端 AI Agent，Linux 沙箱 + Native Offload 架构参考）
- zCode（AI 编程工作台 monorepo）——本项目的工程治理与组织方式参考了 zCode 的诸多实践，特此致谢

如有遗漏或需要补充其他工具，欢迎联系我们加上。

## 许可证

- 根仓库、`desktop/` 与 `lite/`：[**MIT License**](LICENSE)
- `phone/`：[**Apache License 2.0**](phone/LICENSE)
