/**
 * 桌宠内置动作库（14 动作）+ 声明式行为规则引擎（RuleBrain）+ 世界感知辅助（v4.0）：
 * - 所有内置动作基于语义骨骼 tag（head/body/armL/armR/legL/legR/tail/earL/earR），天然跨白模通用；
 * - RuleBrain 实现标准 PetBrain 接口，零 Token 消耗、带优先级与冷却防刷屏；
 * - Phase 3 接入 AI 自主意识大脑（AutonomousBrain）时可直接并列或替换 PetBrain，无需改动躯体与规则接口。
 */
import type {
  PetBehaviorRule,
  PetBrain,
  PetCharacterDoc,
  PetDrives,
  PetIntent,
  PetMotionClip,
  WorldEvent,
  WorldPercept,
} from './pet-types.ts';

export const BUILTIN_PET_MOTIONS: PetMotionClip[] = [
  {
    id: 'idle',
    name: '自然待机',
    durationMs: 2800,
    loop: true,
    easing: 'easeInOut',
    face: 'normal',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 0, rot: 0 }, head: { rot: -1.5 }, armL: { rot: 6 }, armR: { rot: -6 }, tail: { rot: -8 } } },
      { t: 0.5, bones: { body: { y: -2.2, rot: 1.2 }, head: { rot: 2 }, armL: { rot: 11 }, armR: { rot: -11 }, tail: { rot: 14 } } },
      { t: 1, bones: { body: { y: 0, rot: 0 }, head: { rot: -1.5 }, armL: { rot: 6 }, armR: { rot: -6 }, tail: { rot: -8 } } },
    ],
  },
  {
    id: 'walk',
    name: '欢快小跑',
    durationMs: 620,
    loop: true,
    easing: 'easeInOut',
    face: 'happy',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 0, rot: 4 }, head: { rot: -3 }, legL: { rot: 26 }, legR: { rot: -24 }, armL: { rot: -26 }, armR: { rot: 26 } } },
      { t: 0.25, bones: { body: { y: -6, rot: 6 }, head: { rot: -4 }, legL: { rot: 4 }, legR: { rot: -4 }, armL: { rot: -4 }, armR: { rot: 4 } } },
      { t: 0.5, bones: { body: { y: 0, rot: -4 }, head: { rot: 3 }, legL: { rot: -24 }, legR: { rot: 26 }, armL: { rot: 26 }, armR: { rot: -26 } } },
      { t: 0.75, bones: { body: { y: -6, rot: -6 }, head: { rot: 4 }, legL: { rot: -4 }, legR: { rot: 4 }, armL: { rot: 4 }, armR: { rot: -4 } } },
      { t: 1, bones: { body: { y: 0, rot: 4 }, head: { rot: -3 }, legL: { rot: 26 }, legR: { rot: -24 }, armL: { rot: -26 }, armR: { rot: 26 } } },
    ],
  },
  {
    id: 'drag_dangle',
    name: '拎起挣扎',
    durationMs: 420,
    loop: true,
    easing: 'easeInOut',
    face: 'surprised',
    builtin: true,
    keyframes: [
      { t: 0, bones: { head: { rot: -8 }, armL: { rot: 120 }, armR: { rot: -120 }, legL: { rot: 28 }, legR: { rot: -26 } } },
      { t: 0.5, bones: { head: { rot: 8 }, armL: { rot: 145 }, armR: { rot: -145 }, legL: { rot: -26 }, legR: { rot: 28 } } },
      { t: 1, bones: { head: { rot: -8 }, armL: { rot: 120 }, armR: { rot: -120 }, legL: { rot: 28 }, legR: { rot: -26 } } },
    ],
  },
  {
    id: 'land_bounce',
    name: '落地弹跳',
    durationMs: 460,
    loop: false,
    easing: 'easeOutBack',
    face: 'wink',
    particles: 'star',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 4, sx: 1.16, sy: 0.85 }, armL: { rot: 32 }, armR: { rot: -32 } } },
      { t: 0.55, bones: { body: { y: -8, sx: 0.94, sy: 1.08 }, armL: { rot: -14 }, armR: { rot: 14 } } },
      { t: 1, bones: { body: { y: 0, sx: 1, sy: 1 }, armL: { rot: 6 }, armR: { rot: -6 } } },
    ],
  },
  {
    id: 'wave_hi',
    name: '挥手打招呼',
    durationMs: 1150,
    loop: false,
    easing: 'easeInOut',
    face: 'happy',
    particles: 'sparkle',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { head: { rot: -6 }, armR: { rot: -135 }, armL: { rot: 18 } } },
      { t: 0.28, bones: { head: { rot: 6 }, armR: { rot: -162 }, body: { y: -4 } } },
      { t: 0.56, bones: { head: { rot: -5 }, armR: { rot: -124 }, body: { y: 0 } } },
      { t: 0.82, bones: { head: { rot: 5 }, armR: { rot: -158 }, body: { y: -3 } } },
      { t: 1, bones: { head: { rot: 0 }, armR: { rot: -8 }, armL: { rot: 8 }, body: { y: 0 } } },
    ],
  },
  {
    id: 'poke_happy',
    name: '戳一下开心跳',
    durationMs: 820,
    loop: false,
    easing: 'easeOutBack',
    face: 'happy',
    particles: 'sparkle',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 3, sx: 1.12, sy: 0.88 } } },
      { t: 0.4, bones: { body: { y: -18, sx: 0.94, sy: 1.1 }, head: { rot: -8 }, armL: { rot: 135 }, armR: { rot: -135 } } },
      { t: 0.78, bones: { body: { y: 2, sx: 1.08, sy: 0.92 }, head: { rot: 6 }, armL: { rot: 24 }, armR: { rot: -24 } } },
      { t: 1, bones: { body: { y: 0, sx: 1, sy: 1 }, head: { rot: 0 }, armL: { rot: 6 }, armR: { rot: -6 } } },
    ],
  },
  {
    id: 'pat_head',
    name: '摸头害羞蹭蹭',
    durationMs: 1200,
    loop: false,
    easing: 'easeInOut',
    face: 'shy',
    particles: 'heart',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 2, sx: 1.08, sy: 0.93 }, head: { rot: -10, y: 2 } } },
      { t: 0.35, bones: { body: { y: 4, sx: 1.1, sy: 0.9 }, head: { rot: 11, y: 3 }, armL: { rot: 22 }, armR: { rot: -22 } } },
      { t: 0.7, bones: { body: { y: 2, sx: 1.06, sy: 0.94 }, head: { rot: -8, y: 2 } } },
      { t: 1, bones: { body: { y: 0, sx: 1, sy: 1 }, head: { rot: 0, y: 0 } } },
    ],
  },
  {
    id: 'think_chin',
    name: '托腮沉思',
    durationMs: 2200,
    loop: true,
    easing: 'easeInOut',
    face: 'think',
    builtin: true,
    keyframes: [
      { t: 0, bones: { head: { rot: 10 }, armR: { rot: -110 }, armL: { rot: 14 }, body: { rot: 2 } } },
      { t: 0.5, bones: { head: { rot: 14, y: -2 }, armR: { rot: -118 }, armL: { rot: 18 }, body: { rot: 4 } } },
      { t: 1, bones: { head: { rot: 10 }, armR: { rot: -110 }, armL: { rot: 14 }, body: { rot: 2 } } },
    ],
  },
  {
    id: 'work_busy',
    name: '认真干活',
    durationMs: 700,
    loop: true,
    easing: 'easeInOut',
    face: 'work',
    tempParts: [{ slot: 'propR', partId: 'prop_magnifier' }],
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { rot: -4, y: -1 }, head: { rot: -6 }, armL: { rot: 55 }, armR: { rot: -95 } } },
      { t: 0.5, bones: { body: { rot: 4, y: -3 }, head: { rot: 6 }, armL: { rot: 85 }, armR: { rot: -120 } } },
      { t: 1, bones: { body: { rot: -4, y: -1 }, head: { rot: -6 }, armL: { rot: 55 }, armR: { rot: -95 } } },
    ],
  },
  {
    id: 'celebrate',
    name: '完成欢呼',
    durationMs: 1100,
    loop: false,
    easing: 'easeOutBack',
    face: 'happy',
    particles: 'star',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 4, sx: 1.14, sy: 0.88 } } },
      { t: 0.32, bones: { body: { y: -22, rot: -6 }, armL: { rot: 150 }, armR: { rot: -150 }, legL: { rot: 18 }, legR: { rot: -18 } } },
      { t: 0.65, bones: { body: { y: -14, rot: 6 }, armL: { rot: 140 }, armR: { rot: -140 } } },
      { t: 1, bones: { body: { y: 0, rot: 0, sx: 1, sy: 1 }, armL: { rot: 6 }, armR: { rot: -6 }, legL: { rot: 0 }, legR: { rot: 0 } } },
    ],
  },
  {
    id: 'dizzy_error',
    name: '晕乎委屈',
    durationMs: 1300,
    loop: false,
    easing: 'easeInOut',
    face: 'dizzy',
    particles: 'sweat',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { rot: -10 }, head: { rot: -14 }, armL: { rot: 40 }, armR: { rot: -40 } } },
      { t: 0.35, bones: { body: { rot: 10 }, head: { rot: 16 }, armL: { rot: 25 }, armR: { rot: -25 } } },
      { t: 0.7, bones: { body: { rot: -6 }, head: { rot: -10 } } },
      { t: 1, bones: { body: { rot: 0 }, head: { rot: 0 }, armL: { rot: 6 }, armR: { rot: -6 } } },
    ],
  },
  {
    id: 'sleep_zzz',
    name: '打盹瞌睡',
    durationMs: 3200,
    loop: true,
    easing: 'easeInOut',
    face: 'sleepy',
    particles: 'zzz',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 4, sx: 1.06, sy: 0.94 }, head: { rot: 14, y: 3 }, armL: { rot: 12 }, armR: { rot: -12 } } },
      { t: 0.5, bones: { body: { y: 6, sx: 1.1, sy: 0.9 }, head: { rot: 18, y: 5 }, armL: { rot: 16 }, armR: { rot: -16 } } },
      { t: 1, bones: { body: { y: 4, sx: 1.06, sy: 0.94 }, head: { rot: 14, y: 3 }, armL: { rot: 12 }, armR: { rot: -12 } } },
    ],
  },
  {
    id: 'deliver_notice',
    name: '递信封提醒',
    durationMs: 1350,
    loop: false,
    easing: 'easeOutBack',
    face: 'surprised',
    tempParts: [{ slot: 'propR', partId: 'prop_mail' }],
    particles: 'alert',
    nextMotionId: 'idle',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 0 }, armR: { rot: -40 } } },
      { t: 0.35, bones: { body: { y: -12, rot: -5 }, head: { rot: -6 }, armR: { rot: -135 } } },
      { t: 0.72, bones: { body: { y: -6, rot: 4 }, head: { rot: 5 }, armR: { rot: -120 } } },
      { t: 1, bones: { body: { y: 0, rot: 0 }, head: { rot: 0 }, armR: { rot: -8 } } },
    ],
  },
  {
    id: 'dance_bounce',
    name: '开心摇摆舞',
    durationMs: 960,
    loop: true,
    easing: 'easeInOut',
    face: 'happy',
    particles: 'music',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { rot: -10, y: 0 }, head: { rot: -8 }, armL: { rot: 110 }, armR: { rot: -35 } } },
      { t: 0.25, bones: { body: { rot: 0, y: -9 }, head: { rot: 0 }, armL: { rot: 60 }, armR: { rot: -60 } } },
      { t: 0.5, bones: { body: { rot: 10, y: 0 }, head: { rot: 8 }, armL: { rot: 35 }, armR: { rot: -110 } } },
      { t: 0.75, bones: { body: { rot: 0, y: -9 }, head: { rot: 0 }, armL: { rot: 60 }, armR: { rot: -60 } } },
      { t: 1, bones: { body: { rot: -10, y: 0 }, head: { rot: -8 }, armL: { rot: 110 }, armR: { rot: -35 } } },
    ],
  },
  {
    id: 'sit_edge',
    name: '坐底栏晃腿',
    durationMs: 2600,
    loop: true,
    easing: 'easeInOut',
    face: 'normal',
    builtin: true,
    keyframes: [
      { t: 0, bones: { body: { y: 12, rot: -2 }, head: { rot: -3 }, legL: { rot: 22 }, legR: { rot: -16 } } },
      { t: 0.5, bones: { body: { y: 10, rot: 2 }, head: { rot: 3 }, legL: { rot: -16 }, legR: { rot: 22 } } },
      { t: 1, bones: { body: { y: 12, rot: -2 }, head: { rot: -3 }, legL: { rot: 22 }, legR: { rot: -16 } } },
    ],
  },
];

