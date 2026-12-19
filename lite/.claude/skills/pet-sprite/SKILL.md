# pet-sprite：桌宠形象素材管线

把「一次生成的 sprite sheet」变成「可用的多帧透明底动画素材」。已在 2026-11-30 全链路验证通过（见夏三帧挥手）。

## 使用时机

用户要做桌宠/角色动画素材（「生成一个动画小人」「给 XX 出一套动作」「画多帧形象」）时用本技能。

## 核心方案（为什么这样做）

1. **形象一致性靠单次生成**：绝不多次生成再拼（必脸崩）。一次生成「横排 N 帧动作」的 sprite sheet，同图内角色天然一致。
2. **抠背景用绿幕 chroma key**：不用白底（白底会误伤眼白/高光）。生成时指定纯绿背景 #00FF00，sharp 逐像素抠绿 + 边缘羽化。
3. **动画驱动用 CSS `steps(1)` 帧切换**（真实实现），GIF 只用于给用户快速预览——注意 sharp 的 raw 多页合成 GIF **不产出多帧**（单帧 bug），要动图预览需走可靠编码路径。

## 步骤

### 1. 生成 sprite sheet（draw 工具）

prompt 模板（N=帧数，按需改动作描述）：

> 2D游戏 sprite sheet，横排{N}帧连续动作，同一角色：{角色设定：年龄/发型/发色/服装/表情}。纯绿色背景（chroma key绿幕，#00FF00）。{N}帧动作={逐帧姿势描述}。帧间距均匀，全身完整，像素艺术风格，扁平色块，清晰轮廓线，无阴影无文字。{N}个形象完全相同（同一张脸、同一发型、同一服装），仅{变化的部位}不同

要点：
- 帧数 ≤3~4（一次 1024 宽切 3 帧每帧约 341px，够用）
- 「完全相同（同一张脸…）仅 XX 不同」这句是防脸崩关键，必须写
- 产物落盘在 `<dataDir>/image-gen/`，用 `ls -t` 找最新 png

### 2. 切帧（sharp 竖切）

工作目录建议 `<dataDir>/media/pet/`（私人媒体，勿进仓库根）。写 .cjs 脚本（heredoc 用 `<<'EOF'`）：

```js
const sharp = require('D:/space/base/polaris-lite/node_modules/sharp');
const src = process.argv[2];
(async () => {
  const img = sharp(src);
  const { width, height } = await img.metadata();
  const fw = Math.floor(width / 3); // N=3
  for (let i = 0; i < 3; i++) {
    await img.clone().extract({ left: i * fw, top: 0, width: fw, height })
      .png().toFile(`frame-${i}.png`);
  }
})();
```

注意：`cd` 进目录后脚本内相对路径才有效；sharp require 用绝对路径。切完用 look 工具抽验中间帧（角色完整？姿势对？有无多余元素？）。

### 3. 抠绿（chroma key，逐像素 + 边缘羽化）

```js
const sharp = require('D:/space/base/polaris-lite/node_modules/sharp');
(async () => {
  for (let i = 0; i < 3; i++) {
    const { data, info } = await sharp(`frame-${i}.png`).raw().toBuffer({ resolveWithObject: true });
    const out = Buffer.allocUnsafe(data.length);
    for (let p = 0; p < data.length; p += info.channels) {
      const r = data[p], g = data[p+1], b = data[p+2];
      const greenness = g - Math.max(r, b);
      if (g > 90 && greenness > 45) { out[p]=0; out[p+1]=0; out[p+2]=0; out[p+3]=0; }        // 全抠
      else if (g > 60 && greenness > 20) { out[p+3] = Math.round(255 * (1 - greenness/45));   // 边缘半透明
        out[p]=r; out[p+1]=g; out[p+2]=b; }
      else { out[p]=r; out[p+1]=g; out[p+2]=b; out[p+3]=255; }                                // 保留
    }
    await sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } })
      .png().toFile(`trans-${i}.png`);
  }
})();
```

阈值可调：角色含绿色服装时收紧（greenness 提高）或换洋红背景（M#FF00FF，判定条件反向）。

### 4. 质检（两道）

1. **拼棋盘/灰底对比图**（三帧并排，sharp composite，注意 resize 用 `fit:'contain'` 防尺寸超限）→ push_image 给用户看
2. **look 工具核验**：绿残留？边缘干净？三帧形象一致？动作是连续阶段？肢体有没有被误抠？

识别模型会建议「补中间帧」——非必须，3 帧往返（0→1→2→1）观感已可接受。

### 5. 交付物

- `trans-N.png`：透明底单帧（桌宠最终用这套，CSS steps 动画驱动）
- 动图预览：给用户看动效。**不要用 sharp 的 gif() 直出**（raw 多页输入→产物 pages=1，静帧，不报错易误判）。可靠做法（2026-11-30 已验证）：**手写 GIF89a 编码器 + 无压缩 LZW**——每 254 像素发一次 CLEAR、全部 9-bit 字面量码（256=CLEAR 257=EOI），绕开字典增长的正确性风险；逐帧 GCE（delay 350=3.5s？不对，35=350ms）+ 块终止符 0x00 一个都不能漏；NETSCAPE 扩展管循环。产物 ~400KB/4帧（无压缩体积大，可接受）。写完必须 `sharp('x.gif').metadata()` 复查 pages>1
- render 工具出「CSS 帧动画预览面板」：三帧转 base64 内嵌 `@keyframes`，`steps(1)` 切换——这本身就是桌宠的真实驱动方式，一石二鸟

