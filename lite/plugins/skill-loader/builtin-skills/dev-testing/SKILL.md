---
name: dev-testing
description: polaris-lite 开发验证策略：改完代码跑什么测试。定向子集秒级反馈；全量 npm test 约3分钟，只在收尾/发版前跑一次。含 bash 300s 超时的规避打法（拆分/定向/后台化），超时后禁止原样重试。改代码、跑测试、遇到命令超时时先读这里。
---

# dev-testing：定向测试与长命令纪律

本仓库测试跑一次全量约 3 分钟——**把全量当快速反馈是最大的时间浪费**。
改完代码按「改动面积」选定向子集，秒级到几十秒拿到反馈；全量留给收尾。

## 测试地形

- runner：node:test（Node 24 `--experimental-strip-types` 直跑 TS，无需构建）。
- `npm test` = 50 个文件全量 ≈ 3 分钟；`npm run typecheck` ≈ 20 秒。
- 慢的大头是 **9 个「真实起服」集成文件**（每条用例独立 boot prod server + HTTP cookie client）：
  `server` `chat-store` `fs-tree` `transcript-share` `cron-agent` `phone-agent` `providers-probe` `voice-radio` `long-memory`
  —— 已拆到 `npm run test:int`（≈2.5 分钟）。
- 其余 **39 个文件（332 用例）实测 18 秒**（`npm run test:fast`，纯单元 / 中间件直调）。
- 例外：`tests/agent-bash.test.mjs` 单独 ≈ 3 分钟（denylist 探测、杀树回归都是真实 Git Bash 子进程，固有开销）——已从快子集挪出，只在改 agent-bash 本身时跑。

## 决策表：改动 → 跑什么

| 改动面积 | 命令 |
|---|---|
| 单个测试文件覆盖的模块 | `npm run test:file -- tests/<file>.mjs` |
| 某插件（如 chat-lite / agent-runner / media-inbox） | 对应 tests/*.test.mjs + `npm run test:file -- tests/build.test.mjs tests/arch.test.mjs` |
| src/core 或跨面改动 | `npm run test:fast`（≈20 秒） |
| bash 工具（agent-bash）本身 | `npm run test:file -- tests/agent-bash.test.mjs`（≈3 分钟，真实子进程） |
| 只想确认没破坏门禁 | `npm run test:file -- tests/arch.test.mjs tests/host-budget.test.mjs tests/build.test.mjs` |
| 收尾 / 发版前 | `npm test` 全量一次 + `npm run typecheck`（发版走 `npm run release`，勿手工拼 deploy/build） |

- 新写了 tests/xxx.test.mjs 记得登记进 `npm test`（和 test:fast/test:int 之一）；新增测试默认是快档。
- 子套件过滤：`npm run test:file -- tests/agent-bash.test.mjs --test-name-pattern "denylist"`。
- AI 对话行为 E2E（需 `npm run dev:standalone` 跑着，5000/root）：`node tests/_aichat/run.mjs --smoke` 快验；`--only S7` 单场景。全量 40–60 分钟，别跑。
- typecheck 不适合当快速反馈：改 TS 后、收尾前各跑一次即可。

## 长命令与超时纪律

- bash 单条预算：默认 30s，上限 300s（`timeoutMs` 参数）。**一条命令里 `;` `&&` 拼接的所有步骤共享同一预算**——绝不把两条慢命令拼进一条（如两遍 `npm test`，必撞 300s 被杀）。
- 预期 >2 分钟的命令先想拆分 / 定向；确实要长跑的，显式给 `timeoutMs: 300000` 并保证单条预算够。
- 命令被超时终止时结果带 `[bash 超时]` 标注：**不要原样重试**。换路四选一：
  1. 拆成多条小命令分步跑（先跑一半看输出）；
  2. 改定向子集（本技能决策表）；
  3. 后台跑：`nohup <cmd> > out.log 2>&1 &`，之后轮询 `out.log` / 产物文件；
  4. 显式提高 `timeoutMs`（上限 300000）。
- 同一条命令原样重发会被 runner 去重拦下——重试必须换参数 / 换方式；连续失败 4 次系统会强制劝停，别走到那一步。

## 插件定向构建

只改某个插件（如 pet-buddy / token-ledger）时，**别跑全量 `build:plugins`**（全量约 27s，55 个插件各冷启一次 vite）。用定向参数：

```bash
# 只构建指定插件（支持逗号分隔多个）
npm run build:plugins -- --only=pet-buddy
npm run build:plugins -- --only=pet-buddy,token-ledger
```

- 定向只重新构建列出的插件，收尾仍全量发布（复用其他插件已有产物），`registry.json`/`panels.json` 保持完整。
- 实测：单插件定向约 **4 秒**（对比全量 27s）；产物确认更新，registry 55 插件回读校验通过。
- `--skip-build`：只发布复用现有产物不构建；`--check`：静态校验通过即退出（≈0.4s），适合当快速门禁。

## 环境速记

- 5000 = dev（root/1234，数据 `.polaris-lite-dev/`）；9825 = 生产（只读观察）；9826 = 分析实例（可写）。
- 改插件源码后页面可见需 `npm run build:plugins` + `npm run sync:dist`（或整个 `npm run build`）；`dev:standalone` 服务 dist/。
