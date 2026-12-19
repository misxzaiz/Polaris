---
name: pet-anim-flow
description: 桌宠动画生成流程（2026-12-03 定稿方法论）：先出白模序列图锁定动作骨架，再逐帧图生图上色定妆。含视频预览合成（ffmpeg）与透明背景方案。
---

# 桌宠动画生成流程（白模→定妆 两段式）

## 核心方法论（2026-12-03 定稿）

**问题**：直接逐帧文字生成角色动画，帧间动作幅度不可控（写「幅度极小」AI 也会放大）、形象易跑偏（服装细节走样）、还可能生成三视图布局（多人并排）。

**方案**：两段式生成，把「动作连贯」与「形象一致」解耦：
1. **第一段：白模序列图**——AI 生成「简化灰色素体 + 横排 N 帧」的序列图（一次生成，同图内素体天然一致），动作节奏在一图内锁死。
2. **第二段：逐帧图生图定妆**——每帧白模单独切出，与角色形象参考图（三视图/立绘）一起做 img2img，生成该帧的成品角色图。

### 第一段：白模序列图 prompt 要点

- 「2D动画白模序列图：同一个人形白模，简化灰色素体（无服装无颜色），横排一行 N 帧并排（强调：一行、N 个、不要两行）」
- 帧数：AI 对「横排 12 帧」服从性差（实测出成 2行×7列=14帧）。要么接受 2 行布局（切格时按行列数），要么明确写「一行」。
- 逐帧动作写在 prompt 里：帧1自然站姿→帧2肩膀极轻微上提→……→帧N 中位收尾。呼吸类动作幅度天然小，符合 idle 需求。
- 素体统一句：「N 个白模完全相同体型，仅肩部/眼睛开闭有细微变化，双手始终自然垂放完全不动，头部位置不变」
- 纯白色背景（后续上色参考干净）

### 切帧（sharp 切格）

白模图 1024×1024，2行×7列布局 → 每格约 146×512，用 sharp extract 切成 wm-01..14.png。切完拼网格图（wm-grid.png）push_image 给用户核姿势。

### 第二段：逐帧定妆（图生图）

参考图 = 角色形象定稿（三视图 views/24.png 等）+ 该帧白模。prompt 逐字复用角色设定卡 + 「保持白模姿势完全一致，仅替换为角色形象」。
注意：
- 图生图参考图必须在**执行实例的数据目录**（cwd 变体目录读不到）——draw 工具的 image 路径按实例 cwd 解析，报「参考图不存在」先把参考图复制过去。
- 逐帧 look 核验：形象要素齐全？姿势与白模对应？不合格重生成。

### 帧率与节奏（实测）

- idle 呼吸类：4fps 14 帧循环（约 3.5s/循环）勉强可用；用户反馈「没有对特别齐」——帧间对齐是 AI 生成痛点，靠白模锁骨架可缓解但难根除。
- 帧率调整秒级重合成（-framerate 参数）。

## 视频预览合成（ffmpeg）

**ffmpeg 来源坑（2026-12-03 实证）**：
- 系统 PATH 里的 ffmpeg（WinGet Links）是**坏符号链接**（指向的包目录已删），不可用。
- 可用副本：`C:\Users\28409\AppData\Roaming\npm\node_modules\ffmpeg-static\ffmpeg.exe`（npm install -g ffmpeg-static 装的）。
- 该 exe 可能被进程占用报「Device or resource busy / 拒绝访问 / 另一个程序正在使用」——**过一会儿重试就好**，或 cp 一份到工作目录（cp 出来的 PE32+ 偶发 Exec format error，优先直接重试原路径）。
- 调用方式：bash 直接跑路径可能 busy，用 `powershell -c "& '<exe路径>' -y ..."` 更稳。

**合成命令**（14 帧 4fps 循环 mp4）：
```
powershell -c "& 'C:\Users\28409\AppData\Roaming\npm\node_modules\ffmpeg-static\ffmpeg.exe' -y -framerate 4 -i wm-%02d.png -c:v libx264 -pix_fmt yuv420p -movflags +faststart wm-preview.mp4"
```
- 14 帧 38KB，手机直接播。产物 push_media 推送。
- H.264 mp4 **不支持透明通道**（yuv420p 无 alpha）——预览看动作用足够，桌宠正式载体不能直接用它。

## 透明背景方案（重要结论）

**当前白模/预览都不是透明背景**：白模是白底，mp4 是 yuv420p 无 alpha。桌宠叠加在桌面上必须透明。可选路线：

1. **绿幕路线（推荐，pet-sprite 技能已有 chroma key 成熟代码）**：生成阶段用纯绿背景 #00FF00 → sharp 逐像素抠绿+边缘羽化 → 透明 PNG 帧 → CSS steps(1) 帧轮播（桌宠现有驱动方式）。白模阶段就可直接用绿幕底，省一次抠像。
2. **透明 webm（VP9 + yuva420p）**：ffmpeg 合成 `-c:v libvpx-vp9 -pix_fmt yuva420p`，alpha 通道保留，HTML5 video 直接叠加。前提：输入帧本身透明 PNG。这是 pet-buddy 视频驱动改造（挂起中）的目标格式。
3. **透明 APNG**：手写 APNG（acTL/fcTL/fdAT）复杂易错；sharp 的 animated png 输出 pages 元数据异常，不推荐。
4. **GIF**：sharp gif() 多页输入产物 pages=1（静帧 bug），手写 GIF89a/LZW 报 corrupt frame data——均实证失败，不要再用。

**结论**：桌宠 idle 正式落地走「绿幕白模 → 抠绿透明 PNG 帧 → CSS steps」或「透明 PNG 帧 → VP9 yuva420p webm」。

## 流程清单（复用模板）

1. 白模序列图（draw，白底或绿幕底，横排 N 帧明确写）
2. sharp 切帧 → 拼网格图给用户核姿势/节奏
3. （用户确认后）逐帧图生图定妆（参考=形象定稿+单帧白模）
4. 抠透明（绿幕则 chroma key；白底则 flood-fill 边界连通抠）
5. 逐帧 look 核验 + 拼图给用户
6. ffmpeg 合成预览 mp4（白底版给用户看效果）+ 透明版落位 characters/<id>/<anim>/
7. manifest 登记动画，面板验证
