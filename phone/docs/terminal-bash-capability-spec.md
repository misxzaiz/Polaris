# Polaris Phone：内置终端与 AI bash 工具规格

> 日期：2026-12-26
> 范围：`phone/` Web 前端 + Android 原生壳（新增 `TermEngine.java`、`TermBuffer.java`）+ 打包脚本

## 一、目标与约束

1. **手机上完整的命令行能力做进 Polaris 自己的安装包**：装完即用，不依赖 Termux 等外部 App，不新增任何用户授权步骤。
2. **AI 与人共用同一套环境**：AI 有一个像编码代理那样的 `bash` 工具（持久会话、超时、后台任务）；用户在「终端」面板里操作同一批会话，可以看着 AI 跑、也可以接管。
3. **能力分三层，逐级可用**：

| 层 | 内容 | 前置条件 |
|---|---|---|
| T0 工具箱 | 随包的 bash、coreutils、busybox、curl、git、jq、ripgrep、ssh 客户端、tmux、proot | 无（首次使用时解压，约 1~3 秒） |
| T1 发行版 | proot + Alpine 或 Ubuntu，apt/apk 全量软件源 | 在面板里点一次安装（联网下载几 MB 到几十 MB） |
| 降级 | 安装包里没有当前 CPU 架构的工具箱，或系统不允许执行数据目录里的程序 | 自动回落到系统自带的 `/system/bin/sh`，只有 toybox |

4. **不引入 JNI 与原生代码**：PTY 交给 tmux 创建，Java 侧只做进程管理与本地 HTTP。
5. **同一套代码出两个安装包**，包名与签名相同，完整版可以直接覆盖安装到轻量版上：

| 版本 | 命令 | 产物 | 内容 | targetSdk |
|---|---|---|---|---|
| 轻量版 | `npm run apk` | `release/polaris-phone-<版本>.apk`（约 1.4 MB） | 不含终端：没有终端面板、没有 `bash` 工具、原生侧不报 `term.*` 动作 | 35 |
| 完整版 | `npm run apk:full` | `release/polaris-phone-<版本>-full.apk`（约 25 MB） | 全部功能 + 内置工具箱 | 28 |

   两者的差别只有三处编译期开关：网页的 `PHONE_FULL`（`vite.config.ts` 注入 `__PHONE_FULL__`，轻量版产物里不包含终端代码）、Gradle 的 `-PphoneFull`（决定 targetSdk 与原生壳装不装 `TermEngine`）、安装包带不带 `assets/toolbox/`。`npm run apk:all` 连打两个。

6. **应用自身的 targetSdk（仅完整版）降到 28**。Android 10 起，targetSdk ≥ 29 的应用不能执行自己数据目录里的文件，T0/T1 都跑不起来；这是 Termux 一直停留在 28 的同一个原因。引擎按「执行宿主无关」设计，运行期探测——探测失败就走降级，功能不会整体失效。

## 二、所有权

- **会话与进程的所有者是原生侧 `TermEngine`**，页面只是视图。同一个会话可以同时出现在停靠区、工作台和对话内嵌卡片里。
- **前端唯一入口是 `src/core/terminal.ts` 的 `terminal` 服务**；工具（`src/core/terminal-capability.ts`）与面板（`src/app/panels/TerminalPanel.tsx`）都只对接它。
- **AI 的每个对话各有一个专属 bash 会话**（`kind: 'ai'`），`cd`、环境变量、函数跨调用延续。用户自己开的会话是 `kind: 'user'`。
- **工具箱由 `scripts/build-toolbox.mjs` 产出**，版本与校验值固定在 `toolbox.lock.json`；`scripts/build-apk.mjs --full` 打包时拷入 `assets/toolbox/<abi>.zip`。二进制不进版本库。

## 三、原生接口

页面统一经 `bridge.native('term.<动作>', 参数)` 调用，回复形状同其它原生能力。

