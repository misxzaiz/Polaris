import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpTransport } from './httpTransport';

vi.mock('./auth', () => ({
  getTokenMd5: () => 'test-token-md5',
  storeTokenMd5: vi.fn(),
}));

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  sent: string[] = [];
  onclose: (() => void) | null = null;
  private listeners = new Map<string, Set<(ev?: unknown) => void>>();

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev?: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }

  removeEventListener(type: string, cb: (ev?: unknown) => void) {
    this.listeners.get(type)?.delete(cb);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emit(type: string, ev?: unknown) {
    if (type === 'open') this.readyState = FakeWebSocket.OPEN;
    this.listeners.get(type)?.forEach((cb) => cb(ev));
  }
}

describe('httpTransport.listen (v11.3.0 non-blocking subscribe & cleanup)', () => {
  const origWs = globalThis.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    vi.restoreAllMocks();
  });

  it('registers listener immediately before WS opens and syncs subscription on open', async () => {
    const transport = createHttpTransport('http://127.0.0.1:9829');
    const handler = vi.fn();

    // Must resolve without waiting for WS open
    const unlisten = await transport.listen('chat-event', handler);
    expect(FakeWebSocket.instances).toHaveLength(1);

    const ws = FakeWebSocket.instances[0];
    ws.emit('open');

    // syncSubscriptions() should have sent subscribe for chat-event
    expect(ws.sent.some((m) => m.includes('"type":"subscribe"') && m.includes('chat-event'))).toBe(true);

    // Incoming event should reach registered handler
    ws.emit('message', {
      data: JSON.stringify({ event: 'chat-event', payload: { ok: true }, seq: 1 }),
    });
    expect(handler).toHaveBeenCalledWith({ ok: true });

    unlisten();
    transport.disconnect?.();
  });

  it('removes global window/document listeners on disconnect', () => {
    const docRemove = vi.spyOn(document, 'removeEventListener');
    const winRemove = vi.spyOn(window, 'removeEventListener');

    const transport = createHttpTransport('http://127.0.0.1:9829');
    transport.disconnect?.();

    expect(docRemove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(winRemove).toHaveBeenCalledWith('online', expect.any(Function));
    expect(winRemove).toHaveBeenCalledWith('focus', expect.any(Function));
  });
});
