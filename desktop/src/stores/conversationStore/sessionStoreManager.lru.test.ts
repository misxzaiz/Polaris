import { describe, expect, it, vi, beforeEach } from 'vitest';
import { MAX_CACHED_SESSIONS, sessionStoreManager } from './sessionStoreManager';
import { useViewStore } from '../viewStore';

vi.mock('@/services/transport', () => ({
  invoke: vi.fn(async () => ({})),
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
  currentMode: 'tauri',
}));

describe('sessionStoreManager LRU memory eviction (v11.3.0)', () => {
  beforeEach(() => {
    const state = sessionStoreManager.getState();
    for (const [, s] of state.stores.entries()) {
      try {
        s.getState().dispose();
      } catch {
        // ignore
      }
    }
    sessionStoreManager.setState({
      stores: new Map(),
      sessionMetadata: new Map(),
      activeSessionId: null,
      backgroundSessionIds: [],
      completedNotifications: [],
    });
    useViewStore.setState({ multiSessionIds: [] });
  });

  it('evicts oldest idle non-protected sessions once store count exceeds MAX_CACHED_SESSIONS', () => {
    const mgr = sessionStoreManager.getState();
    const createdIds: string[] = [];

    for (let i = 0; i < MAX_CACHED_SESSIONS + 4; i++) {
      const id = mgr.createSession({
        type: 'free',
        title: `session-${i}`,
        silentMode: true,
      });
      createdIds.push(id);
    }

    const after = sessionStoreManager.getState();
    expect(after.stores.size).toBe(MAX_CACHED_SESSIONS);
    // Earliest 4 idle silent sessions should have been evicted
    for (let i = 0; i < 4; i++) {
      expect(after.stores.has(createdIds[i])).toBe(false);
    }
    // Latest MAX_CACHED_SESSIONS should remain cached
    for (let i = 4; i < createdIds.length; i++) {
      expect(after.stores.has(createdIds[i])).toBe(true);
    }
  });

  it('exempts protected sessions and active sessions from LRU eviction', () => {
    const mgr = sessionStoreManager.getState();
    const protectedId = mgr.createSession({
      type: 'free',
      title: 'git-commit-helper',
      kind: 'commit-message',
      silentMode: true,
    });
    const activeId = mgr.createSession({
      type: 'free',
      title: 'active-chat',
      silentMode: false,
    });

    for (let i = 0; i < MAX_CACHED_SESSIONS + 5; i++) {
      mgr.createSession({
        type: 'free',
        title: `extra-${i}`,
        silentMode: true,
      });
    }

    const after = sessionStoreManager.getState();
    expect(after.stores.has(protectedId)).toBe(true);
    expect(after.stores.has(activeId)).toBe(true);
  });
});