| 动作 | 参数 | 返回 |
|---|---|---|
| `term.status` | — | 执行宿主、工具箱状态（`needed/running/ready/missing/failed`）、是否有 tmux、发行版安装情况、会话与后台任务列表 |
| `term.bootstrap` | — | 触发工具箱解压（幂等），立即返回当前的 `term.status`；解压在后台，靠轮询 `status` 等 `ready` |
| `term.session.open` | `kind`、`mode`（`pipe`/`pty`）、`distro`?、`cwd`? | `{ sessionId, mode, cwd }`；同时最多 12 个会话 |
| `term.session.list` / `term.session.close` | `sessionId` | 会话列表 / 关闭结果 |
| `term.run.start` | `sessionId`、`command`、`timeoutMs`?、`stdin`? | `{ runId }`；同一会话同一时刻只跑一条 |
| `term.run.poll` | `sessionId`、`runId`、`since`、`waitMs` | `{ data, next, done, exitCode?, cwd?, cancelled?, timedOut?, trimmed? }` |
| `term.run.cancel` | `sessionId`、`runId` | 终止该会话 shell 的子进程树 |
| `term.job.start` / `list` / `output` / `stop` | `command`、`cwd`? / `jobId`、`since`、`waitMs` | 后台任务：日志落盘，按偏移量增量读取 |
| `term.pty.read` / `write` / `key` / `resize` | `sessionId`、文本 / 键名 / `cols`、`rows` | `read` 返回屏幕快照 `{ text, rev, cursorX, cursorY, cols, rows }`，内容没变时 `rev` 不变 |
| `term.fs.list` / `read` / `write` / `stat` | 家目录内的相对或绝对路径 | 只允许家目录内，单次读上限 256 KB |
| `term.env.install` / `progress` / `remove` | `distro`（`alpine` / `ubuntu`） | 安装是异步的，进度靠轮询 `progress`（阶段 `downloading → extracting → configuring → refreshing → ready`，失败为 `error`） |

出错的回复沿用原生能力的约定：`unavailable`（工具箱还在准备、缺工具箱、缺发行版、会话断开）、`bad-request`（参数缺失、同一会话已有命令在跑）、`failed`。工具箱明确没有（或系统不允许执行）时会话自动降级成系统 `sh`，不算错误。

## 四、会话协议

### 4.1 管道会话与哨兵

AI 会话是一个从管道读命令的 `bash --noprofile --norc`。每次调用，引擎往它的标准输入写**一整行**：

```sh
__PP=$'\001' __QQ=$'\002' __RR=$'\003'; { eval "$(printf %s '<命令的 base64>' | base64 -d)"; } </dev/null; __rc=$?; printf '%s%s%s%s%s\n' "$__PP" "$__rc" "$__QQ" "$(pwd | base64 | tr -d '\n')" "$__RR"
```

- 命令以 base64 装进 `eval`，所以多行、heredoc、没写完的语法都不会吞掉后面的哨兵。
- `eval` 在会话 shell 自己的上下文里执行，`cd` 和变量因此得以延续。
- `</dev/null` 让会读标准输入的命令立刻读到结尾，不会挂住；需要喂输入时改从 `stdin` 落的临时文件读（放在 `~/.polaris/run/`，发行版里也看得到）。
- 哨兵 `\001<退出码>\002<当前目录的 base64>\003\n` 由读出线程识别：只有「这个会话里确有运行在跑、退出码是数字、目录解出来以 `/` 开头、后面紧跟换行」四条都满足才算；识别到就标记这次运行结束，并把退出码和目录记到会话上。哨兵本身不进输出缓冲。输出里碰巧出现的 `\001` 不会被误认，也不会吞掉后面真正的哨兵。
- 控制字符用 `$'…'` 生成，不依赖各家 `printf` 的转义方言——降级后的系统 shell 是 mksh，同一帧照常工作。

### 4.2 输出与轮询

每个会话有一个按序号递增的环形缓冲（上限 512 KB，超出丢最旧的并置 `trimmed`）。页面带着 `next` 来长轮询（最长 25 秒），拿到增量文本。终端输出不走 `Events`（它只留 100 条，用来发低频事件）。

### 4.3 取消与超时

- 取消与超时都是**杀会话 shell 的子进程树**，不动 shell 本身：被杀的命令以信号退出码结束，哨兵照常输出，这次运行按「已取消」收尾。进程树靠读 `/proc/*/stat` 的父进程号找齐，先 TERM、留 0.8 秒、还活着的再 KILL。
- 超时在引擎侧也有看门狗，页面被杀后 runaway 的命令同样会被收掉；看门狗之后哨兵迟迟不来（shell 卡死）时 2.5 秒兜底收尾，不让轮询永远等下去。

### 4.4 终端会话（PTY）

需要真 TTY 的程序（vim、top、apt 的进度条）走 tmux：`tmux -S <socket> new-session -d -s <会话> -x <列> -y <行> <shell>`。读取用 `capture-pane -p -e` 取已渲染的屏幕（自带颜色转义），写入用 `send-keys`，窗口尺寸用 `resize-window`。页面因此不需要实现终端模拟器，只要把行渲染出来。

## 五、AI 工具

能力 id 为 `terminal`，默认走 `cap` 模式（不占常驻 tools[]），配一段 `CAP_SKILLS.terminal` 操作指南；系统提示词加一行当前环境状态。