export const BUILTIN_PET_RULES: PetBehaviorRule[] = [
  {
    id: 'rule_ai_thinking',
    name: 'AI 思考时托腮沉思',
    enabled: true,
    trigger: 'ai.thinking',
    priority: 20,
    cooldownMs: 3000,
    actions: [{ type: 'play_motion', motionId: 'think_chin', loop: true }],
    builtin: true,
  },
  {
    id: 'rule_ai_tool',
    name: 'AI 调工具时举放大镜忙活',
    enabled: true,
    trigger: 'ai.tool_start',
    priority: 25,
    cooldownMs: 2500,
    actions: [{ type: 'play_motion', motionId: 'work_busy', loop: true }],
    builtin: true,
  },
  {
    id: 'rule_ai_done',
    name: 'AI 回复完成时欢呼',
    enabled: true,
    trigger: 'ai.done',
    priority: 22,
    cooldownMs: 2000,
    driveDelta: { mood: 3, curiosity: 2 },
    actions: [
      { type: 'play_motion', motionId: 'celebrate' },
      { type: 'spawn_particles', kind: 'star', count: 4 },
    ],
    builtin: true,
  },
  {
    id: 'rule_ai_error',
    name: 'AI 出错时委屈晕乎',
    enabled: true,
    trigger: 'ai.error',
    priority: 25,
    cooldownMs: 2000,
    driveDelta: { mood: -4 },
    actions: [
      { type: 'play_motion', motionId: 'dizzy_error' },
      { type: 'say', text: '哎呀出错啦，我陪你再试一次～', durationMs: 3600 },
    ],
    builtin: true,
  },
  {
    id: 'rule_ai_interactive',
    name: '有待填表单时挥手提醒',
    enabled: true,
    trigger: 'ai.interactive',
    priority: 30,
    cooldownMs: 3000,
    actions: [
      { type: 'play_motion', motionId: 'wave_hi' },
      { type: 'say', text: '有需要你确认或填写的卡片哦～', durationMs: 4200 },
    ],
    builtin: true,
  },
  {
    id: 'rule_tap_poke',
    name: '轻点桌宠开心回应',
    enabled: true,
    trigger: 'pet.tap',
    priority: 15,
    cooldownMs: 700,
    driveDelta: { mood: 4, affection: 2 },
    actions: [
      { type: 'play_motion', motionId: 'poke_happy' },
      { type: 'vibrate', ms: 18 },
    ],
    builtin: true,
  },
  {
    id: 'rule_pat_head',
    name: '摸头害羞冒爱心',
    enabled: true,
    trigger: 'pet.pat_head',
    priority: 18,
    cooldownMs: 1200,
    driveDelta: { mood: 6, affection: 5 },
    actions: [
      { type: 'play_motion', motionId: 'pat_head' },
      { type: 'say', text: '嘿嘿，摸头最舒服啦 ♥', durationMs: 2800 },
      { type: 'vibrate', ms: 25 },
    ],
    builtin: true,
  },
  {
    id: 'rule_drag',
    name: '拎起时悬空晃腿',
    enabled: true,
    trigger: 'pet.drag_start',
    priority: 35,
    cooldownMs: 400,
    actions: [{ type: 'play_motion', motionId: 'drag_dangle', loop: true }],
    builtin: true,
  },
  {
    id: 'rule_land',
    name: '抛掷落地弹跳缓冲',
    enabled: true,
    trigger: 'pet.throw_land',
    priority: 30,
    cooldownMs: 600,
    actions: [{ type: 'play_motion', motionId: 'land_bounce' }],
    builtin: true,
  },
  {
    id: 'rule_notif',
    name: '收到手机通知递信封',
    enabled: true,
    trigger: 'phone.notification',
    priority: 28,
    cooldownMs: 6000,
    actions: [
      { type: 'play_motion', motionId: 'deliver_notice' },
      { type: 'say', text: '叮咚！刚收到一条新通知～', durationMs: 3600 },
    ],
    builtin: true,
  },
  {
    id: 'rule_idle_sleep',
    name: '发呆太久打瞌睡',
    enabled: true,
    trigger: 'pet.idle_timeout',
    priority: 10,
    cooldownMs: 30_000,
    driveDelta: { energy: 5 },
    actions: [{ type: 'play_motion', motionId: 'sleep_zzz', loop: true }],
    builtin: true,
  },
];

