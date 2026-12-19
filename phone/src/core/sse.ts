/**
 * Server-Sent Events 的增量解析器。
 * 把任意切分的文本流切成事件，供流式对话解析模型输出。
 */

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

const BLOCK_END = /\r?\n\r?\n/;

export function createSseParser() {
  let buf = '';
  return {
    push(chunk: string): SseEvent[] {
      buf += chunk;
      const out: SseEvent[] = [];
      for (;;) {
        const m = BLOCK_END.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const ev = parseBlock(block);
        if (ev) out.push(ev);
      }
      return out;
    },
    /** 流结束时把残留缓冲当作最后一个事件（有的服务端不以空行收尾）。 */
    flush(): SseEvent | null {
      if (!buf.trim()) {
        buf = '';
        return null;
      }
      const ev = parseBlock(buf);
      buf = '';
      return ev;
    },
    reset(): void {
      buf = '';
    },
  };
}

function parseBlock(block: string): SseEvent | null {
  const data: string[] = [];
  let event = 'message';
  let id: string | undefined;
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue; // 注释行（常被用作心跳）
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? '' : line.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value || 'message';
    else if (field === 'id') id = value;
  }
  if (!data.length) return null;
  return id === undefined ? { event, data: data.join('\n') } : { event, data: data.join('\n'), id };
}
