# long-memory v2 规划：分层记忆 + 注入治理（2026-11-29）

> 状态：**方案已定稿，未实施**。依据：2026-11-29 对 9826 近 24h 会话（38 文件/555 消息）的分析
> （分析转储 `.tmp-9826-analysis/`，根因结论见下）。用户拍板点：汇总式上下文、上限大幅放宽。

## 0. 根因回顾（分析实锤，代码均已核对）

- **注入截断**：`plugins/long-memory/server.mjs` `buildInjectText()`（~L61-81）按 createdAt
  **升序**拼条目、`injectLimit`（默认 **2000 字符**）处截断。当前库 48 条共 **5988 字符**
  → 只有前 24 条进上下文，**11-28 13:41 之后保存的 24 条全部丢失**。
  实锤后果：手机适配要求（口头强调 4 次、AI 存 3 条全截）、「只 commit+push 不发版」
  （存 2 条全截 → AI 两次试图跑 release 被用户抓）、「push 后发版本面板」（存 2 条全截
  → 用户「我说了好多次」）、人设背景资料（4 条全截 → 「不像/敷衍」两次投诉）。
- **无去重/更新**：`execToolAction('save')`（L89-101）直接新增。重复条目：大小周×3
  （且互斥：一条说 12-05 待确认、一条说 12-05 双休）、前海博物馆预约×3、手机适配×3、
  版本面板×2、发版纪律与内置种子×2。重复既浪费注入额度又制造矛盾。
- **无优先级通道**：用户「强调/必须/记入记忆」落库后与普通条目同待遇。
- **事件类污染**：bug 修复状态、技能创建记录等事件快照永久占据注入额度。
- **种子过时**：内置种子（L146-149）说「AI 不执行 push」，与用户 11-28 起的明确决定
  「AI 只 commit+push、不发版」矛盾。

## 1. 设计目标

1. 用户强调过的要求**永远**在 AI 上下文里（杜绝「没按我要求做」）。
2. 记忆库可以无限增长，注入段大小**有界**且信息密度随库增长不降反升。
3. 存储语义干净：一条事实一条记录，不重复、不矛盾、事件不入正席。
4. 全程非破坏：汇总失败/无模型可回落旧行为，数据永不丢。

## 2. 核心方案：三层注入（汇总层 + 置顶层 + 增量层）

注入段从「全量条目升序截断」改为三层拼装，**上限默认提到 12000 字符**（可配，上限 20000）：

```
【长期记忆】
■ 汇总层（summary）：AI 定期把全部记忆汇总成的一篇「记忆摘要」（≤3000 字符，全量注入）
■ 置顶层（pinned）：pinned=true 的条目原文，逐条注入，不受截断影响
■ 增量层（recent）：汇总基线（basedOn）之后新增的条目原文，按时间倒序，
  吃剩余额度；额度用尽时余下条目降为「可用 memory_recall 检索」
```

- **为什么三层而不是纯汇总**：汇总有损（数字/代码/规则细节会被抹掉），置顶层保用户
  强调，增量层保汇总空窗期（上次汇总后新存的还没进汇总）不丢。
- **为什么倒序**：增量层倒序（新→旧），即使截断也截掉最老的——与现状正好相反。

### 2.1 数据模型变更（kv `long-memory` 命名空间）

| 键 | 现状 | v2 |
|---|---|---|
| `item.<id>` | `{id,text,kind,reason,createdAt,updatedAt}` | + `pinned?:boolean`、`+ kind:'event'`、`+ kind:'secret'`、`+ expiresAt?`（event 默认 7 天） |
| `summary`（新） | 无 | `{ text, basedOn: <最后纳入汇总的 item createdAt>, updatedAt, failed?:count }` |
| `settings` | `{enabled,injectLimit}` | + `rawLimit?`（增量层额度，默认 6000）、`summarizeModel?`、`summaryOn?`（默认 true） |

迁移：零迁移——新字段全可选，旧条目缺 pinned/event 视为现状。旧注入行为保留为
`summaryOn=false` 时的回落路径。

### 2.2 汇总触发（用户拍板的「每次加记忆做汇总」落地形态）

- **触发时机**：每次 save/forget/delete 后检查「未纳入汇总的新条目数 ≥ 5 或累计 ≥ 800
  字符」即触发；删除条目时把 summary 标 `dirty`（下次注入尾部加「汇总可能含已删内容」
  提示并提前触发重汇总）。攒批触发而非逐条，避免高频对话打爆模型调用。
