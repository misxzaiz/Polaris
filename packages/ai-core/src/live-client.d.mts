export interface LiveRunEvent {
  kind: 'snapshot' | 'delta' | 'approval.required' | 'approval.resolved' | 'interactive.required' | 'done' | 'error' | 'other';
  text?: string;
  callId?: string;
  message?: string;
  type?: string;
  payload: Record<string, unknown>;
}

export declare function normalizeLiteEvent(evName: string, data: Record<string, unknown>): LiveRunEvent | null;
export declare function normalizeDesktopWsEvent(frame: Record<string, unknown>): LiveRunEvent | null;
export declare function createLiveApprovalActions(opts: {
  hostType: 'desktop' | 'lite';
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): {
  approve(args: { runId?: string; sessionId?: string; callId: string; decision: 'once' | 'always' | 'trust' | 'deny' }): Promise<boolean>;
  respondInteractive(args: { runId?: string; sessionId?: string; callId: string; answer: Record<string, unknown> }): Promise<boolean>;
};
