/**
 * Cap 总线与 Skill 渐进式披露引擎（Phone 端统一能力路由）。
 *
 * 设计目标（参考桌面端 RouterBus + cap.help / cap.dispatch，并融合渐进式 Skill）：
 * 1. 能力三态暴露：
 *    - direct（直接集成）：工具 Schema 直接放进每轮 tools[]，零发现往返、保留流式参数预览；
 *    - cap（按需调用）：不占常驻 tools[]，仅在系统提示词保留 1 行索引，通过 cap_help 查 Skill+Schema、cap_call 统一调用；
 *    - off（关闭）：目录不可见、cap_help 不露出、cap_call 拒绝执行。
 * 2. 固定元工具保 Prompt Cache：每轮 tools[] 仅由「直出核心集 + cap_help + cap_call」组成，
 *    会话中按需查询不会动态修改 tools[]，避免击穿 Anthropic/OpenAI/DeepSeek Prompt Cache 前缀。
 * 3. 支持通过 cap_call 调用一切已启用能力（内置能力 + 电脑伴生 + 外部插件），
 *    并通过 resolveCapToolCall 下沉到 loop.ts 原生分派层，完整保留审批门、串并行调度、卡片渲染与重复护栏。
 */
import type { CapStatus, Capability } from './capabilities.ts';
import { isComputerToolSupported } from './capabilities.ts';
import type { ComputerInfo } from './computer.ts';
import { parseArgs, toToolSpec, type ToolDef } from './loop.ts';
import type { ToolCall } from './types.ts';
import type { CapExposure, Settings } from './settings.ts';

export type { CapExposure };

export const CAP_HELP_TOOL_NAME = 'cap_help';
export const CAP_CALL_TOOL_NAME = 'cap_call';

/** 一般对话默认直接集成（direct）的高频/强流式耦合能力 */
export const DEFAULT_DIRECT_CAP_IDS: ReadonlySet<string> = new Set([
  'web',
  'interactive',
  'html_preview',
  'time',
  'location',
  'temp_files',
  'vision',
  'gallery',
]);

/** compact 精简模式下默认直出的超轻核心能力（常驻仅 ~2K tokens） */
export const COMPACT_DIRECT_CAP_IDS: ReadonlySet<string> = new Set([
  'web',
  'time',
]);

export interface CapExposureContext {
  workMode?: 'general' | 'computer';
  studyActive?: boolean;
  /** 是否忽略 promptMode='compact' 裁剪（用于设置页展示用户配置态） */
  forSettingsUi?: boolean;
}

/**
 * 解析单项能力的生效暴露模式：
 * - 兼容旧版 settings.caps[id] === false（优先级最高，确保历史禁用配置 100% 生效）
 * - 次优先 settings.capExposure[id]（用户显式三态配置）
 * - 否则回落 DEFAULT_DIRECT_CAP_IDS（高频核心 direct，其余低频与外部插件默认 cap）
 * - 最后按场景（电脑专注 / 演播台 / compact 精简模式）做不突破 off 的自动调整
 */
export function resolveCapExposure(
  settings: Pick<Settings, 'caps' | 'capExposure' | 'promptMode'>,
  capId: string,
  ctx: CapExposureContext = {},
): CapExposure {
  if (settings.caps?.[capId] === false) return 'off';
  const explicit = settings.capExposure?.[capId];
  if (explicit === 'off') return 'off';

  let mode: CapExposure =
    explicit === 'direct' || explicit === 'cap'
      ? explicit
      : DEFAULT_DIRECT_CAP_IDS.has(capId)
        ? 'direct'
        : 'cap';

  if (ctx.forSettingsUi) return mode;

  // 场景自动临时提升（绝不突破 off）
  if (ctx.workMode === 'computer' && capId === 'computer') {
    mode = 'direct';
  }
  if (ctx.studyActive && capId === 'study') {
    mode = 'direct';
  }

  // compact 精简模式：仅保留超轻核心集直出，其余全部折叠进 cap（按需仍可调用）
  if (settings.promptMode === 'compact' && mode === 'direct') {
    const keepInCompact =
      COMPACT_DIRECT_CAP_IDS.has(capId) ||
      (ctx.workMode === 'computer' && capId === 'computer') ||
      (ctx.studyActive && capId === 'study');
    if (!keepInCompact) mode = 'cap';
  }

  return mode;
}

