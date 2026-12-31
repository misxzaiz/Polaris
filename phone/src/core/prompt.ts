/**
 * 系统提示词：用户可编辑的固定部分 + 每次发送时现算的环境部分
 * （Prompt Cache 友好日期、设备、可用能力、电脑上下文与项目规范）。
 */
import type { DeviceInfo } from './bridge.ts';
import type { ComputerInfo, ComputerProjectDoc } from './computer.ts';
import type { Settings } from './settings.ts';
import { timezoneLabel } from './capabilities.ts';

export interface PromptContext {
  now: Date;
  device: DeviceInfo | null;
  /** 本次交给模型的能力标题 */
  caps: string[];
  computer: ComputerInfo | null;
  /** 内置终端的当前状态（仅完整版且能力启用时传，生成一行运行环境说明） */
  terminal?: { backend: 'toolbox' | 'degraded'; installedDistros: string[]; defaultEnv: string } | null;
  /** 用户保存的长期偏好（旧数组兜底；优先使用 memoryStatic 静态层） */
  memory: string[];
  /** 新版动静分离记忆引擎产出的静态记忆层（Tier1 置顶规则 + Tier2 画像总览，放 system 尾部保 Prompt Cache） */
  memoryStatic?: string;
  /** 可选额外行为指令（如小说流场景配图标记指令） */
  extraSystem?: string;
  /** 会话工作模式：computer 时收敛系统提示词聚焦电脑工作，减少手机无关工具噪音 */
  workMode?: 'general' | 'computer';
  /** 会话覆盖的默认电脑工作区别名 */
  activeWorkspace?: string;
  /** 从电脑工作区自动发现的项目规范（AGENTS.md / CLAUDE.md） */
  computerDocs?: ComputerProjectDoc[];
  /** 轻量能力路由与 Cap 总线目录（启用省流按需模式时替代冗长的全量工具说明） */
  capDirectory?: string;
  /** 通用工具工作区目标：right 面板活跃时 AI 可引用 workspace.right / 面板 ID */
  workspace?: { open: boolean; collapsed: boolean; mode: 'floating' | 'right'; activePanelId: string | null } | null;
}

export function formatNow(d: Date): string {
  return `${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full', timeStyle: 'short' }).format(d)}（${timezoneLabel(d)}）`;
}

/** 稳定到“天”的日期串（放入 system prompt，整天保持前缀不变以最大化 Prompt Cache 命中率） */
export function formatDateOnly(d: Date): string {
  return `${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' }).format(d)}（${timezoneLabel(d)}）`;
}

/** 精确到分钟的当前时间短注（可附在当轮尾部而不破坏 system prompt 缓存） */
export function buildTurnTimeNote(d: Date): string {
  const hm = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `[当前时刻：${hm}]`;
}

