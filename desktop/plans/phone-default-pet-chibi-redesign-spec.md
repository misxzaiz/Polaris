# Phone 默认桌宠 Q 版重塑 spec（非幼态 · 中式双主角）

> 状态：**已实施并演进为「主包 4 件套 + 外置 `.zip` 动作包」架构**（2026-12-20）。v11.6.0 已发布双中式 Q 版角色（`anime_star`「清夏」、`anime_boy`「凌川」）；随后按用户要求瘦身主包为 `base/blink/happy/avatar` 4 件套（`PET_SEED_ASSET_VERSION=5`），升级引擎流畅度（`pingPong` / smoothstep / 120ms 淡入淡出 / 姿态帧抑制冲突变形 / 按需纹理加载），实现零依赖 `.zip` 动作包一键导入（`src/core/pet-pack.ts`），并将 53 帧/角色高流畅动作包发布至 GitHub Release `pet-packs-v1`。开发与制作指南见 `phone/docs/pet-authoring-guide.md`。

---

## 一、现状（实测）

| 项 | 现状 | 位置 |
|---|---|---|
| 默认角色 | `anime_star`「清夏」：银紫长发 + 短款机能西装 + 百褶裙 + 长靴，**6.5 头身正常比例** | `DEFAULT_PET_PREFS.activeCharacterId`（`pet-types.ts:389`）、`DEFAULT_SEED_CHARACTERS[0]`（`pet.ts:50`） |
| 素材 | `public/pet/anime_star/{base,blink,happy}.webp`（540×720 透明）+ `avatar.png`（128）；happy 兼作 shy/wink，blink 兼作 sleepy | — |
| 渲染 | WebGL2 12×16 网格 `torso_breathe` 形变：呼吸、头部视差、挥臂、迈步、两侧飘动、落地挤压 | `pet-mesh.ts`、`pet-renderer-webgl.ts` |
| 身材比例 | **二值开关** `normal \| chibi`，几何参数分散硬编码在 4 处（见 3.1） | — |
| 现有 chibi | = 2.5 头身，生成词是 `adorable / cute 2.5-head-tall chibi`——幼态的直接来源 | `pet.ts:281-294` |
| 关联触点 | 聊天室 `persona_star`（叫“星汐”，与“清夏”不一致）绑该角色头像；记忆作用域 `pet.anime_star`；Android 原生悬浮窗吃 128px 头像 | `chatroom.ts:355`、`controller.ts:8855` |
| 种子升级机制 | `PET_SEED_ASSET_VERSION`（=3）+ `loadPetBundle` 合并逻辑 | `pet.ts:48`、`pet.ts:399-463` |

---

## 二、目标 / 非目标

**目标**

1. 默认桌宠换成 **Q 版（约 3.5 头身）、观感不幼态** 的新形象。
2. 引擎从“二值比例”升级为“按头身数解析布局”，旧角色零回归。
3. 老用户平滑升级；自定义过立绘的用户不被覆盖。

**非目标**：不做 Live2D / 3D；不改 `atlas_mesh` 形变方案；P0 不做 `anime_boy` 的 Q 版对应形象；不引入运行时第三方依赖。

---

## 三、“Q 版不幼态”的可执行定义

### 3.1 为什么不能直接复用现有 Q 版预设

3.5 头身的下巴约在画布 v≈0.31，落在两套预设之间（normal 头部区止于 0.25，chibi 止于 0.54）。复用任一套，歪头枢轴、挥臂区、迈步区都会错位穿帮。所以**换默认形象必须连带一小步引擎改造**（见第四节）。

### 3.2 造型红线（写进生成词，同时作为人工评审清单）

| 维度 | 幼态（禁止） | 目标 |
|---|---|---|
| 头身比 | 2~2.5 头身 | 3.25~3.5 头身 |
| 眼位 | 低于脸中线、额头占半张脸 | 眼睛中心在头部高度约 50% 处 |
| 眼型 | 占半张脸的圆大眼 | 细长杏眼、眼神有神，眼高 ≤ 头高 1/5 |
| 脸型 | 圆饼脸无下巴 | 有下颌线与明确下巴，有小鼻梁 |
| 颈肩 | 无脖、头宽 > 肩宽 | 可见脖颈，肩宽 ≥ 头宽 |
| 腿 | 极短 | 腿长 ≥ 身高 1/3 |
| 服装 | 背带裤、幼童元素 | 成人向剪裁（外套 / 风衣 / 工装 / 长靴） |
| 姿态 | 双手捧脸、内八、歪头卖萌 | 站姿沉稳，双臂自然下垂 |
| 上色 | 粉嫩柔光 + 大面积腮红 | 赛璐璐硬阴影 + 利落线条，冷色轮廓光 |