export function currentTimePeriod(now = Date.now()): WorldPercept['timePeriod'] {
  const h = new Date(now).getHours();
  if (h >= 6 && h < 11) return 'morning';
  if (h >= 11 && h < 14) return 'noon';
  if (h >= 14 && h < 18) return 'afternoon';
  if (h >= 18 && h < 23) return 'evening';
  return 'night';
}

export function applyDriveDelta(cur: PetDrives, delta?: Partial<PetDrives>): PetDrives {
  if (!delta) return cur;
  const clamp = (v: number) => Math.max(0, Math.min(100, Math.round(v)));
  return {
    mood: clamp(cur.mood + (delta.mood ?? 0)),
    energy: clamp(cur.energy + (delta.energy ?? 0)),
    affection: clamp(cur.affection + (delta.affection ?? 0)),
    curiosity: clamp(cur.curiosity + (delta.curiosity ?? 0)),
  };
}

/** Phase 1 默认决策大脑：零 Token 消耗、带优先级与冷却的声明式规则机 */
export class RuleBrain implements PetBrain {
  readonly id = 'rule-brain-v1';
  private lastFired = new Map<string, number>();
  private getRules: () => PetBehaviorRule[];

  constructor(getRules: () => PetBehaviorRule[]) {
    this.getRules = getRules;
  }

