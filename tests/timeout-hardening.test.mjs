import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pluginToCapability } from '../src/core/plugins.ts';
import { generateImages } from '../src/core/image-gen.ts';
import { createShellBridge } from '../src/core/bridges/shell.ts';
import { BridgeError } from '../src/core/bridge.ts';
import { listTempFiles, saveTempFile } from '../src/core/temp-files.ts';

describe('tool timeout & concurrency hardening', () => {
  it('plugin HTTP tools inherit loop timeout instead of forcing 0, and default relay timeout to 60s', async () => {
    let seenTimeout = -1;
    const cap = pluginToCapability(
      {
        id: 'demo_plugin',
        name: 'Demo',
        version: '1.0.0',
        tools: [
          {
            name: 'ping',
            label: 'Ping',
            description: 'ping endpoint',
            parameters: { type: 'object', properties: {} },
            http: { url: 'https://example.com/ping', method: 'GET' },
          },
        ],
      },
      async (req) => {
        seenTimeout = req.timeoutMs ?? -1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      () => ({ requestTimeoutMs: 0 }),
    );

    assert.equal(cap.tools[0].timeoutMs, undefined);
    await cap.tools[0].run({});
    assert.equal(seenTimeout, 60_000);
  });

  it('generateImages uses 120s default timeout when cfg.timeoutMs is 0/unset, and honors explicit positive timeout', async () => {
    const seen = [];
    const relay = async (req) => {
      seen.push(req.timeoutMs);
      return new Response(
        JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }] }),
        { status: 200 },
      );
    };

    await generateImages({ baseUrl: 'https://example.com/v1', model: 'img', timeoutMs: 0 }, relay, { prompt: 'cat' });
    await generateImages({ baseUrl: 'https://example.com/v1', model: 'img', timeoutMs: 45_000 }, relay, { prompt: 'dog' });
    assert.deepEqual(seen, [120_000, 45_000]);
  });

  it('ShellBridge.native distinguishes TimeoutError from unreachable network error', async () => {
    const origFetch = globalThis.fetch;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const bridge = createShellBridge({ platform: 'android' });

      globalThis.fetch = async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      };
      await assert.rejects(
        () => bridge.native('device.info'),
        (e) => e instanceof BridgeError && e.code === 'timeout' && e.message.includes('超时'),
      );

      globalThis.fetch = async () => {
        throw new TypeError('fetch failed');
      };
      await assert.rejects(
        () => bridge.native('device.info'),
        (e) => e instanceof BridgeError && e.code === 'unreachable',
      );
    } finally {
      globalThis.fetch = origFetch;
      console.warn = origWarn;
    }
  });

  it('saveTempFile serializes concurrent index updates even across fresh TempKv wrappers sharing lockKey', async () => {
    const store = new Map();
    const makeWrapper = () => ({
      lockKey: 'test-temp-lock',
      async get(k) {
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 6)));
        return store.get(k);
      },
      async set(k, v) {
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 6)));
        if (v === null) store.delete(k);
        else store.set(k, structuredClone(v));
      },
      async del(k) {
        store.delete(k);
      },
      async keys() {
        return [...store.keys()];
      },
    });

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        saveTempFile(makeWrapper(), {
          name: `sheet_${i}.csv`,
          mime: 'text/csv',
          text: `a,b\n${i},${i * 2}`,
          source: 'ai',
        }),
      ),
    );

    const list = await listTempFiles(makeWrapper());
    assert.equal(list.length, 10);
  });
});
