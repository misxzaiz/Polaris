# Polaris Phone 实战仿真学习引擎规格（Study Studio v3）

> 日期：2026-12-25  
> 范围：`phone/` 独立手机端「互动带学 / 共视演播台（StudyStudio）」纵向升级  
> 目标：解决现有静态可视化原语偏枯燥、缺少真实因果仿真与跨天复习闭环的问题；**引擎 100% 领域无关、配置驱动、零场景写死**。

---

## 一、核心原则与边界

1. **零硬编码、全配置驱动**：代码内绝不写死特定行业、技术栈或单一场景（如特定岗位/考试术语）；所有学习主题、知识单元、核对要点、评分维度、教练风格与仿真关卡均来自用户配置或导入资料。
2. **零假游戏化**：延续 `study.ts` 原则（无 XP、无连击羞辱），仅展示有真实决策价值的 3 个状态指标：**今日待复习 / 薄弱待攻克 / 已掌握**。
3. **单一权威数据根**：所有主题包与演播台状态统一持久化于 `plugin_kv['study']`，会话消息回退走 `AppController` 唯一写路径（同步 `repo` 与 `messagesBySession`）。
4. **严格沙箱安全红线**：所有新增仿真原语均零 `eval`、零 `new Function`、零外网请求、纯亮暗色主题 CSS 变量（`var(--bg/--surface/--text/--muted/--border/--accent/--danger/--ok)`），适配 390px 移动端视口。

---

## 二、四大通用高仿真内置原语（`src/core/study-sim-presets.ts`）

合并注册进 `BUILTIN_STUDY_TEMPLATES`（与原有 6 套可视化模板并存，总计 10 套零延迟纯数据模板，并与对话交互面板共享注册表）：

| 原语 ID | 名称 | 核心仿真机制 | 移动端交互形态 | `study_control` 支持动作 |
|---|---|---|---|---|
| `blueprint_sim` | 场景蓝图与混沌压测台 | 纵向阶段槽位拼装方案 → 4 波极端工况顺序轰炸（常态 / 大量级 / 高并发 / 混沌故障）→ 缺关键特质或超预算则对应槽位爆红并展示事故后果 | 纵向泳道槽位 + 底部积木选择 + 成本/性能条 + 一键启动多波压测动画 | `selectOption({slotId, optionId})` / `runStress()` / `injectWave({index})` / `reset()` |
| `case_desk` | 现场调查与处置台 | 实时态势健康条 + 有限行动步数 + 探查指令解锁线索 + 处置方案含“治标反噬陷阱”（短暂恢复后复发并触发次生事故）+ 破案回放时间线 | 顶部态势条 + 3 Tab（告警指标 / 探查台 / 处置栏）+ 行动日志 | `probe({id})` / `act({id})` / `switchTab({tab})` / `reset()` |
| `flow_sim` | 实时动态粒子流沙盒 | `requestAnimationFrame` 离散事件粒子流水线：源速率发射颗粒 → 节点容量与排队槽位实时堆积/爆红/丢弃 → 策略开关即时改变吞吐与延迟 → 一键注入峰值/抖动 | Canvas 实时流动节点图 + 实时吞吐/队列/丢弃仪表 + 策略开关 + 故障脉冲按钮 | `setRate({value})` / `toggle({nodeId, toggleId, on})` / `injectSpike({on})` / `reset()` |
| `roleplay_arena` | 多角色对戏与表达体检台 | 可配 1~3 位立场角色 + 实时疑虑/要点覆盖灯 HUD + 表达体检（结构/口头禅计数）+ 锦囊提示 + **一键回退重说上一轮** | 角色栏 + 要点状态灯 + 表达体检条 + 锦囊/回退重说/结束复盘三按钮（联动下半屏对话与语音流） | `updateHud({points?, concerns?, fillerCount?, structureOk?, tip?, round?, activeRole?})` / `showHint()` / `reset()` |

---

## 三、通用可配置学习主题包与盲区循环（`src/core/study-packs.ts`）

### 数据结构（`polaris-study-pack` v1）