- **执行方式**：**同进程直调引擎**——`registry.getEngine('real')?.complete?.({ model, system, user })`
  （`plugins/real-engine/server.mjs:183-192` 注册的 adapter 已暴露 `complete`，agent-runner
  的 auto-compact 压缩（`server.mjs:613-640` + `shared/context-compact.ts`）是同一机制的
  成熟先例）。不走 cron-agent 的 loopback agent/start——那条路会生成会话文件污染列表。
- **prompt 要点**（system）：「你在维护用户的长期记忆摘要。输入=现有摘要+新增原始条目。
  保留：行为规则/偏好/长期事实/关键数字（金额、代码、日期）。合并重复、删除过时与
  已解决的事件。输出 ≤2500 字汇总，规则类条目逐条保留原意。」
- **模型**：默认用当前会话默认模型（glm-5.3）；`settings.summarizeModel` 可改便宜模型
  （如 glm-5.3-flash，429 时回落——见 [[polaris-lite-server-adapter-registry]] 冒烟先例）。
- **非破坏**：汇总失败记 `failed` 计数、下次触发重试；期间注入照旧用旧 summary（或
  无 summary 时回落全量倒序注入）。汇总成功才原子写 `summary` 键。
- **锁**：进程内 `summarizing` 布尔防并发（同插件单进程，无需分布式锁）。

### 2.3 save 治理（去重 / 更新 / 强调 / 分类）

`execToolAction('save')` 增加：
1. **工具新增 `update` action**（HTTP `/api/long-memory/update` 已存在，工具面没暴露——
   补齐即可）：按 id 改 text/kind/pinned。
2. **save 前相似检测**：对现有条目做轻量匹配（归一化子串包含 + 关键词重合率，纯
   JS，不引依赖）；命中高相似 → 返回 `{ok:true, updated:<旧id>, deduped:true}` 并把
   新内容合并进旧条目（更新 text/updatedAt），工具描述 instruct AI「检测到相似已
   更新，无需重复保存」。大小周×3、手机适配×3 这类直接消失。
3. **`pinned` 参数**：工具 descriptor 加 `pinned:boolean`；描述写明「用户强调/反复
   要求/明说记入记忆的规则 → pinned:true」。面板给置顶开关 + 置顶排序。
4. **kind 扩展**：`event`（事件快照，TTL 7 天后不再注入、recall 可见）、`secret`
   （key/密码/手机号——**永不注入**，面板脱敏显示）。工具描述引导：状态快照用
   event，凭据类进 secret 或干脆拒绝明文。
5. **save 返回注入体检**：返回值带上 `{total, injected, pinned, summaryFresh}`，
   AI 能自查「这条进没进上下文」。

### 2.4 内置种子 v2

`seed.env-discipline-v1` → `v2`：发版纪律条目改为「AI 可 commit+push；**禁止自行
release/deploy/restart**，需用户明确下令」（对齐用户 11-28/11-29 决定）；保留其余三条。
幂等标记键换新，v1 四条种子保留（内容仍对的三条 + 用户可自行删旧的发版条）。

## 3. 其他问题整体方案（与记忆 v2 同期或后排）