/** 估算某项能力全部工具 Schema 的字符数与保守 Token 数 */
export function estimateCapSchemaCost(cap: Pick<Capability, 'tools'>, tokPerChar = 0.45): { chars: number; tokens: number } {
  if (!cap.tools.length) return { chars: 0, tokens: 0 };
  const chars = JSON.stringify(cap.tools.map(toToolSpec)).length;
  return { chars, tokens: Math.ceil(chars * tokPerChar) };
}

/** 各领域的渐进式 Skill 操作指南（仅在模型调用 cap_help 时按需加载，不占常驻系统提示词） */
export const CAP_SKILLS: Record<string, string> = {
  self_ops: [
    '【AI 自主控制与记忆 Skill】',
    '- 记忆管理：优先使用新版 memory_save / memory_recall / memory_update / memory_forget 与 session_search；旧版 memory_list/add/remove 仅做兼容。',
    '- 热改设置：先 config_get 核对当前值再 config_patch（自动保留快照，可 config_rollback 回滚）；切换模型用 model_list / model_select / model_update_caps。',
    '- 界面与面板：panel_open 直接在对话中内嵌展示功能面板（避免强弹工作台打断对话）；panel_list / panel_state / panel_act 可操控任意内置或插件面板；app_state / app_act 控制主题、悬浮球、会话管理与插件文件热编辑（plugin.edit_file）。',
    '- 热部署插件：需要独立常驻面板与专属 AI 工具时用 plugin_deploy，后续小改优先 app_act(plugin.edit_file)。',
  ].join('\n'),
  html_preview: [
    '【HTML 交互面板与模板 Skill】',
    '- 展示表格/清单/看板/行程/测算/可视化时，优先用 render_html(title, templateId, data) 纯 JSON 秒开内置模板：',
    '  · 日常 5 套：table（搜/排/导 Excel）、checklist（自动持久化）、dashboard（指标+柱图+可绑宿主工具刷新）、timeline（状态持久化+地图联动）、calc（多参数零 eval 计算器）；',
    '  · 可视化 6 套：curve / stepper / sandbox / match / tree / audio_lab；',
    '  · 自定义复用模板用 panel_template(register) 沉淀。',
    '- 手写 HTML 享完整 window.polaris v2.1 宿主能力：polaris.files（pick/saf/temp/save）、polaris.net.http（免跨域代理）、polaris.media（parseSheet/buildSheet/takePhoto/draw）、polaris.ai（complete/translate/vision）、polaris.storage（kv/collection）、polaris.device、polaris.ui（confirm/prompt）、polaris.callTool(name, args)。',
    '- 沙箱红线：禁直调 fetch/localStorage/alert/confirm/eval，必须单文件内联且适配 390px 手机屏。',
  ].join('\n'),
  phone_control: [
    '【手机控制中枢与宏录制 Skill】',
    '- 操作手机其他 App 优先 phone_automate 的 tree（带 [ref] 编号）+ click_ref/input_ref + batch 复合连招，减少来回轮次。',
    '- 硬件/日程/传感器/通知/本机 SAF 文件分别走 phone_hardware / phone_schedule / phone_sensors / phone_notifications / phone_files。',
    '- 若本机已激活免 Shizuku 提权或 Shizuku，可用虚拟副屏后台并行操作；遇安全黑屏立即 handoff 切回主屏。',
    '- 高频重复流程完成后可用 action_macro(record_from_last / run) 存为技能宏秒级回放。',
  ].join('\n'),
  browser: [
    '【内置轻量浏览器 Skill】',
    '- 逛现代动态 SPA、填表或多步操作用 browser_open（默认 PC 1280px 布局；后台查资料传 background:true 离屏静默运行）。',
    '- 读取页面结构用 browser_inspect，交互善用 browser_act(action="batch") 单轮合并填表+点击+等待，或 find/extract/tap_at/tabs。',
  ].join('\n'),
  pet: [
    '【桌宠工坊 Skill】',
    '- 顺序：先 pet_character 查看/新建角色，再按需调整 pet_part（部位）、pet_rig（骨骼）、pet_motion（动作帧）与 pet_behavior（行为规则）。',
    '- 修改前先读当前角色配置，避免覆盖用户已定制部位。',
  ].join('\n'),
  chatroom: [
    '【聊天室与主动消息 Skill】',
    '- 调整关注话题、情报源（含 browser_watch）、巡检节奏、成员角色分别用 chatroom_topic / chatroom_source / chatroom_schedule / chatroom_member；发消息用 chatroom_post，核查记录用 chatroom_audit。',
  ].join('\n'),
  map: [
    '【地图与出行 Skill】',
    '- 查地点/周边用 map_search，GPS 坐标反查中文地址用 map_regeo，路线/公交地铁用 map_route（支持中文起终点），查天气用 map_weather，地图可视化展示用 map_show。',
    '- 坐标差异：手机 location_get 为 WGS84，高德接口使用 GCJ02。',
  ].join('\n'),
  media: [
    '【富媒体与 Excel 推送 Skill】',
    '- 生成可交互 .xlsx/.csv 表格用 make_sheet；向对话推送图片/PDF/代码/压缩包卡片用 push_media，推送语音卡用 send_voice，推送视频用 push_video。',
  ].join('\n'),
  ledger: [
    '【日常记账 Skill】',
    '- 纯本地收支记账、月度统计、预算提醒与 CSV 导出均由单一工具 ledger 通过 action 参数完成。',
  ].join('\n'),
  study: [
    '【共视互动演播台 Skill】',
    '- 用 study_stage 推送或切换互动画面，study_control 控制播放/步骤，study_template 管理自定义演播模板。',
  ].join('\n'),
  computer: [
    '【电脑伴生 Agent Skill】',
    '- 先定位再修改：查找用 computer_search(mode="glob"/"grep")，看大文件用 computer_read(offset, limit) 分页读。',
    '- 改已有文件优先 computer_edit 局部替换，少用整文件 computer_write；Git 状态/历史用只读免审的 computer_git。',
    '- 长跑服务（dev server / watch）用 computer_exec(background=true) + computer_job(wait/output/stop)。',
    '- 图形界面操作先 computer_gui(action="windows") + computer_screenshot(showCursor=true)，再批量 computer_gui(action="act", actions=[...], screenshotAfter=true)。',
  ].join('\n'),
  web: [
    '【联网搜索与全网情报 Skill】',
    '- 查全网最新动态先 hot_radar 扫实时榜单，再用 web_search 精准追查关键词，最后用 web_fetch_batch 并发精读多篇原文交叉核实。',
  ].join('\n'),
  terminal: [
    '【本机 bash 环境 Skill】',
    '- bash 在本对话的专属持久会话里执行：cd、export、函数定义跨调用延续，工作目录从家目录 ~ 开始。先 pwd / ls 确认位置再操作；失败时分析原因再改，不要原样重复。',
    '- 命令的标准输入默认是空的，不会挂住：要喂数据用 stdin 参数；交互式程序（vim、top）不要经 bash 跑，提示用户在「终端」面板里操作。',
    '- 跑不完的命令（编译、下载、dev server）用 background=true 转后台任务，再用 bash_job(output / wait / stop) 跟踪。',
    '- 随包工具箱只有命令行工具（bash、git、curl、jq、ripgrep、ssh 客户端、tmux）。需要 python、node 等时：bash_env(action="install", distro="alpine"|"ubuntu") → bash 带 env 参数在发行版里执行 → apk add / apt-get install 装软件；手机家目录挂在发行版的 /mnt/polaris。',
    '- 环境以应用自己的 uid 运行：家目录 ~ 随便读写；共享存储只有媒体类公开目录；看不到其他应用的数据。删改前先看清目录，破坏性命令会请求用户确认。',
  ].join('\n'),
};

