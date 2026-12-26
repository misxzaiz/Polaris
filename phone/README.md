# Polaris Phone

一款**纯手机独立运行**的本地优先（Local-First）Android AI 助手与个人工作台。**无需电脑、无需自建后端**：在手机上填入任意 OpenAI 兼容或 Anthropic 协议的模型服务，即可使用完整对话、语音/识图、手机自动化操控、内置工作台及插件生态。

「操作电脑」只是一项**可选能力**：配对后可用，未配置或断连时，App 的全部手机端功能不受任何影响。

---

## 核心特性

### 1. 多协议对话与上下文管理
- **多模型 / 多服务商路由**：支持 OpenAI 兼容协议（DeepSeek、OpenAI、智谱、Moonshot、硅基流动、本地 Ollama 等）与 **Anthropic 原生协议（`/v1/messages`）**；支持会话级模型锁定与长任务模式
- **独立视觉与语音管线**：可为非视觉对话模型单独配置识图模型（`look`）；支持 OpenAI 兼容 STT 语音转文字（硅基流动免费 SenseVoice / GLM-ASR / Whisper / 自建本地 Whisper）与本地 TTS 朗读
- **对话交互体验**：流式输出、受限 Markdown 渲染、实时单行/展开思考过程、可折叠工具调用组、结构化交互表单卡片、追问建议、斜杠命令与输入条横滑切会话
- **上下文透明化**：按模型真实窗口统计上下文用量与缓存命中，支持自动/手动非破坏摘要压缩，以及每日/每月 Token 台账
- **富媒体与沙箱应用**：对话内直接渲染图片、视频、语音磁带卡、纯手机端生成的 Excel（`.xlsx`/`.csv`）、PDF、ZIP 卡片，以及内嵌 HTML 沙箱预览与「HTML 应用架」

### 2. 手机原生能力与系统整合（均按需开关）
- **基础手机能力**：读写剪贴板、系统通知、设备信息、波形震动、定位、拍照、打开链接、联网搜索与热点聚合（内置 SSRF 私有地址拦截）
- **系统级入口**：
  - 从任意 App **分享**文字、链接、图片、文件到 Polaris（支持直达提问）
  - 在任意 App **选中文字 → Polaris** 直接填入输入框
  - 点击 `polaris-phone://` **配对链接**自动配置电脑伴生服务
- **手机控制中枢（Phone Use）**：
  - 硬件与系统控制：手电筒、音量、亮度、传感器/声学仪、定时提醒/闹钟、SAF 本机文件读写、NFC
  - **跨应用自动化（可选）**：基于 Android 无障碍服务（AccessibilityService）与宏录制/回放；支持内置无线调试（ADB TLS）或 Shizuku 虚拟副屏能力
  - **通知雷达（可选）**：监听系统通知，支持验证码提取与收付款自动记账
  - **后台保活与主动巡检（可选）**：支持切后台延续长任务，以及聊天室定时逛网巡检与通知栏快捷回复

### 3. 内置工作台与陪伴空间
App 内置 13 个开箱即用的离线/本地优先工作台面板（可按需停靠或通过 AI 工具联动）：
- **聊天室与主动消息**：单聊/群聊多角色空间，支持定时追踪关注话题与公开信息源
- **桌宠工坊**：60fps 物理动效、自定义形象与动作行为规则，支持全局悬浮窗陪伴
- **轻浏览器**：内置轻量浏览器与视频播放控制，支持 AI 协助查看与操作页面
- **录屏演播**：跨应用演示录屏，支持触控波纹、步骤字幕、SRT 时间轴导出与无损裁剪
- **互动带学（共视演播台）**：人机共看共操的可视化学习画布与演示模式
- **本地画廊**：直连生图模型进行文生图 / 图生图、形象参考库管理与停靠壁纸
- **日常工具集**：地图与地铁/公交路线及天气、日常记账（预算与 CSV 导出）、多语翻译（大模型/百度双引擎）、个人空间（书签/待办/加密笔记，可选 Supabase 同步）、临时文件与附件箱、开场建议池、Token 台账、HTML 应用架

### 4. 扩展能力
- **声明式插件机制**：支持通过 URL 或本地 JSON 清单安装外部工具与沙箱视图；默认拦截内网地址防 SSRF，可在设置中配置受信任局域网白名单
- **连接电脑（可选）**：零依赖 Node 伴生服务 `computer/companion.mjs`，支持命令执行、文件读写、目录浏览、截屏、多工作区别名、一次性配对码与敏感操作二次确认

---

## 架构概览

App 由前端 WebView（React + TypeScript）和运行在 Android 壳内、仅监听 `127.0.0.1` 的纯 Java 本地服务组成，两者同源：

```text
┌──────────────────── Android App（纯 Java 原生壳） ────────────────────┐
│                                                                      │
│   页面（React）── 同源 http://127.0.0.1:<固定端口> ──► LocalServer    │
│                                                           │          │
│      静态资源（assets/www）◄──────────────────────────────┤          │
│      /~relay    ──► 模型 API / 网页 / 电脑伴生服务（流式中继）         │
│      /~native/* ──► 硬件、文件、无障碍、通知、录屏、浏览器引擎…         │
│                                                                      │
└──────────────────────────────────────────────────────────────────────┘
                                     │ 局域网（可选）
                                     ▼
                         电脑伴生服务 computer/companion.mjs
```