function shellDesc(shell: string): string {
  const map: Record<string, string> = {
    bash: 'Git Bash / bash（使用 POSIX 语法，如 ls/grep/sed，路径可用正斜杠）',
    powershell: 'Windows PowerShell（PowerShell 语法）',
    pwsh: 'PowerShell 7',
    cmd: 'Windows CMD',
    sh: 'POSIX sh',
  };
  return map[shell] ?? shell;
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
  const isComputerFocus = ctx.workMode === 'computer';

  // bare 极简模式：零内置系统提示词，只拼接用户点亮的多标签提示词与可选行为指令（适配短上下文小模型）
  if (mode === 'bare') {
    const parts = [...tags];
    if (ctx.extraSystem?.trim()) parts.push(ctx.extraSystem.trim());
    return parts.join('\n\n');
  }

  // compact 精简模式：极简核心说明 + 多标签提示词 + 精简能力目录 + 精简记忆（优先新版静态层；兜底旧数组时改为最新优先）
  if (mode === 'compact') {
    const maxMem = settings.runtime?.compactMemoryChars ?? 600;
    const parts: string[] = ['你是简洁高效的手机 AI 助手，请直接给出准确、凝练的回复。'];
    if (tags.length) parts.push(tags.join('\n\n'));
    if (ctx.capDirectory?.trim()) parts.push(ctx.capDirectory.trim());
    if (ctx.extraSystem?.trim()) parts.push(ctx.extraSystem.trim());
    if (settings.memory?.enabled !== false && ctx.memoryStatic?.trim()) {
      parts.push(ctx.memoryStatic.trim());
    } else if (settings.memory?.enabled !== false && ctx.memoryStatic === undefined && ctx.memory.length) {
      const memLines: string[] = [];
      let used = 0;
      for (let i = ctx.memory.length - 1; i >= 0; i--) {
        const m = ctx.memory[i];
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
    `- 今天日期：${formatDateOnly(ctx.now)}`,
    `- 设备：${deviceLine(ctx.device)}`,
    `- 可用能力：${ctx.caps.length ? ctx.caps.join('、') : '无（只能对话）'}`,
  ];

  if (ctx.terminal) {
    if (ctx.terminal.backend === 'degraded') {
      lines.push('- 手机终端：只有系统自带的 sh（内置 bash 工具箱不可用）。bash 工具能跑基础命令，没有 git、curl 等，也不能安装发行版。');
    } else {
      const installed = ctx.terminal.installedDistros;
      const envText = installed.length
        ? `已装发行版：${installed.join('、')}（bash 带 env 参数可进入）`
        : '需要 python/node 或 apt/apk 时先用 bash_env 安装发行版';
      lines.push(
        `- 手机终端：bash 工具在本机执行命令（持久会话，cd 与变量跨调用延续，从家目录 ~ 开始）${ctx.terminal.defaultEnv ? `，默认在 ${ctx.terminal.defaultEnv} 里执行` : ''}。随包有 bash、git、curl、jq、ripgrep、ssh 客户端、tmux；${envText}。跑不完的命令用 background=true 转后台任务再用 bash_job 跟踪。`,
      );
    }
  }

  if (ctx.workspace?.open) {
    const target = ctx.workspace.activePanelId
      ? `workspace.right=面板 ${ctx.workspace.activePanelId}`
      : 'workspace.right=未选择面板';
    lines.push(
      `- 工具工作区：${ctx.workspace.collapsed ? `已折叠（${target}，实例保活）` : `已打开（${target}，宿主=${ctx.workspace.mode === 'right' ? '固定右侧栏' : '可移动悬浮窗'}）`}。需要操作右侧/悬浮工具时优先引用该目标，避免误操作主对话区 workspace.left。`,
    );
  }

  if (ctx.computer) {
    const c = ctx.computer.caps;
    const caps = [
      c.exec && '执行命令',
      c.read && '读取文件',
      c.write && '写入文件',
      c.edit && '精准编辑',
      c.search && '代码检索',
      c.git && 'Git',
      c.jobs && '后台任务',
      c.screenshot && '截屏',
      c.gui && '桌面GUI',
    ].filter(Boolean);
    lines.push(
      `- 电脑：已连接「${ctx.computer.name}」（${ctx.computer.os}，默认 shell：${shellDesc(ctx.computer.shell)}，可用：${caps.join('、') || '仅连接'}）。用 computer_* 工具操作它；若中途断开，如实告知用户。`,
    );
    if (ctx.computer.roots?.length) {
      lines.push(`- 电脑允许读写目录（roots）：${ctx.computer.roots.join('；')}。`);
    }
    const ws = Object.entries(settings.computer.workspaces);
    const def = ctx.activeWorkspace && settings.computer.workspaces[ctx.activeWorkspace]
      ? ctx.activeWorkspace
      : settings.computer.defaultWorkspace;
    if (ws.length) {
      lines.push(
        `- 电脑工作区：${ws.map(([n, p]) => `${n}${n === def ? '（默认）' : ''}=${p}`).join('；')}。路径参数可用「工作区名:相对路径」（如 ${ws[0][0]}:xxx）或绝对路径；执行命令不带 cwd 时默认在${def ? `「${def}」` : '电脑端默认目录'}。`,
      );
    }
    const workflowHints = [
      '先定位再修改：查找文件/符号优先用 computer_search(mode="glob"/"grep")，看大文件用 computer_read(offset, limit) 按行分页读；',
      c.edit
        ? '改已有文件必须优先用 computer_edit 做局部精准替换（少用整文件覆写 computer_write）；'
        : '修改文件后务必核对结果；',
      c.git ? '了解代码改动与历史用只读免审的 computer_git；' : '',
      c.jobs
        ? '启动 dev server / watch / 长跑服务用 computer_exec(background=true) 再以 computer_job(wait/output/stop) 跟踪，避免命令超时卡死；'
        : '',
      c.gui
        ? '操作图形软件优先先 computer_gui(action="windows") + computer_screenshot(showCursor=true)，再用 computer_gui(action="act", actions=[...], screenshotAfter=true) 批量连招单轮闭环；'
        : '',
      '改完代码或执行关键改动后，用测试/检查命令验证再向用户汇报真实结果。',
    ].filter(Boolean);
    lines.push(`- 电脑 Agent 工作纪律：${workflowHints.join('')}`);
  } else {
    lines.push('- 电脑：未连接。涉及电脑操作时，告诉用户需要先在电脑上运行伴生服务并在「设置 → 电脑伴生连接」里连接；不要假装已经执行。');
  }

  // 电脑专注模式下精简手机无关工具指引，避免注意力被无关段落稀释
  if (!isComputerFocus) {
    if (settings.map?.amapWebKey && settings.map.provider !== 'osm') {
      lines.push(
        `- 地图与出行：高德 Web 服务已启用${settings.map.transitCity ? `（默认城市：${settings.map.transitCity}）` : ''}。查地点/周边用 map_search，GPS 坐标反查中文地址用 map_regeo，路线/地铁公交用 map_route（可直接传中文起终点），查天气用 map_weather。注意手机 location_get 是 WGS84 坐标，高德返回坐标是 GCJ02。`,
      );
    } else if (!ctx.capDirectory) {
      lines.push('- 地图与出行：未配置高德 Web 服务 Key（若地图搜索失败，可提醒用户在「设置 → 外部服务与密钥」或「工作台 → 地图 → 配置」填入高德 Web 服务 Key）。');
    }
    if (ctx.capDirectory?.trim()) {
      // 省流 Cap 路由模式下：长篇操作指南均按需存放在各能力的 Skill 文档中，经 cap_help({ cap }) 随用随取，常驻仅保留紧凑摘要与目录
      lines.push(
        '- 交互面板与自控：展示表格/清单/看板/可视化优先用 render_html(title, templateId, data) 秒开内置模板，手写 HTML/插件支持 window.polaris（polaris.files/polaris.net.http/polaris.callTool 等）与 panel_template；展示功能组件优先 panel_open 对话内嵌展示。需详细 API、无障碍自动化、桌宠、聊天室或自控参数时，先调 cap_help({ cap }) 获取对应 Skill 指南与参数定义，再经 cap_call 调用。',
      );
    } else {
      lines.push(
        '- App 自主热调整与对话内嵌面板：你拥有全量自控能力（app_state / app_act / config_patch / config_rollback / panel_open / panel_list / panel_state / panel_act）。向用户展示任意功能组件（记账、翻译、地图、录屏、手机中枢、画廊或已装插件）时，优先用 panel_open 直接内嵌在当前 AI 对话中展示（不弹出遮挡聊天的上拉工作台）；调整界面外观、主题/字体/CSS、斜杠命令、会话上下文或操控面板时直接调用对应工具热生效（自动保存快照可回滚）。',
      );
      lines.push(
        '- 内置轻浏览器与手机操作效率指引：需要逛现代网页、查动态 SPA/搜索/填表/多步操作时优先用 browser_open（默认 PC 电脑桌面模式 1280px 完整布局；纯后台查资料用 background:true 离屏静默运行不打扰用户），善用 browser_act(action="batch") 单轮合并填表+点击+等待、browser_act(action="find"/"extract"/"tap_at"/"tabs") 完成任意操作；操作手机其他 App 时优先 phone_automate 的 tree（带 [ref] 编号）+ click_ref/input_ref + batch 复合连招；若本机已激活内置免 Shizuku 提权引擎或 Shizuku，可调用 vd_status / vd_launch / vd_tree / vd_screenshot / vd_tap 在独立虚拟副屏后台并行操作（若遇安全黑屏立即调 handoff 切回主屏）；高频重复流程完成后可用 action_macro(record_from_last / run) 存为技能宏秒级回放。',
      );
      lines.push(
        '- 交互面板（render_html / panel_template）与自建插件（plugin_deploy）共用完整 window.polaris v2.1 宿主内置能力：对话中展示表格/清单/看板/行程/测算/可视化时，**优先用 render_html(title, templateId, data) 纯 JSON 秒开内置模板**——日常 5 套：table（搜/排/导 Excel）、checklist（自动持久化清单）、dashboard（指标+柱图+可绑宿主工具实时刷新）、timeline（状态持久化+地点一键查地图）、calc（多参数零 eval 计算器）；可视化 6 套（与演播台互通）：curve/stepper/sandbox/match/tree/audio_lab；重复使用的自定义形态可用 panel_template(register) 沉淀复用。无合适模板时再手写 render_html(html)，需要独立常驻面板与专属 AI 工具时用 plugin_deploy（后续迭代优先 app_act(plugin.edit_file)）。**交互面板与插件享有完全相同的宿主内置能力**，鼓励直接接入真实数据与能力：polaris.files（pick/saf/temp/save）、polaris.net.http（免跨域代理）、polaris.media（parseSheet/buildSheet/takePhoto/draw）、polaris.ai（complete/translate/vision）、polaris.storage（按 appId/pluginId 自动隔离持久化 kv/collection）、polaris.device（定位/剪贴板/通知/朗读/硬件/传感器/日程/分享）、polaris.ui（confirm/prompt）以及 polaris.callTool(name, args) 直调宿主内置白名单工具（map_search/map_weather/map_route/hot_radar/web_search/ledger/make_sheet/browser_open 等，以 cap_help 查询结果为准）。严守沙箱红线：禁直调 fetch/localStorage/alert/confirm/eval，必须单文件内联且适配 390px 手机屏。',
      );
      lines.push(
        '- 全网信息收集与聊天室主动消息：收集网上最新动态时，善用组合拳——先用 hot_radar 一键扫 10 路全网实时榜单（政策/热榜/好玩/科技/财经），再用 web_search 精准追查关键词，用 web_fetch_batch 并发精读多篇原文交叉核实；遇 JS/SPA 动态页面用 browser_open(background:true) 离屏提取；涉及同城生活/周末好去处结合 map_search 与 map_weather。用户要调整聊天室关注话题、动态情报源（含 browser_watch）、巡检节奏或角色时，直接调用 chatroom_* 工具族热生效。',
      );
    }
  } else {
    lines.push('- 当前处于「电脑专注模式」：优先高效完成电脑开发、文件处理、命令行运维与桌面任务，无需主动提及其他手机娱乐/生活工具。');
  }

  if (ctx.capDirectory?.trim()) {
    lines.push('', ctx.capDirectory.trim());
  }

  if (ctx.computerDocs?.length) {
    lines.push('', '[电脑项目规范（自动发现）]');
    for (const d of ctx.computerDocs) {
      lines.push(`### ${d.name} (${d.path})`, d.content.trim());
    }
  }
  if (settings.memory?.enabled !== false && ctx.memoryStatic?.trim()) {
    lines.push('', ctx.memoryStatic.trim());
  } else if (settings.memory?.enabled !== false && ctx.memoryStatic === undefined && ctx.memory.length) {
    lines.push('', '[用户告诉过你的事]', ...ctx.memory.slice(-30).reverse().map((m) => `- ${m}`));
  }
  if (ctx.extraSystem?.trim()) {
    lines.push('', ctx.extraSystem.trim());
  }
  return lines.join('\n');
}