### 3.3 引擎对造型的三条硬约束

形变是按画面区域做的网格扭曲，造型本身要“配合引擎”：

- **两侧要有可飘元素**（两侧垂发 / 长风衣下摆 / 围巾垂端）：`pet-mesh.ts` 的弹簧飘动只作用于画面两侧各 32% 宽度，正后方的高马尾几乎吃不到。
- **双臂自然下垂、与躯干留可见间隙**：手插兜会让“挥臂”变成拉扯衣摆；间隙处的绿幕由现有抠像内洞清理处理。
- **大色块 + 单一亮点**：屏幕上默认只有 150px 高、头约 43px，细节要靠 2~3 个主色块和一个亮色点缀（如星形发饰）保证可读。

### 3.4 概念方向（三选一，实施第一步出概念图后再定）

| 方向 | 造型 | 气质 | 备注 |
|---|---|---|---|
| **A「领航员」(推荐)** | 银紫长发（两侧垂发）+ 藏青长风衣（下摆过膝）+ 浅灰高领 + 束脚裤 + 长靴 + 北极星形发夹 | 冷静可靠、干练 | 延续清夏人设，老用户认知连续；垂发 + 衣摆最吃形变 |
| B「机能星使」 | 深靛→品红挑染高马尾 + 黑色短夹克 + 白内搭 + 工装裤 + 厚底靴 | 年轻利落 | 马尾在正后方，两侧飘动元素少 |
| C「星图管理员」 | 雾灰短发 + 米白长针织 + 深色围巾（垂端在侧）+ 长靴，中性风 | 沉稳智性 | 不宜加眼镜：表情融合区会重绘眼镜造成抖动 |

### 3.5 资产规格

- 画布 512×640（4:5）透明 WebP，沿用 chibi 管线画布；逻辑尺寸 120×150，网格 12×15。
- 每角色 4 件：`base` / `blink` / `happy` / `avatar.png`（128×128），URL 带 `?v=4`。
- 立绘：正面站姿、全身入框、四周留白、脚底贴画布下缘并水平居中（由归一化保证）。

### 3.6 生产管线（路线不变，补可复现脚本）

1. AI 生图出绿幕 base → `cutoutRgbaBuffer` 抠像 → 归一化。
2. 以 base 为参考 img2img 出 blink / happy → 面部椭圆羽化融合（身体发梢零位移）。
3. 新增 `phone/scripts/pet-seed-pack.mjs`：输入绿幕 PNG，输出四件套，并叠印一张“标尺图”（画出 headCut / armCenter / legStart 等线）供人工核对布局。直接 import 现有 `cutoutRgbaBuffer`（零 DOM，Node 22 原生可跑），不新增依赖；PNG→WebP 用外部工具一次转换。
4. 生成词重写 chibi 分支为“非幼态 Q 版”标准（见附录），normal 分支不动。

---

## 四、技术方案

### 4.1 比例元数据化（核心）

**数据**：`PetCharacterDoc` 新增可选 `headRatio?: number`（头身数）。缺省规则：`normal` → 6.5，`chibi` → 2.5（旧数据原样兼容）；新建 chibi 一律显式写 3.5。不向 AI 工具暴露该参数，保持单一标准。

**解析**：新模块 `src/core/pet-proportion.ts`，`resolvePetLayout(doc)` 返回布局对象。规则：把两套历史常量换算成“相对人物高度、自头顶起算”的比例，按 `1/头身数` 在两锚点（6.5 头身、2.5 头身）间线性插值，再换算回目标画布。**锚点处逐项等于旧常量 ⇒ 旧角色零回归**（长度量不扣留白）。