- **同源本地中继**：网络请求经应用内本地服务转发，绕开浏览器 CORS 限制，可直连任意模型接口与自建服务。
- **固定本地端口**：浏览器存储按 Origin 隔离，固定端口确保重启后会话与配置持久化；若端口被占用，App 会提示进入临时空间。
- **纯 Java 零第三方依赖壳**：Android 原生层不引入 AndroidX 或外部 SDK，整个 APK 约 1 MB。
- **桌面开发模式**：同一份前端代码可在普通浏览器中运行（经 Vite 桌面桥中继网络，原生能力由桩或浏览器 API 回落），方便开发与自动化测试。

---

## 开发与测试

需要 **Node.js 22.18+**（测试直接利用 Node 内置 TypeScript Strip 与 Test Runner，无需预编译）。

```bash
npm install
npm run dev          # 启动开发服务 http://localhost:5180（桌面桥模式）
npm run mock         # 可选：启动本地假模型 http://127.0.0.1:8791/v1，零 Key 联调
```

桌面桥提供两个调试接口：
- `POST /__share { text?, files? }`：模拟从外部 App 分享内容
- `POST /__clipboard { text }`：写入桩剪贴板

运行校验与测试：

```bash
npm run typecheck        # TypeScript 严格类型检查
npm test                 # 单元测试（50 个测试文件 / 250+ 用例）
npm run test:e2e         # 桌面端到端测试（自起无头 Chrome，390×844 视口）
npm run test:e2e:android # Android 端到端测试（模拟器或 adb 真机，-- --shots 保存截图）
```

端到端测试不依赖外部 API Key：会自动拉起本地假模型与电脑伴生服务完成全链路校验。

---

## 打包 Android 安装包（APK）

前置环境：
- **Node.js 22.18+**
- **JDK 17+**（配置 `JAVA_HOME`）
- **Android SDK**：需安装 `platforms;android-35` 与 `build-tools`（配置 `ANDROID_HOME`）
- **Gradle 8.13+**（自动探测 `~/.gradle/wrapper/dists`，也可通过 `GRADLE_HOME` / `GRADLE_BIN` 指定）

执行构建（同一套代码出两个版本，包名与签名相同，完整版可直接覆盖安装到轻量版上）：

```bash
npm run apk                                      # 轻量版 → release/polaris-phone-<version>.apk（约 1.4 MB，不含终端）
npm run apk:full                                 # 完整版 → release/polaris-phone-<version>-full.apk（约 25 MB，内置 bash 环境）
npm run apk:all                                  # 连打两个
npm run apk:full -- --with-x86                   # 完整版工具箱额外带 x86_64（模拟器测试用）
npm run apk -- --skip-web                        # 仅重打原生壳（跳过前端 build）
npm run apk -- --online                          # 强制联网拉取 Gradle 依赖（默认离线优先）
adb install -r release/polaris-phone-12.4.0-full.apk
```

**轻量版与完整版的差别**只在三处编译期开关：网页的 `PHONE_FULL`（轻量版产物里不含终端面板与 bash 工具代码）、Gradle 的 `-PphoneFull`（targetSdk 35 / 28，原生壳装不装终端引擎）、安装包带不带 `assets/toolbox/`。

**完整版的内置终端**（规格详见 [docs/terminal-bash-capability-spec.md](docs/terminal-bash-capability-spec.md)）：AI 有 `bash` / `bash_job` / `bash_env` 三个工具（持久会话、后台任务、可安装 Alpine / Ubuntu 发行版获得 apt/apk 全量软件源），用户有「终端」面板（tmux 真画面 + ANSI 颜色渲染）。随包工具箱（bash、coreutils、git、curl、jq、ripgrep、ssh 客户端、tmux、proot）由 `scripts/build-toolbox.mjs` 按 `toolbox.lock.json` 从 Termux 包仓库构建，二进制不进版本库。完整版 targetSdk 保持在 28——Android 10 起更高的 targetSdk 不允许执行自己数据目录里的程序，这是 Termux 停在 28 的同一个原因；安装包缺当前架构工具箱或系统不允许执行时，终端自动降级为系统自带的 `sh`。

默认产物使用调试签名（仅调试包开启 WebView 调试端口）。如需正式分发或长期升级，请在 `android/app/build.gradle` 中配置你自己的签名密钥库（切勿将密钥库与签名密码提交到版本库）。

### 桌宠形象与动作帧开发

默认桌宠的形象审美规范、素材生产管线（绿幕生成→抠像→对齐打包）、动作包格式与待办见 [docs/pet-authoring-guide.md](docs/pet-authoring-guide.md)。

---

## 连接电脑（可选）

电脑端仅需 Node.js，零依赖直接运行：

