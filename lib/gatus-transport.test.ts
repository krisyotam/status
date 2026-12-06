import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockAgent } from 'undici';
import { createSecureContext } from 'node:tls';
import { Agent } from 'undici';

vi.mock('server-only', () => ({}));
vi.mock('node:tls', async (original) => {
  const tls = await original<typeof import('node:tls')>();
  return { ...tls, createSecureContext: vi.fn(tls.createSecureContext) };
});
vi.mock('undici', async (original) => {
  const undici = await original<typeof import('undici')>();
  return { ...undici, Agent: vi.fn(function () { return transport; }) };
});

let transport: MockAgent;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'production');
  transport = new MockAgent();
  transport.disableNetConnect();
});

afterEach(async () => {
  await transport.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Gatus transport', () => {
  it('uses native fetch with an exclusive verified hybrid TLS dispatcher and Next cache options', async () => {
    transport.get('https://gatus.test').intercept({ path: '/api/v1/config' }).reply(200, { announcements: [] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const { fetchGatus } = await import('./gatus-transport');
    const response = await fetchGatus('https://gatus.test/api/v1/config');
    expect(await response.json()).toEqual({ announcements: [] });
    const policy = {
      minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768', rejectUnauthorized: true,
    };
    expect(createSecureContext).toHaveBeenCalledWith(policy);
    expect(Agent).toHaveBeenCalledWith({ connect: { ...policy, timeout: 4_500 } });
    expect(fetchSpy).toHaveBeenCalledWith('https://gatus.test/api/v1/config', expect.objectContaining({
      dispatcher: transport, next: { revalidate: 30 }, redirect: 'manual', signal: expect.any(AbortSignal),
    }));
    expect(timeoutSpy).toHaveBeenCalledWith(4_500);
    transport.assertNoPendingInterceptors();
    fetchSpy.mockRestore();
    timeoutSpy.mockRestore();
  });

  it.each(['http://gatus.test/api', 'http://127.0.0.1:8091/api', 'file:///api', 'invalid'])('rejects production URL %s before dispatch', async (url) => {
    const { fetchGatus } = await import('./gatus-transport');
    await expect(fetchGatus(url)).rejects.toMatchObject({ code: 'url-policy' });
    expect(Agent).not.toHaveBeenCalled();
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])('retains explicit development loopback HTTP on %s', async (host) => {
    vi.stubEnv('NODE_ENV', 'development');
    transport.get(`http://${host}:8091`).intercept({ path: '/api' }).reply(200, []);
    const { fetchGatus } = await import('./gatus-transport');
    expect((await fetchGatus(`http://${host}:8091/api`)).ok).toBe(true);
    transport.assertNoPendingInterceptors();
  });

  it('rejects remote development HTTP and deceptive loopback hostnames', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { fetchGatus } = await import('./gatus-transport');
    for (const host of ['gatus.test', 'localhost.example.com', '127.0.0.1.example.com']) {
      await expect(fetchGatus(`http://${host}/api`)).rejects.toMatchObject({ code: 'url-policy' });
    }
    expect(Agent).not.toHaveBeenCalled();
  });

  it('fails clearly on a runtime without the required group, without dispatch or retry', async () => {
    vi.mocked(createSecureContext).mockImplementationOnce(() => { throw new Error('synthetic unsupported group'); });
    const { fetchGatus } = await import('./gatus-transport');
    await expect(fetchGatus('https://gatus.test/api')).rejects.toMatchObject({ code: 'runtime-policy' });
    expect(Agent).not.toHaveBeenCalled();
  });

  it.each([301, 302, 303, 307, 308])('follows an HTTPS %s redirect while retaining the signal and dispatcher', async (status) => {
    transport.get('https://gatus.test').intercept({ path: '/api' }).reply(status, '', { headers: { location: '/next?query=1' } });
    transport.get('https://gatus.test').intercept({ path: '/next?query=1' }).reply(200, [1]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { fetchGatus } = await import('./gatus-transport');
    expect(await (await fetchGatus('https://gatus.test/api')).json()).toEqual([1]);
    const calls = fetchSpy.mock.calls.slice(-2);
    expect(calls[0][1]?.signal).toBe(calls[1][1]?.signal);
    expect(calls[0][1]).toEqual(calls[1][1]);
    transport.assertNoPendingInterceptors();
    fetchSpy.mockRestore();
  });

  it('rejects a downgrade before requesting even a development loopback target', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    transport.get('https://gatus.test').intercept({ path: '/api' }).reply(302, '', { headers: { location: 'http://127.0.0.1:8091/api' } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { fetchGatus } = await import('./gatus-transport');
    await expect(fetchGatus('https://gatus.test/api')).rejects.toMatchObject({ code: 'redirect-policy' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('permits a development HTTP upgrade but rejects a subsequent downgrade', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    transport.get('http://127.0.0.1:8091').intercept({ path: '/api' }).reply(302, '', { headers: { location: 'https://gatus.test/api' } });
    transport.get('https://gatus.test').intercept({ path: '/api' }).reply(302, '', { headers: { location: 'http://127.0.0.1:8091/next' } });
    const { fetchGatus } = await import('./gatus-transport');
    await expect(fetchGatus('http://127.0.0.1:8091/api')).rejects.toMatchObject({ code: 'redirect-policy' });
    transport.assertNoPendingInterceptors();
  });

  it('bounds redirect loops and preserves terminal HTTP errors', async () => {
    transport.get('https://gatus.test').intercept({ path: '/loop' }).reply(302, '', { headers: { location: '/loop' } }).times(21);
    transport.get('https://gatus.test').intercept({ path: '/error' }).reply(503, 'unavailable');
    const { fetchGatus } = await import('./gatus-transport');
    await expect(fetchGatus('https://gatus.test/loop')).rejects.toMatchObject({ code: 'redirect-policy' });
    expect((await fetchGatus('https://gatus.test/error')).status).toBe(503);
    transport.assertNoPendingInterceptors();
  });

  it('does not retry handshake failures with another dispatcher or weaker policy', async () => {
    transport.get('https://gatus.test').intercept({ path: '/api' }).replyWithError(new Error('synthetic TLS failure'));
    const { fetchGatus } = await import('./gatus-transport');
    await expect(fetchGatus('https://gatus.test/api')).rejects.toThrow();
    expect(Agent).toHaveBeenCalledTimes(1);
    transport.assertNoPendingInterceptors();
  });

  it('retains policy on Next 16.2.6 cache misses and background revalidation', async () => {
    const { createPatchedFetcher } = await import('next/dist/server/lib/patch-fetch');
    type FetchData = { headers: Record<string, string>; body: string; status: number; url: string };
    const entries = new Map<string, { kind: string; data: FetchData; revalidate: number }>();
    let stale = false;
    const store = {
      route: '/', isStaticGeneration: false,
      pendingRevalidates: {} as Record<string, Promise<unknown>>,
      incrementalCache: {
        generateCacheKey: async (url: string) => url,
        lock: async () => () => {},
        get: async (key: string) => entries.has(key) ? { value: entries.get(key), isStale: stale } : null,
        set: async (key: string, value: { kind: string; data: FetchData; revalidate: number }) => { entries.set(key, value); },
      },
    };
    const originFetch = vi.fn(globalThis.fetch);
    const patched = createPatchedFetcher(originFetch, {
      workAsyncStorage: { getStore: () => store },
      workUnitAsyncStorage: { getStore: () => undefined },
    } as unknown as Parameters<typeof createPatchedFetcher>[1]);
    vi.stubGlobal('fetch', patched);
    try {
      transport.get('https://gatus.test').intercept({ path: '/cached' }).reply(200, [1]);
      const { fetchGatus } = await import('./gatus-transport');
      expect(await (await fetchGatus('https://gatus.test/cached')).json()).toEqual([1]);
      await Promise.all(Object.values(store.pendingRevalidates));
      expect(entries.get('https://gatus.test/cached')?.revalidate).toBe(30);
      expect(await (await fetchGatus('https://gatus.test/cached')).json()).toEqual([1]);
      expect(originFetch).toHaveBeenCalledTimes(1);

      stale = true;
      transport.get('https://gatus.test').intercept({ path: '/cached' }).reply(200, [2]);
      expect(await (await fetchGatus('https://gatus.test/cached')).json()).toEqual([1]);
      await Promise.all(Object.values(store.pendingRevalidates));
      stale = false;
      expect(await (await fetchGatus('https://gatus.test/cached')).json()).toEqual([2]);
      expect(originFetch).toHaveBeenCalledTimes(2);
      for (const [, init] of originFetch.mock.calls) {
        expect(init).toMatchObject({ dispatcher: transport, redirect: 'manual' });
      }
      // Next deliberately removes the foreground signal during stale refresh.
      expect(originFetch.mock.calls[1][1]?.signal).toBeUndefined();

      stale = true;
      transport.get('https://gatus.test').intercept({ path: '/cached' }).reply(302, '', { headers: { location: 'http://127.0.0.1:8091/api' } });
      expect(await (await fetchGatus('https://gatus.test/cached')).json()).toEqual([2]);
      await Promise.all(Object.values(store.pendingRevalidates));
      expect(originFetch).toHaveBeenCalledTimes(3);
      expect(originFetch.mock.calls[2][1]).toMatchObject({ dispatcher: transport, redirect: 'manual' });
      transport.assertNoPendingInterceptors();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