| 工具 | 参数 | 行为 |
|---|---|---|
| `bash` | `command`、`timeoutMs`?、`background`?、`stdin`?、`workdir`? | 在本对话的 AI 会话里执行；输出头尾截断到 2 万字符；返回格式与 `computer_exec` 一致 |
| `bash_job` | `action`：`list`/`output`/`wait`/`stop`，`jobId`、`sinceOffset` | 跟踪 `bash(background=true)` 起的后台任务 |
| `bash_env` | `action`：`status`/`install`/`remove`/`use`，`distro` | 查看环境、安装或移除发行版、切换默认环境 |

`bash` 执行时工具卡原位内嵌终端面板并绑定这次运行所属的会话，用户在对话里就能看到实时输出。

```
模型调用 bash
  → terminal.ensureReady()            工具箱没解压就先解压
  → terminal.aiSession(对话 id)      没有就新开本对话的 AI 会话
  → term.run.start                   引擎写入哨兵帧，立即返回 runId
  → setCard(内嵌终端面板, 会话 id)     面板订阅输出，实时显示
  → 轮询 term.run.poll 直到 done
  → 「退出码 X，耗时 Y 秒」+ 截断后的输出回灌模型
```

## 六、面板

- 注册为内置面板 `terminal`，自动获得工作台、蓝球菜单、斜杠命令、`panel_open`、全屏、停靠入口。
- 会话页签区分用户会话与 AI 会话；用户可以直接往 AI 会话里输入（接管）。
- 输入走自有的输入框（带输入法合成守卫），不往 xterm.js 的隐藏输入框里打字。
- 面板在 `panelRuntime` 里**只注册界面动作**（聚焦、切换、新建、关闭、清屏）。`panel_act` 是免审批的，执行命令只能走 `bash` 工具，否则等于绕开审批门。

## 七、审批与安全

- 应用 uid 下的命令**默认不弹审批**，只对一份很短的破坏性名单确认（删家目录、格式化、`rm -rf /` 一类），且这份名单在 yolo 与长任务模式下同样生效。
- 设置里可以改成「先问后执行」。
- 应用 uid 的 shell 能读到 Polaris 自己的私有数据（包括 WebView 存储里的 API Key）。AI 的默认环境一旦装好发行版就切到发行版里，proot 只绑定家目录，能挡住误操作，但它不是硬隔离。
- 工具箱里的程序以独立可执行文件随包分发，与 Polaris 是聚合关系，各包的版权与许可汇总在 `THIRD_PARTY_NOTICES_TOOLBOX.md`。

## 八、targetSdk 28 的影响（只涉及完整版）

轻量版仍是 targetSdk 35，行为与改动前完全一致。以下只针对完整版：

- 壳里对 targetSdk 敏感的调用（PendingIntent 可变性、通知权限、前台服务类型、录屏授权等）都按系统版本分支，不依赖 35；边到边显示是代码里显式设置的。
- 多数差异是权限更宽松（通知权限自动授予、前台服务类型不再强制）。
- 已知代价：应用 uid 的子进程受 Android 12+ 幽灵进程查杀约束（全系统 32 个、单应用 12 个），后台时可能被回收；会话数因此封顶 12 个，有后台任务在跑时页面前端把保活原因位 `terminalJobs` 计入既有的引用计数保活协调器（`setKeepAliveReason`），不在原生侧另起一套保活。
- 长期风险：Android 若把可安装的最低 targetSdk 抬过 28，执行宿主的探测会失败，功能退到降级层。

## 九、验收

1. 新装后打开终端面板，不点任何授权，`bash --version`、`ls`、`git --version`、`curl --version` 都有输出。
2. 让 AI「看看当前目录有什么」，它调用 `bash`，对话里的内嵌面板实时显示输出，结果带退出码。
3. 让 AI 起一个后台服务，`bash_job(output)` 能读到日志，`stop` 能停掉。
4. 面板里安装 Alpine，`apk add python3` 成功；安装 Ubuntu，`apt-get install -y curl` 成功。
5. 用户会话里跑 `top` 这类全屏程序，画面正确、Ctrl-C 能退出。
6. 轻量版安装包：面板列表里没有「终端」，AI 没有工具 `bash`，`device.info.actions` 里没有任何 `term.*`，包体与改动前一致。
7. 完整版用 `--no-toolbox` 打包（或 x86_64 设备装了只带 arm64 工具箱的包）跑起来，面板显示降级说明，AI 的 `bash` 仍能用系统 `sh` 执行简单命令。
8. `npm run typecheck`、`npm test`、`npm run build` 通过；现有 Android 端到端用例在完整版（targetSdk 28）下通过。

## 十、不在本期范围

- QEMU user-mode 回退宿主（targetSdk 被迫抬回 29+ 时的完整 Linux 方案，尚未验证）。
- 经无线调试配对拿 shell 特权（`am`/`pm`/`input`）的增强层。
- 工具箱层面的扩展包安装（python/node 等直接进工具箱）；语言运行时走发行版的 apt/apk。