| # | 问题 | 方案 | 落点 | 优先级 |
|---|---|---|---|---|
| 1 | **空回复**（9 例：工具跑完无正文 / run 无收尾 / 连续空） | run 收尾兜底：`loop.done` 前检测 assistant 文本为空 → 合成兜底块（「本轮工具执行完成但未生成正文：…最近工具结果一句话摘要」）；error 路径把错误落成 notice 块而非只发 stream.error 事件；现有 12 轮 tool-streak nudge（`agent-runner/server.mjs:992`）保留，再把 nudge 轮数从 12 降到 6 | `plugins/agent-runner/server.mjs` 收尾段（L1000 附近） | P1 |
| 2 | 发送回显慢 | **已修复**（前端先生成 id、先 appendMessage 再发请求，`chat-lite/index.ts:447` P0 回显修复；11-29 17:56 已发版）。残余：UserPromptSubmit 钩子 dispatch 与斜杠技能探测仍在回显前 await，可并行化/后置 | `plugins/chat-lite/index.ts:374-447` | P2（残余优化） |
| 3 | 附件链路在 9826 坏了一天 | 已修复已发版（17:56）。流程规矩：修 9826 用户可见 bug → 当天发版，不攒 | 流程约定 | 已闭环 |
| 4 | release 中途死机 | release.mjs 分步幂等：每步落 `.polaris-lite/release-state.json`，重跑从未完成步续走；push 已完成的检测（比较 origin/master）跳过 | `scripts/release.mjs` | P2 |
| 5 | HTTP+IP 锁死手机 Web 能力（getUserMedia 等） | 长期：内网 HTTPS（自签证书或 mkcert + 反代），或 Capacitor App 内 native 层代理。短期维持置灰+说明 | 部署层，不动代码 | P2（排期） |
| 6 | APK versionName 失真（0.2.5 实为 0.2.8） | 已修（0.2.8/code 8）。验证点：下个包设置页显示与 package.json 一致 | 打包配置 | 已闭环待验证 |
| 7 | D 盘 92% / C 盘 88% | 清理旧 node_modules / 缓存 / `.tmp-*`；非代码任务，人工执行 | 运维 | P3 |
| 8 | 记忆含明文凭据 | v2 `kind=secret` 落地后，把现有 agnes key、手机号两条改分类 | 数据订正脚本 | P1（随 v2） |
| 9 | 矛盾条目（大小周 12-05 两条互斥） | v2 去重落地时顺手跑一次「全库体检」一次性订正：合并/删重复、改过时 | 数据订正脚本 | P1（随 v2） |

## 4. 实施切分（三批，每批独立可发版）

**批次 A（记忆 v2 核心，P0）**：注入三层拼装 + 上限 12000 + save 去重/update/pinned/kind
扩展 + 工具描述更新 + 种子 v2 + 面板（置顶开关/kind 筛选扩展/注入体检展示）。
落点集中：`plugins/long-memory/server.mjs`（主体）、`index.tsx`（面板）、`agent-runner`
零改动（service 接口不变，`get()` 返回新拼装结果）。
门禁：`npm run typecheck && npm test && npm run build:plugins` + 冒烟（见 §5）。

**批次 B（汇总层，P0.5）**：summary 触发/执行/存储/注入接入 + dirty 标记 + 失败回落。
依赖批次 A 的数据模型。冒烟重点：汇总失败回落、并发锁、删除后 dirty。

**批次 C（收尾项，P1/P2）**：空回复兜底 + 记忆数据订正 + release 幂等 + 回显并行化残余。

每批完成先上 dev 5000 验证，再 deploy:9826（按发版纪律：**只 commit+push，用户下令才发版**）。

## 5. 验证计划（批次 A/B 的验收冒烟）

1. **注入断言脚本**（tests/ 或 .tmp-*）：构造 ≥60 条混合记忆（含 pinned/event/secret/
   矛盾对），断言注入段：pinned 全在、secret 零出现、event 过期不在、增量层倒序、
   总长 ≤ injectLimit、service.get() 对旧数据（48 条现状快照）不炸。
2. **save 治理断言**：相似 save → deduped:true 且条目数不变；update action 改 pinned
   生效；MAX_ITEMS 拒绝路径仍在。
3. **汇总链路**：mock `getEngine('real').complete`（成功/失败/超时三态），断言 summary
   原子写、失败回落、dirty 触发；真模型冒烟用 glm-5.3-flash 跑一次 48 条真数据汇总，
   人工核对汇总稿无丢关键数字。
4. **E2E 真链路**（对 5000）：起会话说「记住：原型必须适配手机（强调）」→ 断言落库
   pinned:true → 新开会话断言注入段含该条原文。这是本次分析的核心场景复现。
5. **空回复兜底**（批次 C）：mock 工具-only run 正常结束无文本 → 断言落库 notice 兜底块。

## 6. 风险与回滚

- 汇总丢信息 → 三层冗余（pinned 原文 + 增量原文 + recall 全量兜底）；汇总 prompt 强制
  保留数字细节；`summaryOn=false` 一键回落 v1 行为。
- 注入变大（12000 字符 ≈ 4-6k token）→ 每轮都发，长会话成本上升；token-ledger 可观测，
  rawLimit 可调。glm-5.3-flash 上下文足够，无需担心溢出。
- 相似误合并 → 阈值保守（只合「明显同主题」，宁漏勿错）；deduped 返回让 AI/用户可纠正。
- 旧数据兼容 → 全部新字段可选；注入体检脚本先用 9826 真实 48 条快照回归。

## 7. 已核对代码事实（规划依据）

