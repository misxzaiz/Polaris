# 提示词与记忆统一管理台规划（prompt-memory-console-plan）

> 2026-11-29 立项。背景：用户反馈「提示词面板/记忆/系统提示词/默认提示词很乱、分散；记忆压缩没有地方看；想统一管理，并能看到实际传给模型的参数与提示词」。
> 本文档是规划（未实施）。三路侦察证据均已核对到 file:line，直接可作实施底稿。

---

## 一、现状盘点（为什么会觉得乱）

### 1.1 提示词组装：物理单点，概念十层

system prompt 的物理组装收敛在 **agent-runner `seedShadow()` 一个点**（`plugins/agent-runner/server.mjs:1170-1243`），但内容来自 6 类源头、10+ 层：

| 层 | 来源 | 可配置性 |
|---|---|---|
| 身份句+日期 | seedShadow :1170-1173 | 硬编码 |
| 实例身份（端口/dataDir） | :1176-1180 | env PORT |
| 设备提示 | :1181 ← runnerBridge deviceName() | 自动 |
| bash cwd / 只读段 | :1182-1183, 1151-1155 | 会话工作区绑定 |
| 工具纪律大段 | :1184-1196 | 硬编码 |
| 引擎 systemHint | :1199（仅 codebuddy 有值） | 引擎注册表 |
| **sp 自定义指令** | :1203-1208 ← system-prompt 插件（kv `system-prompt`，面板 order 44） | ✅ 面板可配 |
| **lm 记忆四层** | :1214-1220 ← long-memory（kv `long-memory`） | 部分可配 |
| skill 附录 | :1235-1240 ← skill-loader（技能目录+AGENTS.md） | 面板 order 22 |
| 每轮伪 user 注入 | 日期 :1241-1243、护栏收敛 :735-737、自愈五连 :799/826/828/1013/1021 | 硬编码 |

另有 ~15 个工具插件的 descriptor.description、MCP 动态描述、compact 指令（shared/context-compact.ts:172-176）、voice-radio 独立 system 通道——都进模型上下文。

### 1.2 已发现的重复与冲突（P2 修正对象）

1. **日期注入两次**：system 段 :1173 + 每轮伪 user :1241-1243。
2. **「环境纪律」三处并存**：system-prompt 预设「开发纪律」(index.tsx:67-73)、long-memory 内置种子 v1+v2 (server.mjs:427-446)、seedShadow 实例段 (1176-1180)。
3. **codebuddy 自相矛盾**：seedShadow 1184-1196 教模型用宿主 bash/files，codebuddy systemHint (engine server.mjs:319-325) 同屏禁止。
4. **sp/lm 优先级打架**：sp 自称「优先级高于默认」(1207)，lm 尾部却要求「永远有效」且排在 sp 之后。
5. **interactive 工具双描述**：前端 index.ts:31 vs 服务端 orchestration-tools.mjs:22。
6. 死参数：runnerBridge `system?: string` 字段从不传（:97）。
7. runner 不可用回落通道（chat-lite/index.ts:558-576）裸奔无 system 段。

### 1.3 可见性缺口（用户核心痛点）

| 缺口 | 现状 | 证据 |
|---|---|---|
| **记忆压缩产物正文** | 面板只露字数+时间，全文无处看/改 | kv `long-memory/summary` 有全文 |
| **注入体检** | `GET /api/long-memory/preview` 已实现、**全仓零 UI** | long-memory/server.mjs:776-780 |
| 条目在哪层 | 置顶/总览/保鲜/recall 无标注 | buildInjectText :301-377 |
| auto-recall 命中 | 无日志无展示 | :266-293 |
| 反思活动 | 全程静默，reflectState 不进 settings | :594-595 |
| 编译 skip 原因/历史 | 不可见 | :456-466 |
| 记忆 4 配置项 UI | injectLimit/summaryOn/reflectOn/summarizeModel 只有 API 无界面 | POST /settings :701-713 |
| **实际发送的提示词/参数** | 任何地方都看不到每轮真实 system 全文与参数 | seedShadow 组装后即丢弃 |

### 1.4 管理面板地形

面板按 order 排布，**36-42 空闲带**（「设置35」与「台账43」之间）可放统一管理台。现有相关面板：设置35（chat-lite，model/execute/memory 分区）、提示词44（system-prompt，多 profile+历史）、记忆45（long-memory）。新面板登记 checklist 见 build-plugins.mjs（order 冲突 fail-fast、grants 双闸、SRV 端点登记）。

---

## 二、目标设计：「AI 中枢」统一管理台

一个新面板插件（建议 `ai-console`，panel order **36**，390×844 mobile-first），三个 Tab：

