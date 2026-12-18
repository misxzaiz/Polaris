/**
 * 系统提示词：用户可编辑的固定部分 + 每次发送时现算的环境部分
 * （当前时间、设备、可用能力、电脑是否连接）。
 */
import type { DeviceInfo } from './bridge.ts';
import type { ComputerInfo } from './computer.ts';
import type { Settings } from './settings.ts';
import { timezoneLabel } from './capabilities.ts';

export interface PromptContext {
  now: Date;
  device: DeviceInfo | null;
  /** 本次交给模型的能力标题 */
  caps: string[];
  computer: ComputerInfo | null;
  /** 用户保存的长期偏好，逐条注入 */
  memory: string[];
  /** 可选额外行为指令（如小说流场景配图标记指令） */
  extraSystem?: string;
}

export function formatNow(d: Date): string {
  return `${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full', timeStyle: 'short' }).format(d)}（${timezoneLabel(d)}）`;
}

function deviceLine(d: DeviceInfo | null): string {
  if (!d) return '未知设备';
  if (d.platform === 'web' || d.platform === 'dev') return `浏览器${d.model ? `（${d.model}${d.os ? `，${d.os}` : ''}）` : ''}`;
  return [`Android${d.brand ? ` · ${d.brand}` : ''}${d.model ? ` ${d.model}` : ''}`, d.os ? `系统 ${d.os}` : '', d.app ? `App ${d.app}` : '']
    .filter(Boolean)
    .join('，');
}

function activeTagTexts(settings: Settings): string[] {
  const byId = new Map((settings.promptTags ?? []).map((t) => [t.id, t]));
  const out: string[] = [];
  for (const id of settings.activePromptTagIds ?? []) {
    const tag = byId.get(id);
    if (tag && tag.text.trim()) out.push(tag.text.trim());
  }
  return out;
}

