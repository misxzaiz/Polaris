/**
 * Polaris Mobile · 独立引擎 · SSE 流式解析
 *
 * 职责：把「字节块序列」解析成 SSE 事件（data: 行聚合）。
 * 与传输解耦：输入是 async iterable（fetch body、原生桥分块、mock 皆可）——
 * 桥上性能对策（分块合并注入）在适配层做，本层只管解析。
 */

/** 纯逻辑：把累计缓冲里的完整 SSE 事件切出来（可单测） */
export function feedSSEBuffer(bufIn, chunk) {
  let buf = bufIn + chunk;
  const events = [];
  // SSE 事件以空行分隔；\r\n 归一化为 \n
  let norm = buf.replace(/\r\n/g, '\n');
  // 注意：norm 上切片，剩余缓冲以归一化形态返回（SSE 语义下等价）
  let idx;
  while ((idx = norm.indexOf('\n\n')) !== -1) {
    const rawEvent = norm.slice(0, idx);
    norm = norm.slice(idx + 2);
    const dataLines = [];
    for (const line of rawEvent.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      // 忽略 event:/id:/注释行（本协议用不到）
    }
    if (dataLines.length) events.push(dataLines.join('\n'));
  }
  buf = norm;
  return { events, rest: buf };
}

/** 从 async iterable（Uint8Array|string 块）产出 SSE data 载荷字符串 */
export async function* sseDataChunks(source) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of source) {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const { events, rest } = feedSSEBuffer(buf, text);
    buf = rest;
    for (const ev of events) yield ev;
  }
  if (buf.trim()) {
    // 流末尾无空行收尾的残留 data
    for (const line of buf.replace(/\r\n/g, '\n').split('\n')) {
      if (line.startsWith('data:')) yield line.slice(5).replace(/^ /, '');
    }
  }
}
