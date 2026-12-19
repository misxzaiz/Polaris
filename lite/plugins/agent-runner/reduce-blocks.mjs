/**
 * agent-runner 事件 → assistant blocks 纯归约函数。
 *
 * 从 server.mjs 的 syncTurnToSession 逐条抽出（语义/字段拼写/顺序完全一致），
 * 供两处复用：
 * - syncTurnToSession：本轮 AI 产出落档（行为不变）；
 * - buildRunSnapshot：SSE 订阅握手的「快照优先」帧——先发当前完整视图，
 *   再补发增量事件，消除手机弱网重连时的长重放。
 *
 * 纯函数：不碰 run 状态、不落档、无副作用。
 */

/**
 * 把 agent-runner 事件序列归约为 assistant 消息的 blocks 数组。
 * 返回 { blocks, text }：blocks 与前端 appendAssistantBlock 同形状；
 * text 是可见正文镜像（message.delta + stream.error 拼接）。
 * @param {Array<{seq:number,kind:string,payload?:object,at?:number}>} evs
 */
export function reduceEventsToBlocks(evs) {
  const blocks = [];
  let text = '';
  for (const ev of evs) {
    const p = ev.payload ?? {};
    if (ev.kind === 'message.reasoning' && p.delta) {
      const last = blocks[blocks.length - 1];
      if (last?.type === 'thinking') last.text += p.delta;
      else blocks.push({ type: 'thinking', text: p.delta });
    } else if (ev.kind === 'message.delta' && p.delta) {
      text += p.delta;
      const last = blocks[blocks.length - 1];
      if (last?.type === 'text') last.text += p.delta;
      else blocks.push({ type: 'text', text: p.delta });
    } else if (ev.kind === 'tool.args.delta') {
      // 流式预览增量：不落档（完整参数由收尾的 tool.card / tool.calls 帧承载）
    } else if (ev.kind === 'tool.card') {
      // 同 callId 可能连发两帧（首帧 args 恒为空、收尾帧才带完整参数），也可能
      // 由引擎在 turn 内实时上报一次、再由 runner 的回放段上报一次：一律按
      // callId 幂等——已存在则回填非空字段，绝不新建第二个块（否则工具卡重复）。
      const exist = blocks.find((b) => b.type === 'tool' && b.card?.callId === p.callId);
      if (exist) {
        if (p.name) exist.card.name = p.name;
        if (p.command) exist.card.command = p.command;
        if (p.argsJson) exist.card.argsJson = p.argsJson;
        // 首帧的 at 才是真派发时刻：已有时不覆盖（同 callId 第二帧只回填参数）
        if (!exist.card.startedAt && ev.at) exist.card.startedAt = ev.at;
      } else {
        blocks.push({ type: 'tool', card: { callId: p.callId, name: p.name, command: p.command, argsJson: p.argsJson, status: 'running', startedAt: ev.at } });
      }
    } else if (ev.kind === 'tool.result') {
      const card = blocks.find((b) => b.type === 'tool' && b.card?.callId === p.callId)?.card;
      if (card) {
        card.status = p.status === 'done' ? 'done' : p.status === 'denied' ? 'denied' : 'error';
        card.stdout = p.stdout; card.stderr = p.stderr; card.exitCode = p.exitCode;
        card.durationMs = p.durationMs; card.truncated = p.truncated;
      }
    } else if (ev.kind === 'tool.approval.required') {
      // 审批发起即落档（2026-12-07 审批离线可达）：让「待审批」状态进入会话档，
      // 换设备/刷新后从快照或整包都能看到 awaiting 卡，而不是等 120s 超时后只看到
      // 一张莫名 denied 卡。同 callId 已有卡（tool.card 先到）则原卡改 awaiting 并
      // 回填完整命令/参数；没有则新建 awaiting 卡。前端 liveTurn.handleToolEvent
      // 的实时渲染逻辑不受影响——本分支只服务服务端落档与快照归约。
      const exist = blocks.find((b) => b.type === 'tool' && b.card?.callId === p.callId);
      if (exist) {
        if (p.name) exist.card.name = p.name;
        if (p.command) exist.card.command = p.command;
        if (p.argsJson) exist.card.argsJson = p.argsJson;
        if (!exist.card.startedAt && ev.at) exist.card.startedAt = ev.at;
        exist.card.status = 'awaiting';
      } else {
        blocks.push({ type: 'tool', card: { callId: p.callId, name: p.name, command: p.command, argsJson: p.argsJson, status: 'awaiting', startedAt: ev.at } });
      }
    } else if (ev.kind === 'tool.approval.resolved') {
      const card = blocks.find((b) => b.type === 'tool' && b.card?.callId === p.callId)?.card;
      if (card && (card.status === 'running' || card.status === 'awaiting') && (p.decision === 'deny' || p.autoRejected)) card.status = 'denied';
    } else if (ev.kind === 'interactive.required') {
      blocks.push({ type: 'interactive', card: { callId: p.callId, kind: p.kind ?? 'question', title: p.title ?? '', payload: { options: p.options ?? [], fields: p.fields ?? [] }, status: 'awaiting' } });
    } else if (ev.kind === 'interactive.resolved') {
      const card = blocks.find((b) => b.type === 'interactive' && b.card?.callId === p.callId)?.card;
      if (card) { card.status = 'answered'; card.answer = p.answer ?? {}; }
    } else if (ev.kind === 'artifact.created') {
      blocks.push({ type: 'artifact', card: { callId: p.callId, rendererType: p.rendererType, title: p.title ?? '产物', status: 'ready', data: p.data ?? {} } });
    } else if (ev.kind === 'message.continued') {
      blocks.push({ type: 'notice', text: `[已自动续写 ${p.attempt ?? '?'}/${p.max ?? 3}]` });
    } else if (ev.kind === 'message.truncated') {
      blocks.push({ type: 'truncated', text: p.text ?? '回复因达到输出上限被截断' });
    } else if (ev.kind === 'stream.error') {
      // 错误同样要落档：上游 402/401、引擎崩、CLI 未登录都只会走到这里。
      // 不落的话刷新/换设备就只剩一条用户消息，看起来像「消息丢了」。
      blocks.push({ type: 'text', text: String(p.message ?? '流式请求失败') });
      text = text || String(p.message ?? '流式请求失败');
    }
  }
  return { blocks, text };
}
