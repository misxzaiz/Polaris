/**
 * 服务端插件注册表：声明「哪些插件有 server 半边、从哪个文件加载」。
 *
 * 与前端的 plugins/build-plugins.mjs 清单对称——前端清单决定 UI 产物，
 * 本清单决定 Node 侧中间件。宿主 server/host.mjs 只遍历本表装配，
 * **不 import 任何具体领域的实现**：新增一个带后端能力的插件 = 写
 * plugins/<id>/server.mjs 并在这里加一行，宿主代码零改动。
 *
 * 契约（每条 entry）：
 *   id     插件目录名，必须与前端清单一致（构建期校验）
 *   entry  相对本文件的模块路径；模块必须导出 createServerPart(options) → 中间件函数
 *
 * options 由宿主注入：{ dataDir, getSession, store, policy, logger }。
 * 插件只拿这些平台能力，拿不到宿主的其它单例——这与前端 SlotHostApi 的
 * 「能力最小化」原则一致。
 *
 * fail-fast：加载失败（文件缺失 / 未导出 createServerPart / 抛错）会让宿主启动失败，
 * 而不是静默 404。理由同前端——「插件说装了但端点不存在」是最难排查的一类故障。
 */
import { isPluginEnabled } from './plugin-list.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

const RAW_SERVER_PLUGINS = [
  { id: 'file-browser', entry: './file-browser/server.mjs' },
  { id: 'agent-bash', entry: './agent-bash/server.mjs' },
  { id: 'agent-files', entry: './agent-files/server.mjs' },
  { id: 'html-preview', entry: './html-preview/server.mjs' },
  { id: 'kv-store', entry: './kv-store/server.mjs' },
  // system-prompt：会话级自定义提示词 service（agent-runner seedShadow 消费；无 HTTP 路由）
  { id: 'system-prompt', entry: './system-prompt/server.mjs' },
  // long-memory：长期记忆（service 注入 runner + memory 工具 + /api/long-memory/*）
  { id: 'long-memory', entry: './long-memory/server.mjs' },
  // cloud-sync：KV v2 云同步（自带 Supabase 云中继引擎 + 账号/配置端点 + /api/sync/kv Hub 端点）。
  // 账号与会话存 kv-store 的 cloud-sync namespace（设备档，永不上云）
  { id: 'cloud-sync', entry: './cloud-sync/server.mjs' },
  { id: 'plugin-manager', entry: './plugin-manager/server.mjs' },
  { id: 'chat-store', entry: './chat-store/server.mjs' },
  // agent-runner：AI 编排循环服务端执行器（spec：docs/chat-server-orchestration-plan.md B1）
  { id: 'agent-runner', entry: './agent-runner/server.mjs' },
  { id: 'phone-agent', entry: './phone-agent/server.mjs' },
  // app-doctor：App 端排障日志半边（/api/app-doctor/*，2026-12-07）
  { id: 'app-doctor', entry: './app-doctor/server.mjs' },
  { id: 'codebuddy-engine', entry: './codebuddy-engine/server.mjs' },
  // real-engine：服务端适配器（resolveModel/runTurn/complete/contextWindow），注册进通用 registry
  { id: 'real-engine', entry: './real-engine/server.mjs' },
  { id: 'skill-loader', entry: './skill-loader/server.mjs' },
  { id: 'hook-bridge', entry: './hook-bridge/server.mjs' },
  { id: 'mcp-bridge', entry: './mcp-bridge/server.mjs' },
  { id: 'zcode-compat', entry: './zcode-compat/server.mjs' },
  { id: 'plugin-market', entry: './plugin-market/server.mjs' },
  // 供应商探测半边（2026-11-21 自 server/providers-api.mjs 迁入;host-slimming-report §7.3）
  { id: 'model-admin', entry: './model-admin/server.mjs' },
  { id: 'transcript-share', entry: './transcript-share/server.mjs' },
  // 应用更新：版本查询端点（App 刷新引导；docs/app-updater-plan.md）
  { id: 'app-updater', entry: './app-updater/server.mjs' },
  // Git 能力：cap.git 提供方（git CLI 执行 + 根白名单 + 写串行 + 审计）
  { id: 'git-core', entry: './git-core/server.mjs' },
  // voice-radio：AI 无限语音电台（MiMo TTS 服务端代理 + 磁盘缓存；Key 只在服务端）
  { id: 'voice-radio', entry: './voice-radio/server.mjs' },
  // image-push：AI 推送电脑图片（/api/img/* 落盘直出 + push_image 工具）
  { id: 'image-push', entry: './image-push/server.mjs' },
  // vision：AI 看图（/api/vision/look，providers.json 选视觉模型）
  { id: 'vision', entry: './vision/server.mjs' },
  // voice-tts：AI 说话（/api/voice-tts/speak，MiMo TTS → media-push 音频卡）
  { id: 'voice-tts', entry: './voice-tts/server.mjs' },
  // image-gen：AI 文生图（/api/image-gen/draw，上游可配 images API）
  { id: 'image-gen', entry: './image-gen/server.mjs' },
  // video-gen：AI 文生视频（/api/video-gen/video，异步任务提交+轮询）
  { id: 'video-gen', entry: './video-gen/server.mjs' },
  // media-push：AI 推送任意文件（/api/media/* 嗅探落盘直出切片 + push_media 工具）
  { id: 'media-push', entry: './media-push/server.mjs' },
  // media-inbox：附件收件箱管理（/api/media-inbox/* list/preview/删除/清理）
  { id: 'media-inbox', entry: './media-inbox/server.mjs' },
  // translate：百度翻译代理（签名 + 错误码中文化 + LRU 缓存；SecretKey 只在服务端）
  { id: 'translate', entry: './translate/server.mjs' },
  // pocket-ledger / starter-suggestions：无自有 HTTP 路由，仅注册各自的 AI 工具声明
  // （ledger / suggestions）。工具实现留在插件内，runner 不认识具体工具。
  { id: 'pocket-ledger', entry: './pocket-ledger/server.mjs' },
  // token-ledger：台账服务端半边——agent-runs 逐轮 usage 重导端点（2026-11-27 丢账修复）
  { id: 'token-ledger', entry: './token-ledger/server.mjs' },
  { id: 'starter-suggestions', entry: './starter-suggestions/server.mjs' },
  // deploy-panel：9826 一键部署（/api/deploy/*）。端点内部再按 PLITE_DEPLOY_PANEL=1
  // 二次门禁——即使产物被发布到 9825，端点也不存在。
  { id: 'deploy-panel', entry: './deploy-panel/server.mjs' },
  // http-gateway：通用有状态 HTTP 转发 + 密钥保管（/api/http-gw/*）。
  // 纯 server 半边（无 UI 产物、不进 PLUGIN_LIST，同 agent-runner 惯例）：
  // cookie-jar 会话 + 跟 302 + {{vault:id}} 服务端注入。面向商城外部插件（只有 UI
  // 半边、不能自带 server.mjs）访问无 CORS 上游/OAuth2 登录链的公共地基，非业务专属。
  { id: 'http-gateway', entry: './http-gateway/server.mjs' },
  // cron-agent：定时 AI 任务（到点以独立会话调 /api/agent/start 触发完整编排；
  // cron_tasks 工具 + /api/cron/* 面板接口；纯 server 半边，同 agent-runner 惯例）
  { id: 'cron-agent', entry: './cron-agent/server.mjs' },
  // house：小屋——多角色 AI 聊天室（/api/house/* + 触发引擎 loopback agent/start + house_speak 工具）
  { id: 'house', entry: './house/server.mjs' },
  // chat-commands：对话命令系统（session_goal 工具声明；/goal 登记在前端旁听，无 HTTP 路由）
  { id: 'chat-commands', entry: './chat-commands/server.mjs' },
  // video-player：通用视频直链播放（video_play 工具 + /api/video/resolve；mp4/m3u8 直链，零媒体转发）
  { id: 'video-player', entry: './video-player/server.mjs' },
  // study-buddy：陪读知识库（lesson_save/list/get/mark 工具 + /api/study/* 端点）
  { id: 'study-buddy', entry: './study-buddy/server.mjs' },
  // companion-bridge：Polaris Link v1 配对 + 一次性 Ticket + Companion v0.2 兼容层（纯 server 半边）
  { id: 'companion-bridge', entry: './companion-bridge/server.mjs' },
  // locate-map：定位地图（locate_map 工具 + /api/locate/* 配置与瓦片代理；用户自填高德 key）
  { id: 'locate-map', entry: './locate-map/server.mjs' },
];

