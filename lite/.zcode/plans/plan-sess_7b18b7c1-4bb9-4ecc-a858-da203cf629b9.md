# 定向测试 Skill + 超时反死倔方案

## Context

9826 最近会话数据实证：bash 本身极快（226 次调用 queued 全为 0、p95≈1s），慢在两点——① AI 反复跑全量 `npm test`（单次 ~170s，一会话跑了 13 次≈35 分钟），其中两次把两条 `npm test` 拼进一条命令撞 300s 超时报错；② 超时后模型看不到任何「超时」字样（`tool.mjs` 直接丢弃 `timedOut` 字段），把超时当普通失败死倔重试。

目标：让 AI 针对性跑测试 + 超时后得到明确指引换路，不原样重试。

## 改动清单（7 个文件）

### 1. 新增内建技能 `plugins/skill-loader/builtin-skills/dev-testing/SKILL.md`

内容（frontmatter + 正文 ~60 行）：
- `name: dev-testing`；`description:`（模型在技能索引里只看前 200 字，写足触发词）："polaris-lite 开发验证策略：改完代码跑什么测试。定向子集秒级反馈；全量 npm test 约3分钟只在收尾跑一次。含 bash 300s 超时的规避打法（拆分/定向/后台化），超时后禁止原样重试。改代码、跑测试前先读。"
- 正文四节：
  - **测试地形**：node:test 49 文件全量≈3分钟；9 个「真实起服」集成文件（server/chat-store/fs-tree/transcript-share/cron-agent/phone-agent/providers-probe/voice-radio/long-memory）占 ~80% 时间；其余 40 个秒级
  - **决策表**：单模块改动→`npm run test:file -- tests/<file>.mjs`；插件改动→对应 test 文件+build/arch 门禁；core/跨面→`npm run test:fast`；仅门禁→arch+host-budget+build 三件套；收尾/发版前才全量 `npm test` + typecheck（~20s，不当快速反馈）；E2E 用 `node tests/_aichat/run.mjs --smoke / --only S7`（需 dev:standalone）；子套件 `--test-name-pattern`
  - **长命令纪律**：一条命令 `;`/`&&` 拼接的所有步骤共享 300s 预算，绝不拼两条慢命令；长跑显式 `timeoutMs: 300000`；超时后换路四选一（拆小/定向/`nohup` 后台+轮询产物/提高 timeoutMs）；同命令原样重发会被 runner 去重拦截
  - **环境速记**：5000 dev / 9825 生产只读 / 9826 可写；插件源码改动需 build:plugins + sync-dist 才可见

### 2. `plugins/skill-loader/server.mjs`：内建技能种子

`createServerPart` 启动时执行 `seedBuiltinSkills()`：把 `plugins/skill-loader/builtin-skills/<name>/SKILL.md` 复制到 `<dataDir>/skills/<name>/SKILL.md`，**已存在同名目录则跳过**（用户可改原生副本，扫描序原生优先天然覆盖）。源目录支持 `options.builtinSkillsDir` 注入（测试用），默认取模块相对路径。种子失败 catch 住不阻断启动。这样技能随发版自动铺到 dev/9826/生产三个实例，不需要手动往数据目录拷。

### 3. `plugins/agent-bash/tool.mjs`：超时透明化（反死倔核心）

- `invoke` 里不再丢弃 `j.timedOut`/`j.aborted`；`timedOut` 时往 stderr 追加指引：`[bash 超时] 命令在 Ns 被强制终止（单条命令整体预算，上限 300s）。不要原样重试、也不要把多条慢命令拼进一条（共享同一预算）。改用：拆小命令分步 / 定向子集（单个测试文件，见 dev-testing 技能）/ nohup 后台跑+轮询产物 / 显式提高 timeoutMs。`——经 runner 现有 `[工具执行失败] <stderr>` 通道直达模型
- descriptor description 补两句：拼接共享预算 + 超时不重试、定向测试见 dev-testing 技能（工具指纹变化会使 prompt 缓存失效一次，已知可接受）

### 4. `plugins/agent-runner/server.mjs`：callToolEndpoint 加 undici dispatcher（加固）

镜像 real-engine 的既有模式（`import { Agent, fetch as undiciFetch } from 'undici'`，undici 已在 dependencies）：`toolCallAgent = new Agent({ headersTimeout: 30min, bodyTimeout: 30min })`，替换 loopback fetch。消除「排队请求被 undici 300s 默认超时砍成神秘 fetch failed→模型瞎重试」这条隐性死倔触发器（现有 keepalive 心跳是绕法，这个是正解）。

### 5. `package.json`：三个新脚本

- `test:fast` = 现 `npm test` 文件清单去掉 9 个慢集成文件（40 个，几十秒）
- `test:int` = 9 个慢集成文件（约 2.5 分钟，只在改到对应面积时跑）
- `test:file` = `node --experimental-strip-types --test --test-force-exit`（裸 runner，用法 `npm run test:file -- tests/xxx.test.mjs`）
- `test` 原样不动

### 6. `AGENTS.md` 快速参考加一行

「测试：改动验证先定向（`npm run test:fast` / `npm run test:file -- tests/<f>.mjs`，详见技能 dev-testing）；全量 `npm test`≈3分钟只在收尾跑一次。bash 单条上限 300s，勿把多条慢命令拼一条。」（AGENTS.md 随 readDocUpward 注入每次 run，是技能的最强触发器）

### 7. 测试

- `tests/agent-bash.test.mjs`：新增 tool.mjs `invoke` 单元用例（stub registry 捕获注册项 + stub host 返回 `{json:{timedOut:true, durationMs:300000}}`）→ 断言 stderr 含 `[bash 超时]` 指引、返回对象带 `timedOut:true`；normal 结果不追加
- `tests/skill-loader.test.mjs`：种子用例（tmp 数据目录 + 注入 builtinSkillsDir）→ 断言复制成功、重复执行不覆盖已有副本

## 验证

1. `npm run typecheck && npm run test:file -- tests/agent-bash.test.mjs tests/skill-loader.test.mjs tests/build.test.mjs tests/arch.test.mjs`
2. `npm run test:fast` 实测耗时（验证「几十秒」的说法，写回技能正文如有偏差）
3. dev 5000 重启后登录 → `GET /api/skills/list` 出现 dev-testing、`/api/skills/read?name=dev-testing` 返回全文
4. 5000 上对 `/api/tool/exec` 发一条 `sleep 3` + `timeoutMs:1000`，确认 JSON 带 `timedOut:true`；tool.mjs 层指引文本由单元用例覆盖
5. `npm run deploy:9826`（允许直接做）→ 9826 `/api/skills/list` 确认种子生效
6. 生产 9825 不手动碰，走 `npm run release` 随发版铺开（发版时机听用户）
