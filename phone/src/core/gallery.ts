/**
 * 纯本地动态画廊纯函数（零电脑服务依赖）：
 * - 通用提示词模板 {scene} 插值
 * - 长文本分片排图（供消息「排图」按钮使用）
 * - 小说流 [[场景图:...]] 抽取
 */

export function buildGalleryPrompt(template: string, scene: string): string {
  const tpl = String(template ?? '').trim();
  const sc = String(scene ?? '').trim();
  if (!tpl) return sc;
  if (!sc) return tpl;
  return tpl.includes('{scene}') ? tpl.replaceAll('{scene}', sc) : `${tpl}，${sc}`;
}

export function splitTextChunks(text: string, chunkSize = 260, maxChunks = 6): string[] {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const size = Math.max(80, Math.min(800, Number(chunkSize) || 260));
  const out: string[] = [];
  for (let i = 0; i < clean.length && out.length < maxChunks; i += size) {
    const piece = clean.slice(i, i + size).trim();
    if (piece) out.push(piece);
  }
  return out;
}

export function extractNovelScenes(text: string, maxPerTurn = 3): string[] {
  const re = /\[\[\s*场景图\s*[:：]\s*([^\]]+?)\s*\]\]/g;
  const scenes: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const desc = String(m[1] ?? '').trim();
    if (desc) scenes.push(desc);
  }
  return scenes.slice(0, maxPerTurn);
}