## 已知坑（实证）

- **量化分档必须与调色板一致**（人物发暗的根因，2026-11-30）：像素→索引用 `r>>7` 只分 2 档，但调色板是 5×5×5 立方体 → 浅色像素全被映射到深色档（238,227,234 → 51,51,51），人物整体发暗发灰。正确写法：`q=(v)=>Math.min(4,(v/52)|0)`，5 档步长 52（或 51），索引 `q(r)*25+q(g)*5+q(b)`，与调色板生成循环（r,g,b ∈ 0..4，pal=[r*51,g*51,b*51]）严格对应。写完抽中心/头部采样点与原 PNG 对比 RGB 验证。
- sharp `raw` 多页输入 + `.gif()` 输出：产物 pages=1，静帧（不报错，易误判已成功——要 metadata 复查 pages）
- 手写 GIF89a/LZW：报 corrupt header（frame data invalid），修编码器性价比低
- sharp composite 输入图尺寸必须 ≤ 画布，`resize(W,H)` 默认 cover 会超限 → 用 `fit:'contain'`
- Windows bash 下 `cd` 目录后 node 相对路径才对；files_write 禁止写 dataDir（.polaris-lite-pm2），脚本生成一律 bash heredoc `<<'EOF'`

## agnes 图生图高清管线（2026-12-01 实证，替代绿幕 sheet 的主流路径）

**背景**：桌宠糊的根因是帧图分辨率太低（160px 被显示尺寸×DPR 拉到 1000+px）。修复 = 帧图升到 1024。但「单次生成横排 sheet」难保形象一致且难出高清多动作。**agnes 上游（apihub.agnes-ai.com）支持图生图（img2img）**，实测返回 URL 路径含 `/images/i2i/`。用它可基于「认可立绘」生成同角色不同动作/体型，形象高度一致不脸崩。

### 核心发现

- **agnes images API 支持 img2img**：POST `{baseUrl}/images/generations`，body 里带 `image: 'data:image/png;base64,...'`（参考图）。返回 `data[0].url`（下载产物）或 `b64_json`。
- 参考图 = 已认可的立绘（resize 到 384 减小体积即可，不用太大）。
- prompt 里**逐字复用角色设定卡**（发型/发卡/服装/穿法/比例/上色），加「保持角色设定完全一致…仅姿势/体型不同」，防脸崩。
- 产物 1024×1024，背景多为奶油色/绿幕，需抠透明底。

### 步骤（图生图版）

1. **备参考图**：用已认可立绘（如 `image-gen/<ts>-0.png`），`sharp.resize(384).png()` 转 base64。
2. **调上游**：`fetch(baseUrl+'/images/generations', {method:'POST', headers:{Authorization:'Bearer <apiKey>', 'Content-Type':'application/json'}, body: JSON.stringify({model, prompt, size:'1024x1024', n:1, image:'data:image/png;base64,...'})})`。apiKey 在 `<dataDir>/image-gen/config.json`。
3. **下载产物**：`data[0].url` → fetch → 存 `<dataDir>/media/pet/_<name>.png`。
4. **抠透明底**：奶油色背景用 flood-fill 边界连通抠（不伤角色内白描边），绿幕用 chroma key。写 `.cjs` 脚本（sharp），跑完用 look 质检（角色完整？单角色？形象一致？背景残留？）。
5. **落位**：复制到 `media/pet/characters/<id>/<anim>/<n>.png`，manifest 里 canvas 改 1024、fps 提升（idle 2→呼吸CSS派生 / 动作 6→12）。
6. **体型变化**：prompt 加「更小的小孩体型：2.5-3头身、头大身小、四肢圆润、表情天真」可出小孩版，形象要素仍逐字复用设定卡。
7. **质检**：look 核验形象要素 + push_image 给用户看，确认后再落位。

### 坑（实证）

- 单张立绘只出一帧；多动作需**每动作独立 img2img 生成**（形象靠 prompt 设定卡复用保一致，非同图）。
- 图生图产物可能偶发缺设定要素（如西装披肩变开衫）——**逐帧 look 核验**，不合格弃用重生成，不要硬用。
- base64 参考图勿超 ~200KB（384px 够用）；产物下载可能 30s+，脚本要设 120s 超时，建议 nohup 后台跑+轮询产物。
- 帧图分辨率提升后，`background-size:contain` 天然高清渲染，**无需改服务端代码**（asset 接口 createReadStream 直出任意尺寸）。
- 透明底帧放 `media/pet/characters/` 不进 git；files_write 禁写 dataDir，脚本生成用 bash heredoc `<<'EOF'`。