/** 简单 0~1 参工具的极简签名提示，允许模型在目录中一眼识别并跳过 cap_help 直接 cap_call */
const TRIVIAL_TOOL_SIGNATURES: Record<string, string> = {
  time_now: 'time_now()',
  location_get: 'location_get()',
  clipboard_read: 'clipboard_read()',
  clipboard_write: 'clipboard_write({text})',
  device_info: 'device_info()',
  vibrate: 'vibrate({ms?})',
  open_url: 'open_url({url})',
  notify: 'notify({title, text})',
  speak: 'speak({text})',
};

/** 把 JSON Schema 压缩成高密度可读参数摘要（节省 ~60% token，保留字段名/类型/必填/枚举/说明） */
export function formatToolSchemaCompact(tool: ToolDef, includeRawJson = false): string {
  const flags: string[] = [];
  if (tool.mutating) flags.push('变更');
  if (tool.risk) flags.push(`risk:${tool.risk}`);
  const header = `### ${tool.name}（${tool.label}${flags.length ? ` · ${flags.join('/')}` : ''}）`;
  const desc = (tool.description || '').trim();
  const params = tool.parameters as {
    properties?: Record<string, { type?: string; description?: string; enum?: unknown[]; items?: { type?: string } }>;
    required?: string[];
  };
  const props = params?.properties ?? {};
  const reqSet = new Set(Array.isArray(params?.required) ? params.required : []);
  const propKeys = Object.keys(props);

  const lines: string[] = [header];
  if (desc) lines.push(desc);
  if (propKeys.length === 0) {
    lines.push('参数：无（传 `{}`）');
  } else {
    lines.push('参数：');
    for (const k of propKeys) {
      const p = props[k] ?? {};
      const typeStr = p.type === 'array' && p.items?.type ? `${p.items.type}[]` : p.type || 'any';
      const enumStr = Array.isArray(p.enum) && p.enum.length ? ` 枚举[${p.enum.map(String).join('|')}]` : '';
      const reqMark = reqSet.has(k) ? '必填' : '可选';
      const pDesc = p.description ? ` — ${p.description}` : '';
      lines.push(`- ${k} (${typeStr}, ${reqMark}${enumStr})${pDesc}`);
    }
  }
  if (includeRawJson && propKeys.length > 0) {
    lines.push(`完整 JSON Schema: ${JSON.stringify(tool.parameters)}`);
  }
  return lines.join('\n');
}

