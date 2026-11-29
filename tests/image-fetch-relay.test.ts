import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clearImageFetchCache, relayImageFetch, type FetchImageMessage} from '../src/image-fetch-relay';
import {DEFAULT_THEME} from '../src/types';

const sender = {tab: {id: 7}, url: 'https://paper.example/read'} as chrome.runtime.MessageSender;
const request = vi.fn();
let hostMode: 'auto' | 'on' | 'off' = 'auto';

beforeEach(() => {
  clearImageFetchCache();
  hostMode = 'auto';
  request.mockReset();
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => ({[key]: {...DEFAULT_THEME, mode: hostMode, enabled: hostMode !== 'off'}}),
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function imageResponse(bytes: Uint8Array, contentType = 'image/png', status = 200, url = '') {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: new Headers({'content-type': contentType, 'content-length': String(bytes.byteLength)}),
    body: null,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

describe('relayImageFetch', () => {
  it('fetches cross-origin image bytes without credentials or referrer and caches repeated requests', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    request.mockResolvedValue(imageResponse(png, 'image/png; charset=binary', 200, 'https://cdn.example/fig1.png'));
    const message: FetchImageMessage = {type: 'semantic-dark:fetch-image', url: 'https://cdn.example/fig1.png'};

    const first = await relayImageFetch(message, sender);
    expect(first).toEqual({mimeType: 'image/png', base64: Buffer.from(png).toString('base64')});
    expect(request).toHaveBeenCalledTimes(1);
    const [, options] = request.mock.calls[0]!;
    expect(options.credentials).toBe('omit');
    expect(options.referrerPolicy).toBe('no-referrer');
    expect(options.redirect).toBe('manual');

    const second = await relayImageFetch(message, sender);
    expect(second).toEqual(first);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses to fetch when the sender host has disabled the extension', async () => {
    hostMode = 'off';
    const png = new Uint8Array([137, 80, 78, 71]);
    request.mockResolvedValue(imageResponse(png));
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/a.png'}, sender)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:secret@cdn.example/private.png',
    'data:image/png;base64,AAAA',
    'http://localhost:8080/secret.png',
    'http://sub.localhost/secret.png',
    'http://127.0.0.1:9000/secret.png',
    'http://127.255.0.1/secret.png',
    'http://[::1]:8080/secret.png',
    'http://[::ffff:127.0.0.1]/secret.png',
    'http://0.0.0.0/secret.png',
    'http://10.0.0.5/internal.png',
    'http://172.16.4.2/internal.png',
    'http://192.168.1.1/router.png',
    'http://169.254.169.254/latest/meta-data.png',
    'http://[fc00::1]/ula.png',
    'http://[fe80::1]/link-local.png',
    'http://printer.local/status.png',
    'http://service.internal/graph.png',
    'http://intranet/logo.png',
  ])('rejects disallowed, loopback, private, link-local, or local target %s for a public page', async (url) => {
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url}, sender)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects redirects to loopback or private hosts before following and checks final response.url', async () => {
    request.mockResolvedValueOnce({
      ok: false,
      status: 302,
      url: 'https://cdn.example/jump',
      headers: new Headers({location: 'http://127.0.0.1:8080/secret.png'}),
    });
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/jump'}, sender)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);

    request.mockResolvedValueOnce({
      ok: false,
      status: 302,
      url: 'https://cdn.example/jump2',
      headers: new Headers({location: 'http://10.0.0.1/secret.png'}),
    });
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/jump2'}, sender)).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);

    const png = new Uint8Array([137, 80, 78, 71]);
    request.mockResolvedValueOnce(imageResponse(png, 'image/png', 200, 'http://192.168.1.5/sneaky.png'));
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/sneaky'}, sender)).toBeNull();
  });

  it('allows loopback-to-loopback fetches for local dev/E2E while still blocking RFC1918/local hosts', async () => {
    const localSender = {tab: {id: 9}, url: 'http://127.0.0.1:4100/'} as chrome.runtime.MessageSender;
    const png = new Uint8Array([137, 80, 78, 71]);
    request.mockResolvedValueOnce(imageResponse(png, 'image/png', 200, 'http://127.0.0.1:4200/fig.png'));
    expect(await relayImageFetch(
      {type: 'semantic-dark:fetch-image', url: 'http://127.0.0.1:4200/fig.png'},
      localSender,
    )).toEqual({mimeType: 'image/png', base64: Buffer.from(png).toString('base64')});

    expect(await relayImageFetch(
      {type: 'semantic-dark:fetch-image', url: 'http://10.0.0.1/private.png'},
      localSender,
    )).toBeNull();
  });

  it('deduplicates concurrent in-flight fetches for the same URL and caps concurrency at 4', async () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    let resolveShared!: () => void;
    request.mockImplementationOnce(() => new Promise((resolve) => {
      resolveShared = () => resolve(imageResponse(png, 'image/png', 200, 'https://cdn.example/shared.png'));
    }));
    const sharedCalls = [
      relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/shared.png'}, sender),
      relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/shared.png'}, sender),
      relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/shared.png'}, sender),
    ];
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    resolveShared();
    const sharedResults = await Promise.all(sharedCalls);
    expect(sharedResults.every((r) => r?.mimeType === 'image/png')).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);

    request.mockReset();
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    request.mockImplementation((url: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active--;
          resolve(imageResponse(png, 'image/png', 200, url));
        });
      });
    });

    const batch = Array.from({length: 6}, (_, i) =>
      relayImageFetch({type: 'semantic-dark:fetch-image', url: `https://cdn.example/item-${i}.png`}, sender),
    );
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    expect(maxActive).toBe(4);
    while (resolvers.length > 0 || maxActive < 4) {
      const next = resolvers.shift();
      if (next) next();
      await Promise.resolve();
      await Promise.resolve();
      if (request.mock.calls.length === 6 && resolvers.length === 0) break;
    }
    const batchResults = await Promise.all(batch);
    expect(batchResults.every((r) => r?.mimeType === 'image/png')).toBe(true);
    expect(maxActive).toBe(4);
  });

  it('rejects non-image responses and oversized bodies', async () => {
    request.mockResolvedValueOnce(imageResponse(new Uint8Array([60, 104, 116, 109, 108, 62]), 'text/html'));
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/not-image'}, sender)).toBeNull();

    const oversized = new Uint8Array(2 * 1024 * 1024 + 1);
    request.mockResolvedValueOnce(imageResponse(oversized, 'image/png'));
    expect(await relayImageFetch({type: 'semantic-dark:fetch-image', url: 'https://cdn.example/huge.png'}, sender)).toBeNull();
  });

  it('rejects callers without an http(s) tab sender', async () => {
    expect(await relayImageFetch(
      {type: 'semantic-dark:fetch-image', url: 'https://cdn.example/a.png'},
      {url: 'chrome-extension://abc/popup.html'} as chrome.runtime.MessageSender,
    )).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});
