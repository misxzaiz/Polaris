/**
 * 消息块序列归组纯逻辑（与 React 解耦，支持 node:test 直接导入）。
 * - groupBlocksForRender：保留原有 text / thinking / tools 基础归组（向后兼容既有单测）；
 * - groupBlocksForDisplay（方案 B — 彻底极简折叠）：
 *   1. 过滤掉模型在 thinking 与 tool 之间常吐的纯空白/纯换行 text 块（`!b.text.trim()`）；
 *   2. 纯对话（无工具调用）保持原样：`thinking` 单行折叠 + `text` 正文；
 *   3. 含工具调用的消息：将「最终正式回复正文」之前的所有中间过程（前置思考 + 工具前过渡短语 +
 *      普通工具调用 + 工具间/工具后思考）统一合并进同一个可折叠 `process` 过程组；
 *   4. 交互成果卡（render_html / interactive / draw / map_* / trace.card）永远拆为独立
 *      `artifact-tool` 外露展示，不被折叠隐藏。
 */
import type { MsgBlock, ToolTrace } from './types.ts';

export type RenderGroup =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tools'; tools: ToolTrace[] };

export function groupBlocksForRender(blocks: MsgBlock[]): RenderGroup[] {
  const out: RenderGroup[] = [];
  for (const b of blocks) {
    if (b.type === 'tool') {
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'tools') prev.tools.push(b.trace);
      else out.push({ kind: 'tools', tools: [b.trace] });
    } else if (b.type === 'text') {
      if (!b.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'text') prev.text += b.text;
      else out.push({ kind: 'text', text: b.text });
    } else if (b.type === 'thinking') {
      if (!b.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.kind === 'thinking') prev.text += b.text;
      else out.push({ kind: 'thinking', text: b.text });
    }
  }
  return out;
}

/** 含交互/视觉成果卡的工具保持独立展开，不折进过程汇总条 */
export function isArtifactTool(trace: ToolTrace): boolean {
  return (
    !!trace.card ||
    trace.name === 'render_html' ||
    trace.name === 'interactive' ||
    trace.name === 'draw' ||
    trace.name.startsWith('map_')
  );
}

export type ProcessStep =
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; trace: ToolTrace };

export type DisplayGroup =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'process'; steps: ProcessStep[] }
  | { kind: 'artifact-tool'; trace: ToolTrace };

export function groupBlocksForDisplay(blocks: MsgBlock[]): DisplayGroup[] {
  // 1. 清洗纯空白 text / thinking，并合并连续同类文本或思考块
  const cleaned: MsgBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'text' || b.type === 'thinking') {
      if (!b.text || !b.text.trim()) continue;
      const prev = cleaned[cleaned.length - 1];
      if (prev && prev.type === b.type) {
        prev.text += b.text;
      } else {
        cleaned.push({ type: b.type, text: b.text });
      }
      continue;
    }
    cleaned.push(b);
  }

  if (!cleaned.length) return [];

  // 2. 无任何工具调用：保持轻量单行 thinking + 正文 text
  const hasAnyTool = cleaned.some((b) => b.type === 'tool');
  if (!hasAnyTool) {
    return cleaned.map((b) =>
      b.type === 'thinking'
        ? { kind: 'thinking' as const, text: b.text }
        : { kind: 'text' as const, text: b.type === 'text' ? b.text : '' },
    );
  }

  // 3. 含工具调用：找到最后一个非 text 块（最后一个 tool 或其后的 thinking）作为「中间过程」终点，
  //    它之后的所有 text 视为最终正式答复；它之前（含自身）的所有思考、过渡语与普通工具统一收进一个 process 组
  let lastProcessIdx = -1;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (cleaned[i].type !== 'text') {
      lastProcessIdx = i;
      break;
    }
  }

  const processSteps: ProcessStep[] = [];
  const artifactTools: ToolTrace[] = [];
  const tailTexts: string[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const b = cleaned[i];
    if (i <= lastProcessIdx) {
      if (b.type === 'tool') {
        if (isArtifactTool(b.trace)) artifactTools.push(b.trace);
        else processSteps.push({ kind: 'tool', trace: b.trace });
      } else if (b.type === 'thinking') {
        const last = processSteps[processSteps.length - 1];
        if (last && last.kind === 'thinking') last.text += b.text;
        else processSteps.push({ kind: 'thinking', text: b.text });
      } else if (b.type === 'text') {
        const last = processSteps[processSteps.length - 1];
        if (last && last.kind === 'text') last.text += b.text;
        else processSteps.push({ kind: 'text', text: b.text });
      }
    } else if (b.type === 'text') {
      tailTexts.push(b.text);
    }
  }

  const out: DisplayGroup[] = [];
  if (processSteps.length === 1 && processSteps[0].kind === 'thinking') {
    // 仅有单段前置思考 + 交互成果卡（无普通工具、无过渡语）时，用轻量单行 thinking
    out.push({ kind: 'thinking', text: processSteps[0].text });
  } else if (processSteps.length > 0) {
    out.push({ kind: 'process', steps: processSteps });
  }

  for (const trace of artifactTools) {
    out.push({ kind: 'artifact-tool', trace });
  }

  const finalText = tailTexts.join('\n\n').trim();
  if (finalText) {
    out.push({ kind: 'text', text: finalText });
  }

  return out;
}
