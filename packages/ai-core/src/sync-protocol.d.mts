export interface CanonicalMessage {
  id: string;
  role: 'user' | 'assistant';
  createdAt: number;
  content: unknown;
  blocks?: unknown[];
  attachments?: unknown[];
}

export declare function contentLengthForFingerprint(content: unknown): number;
export declare function prefixFingerprint(messages: unknown[], count?: number): string;
export declare function toCanonicalMessage(msg: Record<string, unknown>): CanonicalMessage;
export declare function canPushSessionSnapshot(localCount: number, remoteCount: number, explicitClear?: boolean): boolean;