/** 与前端清单共享 enabled：前端关掉的插件，server 半边也不挂载。
 *  以前 codebuddy-engine 前端停用却无条件挂载 /api/codebuddy/stream，
 *   chat-lite 才能绕过插件生命周期直连它——这条暗通道已随引擎注册化移除。
 *
 *  注意：这里是**构建期默认值**。运行时真实开关由 server/host.mjs 读取
 *  registry.json（plugin-manager 写盘 + build 保留）后经 loadServerParts({ isEnabled })
 *  覆盖——否则「面板禁用 → 服务端端点仍在跑」会一直存在。 */
export const SERVER_PLUGINS = RAW_SERVER_PLUGINS.map((p) => ({ ...p, enabled: isPluginEnabled(p.id) }));

/** 纯函数：把 registry.json 的运行时 enabled 合并到构建期默认值上（供测试与宿主复用）。
 *  registry 里没有的条目（纯服务端插件如 agent-runner）保留默认值。 */
export function mergeRuntimeEnabled(basePlugins, registryPlugins) {
  const runtime = new Map();
  for (const p of registryPlugins ?? []) {
    if (p && typeof p.id === 'string') runtime.set(p.id, p.enabled !== false);
  }
  return basePlugins.map((p) => ({
    ...p,
    enabled: runtime.has(p.id) ? runtime.get(p.id) : p.enabled,
  }));
}