| 参数 | 6.5 头身（现 normal） | 3.5 头身（初值） | 2.5 头身（现 chibi） | 含义 |
|---|---|---|---|---|
| headCut | 0.25 | 0.41 | 0.54 | 头部权重归零处（歪头区下界） |
| headSpan | 0.13 | 0.18 | 0.22 | 头部权重过渡带宽度 |
| chestCenter | 0.34 | 0.46 | 0.55 | 呼吸起伏中心 |
| armCenter | 0.40 | 0.51 | 0.60 | 挥臂联动中心 |
| legStart | 0.54 | 0.64 | 0.72 | 迈步联动起点 |
| 表情椭圆中心 | 0.17h | 0.27h | 0.35h | 眨眼 / 笑眼羽化混合 |
| 头像裁切 | 240px 见方 | ≈278px 见方 | 340px 见方 | 128px 头像源区 |
| 网格行数 | 16 | 15 | 14 | — |

> 3.5 头身一列是**公式初值**，不是实测值。终稿到手后用标尺图核对，偏差大优先调图（重生或调整归一化），其次微调 `headRatio`。

**接入点**（替换现有二值分支）：

| 位置 | 现状 | 改法 |
|---|---|---|
| `pet-mesh.ts:138-143` | `isTallNormal = h/w >= 1.3` 选两套常量 | `DeformContext` 增可选 `layout`；缺省仍走旧启发式（现有调用方与测试不动） |
| `pet-cutout.ts:223-225 / 273-285 / 303-318` | 画布、头像裁切、表情椭圆按比例二选一 | opts 增 `headRatio`，几何取 layout |
| `pet.ts`（`buildAnimeMeshCharacter`、`setCharacterMotionFrames`） | rigId / atlas 尺寸 / 行数二选一 | 写入并透传 `headRatio` |
| `controller.ts:8704 / 8812` | 生图尺寸二选一 | 透传；chibi 维持 1024×1024 |
| `pet-renderer-webgl.ts::drawAtlas` | 无 layout 参数 | 增参，由 `DesktopPetLayer.tsx:362` 与 `PetStudioPanel.tsx:287` 传入 |
| （低优先）`DesktopPetLayer.tsx:275` | 视线注视点写死离脚 75px | 改按 layout 眼位推导 |

### 4.2 种子替换与迁移

`anime_star` **id 不变**（记忆作用域、聊天室绑定、用户“已删除”标记全部延续），只换：atlas 资源、`proportion: 'chibi'`、`headRatio: 3.5`、`rigId: 'white_model'`、palette / persona / 台词。`PET_SEED_ASSET_VERSION` 3 → 4。`anime_boy`「凌川」与两个白模 P0 不动。

```
App 启动 → loadPetBundle(kv)
  → needSeedAssetUpgrade = seedAssetVersion(3) < 4
  → 逐种子合并：本地有该角色？
      否 → 直接用新种子（新 Q 版）
      是 → 用户换过立绘？ → 保留用户立绘 + 其 proportion + motionFrames
                         否 → 换新 atlas / rigId / proportion
                              【新规则】比例变了 ⇒ 清空该角色 motionFrames
  → 写回 seedAssetVersion = 4
```

| 老用户状态 | 升级后 |
|---|---|
| 没动过默认角色 | 自动换成新 Q 版 |
| 换过立绘 | 原样保留（现有逻辑） |
| 绑过 AI 姿态帧、没换立绘 | 换新形象；旧姿态帧清空（与新比例不兼容，工坊可一键重生成） |
| 删过默认角色 | 仍是删除 |
| 正在使用默认角色 | 仍在使用，位置与缩放不变 |

### 4.3 触点同步

- **工坊 `PetStudioPanel`**：Q版 按钮加副标“3.5头身 · 成人面相”；预设外貌表（`APPEARANCE_PRESETS`）首位换成新默认造型；“交给对话 AI”的提示词同步。
- **聊天室 `persona_star`**：头像、名字、人设与新默认角色对齐（顺手修掉“星汐 / 清夏”不一致）。
- **AI 规范文本**：`PET_AI_AUTHORING_SPEC`、`pet_character` 参数描述同步新标准。
- **原生悬浮窗**：头像在 3.5 头身里头部占比更小，圆形裁切效果需真机核对。
- **发版说明**：写明默认形象变更与姿态帧重生成。

---

## 五、分期

**P0（默认换新，必做）**