```bash
node computer/companion.mjs                      # 默认端口 7797，仅允许访问当前目录
node computer/companion.mjs --allow /path/to/dir --no-exec
node computer/companion.mjs --pair               # 生成 10 分钟一次性配对码
```

启动后会打印手机可用地址、令牌（保存在 `~/.polaris-phone/companion.json`）及 `polaris-phone://computer?...` 配对链接。在手机上点开配对链接，或在 App「设置 → 电脑」中填入地址与配对码/令牌即可连接；支持配置多个工作区别名与默认工作区。

| 参数 | 说明 |
| --- | --- |
| `--port` / `--host` | 监听端口与地址，默认 `7797` / `0.0.0.0` |
| `--allow <目录>` | 允许读写的目录，可重复指定；默认是启动目录 |
| `--pair` | 启用一次性配对码模式（10 分钟有效，免直接暴露长期令牌） |
| `--no-exec` | 禁用命令执行 |
| `--no-write` | 禁用文件写入 |
| `--screenshot` | 允许截屏（默认关闭） |
| `--token <令牌>` | 自定义访问令牌（8 位以上字母、数字、`-`、`_`） |
| `--name <名称>` | 展示在手机端的电脑名称，默认取主机名 |
| `--shell <名称>` | 指定 shell：`bash`、`powershell`、`pwsh`、`cmd`、`sh`，默认自动探测 |

---

## 隐私、安全与权限说明

### 隐私与安全设计
- **本地优先存储**：会话历史、设置、记忆与 API Key 仅保存在手机应用私有存储中（`android:allowBackup="false"` 禁止系统云备份导出），不经过任何开发者中转服务器。
- **请求直达目标服务**：所有模型与外部接口请求由手机本地服务直连你填写的地址；中继层仅做透传，不采集也不上报内容。
- **本地服务隔离**：`LocalServer` 仅绑定 `127.0.0.1`，每次启动生成随机认证密钥存入 `HttpOnly` Cookie，阻止跨应用或页面脚本窃取。
- **输出与插件沙箱**：模型输出按受限 Markdown 渲染并转义原始 HTML；内嵌 HTML 预览与插件运行在受限沙箱中；外部插件默认禁止访问局域网/回环地址（SSRF 防护），需用户在白名单中显式放行。
- **电脑操作护栏**：执行命令与写入文件默认弹窗确认；伴生服务严格限制在 `--allow` 指定的目录内。注意：电脑伴生服务采用局域网明文 HTTP，请仅在受信任的私有网络中使用，切勿暴露至公网。

### Android 敏感权限说明
App 在 `AndroidManifest.xml` 中声明的部分高权限均为**可选功能**，未主动开启对应模块时不会触发：

| 权限 / 系统服务 | 用途说明 |
| --- | --- |
| 无障碍服务（`BIND_ACCESSIBILITY_SERVICE`） | 仅用于「手机中枢 → Phone Use」跨应用自动化，需用户在系统设置中手动开启 |
| 通知使用权（`BIND_NOTIFICATION_LISTENER_SERVICE`） | 仅用于「通知雷达」（验证码提取 / 收付款自动记账），数据纯本地处理 |
| 悬浮窗（`SYSTEM_ALERT_WINDOW`） | 用于全局悬浮桌宠、跨应用任务状态浮窗与触控波纹展示 |
| 屏幕录制（`FOREGROUND_SERVICE_MEDIA_PROJECTION`） | 仅用于「录屏演播」功能，每次录屏均需系统授权 |
| 应用列表（`QUERY_ALL_PACKAGES`） | 用于「手机中枢」按应用名启动目标 App |
| Shizuku 权限（`moe.shizuku.manager.permission.API_V23`） | 可选：配合 Shizuku 进行虚拟副屏自动化；未安装 Shizuku 时自动忽略 |
| 局域网明文流量（`usesCleartextTraffic="true"`） | 用于连接同源 `127.0.0.1` 本地服务与局域网内的电脑伴生服务 / 本地模型（如 Ollama） |

---

## 目录结构

```text
src/core/         与界面无关的核心引擎：模型客户端、工具循环、会话/上下文、能力注册表、插件与各业务核心
src/app/          React 界面层：对话流、输入条、悬浮球、工作台面板（panels/）、设置页（settings/）
android/          纯 Java Android 原生壳：LocalServer、原生能力桥、轻浏览器、无障碍/录屏/保活与 ADB TLS 协议栈
computer/         零依赖电脑伴生服务（Node.js）
public/           静态资源（默认桌宠素材等）
dev/              开发联调与端到端测试：假模型、Vite 桌面桥、CDP 驱动、桌面/Android E2E 脚本
scripts/          APK 打包与本地 JVM 协议验证脚本
tests/            核心层单元测试
```

---

## 开源协议与致谢

- 本项目采用 [Apache-2.0](LICENSE) 开源协议。
- 虚拟副屏提权桥接兼容 [Shizuku](https://github.com/RikkaApps/Shizuku) Binder 协议约定（内置零依赖 `BinderContainer` 包装类）。