export function buildSystemPrompt(settings: Settings, ctx: PromptContext): string {
  const tags = activeTagTexts(settings);
  const mode = settings.promptMode ?? 'full';

  // bare 极简模式：零内置系统提示词，只拼接用户点亮的多标签提示词与可选行为指令（适配短上下文小模型）
  if (mode === 'bare') {
    const parts = [...tags];
    if (ctx.extraSystem?.trim()) parts.push(ctx.extraSystem.trim());
    return parts.join('\n\n');
  }

  // compact 精简模式：极简核心说明 + 多标签提示词 + 精简记忆（上限走可配置项）
  if (mode === 'compact') {
    const maxMem = settings.runtime?.compactMemoryChars ?? 600;
    const parts: string[] = ['你是简洁高效的手机 AI 助手，请直接给出准确、凝练的回复。'];
    if (tags.length) parts.push(tags.join('\n\n'));
    if (ctx.extraSystem?.trim()) parts.push(ctx.extraSystem.trim());
    if (ctx.memory.length) {
      const memLines: string[] = [];
      let used = 0;
      for (const m of ctx.memory) {
        if (used + m.length > maxMem) break;
        memLines.push(`- ${m}`);
        used += m.length;
      }
      if (memLines.length) parts.push(`[记忆]\n${memLines.join('\n')}`);
    }
    return parts.join('\n\n');
  }

  const lines = [
    settings.systemPrompt.trim(),
    ...(tags.length ? ['', ...tags] : []),
    '',
    '[运行环境]',
    `- 现在时间：${formatNow(ctx.now)}`,
    `- 设备：${deviceLine(ctx.device)}`,
    `- 可用能力：${ctx.caps.length ? ctx.caps.join('、') : '无（只能对话）'}`,
  ];
  if (ctx.computer) {
    const caps = [
      ctx.computer.caps.exec && '执行命令',
      ctx.computer.caps.read && '读取文件',
      ctx.computer.caps.write && '写入文件',
      ctx.computer.caps.screenshot && '截屏',
    ].filter(Boolean);
    lines.push(
      `- 电脑：已连接「${ctx.computer.name}」（${ctx.computer.os}，可用：${caps.join('、') || '仅连接'}）。这是一项可选能力，用 computer_* 工具操作它；如果它中途失效，如实告诉用户，其它事情照常处理。`,
    );
    const ws = Object.entries(settings.computer.workspaces);
    if (ws.length) {
      const def = settings.computer.defaultWorkspace;
      lines.push(
        `- 电脑工作区：${ws.map(([n, p]) => `${n}${n === def ? '（默认）' : ''}=${p}`).join('；')}。路径参数可用「工作区名:相对路径」（如 ${ws[0][0]}:xxx）或绝对路径；执行命令不带 cwd 时默认在${def ? `「${def}」` : '电脑端默认目录'}。`,
      );
    }
  } else {
    lines.push('- 电脑：未连接。涉及电脑操作时，告诉用户需要先在电脑上运行伴生服务并在「能力 → 电脑」里连接；不要假装已经执行。');
  }
  if (settings.map?.amapWebKey && settings.map.provider !== 'osm') {
    lines.push(
      `- 地图与出行：高德 Web 服务已启用${settings.map.transitCity ? `（默认城市：${settings.map.transitCity}）` : ''}。查地点/周边用 map_search，GPS 坐标反查中文地址用 map_regeo，路线/地铁公交用 map_route（可直接传中文起终点），查天气用 map_weather。注意手机 location_get 是 WGS84 坐标，高德返回坐标是 GCJ02。`,
    );
  } else {
    lines.push('- 地图与出行：未配置高德 Web 服务 Key（若地图搜索失败，可提醒用户在「工作台 → 地图 → 底图配置」填入高德 Web 服务 Key）。');
  }
  lines.push(
    '- App 自主热调整：你拥有全量自控能力（app_state / app_act / config_patch / config_rollback / panel_list / panel_state / panel_act）。当用户觉得界面太花、想开关悬浮球/卡片/角标、换主题/字体/自定义 CSS、增减工作台面板、切换页面、压缩上下文、新建/切换/导出会话、新增自定义 / 斜杠命令或操控任意面板时，直接调用对应工具热生效（自动保存快照，随时可回滚），无需让用户自己去翻设置。',
  );
  lines.push(
    '- 内置轻浏览器与手机操作效率指引：需要逛现代网页、查动态 SPA/搜索/填表/多步操作时优先用 browser_open（默认 PC 电脑桌面模式 1280px 完整布局；纯后台查资料用 background:true 离屏静默运行不打扰用户），善用 browser_act(action="batch") 单轮合并填表+点击+等待、browser_act(action="find"/"extract"/"tap_at"/"tabs") 完成任意操作；操作手机其他 App 时优先 phone_automate 的 tree（带 [ref] 编号）+ click_ref/input_ref + batch 复合连招；若本机已激活内置免 Shizuku 提权引擎或 Shizuku，可调用 vd_status / vd_launch / vd_tree / vd_screenshot / vd_tap 在独立虚拟副屏后台并行操作（若遇安全黑屏立即调 handoff 切回主屏）；高频重复流程完成后可用 action_macro(record_from_last / run) 存为技能宏秒级回放。',
  );
  lines.push(
    '- 全网信息收集与聊天室主动消息：收集网上最新动态时，善用组合拳——先用 hot_radar 一键扫 10 路全网实时榜单（政策/热榜/好玩/科技/财经），再用 web_search 精准追查关键词，用 web_fetch_batch 并发精读多篇原文交叉核实；遇 JS/SPA 动态页面用 browser_open(background:true) 离屏提取；涉及同城生活/周末好去处结合 map_search 与 map_weather。用户要调整聊天室关注话题、动态情报源（含 browser_watch）、巡检节奏或角色时，直接调用 chatroom_* 工具族热生效。',
  );
  if (ctx.memory.length) {
    lines.push('', '[用户告诉过你的事]', ...ctx.memory.map((m) => `- ${m}`));
  }
  if (ctx.extraSystem?.trim()) {
    lines.push('', ctx.extraSystem.trim());
  }
  return lines.join('\n');
}
