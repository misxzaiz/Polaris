# 桌宠动作帧生成工具 spec（pet_character.generate_motion_frames）

## 背景与目标

桌宠「多姿态动作帧」目前有两条互不相通的链路：

1. **对话 AI 工具链**：`pet_character(action="set_motion_frames")` 只能绑定**已有** `temp:` 帧路径，`pet_motion(action="register")` 只注册骨骼关键帧。AI 想给立绘角色生成一个新动作，手里**没有任何能出图的工具**。
2. **工坊 UI 链路**：`PetStudioPanel` 的「直出 1 帧」按钮走 `app.generatePetMotionPoseFrame()`，能按主立绘做 img2img 并本地去绿，但**未暴露给 AI 工具链**，且一次只出 1 帧、每次按帧自身包围盒归一化（人物忽大忽小）、参考图是透明底立绘却在 prompt 里要求绿幕背景（自相矛盾，易导致形象漂移）。

目标：把「按当前角色形象图生成动作帧」提升为**正式 AI 工具**，并让工坊与对话共用同一实现；修复参考图矛盾、缩放漂移、一次一帧与去绿质检缺失。

## 所有者与写入路径

- **唯一生帧实现**：`AppController.generateMotionPoseFrames()`（`src/app/controller.ts`）。对话工具与工坊 UI 都调它，禁止再各自调 `drawImage`。
- **唯一写入路径**：生帧函数返回 `temp:` 帧路径数组；绑定动作由 `setCharacterMotionFrames()` 完成。工坊 UI 拿到路径后调用已有的 `updateCharacterById` 合并帧；AI 工具走 `host.commitBundle`。
- **状态所有权**：`PetCharacterDoc.atlas.layers[0].motionFrames[motionId]` 是动作帧的唯一真相，二者都只经 `setCharacterMotionFrames` 写入。

## 接口

### 1. `PetToolsHost.generateMotionPoseFrames`（新增可选回调）

```ts
generateMotionPoseFrames?: (opts: {
  character: PetCharacterDoc;
  motionId: string;
  poseDesc: string;
  frameCount?: number;   // 1~16，默认 1
  fps?: number;          // 默认 5
  pingPong?: boolean;    // 默认 frameCount>=3
}) => Promise<{ framePaths: string[]; fps: number; pingPong: boolean }>;
```

### 2. `pet_character` 新增 action `generate_motion_frames`

参数：`motionId`（必填）、`poseDesc`（必填，动作姿态描述）、`frameCount`、`fps`、`pingPong`、`id`（可选，目标角色）。

行为：调 `host.generateMotionPoseFrames` → `setCharacterMotionFrames` 绑定 → `dispatchIntents(play_motion)` 试播 → 返回帧数与路径摘要。

### 3. `autoCutoutSpriteDataUrl` 新增可选参数 `alignToBox`（不传时行为完全不变）

```ts
opts?: { proportion?, headRatio?, skipCutout?, alignToBox?: CutoutBox | null }
```

- 传入时：本帧仍按**自身内容 box** 裁切（坐姿/睡姿不被裁），但归一化 `fitScale` 以 `alignToBox`（主立绘 box）为基准并做上限 clamp，从而多帧人物大小一致、脚底仍对齐。
- 不传时：走原有 fitScale 公式，零回归。

## 生帧流程（事件顺序）

1. 解析主立绘 `atlas.layers[0].url`（或 `spriteBase.idleUrl`）为 dataUrl；失败则明确报错（不再静默退化）。
2. 对主立绘跑一次 `autoCutoutSpriteDataUrl` 得到 `baseBox`，作为全部帧的对齐基准。
3. 逐帧生成：
   - 第 1 帧参考主立绘；第 2 帧起参考**上一帧原始绿幕图**（链式参考，保道具/姿势连续）。
   - prompt 明确「参考图定义角色身份；**输出必须是纯绿幕 #00FF00 背景**；同角色同画风同构图；全身入框」——消除「参考透明图却要绿幕」的矛盾。
   - `n: 1` 逐帧，按 `frameCount` 循环；上游不支持 img2img 时参考图字段由 `image-gen.ts` 的 `refImageField` 决定。
4. 每帧 `autoCutoutSpriteDataUrl(rawUrl, null, { ..., alignToBox: baseBox })` 去绿并归一化对齐。
5. **质检**：抠图后 box 宽高需 ≥ 8px、mode 有效；不合格帧报错（带帧序号），不让坏帧进 bundle。
6. 写 `temp:` → 返回 `{ framePaths, fps, pingPong }`。
7. 调用方绑定并试播。

## 验收

- `pet_character(action="generate_motion_frames")` 在无 `host.generateMotionPoseFrames` 时给出明确错误；有 mock host 时返回帧路径、正确绑定 `motionFrames`、派发 `play_motion`。
- 多帧链路：第 1 帧用主立绘作参考、第 2 帧用第 1 帧作参考；每帧都过 `alignToBox` 去绿。
- `alignToBox` 不传时 `autoCutoutSpriteDataUrl` 归一化结果逐像素不变（金标回归）。
- `PET_AI_AUTHORING_SPEC` 与 `buildPetSystemPrompt` 提示包含新 action。
- `npm run typecheck`、`npm test`、`npm run build` 全绿。

## 兼容与迁移

- 工坊「直出 1 帧」保留，内部改为调统一函数并支持 `frameCount`（UI 增加帧数输入），不再单独调 `generatePetMotionPoseFrame`。
- `generatePetMotionPoseFrame` 保留为薄封装（调统一函数取首帧），兼容其它调用点。
- 不新增持久化字段，无数据迁移。