1. 视觉定稿：出概念图（3 方向）→ 拍板 → 出终稿四件套 → 标尺图核对。
2. `pet-proportion.ts` + 零回归金标测试。
3. 各接入点改走 layout。
4. 种子替换 + 迁移新规则 + 版本号。
5. 生成词 / 规范文本 / 工坊文案 / 聊天室 persona 同步。
6. `pet-seed-pack.mjs` 脚本。
7. 真机验收 + 发版。

**P1（可选增强）**：默认角色内置动作帧包（挥手 / 走路 / 坐底栏 / 睡觉 / 拎起），开箱即“真挥手真走路”。前置条件：现有管线对每张姿态帧按自身包围盒归一化，不同姿态间会比例抖动，需先改为按基准帧固定缩放。

**P2（可选）**：`anime_boy` 出 Q 版对应形象；工坊新建默认比例改为 Q版。

---

## 六、验收

- **新装**：开启桌宠即新 Q 版；头身比 3.25~3.5；3.2 红线清单逐项通过。
- **三个尺寸可读**：150px 原尺寸、38px 抽屉头像、128px 原生悬浮窗圆形头像。
- **老装覆盖安装**：4.2 矩阵五种状态逐条符合。
- **动作不穿帮**：挥手时抬起的是手臂、迈步时动的是腿、歪头枢轴在颈部、落地挤压脚底不动、坐底栏与睡觉正常。
- **表情**：眨眼 / 笑眼只换脸，发梢与身体零位移。
- **零回归**：`anime_boy` 与白模行为、像素与改前一致（金标测试）。
- **门槛**：`npm run typecheck`、`npm test` 全绿；APK 体积增量 ≤ 150KB。

测试落点：`tests/pet.test.mjs`（种子断言更新）+ 新增 `tests/pet-proportion.test.mjs`（两锚点 layout 与旧常量逐项相等、3.5 头身各值落在锚点之间且单调、迁移矩阵五种状态、生成词含非幼态约束）。现有桌面 / Android E2E 脚本未引用桌宠，靠手测清单。

---

## 七、风险与回退

| 风险 | 应对 | 回退 |
|---|---|---|
| 生成图头身比 / 眼位漂移 | 多出图按红线清单筛，不合格重生，不手修像素；负向词按所用模型习惯调整 | 换图，不动代码 |
| 布局初值与终稿不符 | 标尺图核对；优先调图 | 调 `headRatio` |
| 迁移误伤 | 单测覆盖 + 真机用旧版数据升级验证 | 代码回滚即恢复旧图（旧素材文件保留在仓库） |
| 清空旧姿态帧不可逆 | 发版说明写明；保守替代方案：绑过姿态帧则整体保留旧角色 | 同上 |
| `?v=4` 漏改 | 老用户看到旧图配新分区 | 单测断言种子 URL 版本号 |
| WebView 差异 | 真机核对 WebGL 与原生悬浮窗 | — |

---

## 八、待拍板

1. **造型方向** A / B / C（建议 A）。
2. **是否保留“清夏”的名字与人设**（建议保留，只换形象；聊天室 persona 同步）。
3. **头身数** 3.5（建议）还是 3.25。
4. **P1 动作帧包**是否纳入本期。
5. **工坊新建默认比例**是否改为 Q版。

---

## 附录：非幼态 Q 版生成词（chibi 分支）

```
Masterpiece high-end Japanese anime game SD character sprite (Arknights battle chibi / Honkai: Star Rail chibi quality),
a mature, stylish 3.5-head-tall chibi young adult (compact body with an adult face: almond-shaped eyes with sharp gaze
set at the vertical midline of the face, defined jawline and small firm chin, visible neck, shoulders at least as wide
as the head, leg length about one third of total height),
upright relaxed standing pose, arms hanging naturally at the sides with a clear gap between arms and torso,
composed confident expression, <appearancePrompt>,
razor-sharp anime lineart, rich cel shading with cool rim lighting and warm key light, bold clean color blocking
readable at small size, full body head to boots completely inside frame with generous clean margin,
NOT child, NOT toddler, NOT baby face, NOT loli, NOT shota, NOT oversized round eyes,
NO text, NO watermark, NO floor shadow, isolated cleanly on solid flat pure chroma-key green background #00FF00.
```
