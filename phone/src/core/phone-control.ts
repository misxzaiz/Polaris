/**
 * 手机原生控制中枢纯逻辑引擎（v3.0）：
 * - 零 DOM 依赖，既供 PhoneControlPanel 可视化面板驱动，也直接跑 node:test 单测；
 * - 涵盖：震动波形预设、音高转十二平均律音名/音分、指南针 16 方位解析、
 *   通知智能解析（验证码 + 微信/支付宝/银行收付款账单自动识别）、NFC 触发规则、
 *   后台保活与自动记账偏好，以及 7 个高聚合 AI 工具。
 */
import type { NativeBridge } from './bridge.ts';
import type { ToolDef, ToolOutput } from './loop.ts';

export const PHONE_CTRL_NS = 'phone-control';
export const PREFS_KEY = 'prefs';
export const NFC_RULES_KEY = 'nfc_rules';

export interface PhoneControlPrefs {
  /** 开启后，AI 对话或长任务运行时自动拉起 Android 前台保活服务，切后台不断流 */
  bgKeepAlive: boolean;
  /** 后台任务完成时自动弹系统通知并震动提醒 */
  bgDoneNotify: boolean;
  /** 自动把通知栏识别到的微信/支付宝收付款入账到日常记账本 */
  autoLedgerFromNotif: boolean;
  /** 开启后且本机 Shizuku 已授权时，跨 App 操机优先使用独立虚拟副屏（主屏不抢焦点） */
  virtualDisplayBg: boolean;
  /** 普通纯对话切后台时是否自动弹出悬浮小圆球（默认关：仅跨 App 操机或手动用悬浮球发起时显示） */
  bgAutoOverlay: boolean;
}

export const DEFAULT_PHONE_PREFS: PhoneControlPrefs = {
  bgKeepAlive: true,
  bgDoneNotify: true,
  autoLedgerFromNotif: false,
  virtualDisplayBg: false,
  bgAutoOverlay: false,
};

export interface VibratePreset {
  id: string;
  label: string;
  desc: string;
  pattern: number[];
}

export const VIBRATE_PRESETS: VibratePreset[] = [
  { id: 'tap', label: '轻点', desc: '干脆短震', pattern: [0, 60] },
  { id: 'double', label: '双震', desc: '确认提示', pattern: [0, 90, 70, 120] },
  { id: 'heartbeat', label: '心跳', desc: '两拍律动', pattern: [0, 70, 90, 130, 320, 70, 90, 130] },
  { id: 'alert', label: '强提醒', desc: '三连急震', pattern: [0, 220, 100, 220, 100, 320] },
  { id: 'sos', label: 'SOS', desc: '摩斯节奏', pattern: [0, 100, 80, 100, 80, 100, 180, 280, 80, 280, 80, 280] },
];

export interface NfcRule {
  id: string;
  uid: string;
  label: string;
  /** 触发动作：ask 发送给 AI 对话 / open_panel 打开工作台 / torch 开关手电筒 */
  action: 'ask' | 'open_panel' | 'torch';
  payload: string;
}

export interface RawNotificationItem {
  id: string;
  pkg: string;
  title: string;
  text: string;
  at: number;
}

export interface ParsedPayment {
  type: 'expense' | 'income';
  amount: number;
  source: 'wechat' | 'alipay' | 'bank' | 'other';
  merchant: string;
  note: string;
}

export interface NotificationIntel {
  otp?: string;
  payment?: ParsedPayment;
}

