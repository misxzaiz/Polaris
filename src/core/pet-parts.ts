/**
 * 桌宠共享高质感装饰件库 & SVG 安全净化器（v4.1）：
 * - 移除旧版丑陋的简笔画身体/五官代码，只保留精致渐变、柔光与柔和描边的通用可叠戴装饰/道具；
 * - 同一批饰品同时适配「标准立体素体白模」和「漫级分层成品角色」，支持多件叠戴与单件微调；
 * - 完整保留严格 SVG 净化器 sanitizePetSvg（拦截脚本、事件属性、外链），支持 AI 与用户自由扩展无限部件。
 */
import type { PetFaceKind, PetPalette, PetPartAsset } from './pet-types.ts';

/** 精选 2D 装饰件清单（精简克制，支持自由拼装与自定义 SVG/贴图注册） */
export const BUILTIN_PET_PARTS: PetPartAsset[] = [
  // 头饰 / 帽子（支持多件叠戴）
  { id: 'hat_halo', name: '星辰光环', slot: 'hat', kind: 'builtin', rendererKey: 'hat_halo', builtin: true },
  { id: 'hat_crown', name: '鎏金小皇冠', slot: 'hat', kind: 'builtin', rendererKey: 'hat_crown', builtin: true },
  { id: 'hat_beret', name: '学院贝雷帽', slot: 'hat', kind: 'builtin', rendererKey: 'hat_beret', builtin: true },
  { id: 'hat_headset', name: '星夜耳机', slot: 'hat', kind: 'builtin', rendererKey: 'hat_headset', builtin: true },
  // 兽耳
  { id: 'ears_cat', name: '毛绒猫耳', slot: 'ears', kind: 'builtin', rendererKey: 'ears_cat', builtin: true },
  { id: 'ears_fox', name: '白尖狐耳', slot: 'ears', kind: 'builtin', rendererKey: 'ears_fox', builtin: true },
  // 面饰 / 眼镜（支持叠戴）
  { id: 'acc_glasses_round', name: '金丝圆眼镜', slot: 'faceAcc', kind: 'builtin', rendererKey: 'acc_glasses_round', builtin: true },
  { id: 'acc_shades', name: '渐变墨镜', slot: 'faceAcc', kind: 'builtin', rendererKey: 'acc_shades', builtin: true },
  // 背饰 / 翅膀
  { id: 'wing_angel', name: '柔光天使翼', slot: 'wingBack', kind: 'builtin', rendererKey: 'wing_angel', builtin: true },
  { id: 'wing_cyber', name: '星光幻翼', slot: 'wingBack', kind: 'builtin', rendererKey: 'wing_cyber', builtin: true },
  // 手持道具
  { id: 'prop_wand', name: '星光魔法棒', slot: 'propR', kind: 'builtin', rendererKey: 'prop_wand', builtin: true },
  { id: 'prop_coffee', name: '热拿铁咖啡', slot: 'propR', kind: 'builtin', rendererKey: 'prop_coffee', builtin: true },
  { id: 'prop_mail', name: '通知小信封', slot: 'propR', kind: 'builtin', rendererKey: 'prop_mail', builtin: true },
];

/** 严格净化 AI/用户传入的自定义 SVG 片段：剥离脚本、事件属性、外链与危险标签 */
export function sanitizePetSvg(raw: string): string {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s
    .replace(/<\s*(script|iframe|object|embed|foreignObject|link|meta|style)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|iframe|object|embed|foreignObject|link|meta|style)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript:|data:(?!image\/)|https?:)[^"]*"|'\s*(?:javascript:|data:(?!image\/)|https?:)[^']*')/gi, '')
    .replace(/javascript\s*:/gi, '');
  if (s.length > 16_000) s = s.slice(0, 16_000);
  return s;
}