| 事实 | 位置 |
|---|---|
| 升序截断注入 | `plugins/long-memory/server.mjs:47,71`（本体与 9826 clone 代码一致，已 diff 确认） |
| 注入消费点与顺序（内置→system-prompt→记忆） | `plugins/agent-runner/server.mjs:1157-1182` |
| 服务端一次性补全先例（auto-compact） | `plugins/agent-runner/server.mjs:613-640` + `shared/context-compact.ts` |
| engine adapter 暴露 complete() | `plugins/real-engine/server.mjs:151-176,183-192`；`server/adapter-registry.mjs:53` |
| save 无去重 / 无 update action | `plugins/long-memory/server.mjs:89-122`（HTTP update L293 已存在） |
| 空回复无收尾兜底；12 轮 nudge | `plugins/agent-runner/server.mjs:992-1010` |
| 发送乐观回显已修复 | `plugins/chat-lite/index.ts:443-453` |
| 现库数据 | 9826 kv：48 条 / 5988 字符 / 24 注入 24 丢失（`.tmp-9826-analysis/check-inject.mjs` 可复跑） |

## 8. 方案有效性预验证（2026-11-29 真实数据模拟，`.tmp-9826-analysis/verify-plan.mjs`）

1. 数据复核 ✓：48 条 / 5988 字符，与 §0 一致。
2. v2 注入模拟（汇总 2500 + 增量 6000 倒序）：**43/48 条注入**（现方案 24/48），仅 5 条
   最老的降为 recall——覆盖效果翻倍。
3. 倒序增量层即使不加 pinned，当前 10 条用户强调条目也已全部覆盖（它们恰好最新）；
   **但 pinned 层仍是必要保护**：库继续增长越过 rawLimit 后，非 pinned 的旧规则会再次
   从底部丢失——pinned（约 1514 字符）保证强调条目 100% 注入。
4. injectLimit 2000 → 12000：现库 5988 字符可**全量原文注入**，新上限单独落地即刻消除
   当下全部丢失；三层架构是为库继续增长后的未来兜底。
5. 规划引用的全部代码行号已逐一 sed 复核无误（L71/L89/L293/real-engine L183/runner
   L992/chat-lite L447）。

## 9. 多方向发散与方案修订（2026-11-29 第二轮，用户要求发散后再定）

### 9.1 记忆架构设计空间全景

| 方向 | 思路 | 验证结论 | 采纳 |
|---|---|---|---|
| 0 最小修复 | 上限 12000 + 倒序，其余不动 | 立即消除当下丢失（预验证 ③⑤），但库增长后旧规则仍会从底部漏；无去重无优先级 | 作为 v2 的回落路径保留 |
| 1 三层注入（原定稿） | 汇总层+pinned+增量层 | 预验证 43/48；pinned 是库增长后的唯一保证 | 保留为骨架 |
| 2 编译式记忆文档 | 汇总层不用「旧摘要+新增」链式更新，而是**每次从全部原始条目重编译**整篇记忆文档 | 48 条/6k 字符一次调用轻松吃下；就算涨到 200 条×125 字≈25k 字符，128k 上下文仍一次搞定。**无链式漂移**（不会摘要的摘要走样），无需 basedOn 账本，编译时天然去重/删过期/检测矛盾 | **采纳，替换原「链式汇总」** |
| 3 检索式记忆 | 注入改按当前消息相关检索（embedding/FTS） | **实证否决重型方案**：node:sqlite FTS5 存在但默认分词不切中文、trigram 双字查不到（「手机」「适配」这类最高频查询全灭）；embedding 需要上游嵌入模型+向量库，200 条规模纯浪费。轻量替代成立：seedShadow 本就有 `prompt` 形参（`agent-runner/server.mjs:1133`），注入前用本轮消息关键词对 ≤200 条做 `.includes()` 扫描，把命中条目附进注入段（**auto-recall**）——解决「截断提示了 AI 也不主动 recall」的实测问题，零新依赖 | **采纳轻量版（auto-recall）**；重型基建登记为「条目 >500 再议」 |
| 4 写入侧反思 | 每次会话/任务结束后台跑一次反思：抽取应记条目→与现有库合并去重→批量入库 | 重复条目（大小周×3 等）的根源是 AI 对话中逐条 ad-hoc save；反思批量抽取天然合并、还能写「改动说明」。成本：每会话 +1 次模型调用（flash 模型 <1k token）。cron-agent 的 run 收尾跟踪已存在可挂 | **采纳为批次 C 增强**（可选开关，默认开） |
| 5 规则/事实分离 | 行为规则不进记忆，进 system-prompt 或 AGENTS.md | **已验证既有通道**：skill-loader `/api/skills/appendix`（`server.mjs:117-153`）每轮从 workspace 向上找 AGENTS.md/CLAUDE.md 拼进系统提示——dev 类规则（适配手机/只推不发/版本面板）在 polaris-lite 仓库 workspace 的会话里**现在就已经全量注入、无截断**。但纯聊天（无仓库 workspace）吃不到，个人生活事实仍需记忆。结论：不迁移存储，**工具描述引导**——dev 工作流类规则提示 AI「可写入仓库 AGENTS.md（跨会话最稳）」，个人偏好进记忆 pinned | 采纳引导，不做迁移 |
| 6 结构化 schema | 条目改类型化记录（subject/predicate/有效期），冲突按键覆盖 | 对个人项目过度工程：AI 填 schema 的失败率、面板复杂度、迁移成本都高，收益只在冲突检测——而方向 2 的编译 prompt 里加一句「发现矛盾条目，在文档末尾列出」就以 1/10 成本拿到 80% 收益 | 否决，取编译时矛盾检测 |
| 7 否决项 | 模型微调/LoRA；provider 侧持久 system instruction；多实例记忆同步 | 无训练设施；网关不支持；三实例本就数据目录隔离（9826 是钉住分析实例，同步反而破坏隔离） | 不做 |