export interface MusicalNote {
  note: string;
  octave: number;
  fullName: string;
  cents: number;
  targetHz: number;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const COMPASS_16 = ['北', '北东北', '东北', '东东北', '东', '东东南', '东南', '南东南', '南', '南西南', '西南', '西西南', '西', '西西北', '西北', '北西北'];

/** 将基频 Hz 转为标准十二平均律音名与音分偏差（A4 = 440Hz） */
export function freqToMusicalNote(hz: number): MusicalNote | null {
  if (!Number.isFinite(hz) || hz < 50 || hz > 4200) return null;
  const midiFloat = 69 + 12 * Math.log2(hz / 440);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  const note = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  const targetHz = Number((440 * Math.pow(2, (midi - 69) / 12)).toFixed(1));
  return { note, octave, fullName: `${note}${octave}`, cents, targetHz };
}

/** 将指南针方位角（0~360°）转为 16 方位中文 */
export function azimuthToCompass(deg: number): string {
  if (!Number.isFinite(deg)) return '未知';
  const norm = ((deg % 360) + 360) % 360;
  const idx = Math.round(norm / 22.5) % 16;
  return COMPASS_16[idx];
}

/** 智能解析手机通知：提取验证码 + 微信/支付宝/银行收付款账单 */
export function parseNotificationIntel(item: Pick<RawNotificationItem, 'pkg' | 'title' | 'text'>): NotificationIntel {
  const full = `${item.title || ''} ${item.text || ''}`.trim();
  const out: NotificationIntel = {};
  if (!full) return out;

  // 1. 验证码识别（需含验证码/校验码/动态码/code 等语境关键词，避免误抓订单号）
  if (/(验证码|校验码|动态码|动态密码|登录码|安全码|verification\s*code|otp)/i.test(full)) {
    const m = full.match(/(?:验证码|校验码|动态码|动态密码|登录码|安全码|code|otp)[^\d]{0,10}(\d{4,8})\b/i)
      ?? full.match(/\b(\d{4,8})\b(?=[^\d]{0,12}(?:为您的|是您的|分钟内|有效|验证码|校验码))/i);
    if (m?.[1]) out.otp = m[1];
  }

  // 2. 收付款账单识别（微信/支付宝/银行卡动账）
  const pkg = (item.pkg || '').toLowerCase();
  const source: ParsedPayment['source'] =
    pkg.includes('tencent.mm') || /微信支付|微信收款/.test(full)
      ? 'wechat'
      : pkg.includes('alipay') || /支付宝/.test(full)
        ? 'alipay'
        : /银行|信用卡|储蓄卡|招商|工商|建设|农业|中国银行|交通银行/.test(full)
          ? 'bank'
          : 'other';

  const payCue = /(付款|支付|消费|支出|扣款|已付|转出|收款|到账|入账|收入|转入|退款)/.test(full);
  if (payCue) {
    const amtM =
      full.match(/(?:¥|￥|RMB|人民币)\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/i)
      ?? full.match(/(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*元/);
    if (amtM?.[1]) {
      const amount = Number(amtM[1].replace(/,/g, ''));
      if (Number.isFinite(amount) && amount > 0 && amount < 10_000_000) {
        const isIncome = /(收款|到账|入账|收入|转入|退款|收到)/.test(full) && !/(付款|消费|支出|扣款|已付|支付成功)/.test(full);
        const merchM = full.match(/(?:向|在|来自|商户|给)\s*([^\s，,。：:¥￥\d]{2,20})/);
        const merchant = merchM?.[1]?.trim() || (source === 'wechat' ? '微信支付' : source === 'alipay' ? '支付宝' : item.title || '手机通知');
        out.payment = {
          type: isIncome ? 'income' : 'expense',
          amount: Math.round(amount * 100) / 100,
          source,
          merchant,
          note: `${merchant}（通知自动识别）`,
        };
      }
    }
  }
  return out;
}

export interface PhoneKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export async function loadPhonePrefs(kv: PhoneKv): Promise<PhoneControlPrefs> {
  const raw = await kv.get(PREFS_KEY);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_PHONE_PREFS };
  const o = raw as Partial<PhoneControlPrefs>;
  return {
    bgKeepAlive: typeof o.bgKeepAlive === 'boolean' ? o.bgKeepAlive : DEFAULT_PHONE_PREFS.bgKeepAlive,
    bgDoneNotify: typeof o.bgDoneNotify === 'boolean' ? o.bgDoneNotify : DEFAULT_PHONE_PREFS.bgDoneNotify,
    autoLedgerFromNotif: typeof o.autoLedgerFromNotif === 'boolean' ? o.autoLedgerFromNotif : DEFAULT_PHONE_PREFS.autoLedgerFromNotif,
    virtualDisplayBg: typeof o.virtualDisplayBg === 'boolean' ? o.virtualDisplayBg : DEFAULT_PHONE_PREFS.virtualDisplayBg,
    bgAutoOverlay: typeof o.bgAutoOverlay === 'boolean' ? o.bgAutoOverlay : DEFAULT_PHONE_PREFS.bgAutoOverlay,
  };
}

export async function savePhonePrefs(kv: PhoneKv, prefs: PhoneControlPrefs): Promise<void> {
  await kv.set(PREFS_KEY, prefs);
}

export async function loadNfcRules(kv: PhoneKv): Promise<NfcRule[]> {
  const raw = await kv.get(NFC_RULES_KEY);
  return Array.isArray(raw) ? (raw as NfcRule[]) : [];
}

export async function saveNfcRules(kv: PhoneKv, rules: NfcRule[]): Promise<void> {
  await kv.set(NFC_RULES_KEY, rules.slice(0, 40));
}

export function matchNfcRule(rules: NfcRule[], uid: string): NfcRule | null {
  const clean = (uid || '').trim().toUpperCase();
  if (!clean) return null;
  return rules.find((r) => r.uid.trim().toUpperCase() === clean) ?? null;
}

export interface PhoneToolHost {
  bridge: () => NativeBridge;
  kv: PhoneKv;
  openPhonePanel?: (tab?: string) => void;
  /** AI 在遇到支付/登录/验证码等需人手处理的卡点时挂起等待用户接手，点「交回 AI」后唤醒 */
  requestHandoff?: (reason: string, signal?: AbortSignal) => Promise<{ resumed: boolean; note?: string }>;
}

const SENSITIVE_AUTO_RE = /(支付|付款|转账|发红包|确认订单|提交订单|立即购买|结算|下单|删除|清空|卸载|注销|发送|发消息|确认发送|拨打|呼叫|密码|授权登录|同意并登录)/i;

/** 判断跨 App 无障碍动作是否命中高敏操作（如支付/下单/删除/发送），用于浮窗分级确认 */
export function isSensitivePhoneAutomate(args: Record<string, unknown>): boolean {
  const act = typeof args.action === 'string' ? args.action.trim() : '';
  if (
    !act ||
    act === 'status' ||
    act === 'tree' ||
    act === 'screenshot' ||
    act === 'nfc_last' ||
    act === 'handoff' ||
    act === 'vd_status' ||
    act === 'vd_tree' ||
    act === 'vd_screenshot' ||
    act === 'vd_destroy'
  ) {
    return false;
  }
  if (act === 'batch' && Array.isArray(args.steps)) {
    return args.steps.some((st) => st && typeof st === 'object' && isSensitivePhoneAutomate(st as Record<string, unknown>));
  }
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if ((act === 'click_text' || act === 'input' || act === 'input_ref' || act === 'vd_input') && text && SENSITIVE_AUTO_RE.test(text)) {
    return true;
  }
  return false;
}

/** 判断工具调用是否属于跨 App 操控（用于自动拉起前台保活与灵动浮窗） */
export function isCrossAppToolCall(toolName: string, args?: Record<string, unknown>): boolean {
  if (toolName === 'phone_automate') {
    const act = typeof args?.action === 'string' ? args.action : '';
    return act !== 'nfc_last' && act !== 'vd_status';
  }
  if (toolName === 'phone_share_launch') {
    return args?.action === 'app_launch';
  }
  return false;
}

const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function formatScreenDelta(r: { package?: string; screenHint?: string }): string {
  const parts: string[] = [];
  if (r.package) parts.push(`当前应用:${r.package}`);
  if (r.screenHint) parts.push(`屏幕摘要:${r.screenHint}`);
  return parts.length ? `（${parts.join(' · ')}）` : '';
}

/** 构造 7 个高聚合、清晰可审批的手机控制 AI 工具 */
export function buildPhoneControlTools(host: PhoneToolHost): ToolDef[] {
  const call = <T = Record<string, unknown>>(action: string, args?: Record<string, unknown>) =>
    host.bridge().native<T>(action, args);

  return [
    {
      name: 'phone_hardware',
      capability: 'phone_control',
      label: '手机硬件遥控',
      description:
        '控制或查询手机硬件：bg_keepalive(后台保活)、vibrate(波形/时长震动)、torch(手电筒开关/sos/blink)、volume_get/volume_set(媒体/铃声/闹钟音量)、brightness_get/brightness_set(屏幕亮度)、battery(电量/温度/充电)、network(网络状态)。',
      mutating: false,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['bg_keepalive', 'vibrate', 'torch', 'volume_get', 'volume_set', 'brightness_get', 'brightness_set', 'battery', 'network'],
          },
          on: { type: 'boolean' },
          mode: { type: 'string', description: 'torch 可选 sos/blink；vibrate 可选预设 tap/double/heartbeat/alert/sos' },
          ms: { type: 'number' },
          pattern: { type: 'array', items: { type: 'number' }, description: '自定义震动波形毫秒数组，如 [0,100,80,150]' },
          stream: { type: 'string', enum: ['music', 'ring', 'alarm', 'notification'] },
          percent: { type: 'number' },
          auto: { type: 'boolean' },
          title: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['action'],
      },
      summary: (a) => `手机硬件 · ${str(a.action, 24)}`,
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 32);
        if (act === 'bg_keepalive') {
          const r = await call<{ running: boolean }>('bg.keepalive', {
            ...(typeof args.on === 'boolean' ? { on: args.on } : {}),
            ...(args.title ? { title: str(args.title, 60) } : {}),
            ...(args.text ? { text: str(args.text, 120) } : {}),
          });
          return { text: `后台保活状态：${r.running ? '运行中（切后台继续执行）' : '已关闭'}` };
        }
        if (act === 'vibrate') {
          const preset = VIBRATE_PRESETS.find((p) => p.id === str(args.mode, 20));
          const pattern = Array.isArray(args.pattern) ? args.pattern : preset?.pattern;
          await call('vibrate', pattern ? { pattern } : { ms: Number(args.ms) || 220 });
          return { text: preset ? `已触发「${preset.label}」节奏震动` : '已触发手机震动' };
        }
        if (act === 'torch') {
          const r = await call<{ on: boolean; mode?: string }>('torch', {
            ...(typeof args.on === 'boolean' ? { on: args.on } : {}),
            ...(args.mode ? { mode: str(args.mode, 16) } : {}),
          });
          return { text: r.mode ? `手电筒已执行「${r.mode}」闪烁` : `手电筒已${r.on ? '打开' : '关闭'}` };
        }
        if (act === 'volume_get') {
          const r = await call<Record<string, unknown>>('volume.get');
          return { text: `当前音量：媒体 ${r.music}% · 铃声 ${r.ring}% · 闹钟 ${r.alarm}% · 通知 ${r.notification}%（响铃模式：${r.ringerMode}）` };
        }
        if (act === 'volume_set') {
          const r = await call<{ stream: string; percent: number }>('volume.set', {
            stream: str(args.stream, 16) || 'music',
            percent: Number(args.percent ?? 50),
          });
          return { text: `已将 ${r.stream} 音量调至 ${r.percent}%` };
        }
        if (act === 'brightness_get') {
          const r = await call<{ percent: number; auto: boolean }>('brightness.get');
          return { text: `当前页面亮度：${r.percent}%${r.auto ? '（跟随系统自动）' : ''}` };
        }
        if (act === 'brightness_set') {
          const r = await call<{ percent: number; auto: boolean }>('brightness.set', {
            ...(args.auto === true ? { auto: true } : { percent: Number(args.percent ?? 60) }),
          });
          return { text: r.auto ? '已恢复自动亮度' : `已将亮度调至 ${r.percent}%` };
        }
        if (act === 'battery') {
          const r = await call<Record<string, unknown>>('battery.info');
          return {
            text: `电量 ${r.percent}% · ${r.charging ? `充电中(${r.plugged})` : '未充电'} · 温度 ${r.tempC ?? '-'}℃`,
          };
        }
        if (act === 'network') {
          const r = await call<Record<string, unknown>>('network.info');
          return { text: `网络状态：${r.online ? '在线' : '离线'} · 类型 ${r.type}` };
        }
        throw new Error(`不支持的硬件动作：${act}`);
      },
    },

    {
      name: 'phone_schedule',
      capability: 'phone_control',
      label: '闹钟与定时提醒',
      description: '在手机上设置系统闹钟(alarm_set)、倒计时(timer_set)、写入日历(calendar_add)，或管理离线本地定时提醒通知(reminder_add/list/cancel)。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['alarm_set', 'timer_set', 'calendar_add', 'reminder_add', 'reminder_list', 'reminder_cancel'] },
          hour: { type: 'number' },
          minute: { type: 'number' },
          seconds: { type: 'number' },
          delaySeconds: { type: 'number' },
          title: { type: 'string' },
          label: { type: 'string' },
          text: { type: 'string' },
          description: { type: 'string' },
          location: { type: 'string' },
          startMs: { type: 'number' },
          endMs: { type: 'number' },
          id: { type: 'number' },
        },
        required: ['action'],
      },
      summary: (a) => `定时日程 · ${str(a.action, 20)}`,
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 24);
        if (act === 'alarm_set') {
          const r = await call<{ hour: number; minute: number; label: string }>('alarm.set', {
            hour: Number(args.hour ?? 8),
            minute: Number(args.minute ?? 0),
            label: str(args.label || args.title, 60) || 'Polaris 闹钟',
          });
          return { text: `已设置系统闹钟：${String(r.hour).padStart(2, '0')}:${String(r.minute).padStart(2, '0')}（${r.label}）` };
        }
        if (act === 'timer_set') {
          const sec = Number(args.seconds ?? 60);
          const r = await call<{ seconds: number; label: string }>('timer.set', {
            seconds: sec,
            label: str(args.label || args.title, 60) || '倒计时',
          });
          return { text: `已启动 ${r.seconds} 秒系统倒计时（${r.label}）` };
        }
        if (act === 'calendar_add') {
          const r = await call<{ title: string }>('calendar.add', {
            title: str(args.title || args.label, 80) || '新日程',
            description: str(args.description || args.text, 240),
            location: str(args.location, 80),
            ...(args.startMs ? { startMs: Number(args.startMs) } : {}),
            ...(args.endMs ? { endMs: Number(args.endMs) } : {}),
          });
          return { text: `已拉起手机日历写入「${r.title}」` };
        }
        if (act === 'reminder_add') {
          const r = await call<{ id: number; title: string; at: number }>('reminder.add', {
            title: str(args.title || args.label, 80) || 'Polaris 提醒',
            text: str(args.text || args.description, 200),
            delaySeconds: Number(args.delaySeconds ?? args.seconds ?? 60),
            ...(args.startMs ? { at: Number(args.startMs) } : {}),
          });
          return { text: `已设置离线定时提醒「${r.title}」（id=${r.id}，将于 ${new Date(r.at).toLocaleTimeString('zh-CN')} 弹通知并双震）` };
        }
        if (act === 'reminder_list') {
          const r = await call<{ items: Array<{ id: number; title: string; text: string; at: number }> }>('reminder.list');
          if (!r.items?.length) return { text: '当前没有待触发的离线提醒。' };
          return {
            text: r.items.map((x) => `- [${x.id}] ${x.title}（${new Date(x.at).toLocaleString('zh-CN')}）${x.text ? `：${x.text}` : ''}`).join('\n'),
          };
        }
        if (act === 'reminder_cancel') {
          await call('reminder.cancel', { id: Number(args.id) });
          return { text: `已取消提醒 ${args.id}` };
        }
        throw new Error(`不支持的日程动作：${act}`);
      },
    },

    {
      name: 'phone_sensors',
      capability: 'phone_control',
      label: '传感器与声学采样',
      description: '读取手机实时传感器（加速度/陀螺仪/指南针方位/水平倾角/光线/气压/步数）或采集环境分贝与基频音高音名。',
      mutating: false,
      risk: 'read',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['sensors', 'audio'], description: 'sensors=惯性与环境传感器；audio=分贝与音高' },
        },
        required: ['mode'],
      },
      summary: (a) => (a.mode === 'audio' ? '采样环境分贝与音高' : '读取手机传感器'),
      run: async (args): Promise<ToolOutput> => {
        if (args.mode === 'audio') {
          const r = await call<{ db: number; peak: number; hz: number }>('audio.level');
          const note = r.hz > 0 ? freqToMusicalNote(r.hz) : null;
          return {
            text: `环境声压：${r.db} dB（峰值 ${r.peak}%）${note ? ` · 识别音高：${note.fullName}（${r.hz} Hz，偏差 ${note.cents >= 0 ? '+' : ''}${note.cents} 音分）` : ' · 未检测到稳定音高'}`,
          };
        }
        const r = await call<Record<string, number>>('sensors.read');
        const parts: string[] = [];
        if (typeof r.azimuth === 'number') parts.push(`指南针 ${r.azimuth}°（${azimuthToCompass(r.azimuth)}）`);
        if (typeof r.pitch === 'number') parts.push(`俯仰 ${r.pitch}° / 翻滚 ${r.roll ?? 0}°`);
        if (typeof r.lux === 'number') parts.push(`光照 ${r.lux} lux`);
        if (typeof r.hpa === 'number') parts.push(`气压 ${r.hpa} hPa`);
        if (typeof r.steps === 'number') parts.push(`步数 ${r.steps}`);
        return { text: parts.length ? parts.join(' · ') : JSON.stringify(r) };
      },
    },

    {
      name: 'phone_share_launch',
      capability: 'phone_control',
      label: '分享与拉起手机应用',
      description: '调用系统分享面板(share)、按名称或包名拉起手机已装 App(app_launch)、拉起拨号盘(dial)或短信草稿(sms_draft)。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['share', 'app_launch', 'dial', 'sms_draft'] },
          query: { type: 'string', description: '应用名称或包名（如 微信 / 高德 / 支付宝）' },
          number: { type: 'string' },
          title: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['action'],
      },
      summary: (a) => `${str(a.action, 16)} ${str(a.query || a.number || a.title, 24)}`.trim(),
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 20);
        if (act === 'share') {
          await call('share.content', { title: str(args.title, 60) || '分享内容', text: str(args.text, 4000) });
          return { text: '已拉起手机系统分享面板。' };
        }
        if (act === 'app_launch') {
          const r = await call<{ name?: string; package: string; screenHint?: string }>('app.launch', { query: str(args.query, 80) });
          return { text: `已拉起手机应用「${r.name || r.package}」${formatScreenDelta(r)}` };
        }
        if (act === 'dial') {
          const r = await call<{ number: string }>('dial', { number: str(args.number, 32) });
          return { text: `已拉起拨号盘：${r.number}` };
        }
        if (act === 'sms_draft') {
          await call('sms.draft', { number: str(args.number, 32), text: str(args.text, 500) });
          return { text: '已拉起短信编辑草稿。' };
        }
        throw new Error(`不支持的动作：${act}`);
      },
    },

    {
      name: 'phone_files',
      capability: 'phone_control',
      label: '手机本机文件夹管理',
      description: '通过 Android SAF 操作用户授权的本机文件夹：list(列目录)、read(读文本)、write(新建/覆写文件)、delete(删除)、pick(让用户选目录)。',
      mutating: true,
      risk: 'safe-write',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pick', 'list', 'read', 'write', 'delete'] },
          name: { type: 'string' },
          text: { type: 'string' },
          mime: { type: 'string' },
        },
        required: ['action'],
      },
      summary: (a) => `手机文件 · ${str(a.action, 12)} ${str(a.name, 24)}`.trim(),
      run: async (args): Promise<ToolOutput> => {
        const act = str(args.action, 16);
        if (act === 'pick') {
          const r = await call<{ uri: string }>('saf.pick');
          return { text: `已授权本机目录：${r.uri}` };
        }
        if (act === 'list') {
          const r = await call<{ files: Array<{ name: string; size: number; dir: boolean }> }>('saf.list');
          if (!r.files?.length) return { text: '已授权目录目前为空。' };
          return { text: r.files.map((f) => `${f.dir ? '[目录]' : '[文件]'} ${f.name} (${f.size}B)`).join('\n') };
        }
        if (act === 'read') {
          const r = await call<{ name: string; text: string }>('saf.read', { name: str(args.name, 120) });
          return { text: `文件「${r.name}」内容：\n${r.text}` };
        }
        if (act === 'write') {
          const r = await call<{ name: string; bytes: number }>('saf.write', {
            name: str(args.name, 120),
            text: typeof args.text === 'string' ? args.text : '',
            mime: str(args.mime, 60) || 'text/plain',
          });
          return { text: `已写入本机文件「${r.name}」（${r.bytes} 字节）` };
        }
        if (act === 'delete') {
          const r = await call<{ deleted: boolean; name: string }>('saf.delete', { name: str(args.name, 120) });
          return { text: r.deleted ? `已删除文件「${r.name}」` : `未能删除「${r.name}」` };
        }
        throw new Error(`不支持的文件动作：${act}`);
      },
    },

    {
      name: 'phone_automate',
      capability: 'phone_control',
      label: '跨 App 无障碍操控',
      description:
        '通过无障碍服务或虚拟副屏（Polaris 内置免 Shizuku 提权引擎 / Shizuku）高速操控手机屏幕：主屏模式含 status / tree(带 [ref] 编号) / click_ref / input_ref / scroll_ref / batch(单轮复合连招) / screenshot / click_text / tap / swipe / input / global / handoff / overlay_toggle / nfc_last；后台真并行虚拟副屏模式（不抢主屏）含 vd_status / vd_create / vd_launch(在副屏启App) / vd_tree(读副屏结构化控件树) / vd_screenshot(零闪屏看副屏并自动检测安全黑屏) / vd_tap / vd_swipe / vd_input / vd_key / vd_destroy。',
      mutating: true,
      risk: 'computer',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'status', 'tree', 'screenshot', 'click_ref', 'input_ref', 'scroll_ref', 'batch',
              'click_text', 'tap', 'swipe', 'input', 'global', 'handoff', 'overlay_toggle', 'nfc_last',
              'vd_status', 'vd_create', 'vd_launch', 'vd_tree', 'vd_screenshot', 'vd_tap', 'vd_swipe', 'vd_input', 'vd_key', 'vd_destroy',
            ],
          },
          ref: { type: 'number', description: 'tree 返回的控件编号 [1][2]…（用于 click_ref / input_ref / scroll_ref）' },
          direction: { type: 'string', enum: ['down', 'up', 'left', 'right'], description: 'scroll_ref 滚动方向（默认 down）' },
          steps: {
            type: 'array',
            description: 'batch 复合连招数组（最多 8 步），每项形如 { action: "click_ref"|"input_ref"|"click_text"|"tap"|"swipe"|"input"|"global"|"wait", ref?, text?, x?, y?, ms? }',
            items: { type: 'object' },
          },
          query: { type: 'string', description: 'vd_launch 在虚拟副屏启动的应用名或包名' },
          text: { type: 'string', description: 'click_text 目标文字、input/input_ref/vd_input 输入文本，或 handoff 交接说明' },
          reason: { type: 'string', description: 'handoff 时向用户展示的接手原因（如 请完成短信验证码/支付确认）' },
          x: { type: 'number' },
          y: { type: 'number' },
          x1: { type: 'number' },
          y1: { type: 'number' },
          x2: { type: 'number' },
          y2: { type: 'number' },
          width: { type: 'number', description: 'vd_create 可选虚拟副屏宽' },
          height: { type: 'number', description: 'vd_create 可选虚拟副屏高' },
          dpi: { type: 'number', description: 'vd_create 可选 DPI' },
          ms: { type: 'number' },
          maxEdge: { type: 'number', description: 'screenshot/vd_screenshot 最大边像素（默认 720）' },
          waitStable: { type: 'boolean', description: '动作后是否等待界面稳定（默认 true）' },
          key: { type: 'string', enum: ['back', 'home', 'enter', 'delete', 'recents', 'notifications', 'quick_settings'] },
          on: { type: 'boolean' },
        },
        required: ['action'],
      },
      summary: (a) => `Phone Use · ${str(a.action, 16)} ${a.ref !== undefined ? `#${a.ref}` : str(a.query || a.reason || a.text || a.key, 24)}`.trim(),
      run: async (args, ctx): Promise<ToolOutput> => {
        const act = str(args.action, 20);
        const waitStable = args.waitStable !== false;
        if (act === 'status') {
          const [a11y, ov, nfc] = await Promise.all([
            call<{ enabled: boolean; package: string }>('a11y.status'),
            call<{ permission: boolean; running: boolean }>('overlay.status'),
            call<{ supported: boolean; enabled: boolean }>('nfc.status'),
          ]);
          return {
            text: `无障碍操控：${a11y.enabled ? `已启用(前台:${a11y.package})` : '未开启'} · 灵动浮窗：${ov.running ? '运行中' : ov.permission ? '已授权' : '未授权'} · NFC：${nfc.enabled ? '已开启' : nfc.supported ? '未开启' : '不支持'}`,
          };
        }
        if (act === 'vd_status') {
          const r = await call<{
            androidSupported: boolean;
            localAdbReady?: boolean;
            shizukuInstalled: boolean;
            shizukuRunning?: boolean;
            shizukuAuthorized?: boolean;
            privilegedReady?: boolean;
            backend?: string;
            active?: boolean;
            displayId?: number;
            mode: string;
            hint: string;
          }>('vd.status');
          const via = r.backend === 'local-adb' ? '内置免Shizuku守护' : r.backend === 'shizuku' ? 'Shizuku' : '无障碍自动让路';
          return {
            text: `虚拟副屏状态：${r.hint || via}（后端：${via} · 模式：${r.mode || 'a11y-auto-yield'}${r.active ? ` · Display #${r.displayId}` : ''}）`,
          };
        }
        if (act === 'vd_tree') {
          const r = await call<{
            ok?: boolean;
            package?: string;
            count?: number;
            displayId?: number;
            screenW?: number;
            screenH?: number;
            nodes?: Array<Record<string, unknown>>;
            error?: string;
          }>('vd.tree');
          if (r.ok === false) throw new Error(r.error || '读取虚拟副屏控件树失败');
          const lines = (r.nodes || []).slice(0, 75).map((n, idx) => {
            const ref = typeof n.ref === 'number' ? n.ref : idx + 1;
            const label = [n.text, n.desc].filter(Boolean).join('/');
            const idTag = n.id ? `#${String(n.id)}` : '';
            const flags = [n.clickable ? '可点' : '', n.editable ? '可输' : '', n.scrollable ? '可滚' : ''].filter(Boolean);
            return `[${ref}] ${label || idTag} (${n.cx},${n.cy})${flags.length ? ` [${flags.join('/')}]` : ''}`;
          });
          return {
            text: `虚拟副屏 #${r.displayId ?? '?'} 控件树(${r.package || '未知'} ${r.screenW ?? ''}x${r.screenH ?? ''}，可见 ${r.count ?? lines.length} 节点，可直接按坐标 vd_tap)：\n${lines.join('\n') || '暂无节点，建议用 vd_screenshot 看图定位'}`,
          };
        }
        if (act === 'vd_create') {
          const r = await call<{ displayId: number; width: number; height: number; dpi: number }>('vd.create', {
            ...(args.width !== undefined ? { width: Number(args.width) } : {}),
            ...(args.height !== undefined ? { height: Number(args.height) } : {}),
            ...(args.dpi !== undefined ? { dpi: Number(args.dpi) } : {}),
          });
          return { text: `已创建独立后台虚拟副屏（Display #${r.displayId} · ${r.width}×${r.height} @${r.dpi}dpi），主屏不受干扰。` };
        }
        if (act === 'vd_launch') {
          const r = await call<{ ok: boolean; displayId: number; package: string; name?: string; width: number; height: number }>('vd.launch', {
            query: str(args.query || args.text, 80),
          });
          return { text: `已在虚拟副屏 #${r.displayId} 后台启动「${r.name || r.package}」（分辨率 ${r.width}×${r.height}，用户主屏不受影响）。` };
        }
        if (act === 'vd_screenshot') {
          const r = await call<{
            data?: string;
            dataUrl?: string;
            mime?: string;
            screenW?: number;
            screenH?: number;
            displayId?: number;
            package?: string;
            secureBlackFrame?: boolean;
          }>('vd.screenshot', { maxEdge: Number(args.maxEdge ?? 720), quality: 68 });
          const mime = r.mime || 'image/jpeg';
          const rawB64 = r.data || (r.dataUrl ? r.dataUrl.replace(/^data:[^;]+;base64,/, '') : '');
          if (r.secureBlackFrame) {
            return {
              text: `警告：虚拟副屏 #${r.displayId ?? '?'} 当前画面为全黑（${r.package || '目标应用'}开启了 FLAG_SECURE 防截屏保护，如支付/密码/银行页）。请调用 action="handoff" 提示用户在主屏亲自完成此步，或改用主屏无障碍模式。`,
              ...(rawB64 ? { image: { mime, data: rawB64 } } : {}),
            };
          }
          const dim = r.screenW && r.screenH ? `（副屏 ${r.screenW}×${r.screenH}，vd_tap/vd_swipe 坐标按此像素）` : '';
          return {
            text: `已抓取虚拟副屏 #${r.displayId ?? '?'} 画面${r.package ? `（${r.package}）` : ''}${dim}，主屏零打扰。`,
            ...(rawB64 ? { image: { mime, data: rawB64 } } : {}),
          };
        }
        if (act === 'vd_tap') {
          const r = await call<{ ok: boolean; x: number; y: number; displayId: number }>('vd.tap', {
            x: Number(args.x),
            y: Number(args.y),
          });
          return { text: r.ok ? `已在虚拟副屏 #${r.displayId} 点击 (${r.x}, ${r.y})` : '虚拟副屏点击失败' };
        }
        if (act === 'vd_swipe') {
          const r = await call<{ ok: boolean; displayId: number }>('vd.swipe', {
            x1: Number(args.x1 ?? 360),
            y1: Number(args.y1 ?? 1100),
            x2: Number(args.x2 ?? 360),
            y2: Number(args.y2 ?? 400),
            ms: Number(args.ms ?? 300),
          });
          return { text: r.ok ? `已在虚拟副屏 #${r.displayId} 完成滑动` : '虚拟副屏滑动失败' };
        }
        if (act === 'vd_input') {
          const r = await call<{ ok: boolean; method?: string; displayId: number }>('vd.input', { text: str(args.text, 500) });
          return { text: r.ok ? `已在虚拟副屏 #${r.displayId} 输入文本（方式：${r.method || 'input'}）` : '虚拟副屏输入失败' };
        }
        if (act === 'vd_key') {
          const key = str(args.key, 24) || 'back';
          const r = await call<{ ok: boolean; displayId: number }>('vd.key', { key });
          return { text: r.ok ? `已在虚拟副屏 #${r.displayId} 发送按键 ${key}` : `虚拟副屏按键 ${key} 失败` };
        }
        if (act === 'vd_destroy') {
          await call('vd.destroy');
          return { text: '已关闭并释放后台虚拟副屏。' };
        }
        if (act === 'tree') {
          const r = await call<{ package: string; count: number; screenW?: number; screenH?: number; nodes: Array<Record<string, unknown>> }>('a11y.tree');
          const lines = (r.nodes || []).slice(0, 75).map((n, idx) => {
            const ref = typeof n.ref === 'number' ? n.ref : idx + 1;
            const label = [n.text, n.desc].filter(Boolean).join('/');
            const idTag = n.id ? `#${String(n.id)}` : '';
            const flags = [
              n.clickable ? '可点' : '',
              n.editable ? '可输' : '',
              n.scrollable ? '可滚' : '',
              n.checked ? '已勾选' : '',
              n.selected ? '已选中' : '',
            ].filter(Boolean);
            return `[${ref}] ${label || idTag || n.cls}${idTag && label ? ` (${idTag})` : ''} (${n.cx},${n.cy})${flags.length ? ` [${flags.join('/')}]` : ''}`;
          });
          const sizeTag = r.screenW && r.screenH ? ` ${r.screenW}x${r.screenH}` : '';
          const tip = lines.length < 6 ? '\n提示：当前控件树节点较少（可能是小程序/Canvas/图标页），建议调用 action="screenshot" 看图定位。' : '';
          return { text: `当前屏幕(${r.package}${sizeTag}，可见 ${r.count} 节点，可直接用 click_ref/input_ref/batch 操作编号)：\n${lines.join('\n')}${tip}` };
        }
        if (act === 'click_ref') {
          const ref = Number(args.ref);
          if (!Number.isFinite(ref) || ref <= 0) throw new Error('click_ref 需要提供有效的数字编号 ref');
          const r = await call<{ clicked: boolean; ref: number; package?: string; screenHint?: string }>('a11y.click_ref', { ref, waitStable });
          return { text: `${r.clicked ? `已精准点击控件 [${ref}]` : `未能点击控件 [${ref}]（建议重新 tree 刷新编号）`}${formatScreenDelta(r)}` };
        }
        if (act === 'input_ref') {
          const ref = Number(args.ref);
          const r = await call<{ ok: boolean; ref: number; package?: string; screenHint?: string }>('a11y.input_ref', {
            ref: Number.isFinite(ref) ? ref : -1,
            text: str(args.text, 500),
            waitStable,
          });
          return { text: `${r.ok ? `已向控件 [${ref}] 填入文本` : `未能向控件 [${ref}] 输入文本`}${formatScreenDelta(r)}` };
        }
        if (act === 'scroll_ref') {
          const ref = Number(args.ref);
          const direction = str(args.direction, 12) || 'down';
          const r = await call<{ scrolled: boolean; package?: string; screenHint?: string }>('a11y.scroll_ref', {
            ref: Number.isFinite(ref) ? ref : -1,
            direction,
            waitStable,
          });
          return { text: `${r.scrolled ? `已向 ${direction} 滚动控件 [${ref}]` : '滚动未生效'}${formatScreenDelta(r)}` };
        }
        if (act === 'batch') {
          if (!Array.isArray(args.steps) || args.steps.length === 0) throw new Error('batch 需要提供非空 steps 动作数组');
          const r = await call<{ ok: boolean; executed: number; total: number; package?: string; screenHint?: string }>('a11y.batch', {
            steps: args.steps.slice(0, 8),
          });
          return {
            text: `复合连招${r.ok ? '全部完成' : '部分中止'}（已执行 ${r.executed}/${r.total} 步）${formatScreenDelta(r)}`,
          };
        }
        if (act === 'screenshot') {
          const r = await call<{ data?: string; dataUrl?: string; mime?: string; width?: number; height?: number; screenW?: number; screenH?: number; package?: string }>(
            'a11y.screenshot',
            { maxEdge: Number(args.maxEdge ?? 720), quality: 68 },
          );
          const mime = r.mime || 'image/jpeg';
          const rawB64 = r.data || (r.dataUrl ? r.dataUrl.replace(/^data:[^;]+;base64,/, '') : '');
          const dim = r.screenW && r.screenH ? `（原屏 ${r.screenW}x${r.screenH}，点击坐标请按原屏像素）` : '';
          return {
            text: `已截取当前屏幕${r.package ? `（${r.package}）` : ''}${dim}，请结合画面决定下一步操作。`,
            ...(rawB64 ? { image: { mime, data: rawB64 } } : {}),
          };
        }
        if (act === 'handoff') {
          const reason = str(args.reason || args.text, 160) || '请完成当前界面的手动操作（如登录/验证码/支付），完成后点「交回 AI」继续';
          if (!host.requestHandoff) {
            return { text: `需要人工接手：${reason}（当前环境不支持浮窗挂起，请直接告知用户操作后再继续）` };
          }
          const h = await host.requestHandoff(reason, ctx?.signal);
          if (!h.resumed) return { text: '用户已取消或中止任务。' };
          let fresh = '';
          try {
            const tr = await call<{ package: string; count: number; nodes: Array<Record<string, unknown>> }>('a11y.tree');
            const preview = (tr.nodes || [])
              .slice(0, 20)
              .map((n) => [n.text, n.desc].filter(Boolean).join('/'))
              .filter(Boolean)
              .slice(0, 12)
              .join(' | ');
            fresh = `；当前屏幕(${tr.package}，${tr.count} 节点)${preview ? `：${preview}` : ''}`;
          } catch {
            /* 无障碍未就绪时忽略 */
          }
          return { text: `用户已完成接手操作并交回控制权${h.note ? `（${h.note}）` : ''}${fresh}。请基于最新屏幕继续。` };
        }
        if (act === 'click_text') {
          const r = await call<{ clicked: boolean; text: string; package?: string; screenHint?: string }>('a11y.click_text', {
            text: str(args.text, 80),
            waitStable,
          });
          return {
            text: `${r.clicked ? `已点击「${r.text}」` : `当前屏幕上未找到可点击的「${r.text}」`}${formatScreenDelta(r)}`,
          };
        }
        if (act === 'tap') {
          const r = await call<{ tapped: boolean; package?: string; screenHint?: string }>('a11y.tap', {
            x: Number(args.x),
            y: Number(args.y),
            waitStable,
          });
          return { text: `${r.tapped ? `已点击坐标 (${args.x}, ${args.y})` : '点击手势被中断'}${formatScreenDelta(r)}` };
        }
        if (act === 'swipe') {
          const r = await call<{ swiped: boolean; package?: string; screenHint?: string }>('a11y.swipe', {
            x1: Number(args.x1 ?? 500),
            y1: Number(args.y1 ?? 1200),
            x2: Number(args.x2 ?? 500),
            y2: Number(args.y2 ?? 400),
            ms: Number(args.ms ?? 320),
            waitStable,
          });
          return { text: `${r.swiped ? '已完成屏幕滑动' : '滑动手势失败'}${formatScreenDelta(r)}` };
        }
        if (act === 'input') {
          const r = await call<{ ok: boolean; package?: string; screenHint?: string }>('a11y.input', {
            text: str(args.text, 500),
            waitStable,
          });
          return { text: `${r.ok ? '已向当前输入框填入文本' : '未找到可输入的焦点文本框'}${formatScreenDelta(r)}` };
        }
        if (act === 'global') {
          const key = str(args.key, 24) || 'back';
          const r = await call<{ ok: boolean; package?: string; screenHint?: string }>('a11y.global', { key, waitStable });
          return { text: `${r.ok ? `已执行系统键：${key}` : `系统键 ${key} 执行失败`}${formatScreenDelta(r)}` };
        }
        if (act === 'overlay_toggle') {
          const r = await call<{ running: boolean }>('overlay.toggle', { ...(typeof args.on === 'boolean' ? { on: args.on } : {}) });
          return { text: `全局悬浮窗已${r.running ? '开启' : '关闭'}` };
        }
        if (act === 'nfc_last') {
          const r = await call<{ tag: { uid: string; text: string; at: number } | null }>('nfc.last');
          return { text: r.tag ? `最近 NFC 标签：UID=${r.tag.uid}${r.tag.text ? `，文本：${r.tag.text}` : ''}` : '暂未读取到 NFC 标签' };
        }
        throw new Error(`不支持的自动化动作：${act}`);
      },
    },

    {
      name: 'phone_notifications',
      capability: 'phone_control',
      label: '通知雷达读取',
      description: '读取手机通知栏捕获的最新通知，自动识别短信验证码、快递与微信/支付宝消费账单。',
      mutating: false,
      risk: 'read',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'clear'] },
          limit: { type: 'number' },
        },
        required: ['action'],
      },
      summary: (a) => (a.action === 'clear' ? '清空通知缓存' : '查看通知雷达与验证码/账单'),
      run: async (args): Promise<ToolOutput> => {
        if (args.action === 'clear') {
          await call('notif.clear');
          return { text: '已清空通知雷达缓存。' };
        }
        const r = await call<{ enabled: boolean; items: RawNotificationItem[] }>('notif.list', { limit: Number(args.limit ?? 20) });
        if (!r.enabled) return { text: '尚未开启「Polaris 通知雷达」通知使用权，请先在「手机中枢 → 通知」开启。' };
        if (!r.items?.length) return { text: '通知雷达已开启，暂未捕获到新通知。' };
        const lines = r.items.map((it) => {
          const intel = parseNotificationIntel(it);
          const tags: string[] = [];
          if (intel.otp) tags.push(`验证码:${intel.otp}`);
          if (intel.payment) tags.push(`${intel.payment.type === 'income' ? '收入' : '支出'}¥${intel.payment.amount}`);
          return `- [${it.title || it.pkg}] ${it.text}${tags.length ? `（${tags.join(' / ')}）` : ''}`;
        });
        return { text: lines.join('\n') };
      },
    },
  ];
}