export function buildColoredSvgDataUrl(svgFragment: string, palette: PetPalette, colorOverride?: string): string {
  const safe = sanitizePetSvg(svgFragment);
  const p = colorOverride ? { ...palette, primary: colorOverride, accent: colorOverride } : palette;
  const colored = safe
    .replace(/var\(--skin\)/g, p.skin)
    .replace(/var\(--hair\)/g, p.hair)
    .replace(/var\(--primary\)/g, p.primary)
    .replace(/var\(--secondary\)/g, p.secondary)
    .replace(/var\(--accent\)/g, p.accent)
    .replace(/var\(--eye\)/g, p.eye)
    .replace(/var\(--blush\)/g, p.blush)
    .replace(/var\(--outline\)/g, p.outline);
  const wrapped = /^<svg\b/i.test(colored)
    ? colored
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-50 -50 100 100" width="100" height="100">${colored}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(wrapped)}`;
}

export interface PartDrawCtx {
  ctx: CanvasRenderingContext2D;
  palette: PetPalette;
  face: PetFaceKind;
  blink: number;
  gazeX: number;
  gazeY: number;
  timeSec: number;
  colorOverride?: string;
}

function drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, outerR: number, innerR: number, points = 4): void {
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = (i * Math.PI) / points - Math.PI / 2;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

/** 绘制高质感柔和光影装饰件（纤细 1.3px 柔边 + 渐变 + 发光高光） */
export function drawBuiltinPetPart(rendererKey: string, d: PartDrawCtx): void {
  const { ctx, palette, timeSec, colorOverride } = d;
  const col = (fallback: string) => colorOverride || fallback;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(42, 46, 68, 0.55)';
  ctx.lineWidth = 1.35;

  switch (rendererKey) {
    case 'hat_halo': {
      const bob = Math.sin(timeSec * 3.1) * 2.2;
      ctx.save();
      ctx.shadowColor = 'rgba(250, 204, 21, 0.72)';
      ctx.shadowBlur = 10;
      const g = ctx.createLinearGradient(-22, -14, 22, -8);
      g.addColorStop(0, '#FEF08A');
      g.addColorStop(0.5, col('#FACC15'));
      g.addColorStop(1, '#FDE047');
      ctx.strokeStyle = g;
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.ellipse(0, -10 + bob, 20, 5.5, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#FFFBEB';
      drawStar(ctx, 19, -12 + bob, 5, 1.8, 4);
      ctx.fill();
      ctx.restore();
      break;
    }
    case 'hat_crown': {
      const g = ctx.createLinearGradient(0, -18, 0, 2);
      g.addColorStop(0, '#FEF08A');
      g.addColorStop(0.55, col('#F59E0B'));
      g.addColorStop(1, '#B45309');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(-13, 0);
      ctx.lineTo(-15, -14);
      ctx.lineTo(-5, -7);
      ctx.lineTo(0, -18);
      ctx.lineTo(5, -7);
      ctx.lineTo(15, -14);
      ctx.lineTo(13, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#F43F5E';
      ctx.beginPath();
      ctx.arc(0, -5, 2.5, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'hat_beret': {
      const g = ctx.createRadialGradient(-6, -10, 2, 0, -4, 26);
      g.addColorStop(0, '#A5B4FC');
      g.addColorStop(1, col(palette.primary));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(2, -4, 25, 11.5, -0.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(4, -15);
      ctx.lineTo(7, -19);
      ctx.stroke();
      break;
    }
    case 'hat_headset': {
      ctx.strokeStyle = col(palette.accent);
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(0, 24, 30, Math.PI * 1.12, Math.PI * 1.88);
      ctx.stroke();
      for (const side of [-1, 1]) {
        const g = ctx.createLinearGradient(0, 14, 0, 32);
        g.addColorStop(0, '#E0E7FF');
        g.addColorStop(1, col(palette.primary));
        ctx.fillStyle = g;
        ctx.strokeStyle = 'rgba(42,46,68,0.55)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.roundRect(side * 26 - 4.5, 16, 9, 16, 4.5);
        ctx.fill();
        ctx.stroke();
      }
      break;
    }
    case 'hat_sprout': {
      ctx.strokeStyle = '#15803D';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(0, 2);
      ctx.quadraticCurveTo(0, -10, 2, -14);
      ctx.stroke();
      const g = ctx.createLinearGradient(-12, -18, 12, -10);
      g.addColorStop(0, '#86EFAC');
      g.addColorStop(1, col('#22C55E'));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(-6, -14, 7.5, 4, -0.42, 0, Math.PI * 2);
      ctx.ellipse(8, -15, 7.5, 4, 0.42, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'hat_bow': {
      const g = ctx.createLinearGradient(-16, -10, 16, 6);
      g.addColorStop(0, '#FBCFE8');
      g.addColorStop(1, col(palette.accent));
      ctx.fillStyle = g;
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(0, -3);
        ctx.quadraticCurveTo(side * 16, -15, side * 17, -2);
        ctx.quadraticCurveTo(side * 15, 7, 0, -1);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(0, -2, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'ears_cat':
    case 'ears_fox': {
      const h = rendererKey === 'ears_fox' ? 24 : 18;
      for (const side of [-1, 1]) {
        const g = ctx.createLinearGradient(side * 12, -h, side * 24, 6);
        g.addColorStop(0, rendererKey === 'ears_fox' ? '#FFFFFF' : '#E2E8F0');
        g.addColorStop(0.4, col(palette.hair));
        g.addColorStop(1, col(palette.primary));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(side * 9, 4);
        ctx.quadraticCurveTo(side * 22, -h, side * 27, 2);
        ctx.quadraticCurveTo(side * 19, 8, side * 9, 4);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = 'rgba(253, 164, 175, 0.78)';
        ctx.beginPath();
        ctx.moveTo(side * 14, 3);
        ctx.quadraticCurveTo(side * 21, -h * 0.58, side * 22, 2);
        ctx.closePath();
        ctx.fill();
      }
      break;
    }
    case 'ears_bunny': {
      for (const side of [-1, 1]) {
        ctx.save();
        ctx.translate(side * 14, 0);
        ctx.rotate(side * 0.24);
        const g = ctx.createLinearGradient(0, -28, 0, 2);
        g.addColorStop(0, '#FFFFFF');
        g.addColorStop(1, col('#E2E8F0'));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(0, -14, 6.5, 16, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = 'rgba(253, 164, 175, 0.75)';
        ctx.beginPath();
        ctx.ellipse(0, -13, 3.2, 10, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      break;
    }
    case 'acc_glasses_round': {
      ctx.strokeStyle = col('#D97706');
      ctx.fillStyle = 'rgba(224, 242, 254, 0.28)';
      ctx.lineWidth = 1.7;
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.arc(side * 12, 0, 8.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(-3.8, 0);
      ctx.lineTo(3.8, 0);
      ctx.stroke();
      break;
    }
    case 'acc_shades': {
      const g = ctx.createLinearGradient(0, -6, 0, 6);
      g.addColorStop(0, '#334155');
      g.addColorStop(1, col('#0F172A'));
      ctx.fillStyle = g;
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.roundRect(side * 12 - 9, -5.5, 18, 11, 3.5);
        ctx.fill();
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(-3, -2);
      ctx.lineTo(3, -2);
      ctx.stroke();
      break;
    }
    case 'acc_star_patch': {
      ctx.fillStyle = col('#FACC15');
      drawStar(ctx, 16, 5, 5, 2, 5);
      ctx.fill();
      break;
    }
    case 'collar_scarf': {
      const g = ctx.createLinearGradient(-16, -4, 16, 14);
      g.addColorStop(0, '#FDA4AF');
      g.addColorStop(1, col(palette.accent));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.roundRect(-16, -4, 32, 9, 4.5);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(6, 2, 7, 15, 3.5);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'collar_bell': {
      ctx.strokeStyle = col(palette.accent);
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(-14, -1);
      ctx.quadraticCurveTo(0, 4, 14, -1);
      ctx.stroke();
      const g = ctx.createRadialGradient(-1, 3, 1, 0, 5, 6);
      g.addColorStop(0, '#FEF08A');
      g.addColorStop(1, '#D97706');
      ctx.fillStyle = g;
      ctx.strokeStyle = 'rgba(42,46,68,0.55)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(0, 5, 5.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'wing_angel': {
      const flap = Math.sin(timeSec * 4.8) * 0.14;
      ctx.save();
      ctx.shadowColor = 'rgba(255,255,255,0.6)';
      ctx.shadowBlur = 8;
      for (const side of [-1, 1]) {
        ctx.save();
        ctx.scale(side, 1);
        ctx.rotate(flap);
        const g = ctx.createLinearGradient(8, -16, 38, 14);
        g.addColorStop(0, '#FFFFFF');
        g.addColorStop(1, col('#E0E7FF'));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(8, 0);
        ctx.bezierCurveTo(32, -20, 44, -2, 30, 12);
        ctx.quadraticCurveTo(20, 18, 8, 8);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
      break;
    }
    case 'wing_cyber': {
      const pulse = 0.68 + 0.25 * Math.sin(timeSec * 4.2);
      ctx.save();
      ctx.globalAlpha = pulse;
      ctx.shadowColor = 'rgba(56, 189, 248, 0.7)';
      ctx.shadowBlur = 10;
      const g = ctx.createLinearGradient(10, -16, 38, 8);
      g.addColorStop(0, '#BAE6FD');
      g.addColorStop(1, col('#38BDF8'));
      ctx.fillStyle = g;
      for (const side of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(side * 10, -2);
        ctx.lineTo(side * 38, -17);
        ctx.lineTo(side * 30, 7);
        ctx.lineTo(side * 12, 8);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
      break;
    }
    case 'tail_cat': {
      ctx.strokeStyle = col(palette.hair);
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(18, -4, 25, -22, 16, -30);
      ctx.stroke();
      break;
    }
    case 'tail_fox': {
      const g = ctx.createLinearGradient(0, 0, 32, -8);
      g.addColorStop(0, col(palette.hair));
      g.addColorStop(0.7, col(palette.primary));
      g.addColorStop(1, '#FFFFFF');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.bezierCurveTo(26, -18, 40, -2, 27, 16);
      ctx.bezierCurveTo(14, 22, 4, 12, 0, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'prop_wand': {
      ctx.strokeStyle = '#B45309';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(0, 8);
      ctx.lineTo(0, -14);
      ctx.stroke();
      ctx.save();
      ctx.shadowColor = 'rgba(250, 204, 21, 0.75)';
      ctx.shadowBlur = 8;
      ctx.fillStyle = col('#FACC15');
      drawStar(ctx, 0, -18, 9.5, 4.2, 5);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      break;
    }
    case 'prop_coffee': {
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath();
      ctx.roundRect(-7, -8, 14, 16, 3.5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#B45309';
      ctx.fillRect(-7, -3, 14, 5);
      break;
    }
    case 'prop_mail': {
      ctx.fillStyle = '#FFFBEB';
      ctx.beginPath();
      ctx.roundRect(-11, -7, 22, 15, 3);
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-10, -6);
      ctx.lineTo(0, 2);
      ctx.lineTo(10, -6);
      ctx.stroke();
      ctx.fillStyle = '#F43F5E';
      ctx.beginPath();
      ctx.arc(0, 2, 2.4, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'prop_magnifier': {
      ctx.strokeStyle = '#64748B';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(0, 8);
      ctx.lineTo(0, -4);
      ctx.stroke();
      ctx.fillStyle = 'rgba(186,230,253,0.68)';
      ctx.beginPath();
      ctx.arc(0, -12, 8.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'prop_umbrella': {
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(0, 10);
      ctx.lineTo(0, -18);
      ctx.stroke();
      const g = ctx.createLinearGradient(-18, -28, 18, -12);
      g.addColorStop(0, '#FBCFE8');
      g.addColorStop(1, col(palette.accent));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, -14, 18, Math.PI, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'aura_stars': {
      const r = 36 + Math.sin(timeSec * 2.5) * 2.5;
      ctx.save();
      ctx.strokeStyle = col(palette.accent);
      ctx.globalAlpha = 0.42;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.ellipse(0, 0, r, 9, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#FEF08A';
      ctx.globalAlpha = 0.88;
      const a = timeSec * 1.4;
      drawStar(ctx, Math.cos(a) * r, Math.sin(a) * 9, 4.5, 1.8, 4);
      ctx.fill();
      drawStar(ctx, Math.cos(a + Math.PI) * r, Math.sin(a + Math.PI) * 9, 3.6, 1.5, 4);
      ctx.fill();
      ctx.restore();
      break;
    }
    default:
      break;
  }
}