export interface CapRouterContext {
  caps: Capability[];
  capStatus: Record<string, CapStatus>;
  settings: Settings;
  vision: boolean;
  toolsAllowed: boolean;
  workMode: 'general' | 'computer';
  studyActive?: boolean;
  /** 外部插件附加的 Skill 说明（pluginId -> skill text） */
  pluginSkills?: Record<string, string>;
}

/** 过滤某项能力在当前设备/电脑权限下实际可执行的工具集 */
export function filterSupportedCapTools(
  cap: Capability,
  compCaps: ComputerInfo['caps'] | undefined,
  vision: boolean,
): ToolDef[] {
  return cap.tools.filter((t) => isComputerToolSupported(t.name, compCaps, vision));
}

/**
 * 构建发送给模型的轻量「能力与 Cap 总线索引」（替代冗长系统提示词段落）。
 * 仅列已启用且未关闭的能力，每项一行；直出与按需清晰标注。
 */
export function buildCapDirectoryPrompt(ctx: CapRouterContext): string {
  if (ctx.settings.promptMode === 'bare' || !ctx.toolsAllowed) return '';
  const compCaps = ctx.capStatus.computer?.info?.caps;
  const directLines: string[] = [];
  const capLines: string[] = [];

  for (const cap of ctx.caps) {
    if (ctx.capStatus[cap.id]?.available === false) continue;
    const exposure = resolveCapExposure(ctx.settings, cap.id, {
      workMode: ctx.workMode,
      studyActive: ctx.studyActive,
    });
    if (exposure === 'off') continue;
    const tools = filterSupportedCapTools(cap, compCaps, ctx.vision);
    if (!tools.length) continue;

    if (exposure === 'direct') {
      directLines.push(`- ${cap.id}（${cap.title}）: ${tools.map((t) => t.name).join(', ')}`);
    } else {
      const toolPreview = tools
        .slice(0, 6)
        .map((t) => TRIVIAL_TOOL_SIGNATURES[t.name] ?? t.name)
        .join(', ');
      const more = tools.length > 6 ? ` 等${tools.length}项` : '';
      const shortDesc = (cap.desc || '').replace(/\s+/g, ' ').slice(0, 42);
      capLines.push(`- ${cap.id}（${cap.title}）: ${shortDesc}〔${toolPreview}${more}〕`);
    }
  }

  if (!directLines.length && !capLines.length) return '';

  const out: string[] = [
    '[能力路由与 Cap 总线（省流模式）]',
    '- [直出] 工具已直接提供参数定义，可直接调用；',
    '- [按需 Cap] 能力平时仅列目录以加速响应。需要时先调 cap_help({cap}) 或 cap_help({query}) 获取 Skill 操作指南与参数定义，再用 cap_call({tool, args}) 调用（简单签名如 clipboard_read() 可直接 cap_call）。cap_call 也可调用任意已启用能力（含直出能力与插件）。',
  ];
  if (directLines.length) {
    out.push('已直出能力：', ...directLines);
  }
  if (capLines.length) {
    out.push('按需 Cap 能力（经 cap_help / cap_call 使用）：', ...capLines);
  }
  return out.join('\n');
}