### 9.2 修订后的目标架构（v2.1）

```
注入段 = ■ 编译记忆文档（全库重编译，≤3000字，含规则/偏好/事实/矛盾清单）
        ■ pinned 条目原文（用户强调，永不截断）
        ■ 保鲜层（上次编译后新入库的条目原文，倒序，吃剩余额度）
        ■ auto-recall 命中条目（本轮消息关键词扫描，标注「与当前话题相关」）
写入侧 = 对话内 save（pinned/kind/update/去重）+ 会话结束反思批量抽取（可选）
```

与 v2（§2）的差异：①汇总层改为编译式；②新增 auto-recall；③反思写入后置到批次 C。
其余（上限 12000、pinned、save 治理、种子 v2、面板）不变。编译失败回落：退化为
「pinned+保鲜层+全量倒序」= 方向 0，仍强于现状。

### 9.3 其他问题的发散增补

- **空回复**：原方案是收尾合成静态说明。升级为**自愈续答**：检测到空文本后，向模型追加
  一轮强制续答（「工具已执行完毕，请用一段话向用户报告结果/进度」），拿到真回答优先，
  续答也空才落静态说明。成本仅失败路径 +1 次调用。
- **手机拍照（修订）**：已验证现状是 WebView `getUserMedia`（`chat-lite/AttachMenu.tsx:51-64`），
  HTTP+IP 下被安全上下文锁死，**页面侧无解**。但 App 端正确解不是 HTTPS 而是
  **@capacitor/camera 原生相机插件**（Android 原生 CameraIntent，不吃 WebView 安全上下文，
  HTTP 照常能拍），按 `Capacitor.isNativePlatform()` 分流：App 走原生、浏览器维持置灰。
  HTTPS 反代仍登记为浏览器侧长期项。
  **【已实施 1ae30dc 系列】**：@capacitor/camera@8.2.7 已装，AttachMenu 按 isNativePlatform()
  分流（动态 import，纯浏览器零加载；App 内「拍照」直接调系统相机，取消静默、失败提示），
  cap sync android 识别到插件，gradlew assembleDebug（JDK21）BUILD SUCCESSFUL 产出 app-debug.apk；
  arch 门禁白名单已同步登记两包（vite 打进 chunk、无裸引用）。
- **release 韧性 / 回显并行化**：发散后无更优解，维持原方案（状态机断点续跑 / 钩子探测
  后置或并行）。

### 9.4 修订后批次

- 批次 A（不变）：注入骨架（上限/pinned/倒序/kind/save 治理/种子 v2/面板）——所有方向的共同地基。
- 批次 B（升级）：编译式记忆文档 + 保鲜层 + auto-recall + 编译失败回落。
- 批次 C（扩充）：空回复自愈续答 + 反思写入（可选开关）+ 记忆数据订正 + release 幂等
  + 回显并行化 + App 原生相机。
