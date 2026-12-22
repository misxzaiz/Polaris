export interface ProviderKeyItem {
  id: string;
  key: string;
  label?: string;
  enabled?: boolean;
}

export interface KeyPoolProvider {
  id: string;
  apiKey?: string;
  keys?: ProviderKeyItem[];
  apiKeys?: ProviderKeyItem[];
  activeKeyId?: string;
  failover?: { enabled?: boolean; statusCodes?: number[] };
}

export declare const DEFAULT_FAILOVER_STATUS_CODES: number[];
export declare function normalizeFailoverStatusCodes(codes?: unknown): number[];
export declare function normalizeProviderKeys(provider: KeyPoolProvider): ProviderKeyItem[];
export declare function createKeyPool(nowFn?: () => number): {
  isCoolingDown(providerId: string, keyId: string): boolean;
  markFailure(providerId: string, keyId: string, statusCode: number): number;
  markSuccess(providerId: string, keyId: string): void;
  reset(providerId?: string): void;
  planCandidates(provider: KeyPoolProvider, opts?: { pinKeyId?: string }): ProviderKeyItem[];
  runWithFailover<T>(
    provider: KeyPoolProvider,
    executor: (entry: ProviderKeyItem, attempt: number) => Promise<T>,
    opts?: {
      pinKeyId?: string;
      signal?: AbortSignal;
      hasStartedOutput?: () => boolean;
      onSwitch?: (info: { from: ProviderKeyItem; next: ProviderKeyItem; status: number }) => void;
    },
  ): Promise<T>;
};
