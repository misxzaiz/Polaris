# Polaris Phone 桌宠开发与动作包制作指南

本文档沉淀 Polaris Phone（`phone/`）桌宠的架构分层、视觉比例规范、绿幕立绘与全动作帧生产管线、标准 `.zip` 动作扩展包协议及渲染流畅度机制，供后续新增角色、迭代动画或社区自制动作包直接复用。

---

## 一、架构原则：主包极轻 + 动作包外置

- **安装包内置 4 件套**：`phone/public/pet/<id>/` 每个默认角色仅随 APK 打包 4 个文件（双角色合计 ~272 KB，APK 维持 ~1 MB 级别）：
  - `base.webp`（512×640 透明立绘）
  - `blink.webp`（仅面部椭圆羽化融合的闭眼帧，发梢与身体零位移）
  - `happy.webp`（笑眼表情帧，兼作 `shy` / `wink`）
  - `avatar.png`（128×128 透明头像，供抽屉、聊天室与 Android 原生悬浮球复用）
- **未装动作包时的默认体验**：60fps WebGL2 `torso_breathe` 12×15 网格实时驱动呼吸、眨眼/笑眼、2.5D 视线视差、两侧发尾/衣摆弹簧飘动、15 套内置骨骼动作与物理拎起抛掷。
- **高流畅全动作扩展包（`.zip`）**：全部 14 个非待机动作的多姿态序列帧不进代码仓，独立打包上传至 GitHub Releases（[pet-packs-v1](https://github.com/misxzaiz/Polaris/releases/tag/pet-packs-v1)），用户在桌宠工坊（`/pet` → 动作 · 姿态帧）一键导入或清空。

---

## 二、形象审美与比例规范

### 2.1 造型红线（非幼态 3.5 头身中式 Q 版）

| 维度 | 约束 |
|---|---|
| 头身比 | 约 3.25~3.5 头身（出图 2.9~3.5 均可接受），**禁止幼态**（`NOT child, NOT toddler, NOT baby face, NOT loli, NOT shota`） |
| 面相与画质 | 柔和赛璐璐 + 暖琥珀渐变杏眼 + 清晰下颌线与可见脖颈，利落线稿，小尺寸（150px / 38px 头像）清晰可读 |
| 服饰方向 | 默认角色为**中式**（可融合现代科技，如新中式盘扣马面裙、赛博云纹唐装），避免日式（巫女/和服/日校服）与韩式 |
| 禁用元素 | **禁止漂浮物/光点粒子**（`NO floating objects, NO floating particles`）、禁止兽耳/兽尾 |
| 背景与留白 | 纯绿幕 `#00FF00`、`NO floor shadow`，全身入框且四周留干净边距 |

### 2.2 `headRatio` 布局插值（`src/core/pet-proportion.ts`）

引擎不再用粗暴的 `normal | chibi` 二值硬编码，而是由 `PetCharacterDoc.headRatio` 经 `resolvePetLayout()` 在两个历史锚点（`6.5` 头身与 `2.5` 头身）间按 `1 / headRatio` 线性插值：

| 参数 | `6.5`（旧 normal 锚点） | `3.5`（新非幼态 Q 版） | `2.5`（旧 chibi 锚点） |
|---|---|---|---|
| `headCut`（颈部枢轴） | `0.25` | `≈0.41` | `0.54` |
| `chestCenter`（呼吸中心） | `0.34` | `≈0.45` | `0.55` |
| `armCenter`（手臂区） | `0.40` | `≈0.51` | `0.60` |
| `legStart`（下肢起点） | `0.54` | `≈0.64` | `0.72` |
| `meshRows`（网格行数） | `16` | `15` | `14` |
| `faceCyFrac`（表情中心） | `0.17` | `≈0.27` | `0.35` |

- 两锚点处与历史常量逐项严格相等（单测 `tests/pet-proportion.test.mjs` 做逐顶点金标回归锁死）。
- 未显式存 `headRatio` 的旧 `chibi` 数据自动回落 `2.5`，新建 Q 版写入 `3.5`。

---

## 三、素材与动作帧生产管线

### 3.1 生成策略（绿幕立绘 → 图生图派生动作帧）

1. **先定主立绘**：文生图出纯绿幕 `#00FF00` 全身正面立绘（1024×1024），按 2.1 红线筛选。
2. **图生图派生动作帧**：以主立绘绿幕原图为参考图（img2img）逐帧派生，锁定角色脸型、发型、服装与画布比例；**不要文字直出再硬拼**（极易脸崩与比例漂移）。
   - 使用 Agnes 兼容接口时，参考图数组与返回格式须放在 `extra_body: { image: [dataURI], response_format: 'b64_json' }`；
   - API 密钥仅通过环境变量传入，绝不写入脚本或仓库；免费档串行限速（约 16s/张）+ 429 退避重试，支持跳过已有文件实现增量补帧。
3. **链式参考保连续性**：
   - 同动作内的多帧（如手持平板/笔记本的 `work_busy`、手持信封的 `deliver_notice`、坐姿 `sit_edge`、睡姿 `sleep_zzz`、拎起 `drag_dangle`）以后续帧参考第 1 帧生成，确保道具、位置与姿势自然衔接；
   - 走路等循环动作至少配 6 帧完整步态（右前 → 右蹬 → 中位 → 左前 → 左蹬 → 中位微弹），往复类动作（挥手/摸头/思考/犯晕/睡觉/坐底栏/拎起/递信封）配 3~4 帧并开启 `pingPong: true`。
4. **平底坐姿约定**：512×640 画布的脚底基线约在 `y=618`（底边仅剩 ~22px），放不下悬空垂腿；`sit_edge` 与 `sleep_zzz` 采用**平底坐/卧姿**并底部贴基线，在屏幕上自然落在底栏上沿。

### 3.2 抠像、去绿残与精准对齐

1. **抠像与去脚下绿影**：直接复用生产核心 `cutoutRgbaBuffer`（`src/core/pet-cutout.ts`，零 DOM 依赖，Node 22 原生可跑），并补充清理模型常在脚下画出的暗绿地面投影（全局绿主导度 `g - max(r,b) > 70`，底部 44 行阈值 `> 42`，移除底部孤立小连通块）。
2. **共享立绘归一化变换（防缩放抖动）**：
   - 切勿对每张动作帧按各自包围盒单独缩放（举手或下蹲会导致整个人忽大忽小）；
   - 所有动作帧必须复用主立绘的 `B / fitScale / dx0 / dy0` 外扩裁切并等比缩放。
3. **三类对齐锚点**：
   - `feet`（站立类动作）：横向用**头部轮廓交界线匹配**（以立绘头部不透明/透明交界线为模板，在帧的 2px 容差带内搜索位移；当失配代价 `> 0.45` 如大幅歪头或双手遮头时放弃平移、沿用固定变换），纵向按脚底行对齐立绘基线；**注意：站立类链式帧必须按自身脚底对齐，不得继承蹲姿参考帧的纵向偏移**；
   - `bottom`（平底坐/睡首帧）：水平按包围盒中心对齐，纵向底部贴立绘脚底行；同动作后续 `none` 帧继承首帧位移，保证底部零跳动；
   - `none`（悬空类 / 表情帧）：表情帧（`blink` / `happy`）保持固定变换零平移，仅将面部椭圆区域羽化融合回 `base`（身体与发梢 100% 零位移）。
4. **量化质检门槛**：导出前自动检查全量帧——零画布边缘裁切（`clip === 0`）、站立帧 `|feetY - baseFeetY| <= 3px`、高宽与面积比例在合理区间、无残留绿斑、眨眼/笑眼仅在面部椭圆内有像素差异。

---

## 四、标准 `.zip` 动作包协议（`polaris.pet.motion_pack.v1`）

零依赖解析与校验实现在 `src/core/pet-pack.ts`（复用 `src/core/media.ts` 内置的 `DecompressionStream('deflate-raw')` / `buildZipBytes`）。

### 4.1 目录结构

```text
my-pet-pack.zip
├── manifest.json          # 可位于根目录或单层子目录内
├── walk_1.webp            # 帧图可与 manifest.json 同级，也可放在 frames/ 子目录
├── walk_2.webp
└── ...
```

- 帧图推荐尺寸：**`384×480` 透明 WebP**（quality 80 / alphaQuality 90），手机 120×150 逻辑尺寸下 3× DPR 仍清晰锐利，53 帧全动作包仅 ~1.0~1.3 MB。
- 安全限制：单包最大 25 MB、最多 160 张独立帧、每动作最多 16 帧，禁止 `..` 与绝对路径。

### 4.2 `manifest.json` 示例

```json
{
  "schema": "polaris.pet.motion_pack.v1",
  "packId": "anime_star_full_v1",
  "name": "清夏 · 云扣少女全动作包（53帧）",
  "version": "1.0.0",
  "characterId": "anime_star",
  "motions": {
    "walk": {
      "fps": 9,
      "pingPong": false,
      "frames": ["walk_1.webp", "walk_4.webp", "walk_2.webp", "walk_3.webp", "walk_5.webp", "walk_6.webp"]
    },
    "wave_hi": {
      "fps": 8,
      "pingPong": true,
      "frames": ["wave_hi_3.webp", "wave_hi_4.webp", "wave_hi_1.webp", "wave_hi_2.webp"]
    }
  }
}
```

支持的 14 个内置非待机动作 ID：`walk`、`wave_hi`、`poke_happy`、`pat_head`、`think_chin`、`work_busy`、`celebrate`、`dizzy_error`、`sleep_zzz`、`deliver_notice`、`dance_bounce`、`sit_edge`、`drag_dangle`、`land_bounce`（以及任意自定义动作 ID）。

### 4.3 一键打包命令

把 `manifest.json` 与对应 `.webp` / `.png` 帧图放在同一目录后，在 `phone/` 下执行：

```bash
node --experimental-strip-types scripts/build-pet-pack.mjs <源目录> <输出.zip>
```

脚本会直接调用生产代码 `buildPetMotionPackZip` 打包，并用 `parsePetMotionPackZip` 自动完成往返校验。

### 4.4 官方动作包下载与导入

- 下载地址：[GitHub Releases · pet-packs-v1](https://github.com/misxzaiz/Polaris/releases/tag/pet-packs-v1)
  - `polaris-pet-pack-anime_star-v1.zip`（清夏 · 云扣少女，14 动作 / 53 帧，~1.28 MB）
  - `polaris-pet-pack-anime_boy-v1.zip`（凌川 · 霓虹唐装，14 动作 / 53 帧，~1.04 MB）
- 导入方式：打开 Polaris Phone → 桌宠工坊（`/pet`）→ 切到对应角色 → **动作 · 姿态帧** → **导入动作包 (.zip)**。

---

## 五、渲染引擎流畅度与升级迁移机制

### 5.1 流畅度关键设计

1. **往返循环 + smoothstep 融合**（`src/core/pet-mesh.ts::resolveMotionSpriteFrame`）：`pingPong: true` 将 `n` 帧自动展开为 `2*(n-1)` 拍平滑折返；跨帧融合权重使用 `s*s*(3-2*s)` 替代线性插值，消除切帧顿挫。
2. **`base ↔ motionFrames` 120ms 淡入淡出**（`src/core/pet-renderer-webgl.ts`）：进入动作首帧与退出回落立绘均做 120ms smoothstep 过渡，不再硬切跳帧。
3. **姿态帧期间抑制冲突肢体变形**（`src/core/pet-mesh.ts::deformPetMesh`）：`hasPoseFrame=true` 时跳过为站立立绘设计的手臂区/下肢区/坐姿上拉变形，仅保留柔和呼吸、轻微视线视差、发尾微风与落地挤压，消除姿态帧被二次拉扯的诡异变形。
4. **GPU 纹理按需加载**（`src/core/pet-renderer-webgl.ts`）：启动仅预热 `base / blink / happy` 3 张核心纹理，动作帧仅在对应动作激活时按需上传，导入 53 帧扩展包也不会在首帧打满手机显存。

### 5.2 版本迁移规则（`PET_SEED_ASSET_VERSION = 5`）

`src/core/pet.ts::loadPetBundle` 自动平滑升级老数据：
- 用户替换过自定义立绘（URL 不同于内置路径）→ 完整保留，绝不覆盖；
- 用户删除过内置角色（`deletedSeedIds`）→ 升级后保持删除不复活；
- v3（6.5 头身 normal）→ v5（3.5 头身 chibi）：比例变更时同步新立绘并清空旧不兼容姿态帧；
- v4（v11.6.0 内置动作帧）→ v5（主包瘦身 4 件套）：自动剔除已从主包移除的 `./pet/<id>/*.webp` 失效路径，**用户通过 `.zip` 动作包或手动上传的 `temp:` / `data:` / `https:` 帧完整保留**。

---

## 六、开发验证命令

在 `phone/` 目录下执行：

```bash
npm run typecheck   # TypeScript 严格检查
npm test            # 全量单元测试（含 pet.test.mjs / pet-proportion.test.mjs / pet-pack.test.mjs）
npm run build       # 生产构建（检查 dist/pet/ 体积与资产完整性）
```