### Tab A —— 提示词栈（看什么在发给模型）
- **本轮快照**：seedShadow 把组装结果以带标签分段快照（`[{layer, source, chars, text}]`）随 run 落盘（`<dataDir>/agent-runs/<runId>.events.jsonl` 加 `prompt.snapshot` 事件 + kv 缓存「每会话最新快照」），新端点 `GET /api/agent/prompt-preview?sessionId=` 返回最近一 run 的完整分层快照。UI 按层折叠展示：内置纪律/实例/设备/工作区/工具纪律/引擎提示/自定义指令(sp)/记忆(lm)/skill 附录，每层显示来源插件、字符数、全文。
- **工具与参数**：同页列出 toolDefs 清单（工具名、来源插件、description 全文、needsApproval）+ 本次 run 参数（engine、model、contextWindow、护栏快照、设备、compact 触发史）。
- 每层带「编辑」深链：sp → 提示词面板(44)；记忆 → 记忆面板(45)；skill → 技能面板(22)；护栏 → 设置(35)执行分区。**先只读+跳转，不收编编辑器**（避免一次性迁移四套面板的风险）。

### Tab B —— 记忆（把 long-memory 可见性缺口全补上）
- **压缩产物**：summary 正文 viewer + 编辑器（含 basedOn/updatedAt/chars 元信息 + 手动重编译按钮）。
- **注入体检**：消费现有 `/preview`——选会话（或输入样例消息）→ 返回四层注入全文；每条记忆标注当前所处层（置顶/已进总览/保鲜层/本轮 recall 命中/未注入：secret/过期）。
- **活动流水**：编译历史（时间/触发方式/条数变化/成功失败/skip 原因 cooldown·not-enough·running）+ 反思活动（最近运行时间/抽取条数/跳过原因）——需要 settings() 增返 reflectState + 新增 compileHistory ring buffer（kv）。
- **配置区**：injectLimit / summaryOn / reflectOn / summarizeModel 四项 UI（端点已支持，纯补 UI）。
- 条目列表加「所在层」徽标列。

### Tab C —— 分层说明与冲突巡检（治理视图）
- 静态展示十层架构图 + 各层权威归属（谁是唯一编辑入口）。
- 一键体检脚本化：列出本次侦察发现的重复/冲突项，修一项勾一项（见 P2 清单）。

### 与现有面板的关系
- ai-console(36) 是**只读主控台 + 深链**；44 提示词 / 45 记忆面板保留原有编辑职能（P1 不合并，避免跨插件面板迁移）。
- chat-lite 设置(35) 的 memory 分区保留开关，加「去 AI 中枢看注入详情」深链。

---

## 三、分期实施

### P0 可见性（低风险，先做）
1. seedShadow 快照事件 + `GET /api/agent/prompt-preview`（agent-runner，~100 行）
2. long-memory：settings() 返 reflectState、compileHistory ring buffer、summary 正文读写端点已够（补 UI ~250 行）
3. long-memory 面板升级：summary viewer/editor + /preview 体检 + 层标注 + 活动流水 + 4 配置项 UI
4. 验收：手机 390×844 能看完一次真实会话的完整分层提示词与压缩产物全文

### P1 统一台
5. 新插件 `ai-console`（order 36，登记 checklist 见 1.4）：Tab A/B/C 组装（A/B 数据复用 P0 端点）
6. chat-lite 设置分区加深链
7. 验收：从一个面板能看到「发了什么、为什么、哪来的、在哪改」

### P2 治理（逐项独立 commit，可单独回滚）
8. codebuddy 冲突修复：`run.engine.id === 'codebuddy'` 时跳过宿主工具纪律段（seedShadow 条件化）
9. sp/lm 优先级话术统一（一处权威声明：自定义指令 > 默认行为 > 记忆参考）
10. 日期去重决策：保留每轮伪 user 时间刷新，system 段只留日期（或反之），二选一
11. 环境纪律收敛：long-memory 种子转「普通记忆条目」（用户可删），system-prompt 预设为唯一纪律文档
12. interactive 描述归一（服务端版为单一来源）
13. runnerBridge 死参数删除；回落通道补最小 system 段
14. 缓存友好性整理：稳定段前置、动态段（日期/时间）后置，减少 tools 指纹与 prompt 前缀抖动

### 顺手清单（与本规划并行的小优化）
- push 落后 2 commit（70d0e5c、1ae30dc 未推 GitHub）
- 9825 生产未上 bash 楔死修复（169e668 → 走 release）
- codebuddy P2：run 结束 SSE 重放 404
- sensenova-usage grants 残留清理

---

## 四、风险与约束

- 快照事件会增加 events.jsonl 体积（每 run 一条，含全文 system，~10-30KB）——随现有 GC TTL 清理，可接受；kv「最新快照」每会话一份覆盖写。
- prompt-preview 含记忆/凭据段——端点走会话 cookie 门禁（与 /api/agent/* 同级），面板只对 owner 开放；secret 段在快照里脱敏（long-memory 本就不注入 secret）。
- P2 第 10-11 项动提示词正文，需真机 A/B（9826 先行）。
- order 36 登记走标准 checklist；构建 fail-fast 会兜住 order/grants 错误。
