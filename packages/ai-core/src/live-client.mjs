/**
 * 活会话跨端观看与统一审批客户端（@polaris/ai-core，W3-X6）：
 * - 统一事件词汇：LiveRunEvent（delta / tool.approval.required / interactive.required / done / error）
 * - 适配 Lite（SSE /api/agent/events + /api/agent/approve + /api/agent/interactive）
 *   与 Desktop（WS /api/ws?ticket=... + /api/respond-permission-request）两条协议。
 */

export function normalizeLiteEvent(evName, data) {
  if (!data || typeof data !== 'object') return null;
  if (evName === 'snapshot') return { kind: 'snapshot', payload: data };
  if (evName === 'run-ended') return { kind: 'done', payload: data };
  const t = data.type;
  if (t === 'message.delta') return { kind: 'delta', text: String(data.text ?? ''), payload: data };
  if (t === 'tool.approval.required') return { kind: 'approval.required', callId: String(data.callId ?? ''), payload: data };
  if (t === 'tool.approval.resolved') return { kind: 'approval.resolved', callId: String(data.callId ?? ''), payload: data };
  if (t === 'interactive.required') return { kind: 'interactive.required', callId: String(data.callId ?? ''), payload: data };
  if (t === 'loop.done' || t === 'message.done') return { kind: 'done', payload: data };
  if (t === 'stream.error') return { kind: 'error', message: String(data.error ?? 'stream error'), payload: data };
  return { kind: 'other', type: String(t ?? evName), payload: data };
}

export function normalizeDesktopWsEvent(frame) {
  if (!frame || typeof frame !== 'object') return null;
  if (frame.event === 'chat-event' && frame.payload && typeof frame.payload === 'object') {
    const p = frame.payload;
    if (p.type === 'assistant_delta' || p.type === 'text_delta') {
      return { kind: 'delta', text: String(p.text ?? p.delta ?? ''), payload: p };
    }
    if (p.type === 'permission_request') {
      return { kind: 'approval.required', callId: String(p.requestId ?? p.callId ?? ''), payload: p };
    }
    if (p.type === 'session_end') {
      return { kind: 'done', payload: p };
    }
    if (p.type === 'error') {
      return { kind: 'error', message: String(p.message ?? p.error ?? 'error'), payload: p };
    }
  }
  return { kind: 'other', type: String(frame.event ?? frame.type ?? 'unknown'), payload: frame.payload ?? frame };
}

export function createLiveApprovalActions({ hostType, baseUrl, token, fetchImpl = globalThis.fetch }) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  return {
    async approve({ runId, sessionId, callId, decision }) {
      if (hostType === 'lite') {
        const res = await fetchImpl(`${clean}/api/agent/approve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ runId, sessionId, callId, decision }),
        });
        return res.ok;
      }
      const res = await fetchImpl(`${clean}/api/respond-permission-request`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          requestId: callId,
          approved: decision !== 'deny',
          scope: decision,
        }),
      });
      return res.ok;
    },
    async respondInteractive({ runId, sessionId, callId, answer }) {
      const url = hostType === 'lite' ? `${clean}/api/agent/interactive` : `${clean}/api/chat/answer-question`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ runId, sessionId, callId, answer }),
      });
      return res.ok;
    },
  };
}
