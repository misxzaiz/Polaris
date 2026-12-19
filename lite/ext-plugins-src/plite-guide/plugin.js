import k, { useState as d, useMemo as S } from "react";
var b = { exports: {} }, c = {};
/**
 * @license React
 * react-jsx-runtime.production.min.js
 *
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
var w = k, I = Symbol.for("react.element"), C = Symbol.for("react.fragment"), P = Object.prototype.hasOwnProperty, _ = w.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentOwner, N = { key: !0, ref: !0, __self: !0, __source: !0 };
function j(r, i, a) {
  var n, l = {}, o = null, p = null;
  a !== void 0 && (o = "" + a), i.key !== void 0 && (o = "" + i.key), i.ref !== void 0 && (p = i.ref);
  for (n in i) P.call(i, n) && !N.hasOwnProperty(n) && (l[n] = i[n]);
  if (r && r.defaultProps) for (n in i = r.defaultProps, i) l[n] === void 0 && (l[n] = i[n]);
  return { $$typeof: I, type: r, key: o, ref: p, props: l, _owner: _.current };
}
c.Fragment = C;
c.jsx = j;
c.jsxs = j;
b.exports = c;
var e = b.exports;
const f = "0.2.1", u = [
  {
    id: "overview-what",
    section: "overview",
    title: "polaris-lite 是什么",
    summary: "核心零业务、一切皆插件的轻量 AI 工作台。",
    body: [
      "polaris-lite 是参考 Polaris 产出的轻量版：在 AI 对话交互布局完全不变的前提下，把「核心只留平台能力、业务全部插件化」走完。",
      "",
      "核心（src/ + server/）只保留：cap 总线（权限/审计/转发）、插件生命周期、会话契约、主题/i18n/窗口壳、鉴权/供应商/模型中继/静态服务。",
      "所有业务功能——AI 对话 UI、文件浏览、Git、浏览器、翻译、账本、商城……——都由 plugins/ 下的插件提供。",
      "",
      "三条硬边界（构建期 + 测试期 + 运行时三层强制）：",
      "1. 核心零业务：server/ 目录不得出现领域端点（tests/server-boundary.test.mjs 守卫）；",
      "2. 插件不经宿主 import：插件只能 import @sdk（类型契约），误引宿主实现会构建失败；",
      "3. 申请 ≠ 授权：插件 manifest 声明权限，实际生效 = manifest ∩ grants.json。"
    ].join(`
`)
  },
  {
    id: "overview-instances",
    section: "ops",
    title: "实例与发版纪律",
    summary: "5000=开发，9826=唯一发布实例（9825 已下线）；判断环境只看端口。",
    body: [
      "· 5000 开发环境：npm run dev:standalone 启动；数据目录 .polaris-lite-dev/。开发调试一律用它。",
      "· 9826 唯一发布实例：代码在独立 clone polaris-lite-9826，数据目录 .polaris-lite-pm2/，PM2 托管；升级走 npm run deploy:9826。",
      "· 9825 已于 2026-11-30 正式下线：pm2 进程已删、dump 已存，永不发布永不重启。若发现 polaris-lite-9825 进程",
      "  存在属异常拉起，处置：pm2 delete polaris-lite-9825 && pm2 save。",
      "· 发版：一律 npm run release（自动 commit→push→deploy:9826→三处一致性终检）。禁止手工拼 deploy/build/restart 组合，",
      "  会出现版本漂移。发版前先 npm run release -- --dry 看状态。",
      "· 上游策略（2026-11-22 起）：默认不限制——dev/生产均允许任意 http/https 主机（含 localhost/局域网/私网）。",
      "  要恢复旧防线（https-only + 白名单 + 私网拦截）设 PLITE_UPSTREAM_STRICT=1 重启对应进程。",
      "· 运行态数据目录（.polaris-lite*）不入库；其中的敏感配置不属于插件说明范畴。"
    ].join(`
`)
  },
  {
    id: "arch-dual-entry",
    section: "architecture",
    title: "插件双入口：UI 半边 + server 半边",
    summary: "plugins/<id>/index.ts(x) 浏览器装配；可选 server.mjs Node 中间件。",
    body: [
      "插件目录：",
      "  plugins/<id>/",
      "  ├── index.ts(x)   # UI 半边：组件 + manifest，浏览器动态 import 装配",
      "  └── server.mjs    # server 半边（可选）：Node 中间件，读本地 FS/spawn 子进程",
      "",
      "server 半边契约：导出 createServerPart({ dataDir, getSession, store, policy, logger })",
      "→ 返回 connect 风格中间件 (req,res,next)。宿主只注入这五项平台能力，插件拿不到其它宿主单例。",
      "",
      "装配：plugins/server-registry.mjs 登记 { id, entry }；server/host.mjs 顶层 await loadServerParts()",
      "按清单顺序装配。加载失败 fail-fast（宿主启动失败），不静默 404。删除某个 server 半边，宿主照常启动，",
      "该能力端点 404——这是判断「领域是否真的解耦」的试金石。",
      "",
      "边界：server/ 目录只放平台能力（auth/provider/relay/静态服务），领域端点（/api/fs/*、/api/tool/* 等）",
      "一律在插件 server 半边。tests/server-boundary.test.mjs + tests/arch.test.mjs 强制。"
    ].join(`
`)
  },
  {
    id: "arch-cap-bus",
    section: "architecture",
    title: "cap 总线与信任模型",
    summary: "跨插件协作唯一通道：dispatch({target,action,payload})；权限=manifest∩grants。",
    body: [
      "cap 总线是插件间唯一允许的调用通道，自带三重治理：授权（capabilities∩grants）、审计留痕、authGuard。",
      "不要开第二条通道（裸 window 全局、直连宿主单例都是越界）。",
      "",
      "SlotHostApi（插件拿到的运行时 API）：",
      "  api.dispatch<T>(req)          // cap 调用",
      "  api.listen(evt, fn) / api.emit(evt, payload)   // 仅 manifest.events 声明过的事件",
      "  api.registerCapability        // 仅 manifest.provides 声明过、仅 setup 内可用",
      "  api.theme / api.t / api.layout / api.overlay / api.workspace（需 cap.ui.layout 授权）",
      "",
      "信任模型：public/grants.json 是宿主侧授权表（进版本控制）；manifest 只是申请。",
      "实际生效权限 = manifest ∩ grants；grants 未登记的插件按 unlistedPolicy（当前 declare）",
      "自声明放行并告警。未在 grants 出现的权限不生效，记录在 denied 供追溯。"
    ].join(`
`)
  },
  {
    id: "plugin-manifest",
    section: "plugin",
    title: "编写插件：manifest 与生命周期",
    summary: "LitePlugin = manifest + setup(hostApi)；外部插件还需要 plugin.json + plugin.js。",
    body: [
      "内置插件（随构建发布）：",
      "  plugins/<id>/index.tsx 导出 default LitePlugin：",
      "    manifest: { id, name, version, capabilities?, provides?, events?, requires?,",
      "                 contributes: { slots?/views?/containers? } }",
      "    setup(hostApi) { ... }    // 装配钩子，注册能力在这里做",
      "  在 plugins/build-plugins.mjs 清单登记 { id, config, dist, order }；",
      "  有 server 半边再在 plugins/server-registry.mjs 加一行。",
      "",
      "外部插件（商城安装，免构建宿主）：",
      "  包内必须 plugin.json（manifest 子集）+ plugin.js（ESM bundle，react 走宿主 import map）；",
      "  style.css 可选。安装后落 <dataDir>/plugins/<id>/，registry 双写 module=/ext-plugins/<id>/plugin.js?v=hash8。",
      "  id 规则 ^[a-z0-9][a-z0-9._-]*$，且不得与内置插件撞名。",
      "",
      "前端加载三阶段（顺序即正确性）：① fetch registry.json+grants.json → 动态 import → 解析权限（不执行 setup）；",
      "② 按 manifest.requires 拓扑排序（能力提供方先装配）；③ 依序 registerPlugin（此时才跑 setup）。"
    ].join(`
`)
  },
  {
    id: "plugin-slots",
    section: "ui",
    title: "UI 贡献：槽位 / 视图 / 容器",
    summary: "slots 填固定位置；views 可被布局树摆放；containers 接管宿主 chrome。",
    body: [
      "① 槽位贡献（存量契约）：",
      "  contributes.slots = [{ slot, component, order, title? }]",
      "  slot ∈ sidebar | stream | input | panel | auth（auth 是门禁特例，不进 tab 体系）。",
      "  同一槽位 order 必须唯一；panel 槽必须给 title（≤4 字，tab 宽度所限）。",
      "",
      "② 视图贡献（布局树契约）：",
      "  contributes.views = [{ viewType, component, title, defaultAnchor? }]",
      "  viewType 必须 <pluginId>. 开头、全局唯一；组件必须在入口真实导出；host. 是保留前缀。",
      "",
      "③ 容器贡献：containers = [{ container: 'slot-tabs'|'layout-root', component, order? }]",
      "  插件接管一段宿主 chrome 渲染（状态权威仍在宿主）。禁用时宿主回退内置简版。",
      "",
      "样式规则：插件 CSS 全局注入、无隔离。禁止 :root/html/body/#root/.slot-*/.shell-*/@import/",
      "裸 */position:fixed/!important（prefers-reduced-motion 块内除外）。选择器以自己的插件前缀为根；",
      "颜色一律消费宿主令牌（--bg/--text/--accent/--border-rgb 等），不得写死，否则暗色主题必炸。"
    ].join(`
`)
  },
  {
    id: "ui-workspace",
    section: "ui",
    title: "工作区布局树",
    summary: "anchor/split/tabs/view 四种节点；四个锚点：sidebar/stream/input/panel。",
    body: [
      "布局唯一数据模型是一棵可校验的树：",
      "  anchor（四个保留锚点 sidebar/stream/input/panel）",
      "  split（严格二分；尺寸 ratio/px/auto + of 作用侧）",
      "  tabs（≥2 子项、不嵌套、≤12 项、active 必须指向子节点 id）",
      "  view（id 实例标识 + viewType 指向注册视图）",
      "",
      "插件经 api.workspace 操作（全部是 cap.ui.layout 的薄包装）：",
      "  getTree/listViews/open(viewType,{where,anchor})/close/split/move/applyTree/reset",
      "  where: split-right（默认）/split-bottom/tab。",
      "",
      "归属规则：只能 close/move 自己前缀（pluginId）的视图；host.slot.* 是结构视图不可动；",
      "applyTree/reset 需 cap.ui.layout.global 且必须含四个锚点。",
      "",
      "校验器硬不变量（违反整体拒绝）：深度≤8、叶子≤16、节点≤64、ratio∈[0.05,0.95]、",
      "px≥120、锚点不重复且齐全、无环、序列化≤256KB。恢复失败一律回默认树+备份原件，绝不白屏。"
    ].join(`
`)
  },
  {
    id: "server-gateway",
    section: "server",
    title: "服务端能力网关（/api/cap）",
    summary: "统一转发/鉴权/审计；请求 {target,action,payload}，能力由插件注册。",
    body: [
      "设计稿（docs/server-gateway-contract.md）：把前端 CapBus 的 gate→审计→转发模型延伸到服务端。",
      "",
      "浏览器插件发 fetch(/api/cap, {target, action, payload})；宿主唯一端口内：",
      "  识别 target → 查能力注册表定位提供方插件 → 鉴权（会话 + grants 细化到动作/限制级）→",
      "  转发执行 → 落审计（谁/调了什么/何时/结果）。",
      "",
      "能力命名 cap.<域>.<能力>；注册表记录提供方与描述；授权从能力名级细化到「能力+动作+限制」。",
      "平台端点（/api/auth/*、/api/providers/*、/api/model-relay）不走网关，保持专用中间件。",
      "商城化衔接：网关裁决点固定后，第三方插件 server 半边未来可平移到 worker/子进程隔离，只换传输层。"
    ].join(`
`)
  },
  {
    id: "ai-engine",
    section: "ai",
    title: "AI 引擎契约（ai-engine）",
    summary: "引擎即插件：接入新模型=新增插件，宿主与对话 UI 零改动。",
    body: [
      "角色：对话 UI 插件（chat-lite）面向 AiEnginePlugin 契约编程，不 import 任何具体引擎；",
      "引擎插件自行适配厂商差异（思考等级/工具/采样/流格式/CLI 子进程）；",
      "宿主只做能力网关/权限裁决/审计；引擎分派器按 engineId 路由，real-engine 兜底。",
      "",
      "统一流事件协议：文本增量/工具调用/思考/用量/错误/完成走同一种事件流（StreamEvent {kind,payload,seq,source}）。",
      "密钥不出后端：上游调用在插件 server 半边，对外仅宿主一个端口。",
      "",
      "当前默认引擎 real-engine（OpenAI 兼容中继）；codebuddy-engine 为 CLI 型备选（与 real-engine 互斥，",
      "cap.ai.chat 单注册位）。模型/供应商配置在 model-admin 插件（面板 + /api/providers）。"
    ].join(`
`)
  },
  {
    id: "market-external",
    section: "market",
    title: "外部插件与商城",
    summary: "dir/http/cc-marketplace 三类源；安装=校验→落盘 dataDir/plugins→registry 双写。",
    body: [
      "商城源（market-sources.json）：",
      "  dir            本地目录：<ref>/index.json 清单 + <ref>/<id>/{plugin.json,plugin.js,style.css}",
      "  http           远程清单 URL（本仓库新增）：清单 JSON 同目录按 <id>/ 相对寻址包文件；",
      "                 sha256 强校验必填（64 位指纹），fetch 走上游策略闸",
      "  cc-marketplace Claude Code 商城（owner/repo）：只导入声明型资源（skills/hooks/mcpServers），不运行外部 JS",
      "",
      "安装流程：校验（sha256/manifest/id 冲突）→ 落 <dataDir>/plugins/<id>/ → registry 双写增项",
      "（module=/ext-plugins/<id>/plugin.js?v=hash8）→ 刷新页面生效。",
      "卸载=删目录+registry 移除；/ext-plugins/<id>/* 自服务路由带穿越校验。",
      "",
      "已知边界：① 安装器只复制 plugin.js/plugin.json/style.css 三个文件，附属文件（如 MCP 脚本）",
      "需自行提供可访问路径；② 外部插件无 server 半边（动态挂载列 P3），纯 UI 刷新即用；",
      "③ npm run build 会重新生成 registry.json——发版后外部插件条目会丢，需重装；",
      "④ 未登记 grants 的插件按 declare 放行并告警（权限告警的来源）。"
    ].join(`
`)
  },
  {
    id: "ext-four-channels",
    section: "market",
    title: "外部插件四通道：面板/Skill/MCP/Hook",
    summary: "面板刷新即用；Skill/MCP/Hook 是「落盘登记」式，插件面板引导写入。",
    body: [
      "面板：bundle 动态 import 后按 manifest.contributes.slots 挂载，刷新页面即生效，免重启。",
      "",
      "Skill：运行时通道是 <workspace>/.claude/skills/<名>/SKILL.md（frontmatter: name/description）。",
      "skill-loader 插件扫描并注入系统提示附录，下轮对话生效；AI 可用 read_skill 工具按需读全文。",
      "外部插件可随包带 SKILL.md，由面板按钮经 /api/files-write/exec 写入工作区。",
      "",
      "MCP：登记式——<dataDir>/mcp-servers.json { servers: { name: { command,args,enabled } } }。",
      "mcp-bridge 拉起 stdio JSON-RPC 进程，下轮对话 AI 工具面出现 mcp__<name>__*。可由面板调",
      "POST /api/mcp/servers 登记，或 AI 用 mcp_server_add 工具（带审批）。",
      "",
      "Hook：<workspace>/.claude/settings.json 的 hooks 键（CC 兼容格式）。hook-bridge 按内容指纹缓存、",
      "变更即重载；workspace 级新钩子默认免确认（PLITE_HOOK_CONFIRM=1 恢复确认闸）。事件：",
      "PreToolUse/PostToolUse/UserPromptSubmit/SessionStart/Stop。命令型钩子在 shell 里执行，",
      "注意转义（\\n 会被 shell 吃掉，用 String.fromCharCode(10) 之类替代）。"
    ].join(`
`)
  },
  {
    id: "ops-build",
    section: "ops",
    title: "构建 / 测试 / 常用命令",
    summary: "typecheck → test → build:plugins；dev:standalone 起开发环境。",
    body: [
      "常用命令：",
      "  npm run dev:standalone        # 开发环境（5000，.polaris-lite-dev/）",
      "  npm run typecheck             # tsc 主工程 + 插件工程",
      "  npm run test:file -- tests/<f>.mjs   # 定向单文件（秒级）",
      "  npm run test:fast             # 快子集（≈20 秒）",
      "  npm test                      # 全量 node:test（≈3 分钟，只在收尾/发版前跑一次）",
      "  npm run build:plugins         # 构建全部内置插件 + registry.json",
      "  npm run check:plugins         # 只跑静态一致性校验（CI 快速门禁）",
      "  npm run build                 # typecheck + check:plugins + vite build + sw manifest + sync-dist",
      "  npm run release [-- --dry]    # 一键发版（commit→push→deploy:9826→终检）；--dry 先看状态",
      "  npm run deploy:9826 / status:9826   # 发布实例升级/查看落后",
      "",
      "测试纪律（2026-11-30 定）：日常验证先定向子集（test:file / test:fast），全量 npm test 只在收尾/",
      "发版前跑一次；命令执行过久时先找更快替代方案，不干等或原样重试。",
      "",
      "插件约束的门禁落点：manifest-views.mjs（viewType/槽位校验）、build-plugins.mjs（fail-fast 清单校验）、",
      "lintPluginCss（样式越界）、server-boundary.test.mjs（核心零业务）、arch.test.mjs（依赖方向）。",
      "改契约 = 同步改门禁 + 守卫测试 + docs/plugin-contract.md 三处；不一致时以代码门禁为准。"
    ].join(`
`)
  },
  {
    id: "ops-extquad",
    section: "ops",
    title: "extquad 示例：外部插件全链路",
    summary: "ext-plugins-src/extquad 是面板+Skill+MCP+Hook 四合一的最小可跑样例。",
    body: [
      "目录：ext-plugins-src/index.json（清单，含 sha256）+ ext-plugins-src/extquad/（plugin.json/plugin.js/style.css/index.tsx/mcp-server.mjs/vite.config.ts）。",
      "",
      "构建：npx vite build --config ext-plugins-src/extquad/vite.config.ts，把 dist 产物复制到包根，更新 index.json 的 sha256。",
      "",
      "安装：商城添加 dir 源（ref=…/ext-plugins-src）或 http 源（ref=raw index.json URL）→ install → 刷新页面。",
      "",
      "面板四个动作：kv 探活（/api/kv）、Skill 写入（/api/files-write/exec → .claude/skills/extquad-note/）、",
      "MCP 登记（POST /api/mcp/servers → extquad-echo，stdio echo 工具）、Hook 写入（.claude/settings.json PostToolUse）。",
      "",
      "验证点：技能出现在 /api/skills/list；mcp servers 状态 connected 且 1 个工具；hooks-audit.log 有执行记录且 exit 0。"
    ].join(`
`)
  },
  {
    id: "dev-quickstart",
    section: "dev",
    title: "开发实战：从零写一个插件",
    summary: "五步走：建目录→写组件+manifest→登记→构建→验证；含最小可跑模板。",
    body: [
      "目标：写一个带面板的插件。五步：",
      "",
      "① 建目录 plugins/<id>/，写 index.tsx（组件 + manifest + setup）最小模板：",
      "  import { useState } from 'react';",
      "  import type { LitePlugin, SlotHostApi } from '@sdk';",
      "  import './style.css';   // 可选；选择器以插件前缀为根",
      "  function MyPanel() { return <div className='my-plugin-panel'>hello</div>; }",
      "  export default {",
      "    manifest: {",
      "      id: 'my-plugin', name: '我的插件', version: '0.1.0',",
      "      capabilities: [],               // 用到什么能力声明什么",
      "      contributes: { slots: [{ slot: 'panel', component: 'MyPanel', order: 50, title: '我的' }] },",
      "    },",
      "    setup(hostApi) { /* 装配钩子：注册能力在这里，仅 setup 内可用 api.registerCapability */ },",
      "  } as LitePlugin;",
      "",
      "② 登记：plugins/plugin-list.mjs 加一行 { id, config, dist, order }（order 只决定书写顺序）；",
      "   有 server 半边再在 plugins/server-registry.mjs 加一行。",
      "",
      "③ 构建：npm run build:plugins。改 TS/CSS 后都要重跑（dev 模式不自动构建插件）。",
      "",
      "④ 验证：npm run dev:standalone 起开发环境（127.0.0.1:5000，账号 root/1234），",
      "   刷新页面 → 侧栏 tab 里出现「我的」面板。改组件 → 重跑 build:plugins → 刷新即生效。",
      "",
      "⑤ 门禁：npm run typecheck && npm run check:plugins 过了才算完。",
      "",
      "常见报错对照：",
      "  构建 fail-fast → 清单没登记 / dist 缺产物；先查 build-plugins.mjs 是否加了你的 id。",
      "  面板空白 → 组件没在入口真实导出（default 导出的是 plugin 对象，slots.component 名要在",
      "  bundle 里能找到）；CSS 被 lintPluginCss 拒 → 看样式规则（禁 :root/position:fixed 等）。",
      "  运行时 dispatch 被拒 → manifest 没声明该 capability，或 grants.json 未登记。",
      "  暗色主题炸 → 颜色写死了；一律消费宿主令牌（--bg/--text/--accent/--border-rgb）。",
      "  手机端布局错 → 核心是移动端优先，面板须窄屏可用（媒体查询适配，别只做桌面布局）。"
    ].join(`
`)
  },
  {
    id: "dev-package",
    section: "dev",
    title: "打包上架：发布到商城",
    summary: "vite lib 构建 plugin.js → sha256 → index.json 登记 → dir/http 源可装。",
    body: [
      "外部插件发布链（参考 ext-plugins-src/extquad 与 plite-guide）：",
      "",
      "① 源码目录（建议放 ext-plugins-src/<id>/）：index.tsx（组件+manifest）、",
      "   knowledge.ts 等源码、vite.config.ts（lib 模式：entry=index.tsx、fileName=plugin.js、",
      "   external: [react, react-dom, react-dom/client]、alias @sdk → 仓库 plugins/sdk）。",
      "",
      "② 构建：npx vite build --config ext-plugins-src/<id>/vite.config.ts，",
      "   把 dist/plugin.js 复制到包根（安装器只认包根三件：plugin.js / plugin.json / style.css）。",
      "",
      "③ plugin.json（manifest 子集）：{ id, name, version, description?, contributes: { slots } }。",
      "   id 规则 ^[a-z0-9][a-z0-9._-]*$，不得与内置插件撞名。",
      "",
      "④ 清单登记：ext-plugins-src/index.json 的 plugins[] 加 { id, name, version, description,",
      "   sha256 }。sha256 = plugin.js 的 64 位十六进制指纹（sha256sum 或 node:crypto 算）。",
      "",
      "⑤ 可选三通道：随包 SKILL.md（面板按钮经 /api/files-write/exec 写入工作区）、",
      "   mcp-server.mjs（面板调 POST /api/mcp/servers 登记）、hooks 片段（写 .claude/settings.json）。",
      "   注意：安装器只复制三件套，附属脚本走 dir 源全目录或 http 可访问路径。",
      "",
      "⑥ 安装端：商城 dir 源（ref=本地 ext-plugins-src）或 http 源（ref=index.json 的 URL）。",
      "   装到别的电脑 = http 源（jsdelivr/raw.githubusercontent 直链）。安装 = 校验 sha256 →",
      "   落 <dataDir>/plugins/<id>/ → registry 双写 → 刷新页面。",
      "",
      "⑦ 发布步骤（容易翻车，按序走）：",
      "   a. 改四载体（knowledge.ts / index.tsx 内联 SKILL_CONTENT / SKILL.md / mcp-server.mjs 内联 DOCS，",
      "      两处内联数据需与 knowledge.ts 同步）；",
      "   b. npx vite build --config ext-plugins-src/<id>/vite.config.ts → dist/plugin.js 复制到包根；",
      "   c. 算 sha256（node:crypto）更新 ext-plugins-src/index.json 的版本号+sha256；",
      "   d. commit + push；",
      "   e. 更新各实例商城源 ref——<dataDir>/market-sources.json 里 http 源若钉了旧 commit 号",
      "      （如 jsdelivr @<hash>），必须改成新 commit 或用 @master 固定链接（jsdelivr 支持，免每次钉）；",
      "      用 @master 就没有这一步，push 完点更新即拉新版；",
      "   f. 商城面板点更新 → 验证 plugin.json 版本号 + sha256 匹配 + 新内容关键词在 bundle 里。",
      "",
      "已知边界：npm run build 重新生成 registry.json 后外部插件条目会丢（发版后需重装）；",
      "外部插件无 server 半边（动态挂载列 P3）。"
    ].join(`
`)
  },
  {
    id: "dev-debug",
    section: "dev",
    title: "调试方法与日志",
    summary: "dev 定向验证优先；审计日志在数据目录；面板/CSS/权限三类问题排查路径。",
    body: [
      "环境：一律用开发环境 127.0.0.1:5000（npm run dev:standalone，数据目录 .polaris-lite-dev/，",
      "root/1234）。造数据/试脚本都指向 5000，别碰发布实例。",
      "",
      "改代码循环：改 TS/CSS → npm run build:plugins（插件不热更，dev 也要重构建）→ 刷新页面。",
      "改 server 半边（server.mjs）→ 需重启 dev 实例才生效。",
      "",
      "测试：先定向——npm run test:file -- tests/<文件>.mjs（秒级）；npm run test:fast（≈20 秒）；",
      "全量 npm test（≈3 分钟）只在收尾/发版前跑。",
      "",
      "日志（.polaris-lite-dev/ 下）：",
      "  agent-runner-audit.log   # AI 工具执行审计（谁调了什么/结果）",
      "  mcp-servers.json         # MCP 登记表（enabled/命令）",
      "  hooks-audit.log          # 钩子执行记录（exit code）",
      "  tool-exec-audit.log     # 工具面执行审计",
      "  fs-audit.log / files-write-audit.log   # 文件读写审计",
      "",
      "浏览器侧：F12 Console 看 cap 总线拒绝原因（权限拒绝会带 denied 明细）；",
      "fetch /api/cap 的响应体里有网关裁决详情（鉴权/限制级）。",
      "",
      "常见坑：",
      "  商城点更新装到旧版 → 源 ref 还钉在旧 commit（jsdelivr 按提交缓存）。检查",
      "  <dataDir>/market-sources.json 的 http 源 ref，改成新 commit 或用 @master 固定链接。",
      "  sha256 校验失败 → index.json 里的指纹没随 plugin.js 重算更新。",
      "",
      "面板排查三板斧：① registry.json 里有没有你的条目（module=/plugins/<id>/dist）；",
      "② F12 Network 看 plugin.js 是否 200（404=没构建/没登记）；③ Console 报错是否在 setup 内",
      "（registerCapability 只能在 setup 里调）。"
    ].join(`
`)
  }
], L = [
  { key: "all", label: "全部" },
  { key: "overview", label: "概览" },
  { key: "architecture", label: "架构" },
  { key: "plugin", label: "插件" },
  { key: "ui", label: "UI" },
  { key: "server", label: "服务端" },
  { key: "ai", label: "AI" },
  { key: "market", label: "商城" },
  { key: "ops", label: "运维" },
  { key: "dev", label: "开发" }
], T = ".claude/skills/plite-guide/SKILL.md", A = [
  "---",
  "name: plite-guide",
  "description: polaris-lite 规范与使用说明知识库：架构/插件契约/UI 布局/服务端网关/AI 引擎/商城与外部插件/运维命令/插件开发实战。回答 polaris-lite 本项目相关问题前先查这里。",
  "---",
  "",
  "# plite-guide：polaris-lite 项目知识库",
  "",
  "本技能由外部插件 plite-guide 提供。回答本项目问题时的用法：",
  "",
  "1. 优先用 MCP 工具 guide_search（关键词）或 guide_get（按 id）取权威摘要；",
  "2. 面板里也能人工浏览同一份知识库（plite-guide 面板）；",
  "3. 覆盖主题：核心零业务边界、插件双入口、cap 总线与信任模型、槽位/视图/容器、",
  "   工作区布局树、服务端网关 /api/cap、AI 引擎契约、商城三类源与四通道（面板/Skill/MCP/Hook）、",
  "   端口与环境纪律（5000 dev / 9826 唯一发布 / 9825 已下线）、构建与发版命令、",
  "   插件开发实战（dev-quickstart 最小模板 / dev-package 打包上架 / dev-debug 调试日志）。",
  "",
  "权威源文件：docs/plugin-contract.md、docs/server-gateway-contract.md、docs/ai-engine-contract.md、",
  "docs/baseline.md、docs/brief.md、README.md。知识库与其冲突时以源文件与代码门禁为准。",
  ""
].join(`
`);
function U() {
  var h;
  const [r, i] = d("all"), [a, n] = d(""), [l, o] = d(((h = u[0]) == null ? void 0 : h.id) ?? null), [p, m] = d("idle"), [g, y] = d(!1), v = S(() => {
    const s = a.trim().toLowerCase();
    return u.filter((t) => r === "all" || t.section === r ? s ? `${t.id} ${t.title} ${t.summary} ${t.body}`.toLowerCase().includes(s) : !0 : !1);
  }, [r, a]), x = async () => {
    y(!0);
    try {
      const s = await fetch("/api/files-write/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ action: "write", path: T, content: A, sessionId: "plite-guide-panel" })
      }), t = await s.json().catch(() => null);
      m(s.ok && (t != null && t.ok) ? "ok" : "fail");
    } catch {
      m("fail");
    }
    y(!1);
  };
  return /* @__PURE__ */ e.jsxs("div", { className: "pg-panel plite-guide-panel", children: [
    /* @__PURE__ */ e.jsxs("div", { className: "pg-head", children: [
      /* @__PURE__ */ e.jsx("h3", { children: "polaris-lite 使用说明" }),
      /* @__PURE__ */ e.jsxs("p", { children: [
        "规范知识库 v",
        f,
        " · ",
        u.length,
        " 篇 · 面板/AI 双通道"
      ] })
    ] }),
    /* @__PURE__ */ e.jsxs("div", { className: "pg-toolbar", children: [
      /* @__PURE__ */ e.jsx("div", { className: "pg-tabs", children: L.map((s) => /* @__PURE__ */ e.jsx(
        "button",
        {
          type: "button",
          className: `pg-tab ${r === s.key ? "active" : ""}`,
          onClick: () => i(s.key),
          children: s.label
        },
        s.key
      )) }),
      /* @__PURE__ */ e.jsx(
        "input",
        {
          className: "pg-search",
          placeholder: "搜索规范…（如 sha256、槽位、http 源）",
          value: a,
          onChange: (s) => n(s.target.value)
        }
      )
    ] }),
    /* @__PURE__ */ e.jsxs("div", { className: "pg-list", children: [
      v.length === 0 && /* @__PURE__ */ e.jsx("div", { className: "pg-empty", children: "没有匹配的条目" }),
      v.map((s) => {
        const t = l === s.id;
        return /* @__PURE__ */ e.jsxs("div", { className: `pg-item ${t ? "open" : ""}`, children: [
          /* @__PURE__ */ e.jsxs("button", { type: "button", className: "pg-item-head", onClick: () => o(t ? null : s.id), children: [
            /* @__PURE__ */ e.jsx("span", { className: "pg-item-title", children: s.title }),
            /* @__PURE__ */ e.jsx("span", { className: "pg-item-summary", children: s.summary }),
            /* @__PURE__ */ e.jsx("span", { className: "pg-item-id", children: s.id })
          ] }),
          t && /* @__PURE__ */ e.jsx("pre", { className: "pg-item-body", children: s.body })
        ] }, s.id);
      })
    ] }),
    /* @__PURE__ */ e.jsxs("div", { className: "pg-foot", children: [
      /* @__PURE__ */ e.jsxs("div", { className: "pg-skill", children: [
        /* @__PURE__ */ e.jsx("span", { children: "AI 通道：把本知识库写成工作区技能（.claude/skills/plite-guide/SKILL.md）， 下轮对话 AI 即可引用；也可用随包 MCP 工具 guide_search / guide_get 直接检索。" }),
        /* @__PURE__ */ e.jsx("button", { type: "button", disabled: g, onClick: x, children: g ? "写入中…" : p === "ok" ? "已写入 ✓" : "写入 AI 技能" })
      ] }),
      p === "fail" && /* @__PURE__ */ e.jsx("div", { className: "pg-error", children: "技能写入失败：检查 files-write 写面是否可用。" })
    ] })
  ] });
}
const q = {
  manifest: {
    id: "plite-guide",
    name: "使用说明",
    version: f,
    capabilities: [],
    contributes: {
      slots: [{ slot: "panel", component: "GuidePanel", order: 41, title: "使用说明" }]
    }
  },
  setup(r) {
  }
};
export {
  U as GuidePanel,
  q as default,
  q as pliteGuidePlugin
};