/** 计算本轮直接暴露给模型的工具列表：直出能力工具 + 固定 cap_help / cap_call 元工具 */
export function buildActiveModelTools(ctx: CapRouterContext): ToolDef[] {
  if (ctx.settings.promptMode === 'bare' || !ctx.toolsAllowed) return [];
  const compCaps = ctx.capStatus.computer?.info?.caps;
  const directTools: ToolDef[] = [];
  let hasAnyEnabledCap = false;

  for (const cap of ctx.caps) {
    if (ctx.capStatus[cap.id]?.available === false) continue;
    const exposure = resolveCapExposure(ctx.settings, cap.id, {
      workMode: ctx.workMode,
      studyActive: ctx.studyActive,
    });
    if (exposure === 'off') continue;
    const tools = filterSupportedCapTools(cap, compCaps, ctx.vision);
    if (!tools.length) continue;
    hasAnyEnabledCap = true;
    if (exposure === 'direct') {
      directTools.push(...tools);
    }
  }

  if (!hasAnyEnabledCap) return [];
  return [...directTools, ...buildCapMetaTools(ctx)];
}

/** 构造两个固定 Cap 元工具：cap_help（查轻量目录/Skill/Schema）与 cap_call（调用一切已启用能力） */
export function buildCapMetaTools(ctx: CapRouterContext): ToolDef[] {
  const compCaps = ctx.capStatus.computer?.info?.caps;

  const capHelp: ToolDef = {
    name: CAP_HELP_TOOL_NAME,
    label: '查询能力指南',
    capability: 'cap',
    risk: 'read',
    repeatable: true,
    description:
      '按需查询任意能力（含内置能力、电脑工具与插件）的 Skill 操作指南与工具参数定义。不传参数返回轻量能力目录；传 cap 查整个领域指南与下属工具；传 tool 查单工具详细 Schema；传 query 按关键词检索。',
    parameters: {
      type: 'object',
      properties: {
        cap: { type: 'string', description: '能力 ID（如 pet / phone_control / self_ops / map / browser / ledger / chatroom / study / media / computer 或插件 ID）' },
        tool: { type: 'string', description: '精确工具名（如 map_route / phone_automate / config_patch），返回完整参数定义' },
        query: { type: 'string', description: '按中文/英文关键词搜索相关能力与工具（如 "记账"、"闹钟"、"主题"、"浏览器"）' },
      },
    },
    summary: (args) => {
      if (args.tool) return `查看工具 ${String(args.tool)}`;
      if (args.cap) return `查看能力 ${String(args.cap)}`;
      if (args.query) return `检索能力「${String(args.query)}」`;
      return '列出可用能力目录';
    },
    run: async (args) => {
      const capArg = typeof args.cap === 'string' ? args.cap.trim() : '';
      const toolArg = typeof args.tool === 'string' ? args.tool.trim() : '';
      const queryArg = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';

      const availableCaps = ctx.caps
        .map((c) => {
          const exposure = resolveCapExposure(ctx.settings, c.id, {
            workMode: ctx.workMode,
            studyActive: ctx.studyActive,
          });
          const status = ctx.capStatus[c.id];
          const tools = filterSupportedCapTools(c, compCaps, ctx.vision);
          return { cap: c, exposure, status, tools };
        })
        .filter((x) => x.exposure !== 'off');

      // 1) 查单个工具完整定义
      if (toolArg) {
        for (const item of availableCaps) {
          const found = item.tools.find((t) => t.name === toolArg);
          if (!found) continue;
          const statusNote = item.status?.available === false ? `\n当前状态：不可用（${item.status.detail || '未就绪'}）` : '';
          const skill = CAP_SKILLS[item.cap.id] || ctx.pluginSkills?.[item.cap.id] || '';
          const parts = [
            `所属能力：${item.cap.id}（${item.cap.title}，模式：${item.exposure === 'direct' ? '直出' : '按需 Cap'}）${statusNote}`,
            formatToolSchemaCompact(found, true),
            ...(skill ? ['', skill] : []),
            `\n调用方式：cap_call({ tool: "${found.name}", args: { ... } })${item.exposure === 'direct' ? `（或直接调用 ${found.name}）` : ''}`,
          ];
          return parts.join('\n');
        }
        return `未找到已启用的工具「${toolArg}」。可调用 cap_help({ query: "${toolArg}" }) 搜索相似工具，或 cap_help({}) 查看全部能力目录。`;
      }

      // 2) 查整个能力的 Skill + 下属工具参数摘要
      if (capArg) {
        const hit = availableCaps.find(
          (x) => x.cap.id.toLowerCase() === capArg.toLowerCase() || x.cap.title.toLowerCase() === capArg.toLowerCase(),
        );
        if (!hit) {
          const disabledHit = ctx.caps.find((c) => c.id.toLowerCase() === capArg.toLowerCase());
          if (disabledHit) {
            return `能力「${disabledHit.title}」(${disabledHit.id}) 当前已在设置中关闭（off），无法调用。如需使用请告知用户在「设置 → AI 能力开关」中开启。`;
          }
          const ids = availableCaps.map((x) => x.cap.id).join(', ');
          return `未找到能力「${capArg}」。当前已启用的能力 ID：${ids}`;
        }
        const statusLine = hit.status?.available === false
          ? `状态：当前不可用（${hit.status.detail || '未就绪'}）`
          : `状态：可用（模式：${hit.exposure === 'direct' ? '直出' : '按需 Cap'}）`;
        const skill = CAP_SKILLS[hit.cap.id] || ctx.pluginSkills?.[hit.cap.id] || '';
        const lines: string[] = [
          `# 能力：${hit.cap.title} (${hit.cap.id})`,
          `${hit.cap.desc}`,
          statusLine,
        ];
        if (skill) lines.push('', skill);
        if (hit.tools.length) {
          lines.push('', `## 工具列表（共 ${hit.tools.length} 项，均可用 cap_call({ tool, args }) 调用）`);
          for (const t of hit.tools) {
            lines.push('', formatToolSchemaCompact(t, false));
          }
        } else {
          lines.push('', '（该能力当前无可调用工具）');
        }
        return lines.join('\n');
      }

      // 3) 关键词检索：按空白切词，任一词命中即算匹配（模型常把多个词拼成一句 query，整串 includes 会全部落空）
      if (queryArg) {
        const keywords = queryArg.split(/[\s,，、;；/]+/).filter(Boolean);
        const hitAll = (text: string) => {
          const lower = text.toLowerCase();
          return keywords.some((k) => lower.includes(k));
        };
        const matched: Array<{ cap: Capability; exposure: CapExposure; status?: CapStatus; tool: ToolDef }> = [];
        for (const item of availableCaps) {
          const capMatch = hitAll(item.cap.id) || hitAll(item.cap.title) || hitAll(item.cap.desc || '');
          for (const t of item.tools) {
            const toolMatch = capMatch || hitAll(t.name) || hitAll(t.label) || hitAll(t.description);
            if (toolMatch) {
              matched.push({ cap: item.cap, exposure: item.exposure, status: item.status, tool: t });
            }
          }
        }
        if (!matched.length) {
          return `未搜索到与「${queryArg}」匹配的工具。请调用 cap_help({}) 查看全部能力目录。`;
        }
        const top = matched.slice(0, 12);
        const lines = [
          `共匹配 ${matched.length} 项工具${matched.length > top.length ? `（展示前 ${top.length} 项，可用 cap_help({ cap }) 查完整领域）` : ''}：`,
        ];
        for (const m of top) {
          const availTag = m.status?.available === false ? ' [当前不可用]' : '';
          lines.push('', `[${m.cap.id} · ${m.exposure === 'direct' ? '直出' : 'Cap'}${availTag}]`, formatToolSchemaCompact(m.tool, false));
        }
        return lines.join('\n');
      }

      // 4) 无参：只返回轻量目录（绝不一次性倾倒全部工具 Schema）
      const lines = [
        `当前已启用 ${availableCaps.length} 项能力（用 cap_help({ cap }) 查某项的 Skill 指南与参数，用 cap_call({ tool, args }) 执行）：`,
      ];
      for (const item of availableCaps) {
        const modeTag = item.exposure === 'direct' ? '直出' : 'Cap';
        const availTag = item.status?.available === false ? ` · 不可用:${item.status.detail || ''}` : '';
        const names = item.tools.map((t) => t.name).join(', ');
        lines.push(`- ${item.cap.id}（${item.cap.title}）[${modeTag}${availTag}]：${item.cap.desc} | 工具: ${names || '无'}`);
      }
      return lines.join('\n');
    },
  };

  const capCall: ToolDef = {
    name: CAP_CALL_TOOL_NAME,
    label: '调用能力',
    capability: 'cap',
    risk: 'read',
    description:
      '通过统一 Cap 总线调用任意已启用的工具（含所有按需 Cap 能力、直出能力、电脑工具与已装插件）。不确定参数时请先调用 cap_help({ cap }) 或 cap_help({ tool })。',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: '要调用的目标工具名（如 map_weather / ledger / phone_automate / config_patch / browser_open）' },
        args: { type: 'object', description: '传给目标工具的参数对象（JSON 对象，缺省为 {}）' },
        cap: { type: 'string', description: '可选：目标所属能力 ID，用于辅助定位与错误提示' },
      },
      required: ['tool'],
    },
    summary: (args) => (args.tool ? `调用 ${String(args.tool)}` : '调用能力'),
    // 正常执行期由 loop.ts 通过 resolveToolCall 提前解包，此处兜底仅用于直接单测调用
    run: async (args, runCtx) => {
      const resolved = resolveCapToolCall(
        { id: runCtx?.callId ?? 'cap_direct', name: CAP_CALL_TOOL_NAME, argsText: JSON.stringify(args) },
        ctx,
      );
      if (!resolved) throw new Error('无效的 cap_call 调用');
      if (!resolved.ok) throw new Error(resolved.error);
      return await resolved.tool.run(resolved.args, runCtx);
    },
  };

  return [capHelp, capCall];
}