/** 读取运行时插件清单（plugin-manager 写盘、build 保留用户开关）。
 *
 *  放在本文件而不是 server/host.mjs：这是「清单」的职责（前端清单、server 清单、
 *  运行时开关都在 plugins/ 下），宿主只做装配。读不到时返回 null → 用构建期默认值。
 *
 *  dataDir 优先（桌面侧车档）：安装目录可能只读，权威启停状态在 <dataDir>/plugins/registry.json
 *  （plugin-manager 双写的那份）；repo 双份退化为兼容镜像。dataDir 缺省时行为与现状一致。
 */
export function readRuntimePlugins(repoRoot, dataDir) {
  const rels = dataDir
    ? [resolvePath(dataDir, 'plugins', 'registry.json'), resolvePath(repoRoot, 'dist/plugins/registry.json'), resolvePath(repoRoot, 'public/plugins/registry.json')]
    : [resolvePath(repoRoot, 'dist/plugins/registry.json'), resolvePath(repoRoot, 'public/plugins/registry.json')];
  for (const file of rels) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.plugins)) return parsed.plugins;
    } catch { /* 坏文件回退下一份 */ }
  }
  return null;
}

/**
 * 加载清单里的所有 server 模块，返回工厂清单 [{ id, createServerPart }]。
 * 只做「模块可加载 + 导出签名正确」的校验，**不调用工厂**——真实 options 由宿主
 * createHost 注入，每个宿主实例拿到独立中间件。加载失败 fail-fast。
 *
 * importModule / base 可注入，便于测试用桩模块验证 fail-fast 行为。
 */
export async function loadServerParts({ importModule = (p) => import(p), base = import.meta.url, plugins = SERVER_PLUGINS } = {}) {
  const loaded = [];
  for (const { id, entry, enabled } of plugins) {
    if (enabled === false) continue;
    const spec = new URL(entry, base).href;
    const mod = await importModule(spec);
    if (typeof mod.createServerPart !== 'function') {
      throw new Error(`服务端插件 ${id}（${entry}）未导出 createServerPart(options)`);
    }
    loaded.push({ id, createServerPart: mod.createServerPart });
  }
  return loaded;
}
