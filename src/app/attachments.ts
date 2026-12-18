/**
 * 附件：把用户选的图片/文件整理成模型能吃的形式。
 * 压缩边长、质量、大小上限全部读取 settings.attachments 配置，不再写死。
 */
import type { AttachmentConfig } from '../core/settings.ts';
import { DEFAULT_ATTACHMENTS } from '../core/settings.ts';
import type { FilePart, ImagePart, TextPart, UserContent } from '../core/types.ts';

export type Attach =
  | { kind: 'image'; part: ImagePart; url: string }
  | { kind: 'file'; part: FilePart; name: string };

const TEXT_LIKE = [/^text\//, /^application\/(json|xml|javascript|yaml|x-yaml|x-sh|nd\+json)/];
const TEXT_EXT = /\.(txt|md|markdown|json|csv|tsv|log|xml|yml|yaml|ini|conf|cfg|env|toml|js|mjs|cjs|jsx|ts|tsx|py|java|go|rs|c|cpp|h|hpp|cs|rb|php|sh|bat|ps1|sql|html|css|vue|svelte|gradle|properties)$/i;

function isTextLike(file: File): boolean {
  if (TEXT_LIKE.some((re) => re.test(file.type))) return true;
  return (!file.type || file.type === 'application/octet-stream') && TEXT_EXT.test(file.name);
}

export function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

async function shrinkImage(file: File, maxSide: number, quality: number): Promise<Blob | null> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality));
}

/** 把一个文件转成附件；不支持或过大的返回 null。 */
export async function fileToAttach(
  file: File,
  cfg: AttachmentConfig = DEFAULT_ATTACHMENTS,
): Promise<{ attach: Attach | null; reason?: string }> {
  const maxImageBytes = cfg.maxImageMB * 1024 * 1024;
  const maxTextBytes = cfg.maxTextKB * 1024;
  const maxBinaryBytes = cfg.maxBinaryMB * 1024 * 1024;

  if (file.type.startsWith('image/')) {
    if (file.size > maxImageBytes) return { attach: null, reason: `「${file.name}」超过 ${cfg.maxImageMB}MB，无法发送` };
    let blob: Blob | null = null;
    try {
      blob = (await shrinkImage(file, cfg.maxImageSide, cfg.imageQuality)) ?? null;
    } catch {
      blob = null;
    }
    const useOriginal = !blob && file.size <= maxBinaryBytes;
    const finalBlob = blob ?? (useOriginal ? file : null);
    if (!finalBlob) return { attach: null, reason: `「${file.name}」是无法识别的图片格式` };
    const data = bytesToBase64(await finalBlob.arrayBuffer());
    const url = URL.createObjectURL(finalBlob);
    return {
      attach: { kind: 'image', part: { type: 'image', mime: blob ? 'image/jpeg' : file.type || 'image/jpeg', data, name: file.name }, url },
    };
  }
  if (isTextLike(file)) {
    if (file.size > maxTextBytes) return { attach: null, reason: `「${file.name}」超过 ${cfg.maxTextKB}KB，无法作为文本附件` };
    const text = await file.text();
    return { attach: { kind: 'file', name: file.name, part: { type: 'file', name: file.name, mime: file.type || 'text/plain', size: file.size, text } } };
  }
  if (file.size > maxBinaryBytes) return { attach: null, reason: `「${file.name}」超过 ${cfg.maxBinaryMB}MB，无法发送` };
  const data = bytesToBase64(await file.arrayBuffer());
  return { attach: { kind: 'file', name: file.name, part: { type: 'file', name: file.name, mime: file.type || 'application/octet-stream', size: file.size, data } } };
}

/** 把若干文件转成附件，返回成功的与失败原因。 */
export async function filesToAttach(
  files: File[],
  cfg: AttachmentConfig = DEFAULT_ATTACHMENTS,
): Promise<{ attaches: Attach[]; errors: string[] }> {
  const attaches: Attach[] = [];
  const errors: string[] = [];
  for (const f of files) {
    const r = await fileToAttach(f, cfg);
    if (r.attach) attaches.push(r.attach);
    else errors.push(r.reason ?? `「${f.name}」无法发送`);
  }
  return { attaches, errors };
}

export function attachmentsToContent(text: string, attaches: Attach[]): UserContent {
  if (!attaches.length) return text;
  const parts: Array<TextPart | ImagePart | FilePart> = [];
  if (text.trim()) parts.push({ type: 'text', text });
  for (const a of attaches) parts.push(a.part);
  if (!parts.length) return text;
  return parts;
}

export function releaseAttach(a: Attach): void {
  if (a.kind === 'image') URL.revokeObjectURL(a.url);
}