export type ResolvedToolCallResult =
  | {
      ok: true;
      tool: ToolDef;
      args: Record<string, unknown>;
      argsText: string;
      capId: string;
      viaCap: true;
    }
  | {
      ok: false;
      error: string;
      displayName?: string;
    };

/**
 * 在 runAgentLoop 调度前解包 cap_call：
 * - 让目标工具的 mutating / risk / needsApproval / repeatWindowMs / ToolCard 图标与卡片渲染全部 100% 生效；
 * - 目标能力被关闭或不可用时直接返回清晰错误，不绕过任何门禁；
 * - 缺少必填参数时附带目标工具精简 Schema，帮助模型单步自愈。
 */
export function resolveCapToolCall(call: ToolCall, ctx: CapRouterContext): ResolvedToolCallResult | null {
  if (call.name !== CAP_CALL_TOOL_NAME) return null;
  const outer = parseArgs(call.argsText);
  if (!outer) {
    return { ok: false, error: 'cap_call 的参数不是合法 JSON，请传入 { "tool": "工具名", "args": { ... } }。' };
  }
  const targetName = typeof outer.tool === 'string' ? outer.tool.trim() : '';
  if (!targetName) {
    return { ok: false, error: 'cap_call 缺少必填字段 tool（目标工具名）。可先调用 cap_help({}) 查看能力目录。' };
  }
  if (targetName === CAP_CALL_TOOL_NAME || targetName === CAP_HELP_TOOL_NAME) {
    return { ok: false, error: `不能在 cap_call 内递归调用 ${targetName}，请直接调用它。`, displayName: targetName };
  }

  let targetArgs: Record<string, unknown> = {};
  if (outer.args !== undefined && outer.args !== null) {
    if (typeof outer.args === 'string') {
      const parsedStr = parseArgs(outer.args);
      if (!parsedStr) {
        return {
          ok: false,
          error: `cap_call 传给 ${targetName} 的 args 字符串不是合法 JSON 对象。`,
          displayName: targetName,
        };
      }
      targetArgs = parsedStr;
    } else if (typeof outer.args === 'object' && !Array.isArray(outer.args)) {
      targetArgs = outer.args as Record<string, unknown>;
    } else {
      return {
        ok: false,
        error: `cap_call 传给 ${targetName} 的 args 必须是 JSON 对象。`,
        displayName: targetName,
      };
    }
  }

  const compCaps = ctx.capStatus.computer?.info?.caps;
  for (const cap of ctx.caps) {
    const rawTool = cap.tools.find((t) => t.name === targetName);
    if (!rawTool) continue;

    const exposure = resolveCapExposure(ctx.settings, cap.id, {
      workMode: ctx.workMode,
      studyActive: ctx.studyActive,
    });
    if (exposure === 'off') {
      return {
        ok: false,
        error: `能力「${cap.title}」(${cap.id}) 已在设置中关闭，无法调用 ${targetName}。请告知用户在「设置 → AI 能力开关」中开启。`,
        displayName: targetName,
      };
    }
    const status = ctx.capStatus[cap.id];
    if (status?.available === false) {
      return {
        ok: false,
        error: `能力「${cap.title}」当前不可用（${status.detail || status.reason || '未就绪'}），无法调用 ${targetName}。`,
        displayName: targetName,
      };
    }
    if (!isComputerToolSupported(rawTool.name, compCaps, ctx.vision)) {
      return {
        ok: false,
        error: `当前电脑连接或模型能力不支持工具 ${targetName}。`,
        displayName: targetName,
      };
    }

    // 校验顶层必填字段：缺失时附带该工具精简 Schema 辅助单步自愈
    const required = Array.isArray((rawTool.parameters as { required?: unknown }).required)
      ? ((rawTool.parameters as { required: string[] }).required)
      : [];
    const missing = required.filter((k) => targetArgs[k] === undefined || targetArgs[k] === null);
    if (missing.length > 0) {
      return {
        ok: false,
        error: `调用 ${targetName} 缺少必填参数：${missing.join('、')}。\n请按以下定义补齐后重新调用：\n${formatToolSchemaCompact(rawTool, false)}`,
        displayName: targetName,
      };
    }

    return {
      ok: true,
      tool: rawTool,
      args: targetArgs,
      argsText: JSON.stringify(targetArgs),
      capId: cap.id,
      viaCap: true,
    };
  }

  const capHint = typeof outer.cap === 'string' && outer.cap.trim() ? `，可调用 cap_help({ cap: "${outer.cap.trim()}" }) 核对工具名` : '';
  return {
    ok: false,
    error: `未找到名为「${targetName}」的工具${capHint}，或调用 cap_help({ query: "${targetName}" }) 搜索。`,
    displayName: targetName,
  };
}
