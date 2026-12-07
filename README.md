# Polaris

> **⚠️ 本项目（Polaris）已停止维护。** 后续开发与更新已全部转移到轻量版 **[polaris-lite](https://github.com/misxzaiz/polaris-lite)**，请前往该仓库获取最新版本。

polaris-lite 是 Polaris 的轻量化继任者：核心零业务、一切皆插件，浏览器即开即用，无需 Tauri/Rust 桌面环境，支持 Windows / Linux / macOS 与安卓端。

---

## 🤖 让 AI 帮你安装 polaris-lite（复制即用）

把下面这段提示词发给任意 AI 编程助手（GitHub Copilot / Cursor / Claude Code / Codex 等），它会自动完成安装与启动：

```text
请帮我安装并启动 polaris-lite（一个轻量级 AI 工作台）：

1. 确认本机已安装 Node.js ≥ 22.13，没有则提示我先安装；
2. 克隆仓库并启动：
   git clone https://github.com/misxzaiz/polaris-lite.git
   cd polaris-lite
   npm install
   npm run build
   npm start
3. 启动成功后访问 http://127.0.0.1:9825 ，首次登录输入的账号会自动注册为管理员；
4. 如果我想用免安装方式，改用便携包：
   从 https://github.com/misxzaiz/polaris-lite/releases 下载最新 portable zip，
   解压后 Windows 运行 start.cmd、Linux/macOS 运行 bash start.sh；
5. 遇到端口占用时用 PORT=8080 换端口，并把最终访问地址告诉我。
```

> 也可以直接说：「帮我从 GitHub 安装 misxzaiz/polaris-lite 并启动」。

---

<details>
<summary>📜 Polaris（原项目）历史说明（已停止维护）</summary>

Polaris 是一款基于 Tauri 2.x 构建的跨平台桌面应用，为多种 AI 编程 CLI 工具提供统一的图形化操作界面，曾支持 OpenAI Codex CLI、Claude Code CLI 等引擎。最后一个发布版本为 v11.2.4，此后不再维护，请使用上方的 polaris-lite。

</details>