  resetCooldowns(): void {
    this.lastFired.clear();
  }

  onEvent(actor: PetCharacterDoc, ev: WorldEvent, percept: WorldPercept): PetIntent[] {
    const now = ev.at || percept.now || Date.now();
    const candidates = this.getRules()
      .filter((r) => r.enabled && r.trigger === ev.kind)
      .filter((r) => {
        const c = r.condition;
        if (!c) return true;
        if (c.characterId && c.characterId !== actor.id) return false;
        if (c.timePeriod && c.timePeriod !== percept.timePeriod) return false;
        if (typeof c.minMood === 'number' && actor.drives.mood < c.minMood) return false;
        if (typeof c.maxMood === 'number' && actor.drives.mood > c.maxMood) return false;
        if (typeof c.maxEnergy === 'number' && actor.drives.energy > c.maxEnergy) return false;
        if (c.keyword) {
          const text = String(ev.detail ?? '').toLowerCase();
          if (!text.includes(c.keyword.toLowerCase())) return false;
        }
        return true;
      })
      .sort((a, b) => b.priority - a.priority);

    for (const rule of candidates) {
      const coolKey = `${actor.id}:${rule.id}`;
      const prevAt = this.lastFired.get(coolKey) ?? 0;
      if (rule.cooldownMs > 0 && now - prevAt < rule.cooldownMs) continue;
      this.lastFired.set(coolKey, now);

      const intents: PetIntent[] = rule.actions.map((a) => ({ ...a }));
      // 若规则为 tap 但没带 say，自动从角色台词池挑一句灵动回复
      if (ev.kind === 'pet.tap' && !intents.some((x) => x.type === 'say')) {
        const pool = actor.phrases?.tap ?? ['在呢！有什么需要帮忙的？', '戳我干嘛呀～', '今天也要元气满满 ✨'];
        const line = pool[Math.floor((now / 97) % pool.length)];
        if (line) intents.push({ type: 'say', text: line, durationMs: 2800 });
      }
      // 若收到通知，把通知摘要透传到气泡
      if (ev.kind === 'phone.notification' && ev.detail) {
        for (let i = 0; i < intents.length; i++) {
          if (intents[i].type === 'say') {
            intents[i] = { type: 'say', text: `新通知：${ev.detail.slice(0, 32)}`, durationMs: 3800 };
          }
        }
      }
      return intents;
    }
    return [];
  }
}