```text
StudyPack
├── id, title, goal, tags[]
├── coachConfig: { persona, drillDepth(1|2|3), rubric[], preferredModes[], fillerWords[] }
├── sourceRef?: { kind: 'manual'|'computer'|'file'|'json', path?, note? }
└── units: StudyUnit[]
    ├── id, title, summary, keyPoints[]
    ├── recommendedSim?: StudyPresetKind
    ├── simPresetData?: Record<string, unknown>  // 可选：带预设数据时点击 0.1s 秒开仿真关
    ├── status: 'new' | 'learning' | 'weak' | 'mastered'
    ├── intervalDays, ease, nextReviewAt, attempts, streak
    └── weakNotes: [{ id, at, point, detail?, resolved? }]
```

### 调度与闭环时序

```text
用户导入 JSON / 电脑目录 / 上传文件 / 对话生成
        │
        ▼ study_pack(upsert_pack / upsert_units)
   StudyPack 落 plugin_kv['study']['packs']
        │
        ├─ 点击单元「直接开练」（有 simPresetData）──► 0.1s 秒开对应仿真画布
        ├─ 点击单元「启动仿真」────────────────────► 带单元上下文与历史盲区发给 AI ──► AI 调 study_stage 秒出关卡
        │
        ▼ 仿真结束 / 对戏复盘
   AI 调 study_pack(log_result) ──► SM-2 更新 nextReviewAt + 漏点写入 weakNotes + 标 weak/learning/mastered
```

### AI 工具与风格扩展（`src/core/study.ts`）
- `StudyStyle` 新增 `'sim'`（**实战仿真**）：优先用 4 套高仿真原语构建高压现场，不甩教科书长文，每轮结束后调用 `study_pack(log_result)` 沉淀盲区。
- `buildStudyTools` 新增第 4 个工具 **`study_pack`**：`list / get / upsert_pack / upsert_units / log_result / resolve_weakness / delete_pack`。
- `buildStudySystemPrompt` 自动注入当前激活 `StudyPack` 的目标、自定义评分维度、正在演练的知识单元与未解决盲区。

---

## 四、宿主桥接与 UI 改动清单

1. `src/core/htmltext.ts` + `src/app/iframeBridge.ts`：`window.polaris.study` 新增 `rewind(note?)`，派发 `polaris:study-rewind` 调用 `app.rewindLastStudyTurn(note)`。
2. `src/app/controller.ts`：
   - 新增 `rewindLastStudyTurn()`（安全中断当前流 + 撤回最后一条 AI 回复并将最后一条用户发言回填输入框以便立刻修改或语音重说）；
   - 新增主题包管理方法：`listStudyPacks`、`getActiveStudyPackId`、`setActiveStudyPackId`、`importStudyPackJson`、`exportStudyPackJson`、`deleteStudyPack`、`resolveStudyWeakness`、`launchStudyUnit`；
   - `buildStudySystemPrompt` 自动读取当前激活主题包与单元上下文。
3. `src/app/StudyStudio.tsx` + `src/styles.css`：
   - 顶栏增加「主题包」按钮，抽屉内支持包切换、状态概览（待复习/薄弱/已掌握）、导入 JSON（文件上传或文本粘贴）、导出 JSON、一键让 AI 从资料/电脑目录生成、单元一键秒开仿真、盲区勾选消除；
   - 空态增加「实战仿真」风格切换与 4 大仿真原语快速试玩卡片。

---

## 五、验收标准

1. `npm run typecheck` 零错误。
2. `npm test` 全部既有与新增单元测试通过（覆盖 4 套仿真 HTML 渲染与 CSP 零 `eval` 检查、XSS 转义、`study_pack` 工具 CRUD / SM-2 调度 / 增量导入保留进度 / 盲区沉淀、提示词上下文注入、`rewind` 桥接）。
3. `npm run build` 生产构建通过，且在无头 Chrome 390×844 移动端视口真实加载并操作 `blueprint_sim`（切积木 + 跑 4 波压测）、`case_desk`（探查 + 触发陷阱与根治）、`flow_sim`（粒子动画 + 峰值开关）、`roleplay_arena`（HUD + 回退）及「主题包」抽屉导入 JSON 全链路无 console/runtime 报错。
