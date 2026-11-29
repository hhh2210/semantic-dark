import {configStorageKey, normalizeThemeConfig, type ThemeConfig} from './types';

export interface FetchImageMessage {
  type: 'semantic-dark:fetch-image';
  url: string;
}

export interface FetchImageResponse {
  mimeType: string;
  base64: string;
}

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const MAX_CONCURRENT_FETCHES = 4;
const MAX_QUEUED_FETCHES = 32;
const MAX_CACHE_ENTRIES = 32;
const MAX_CACHE_BYTES = 12 * 1024 * 1024;

interface CacheEntry {
  response: FetchImageResponse;
  bytes: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<FetchImageResponse | null>>();
let cachedBytes = 0;
let activeFetches = 0;
const waitQueue: Array<() => void> = [];

export function clearImageFetchCache(): void {
  cache.clear();
  inFlight.clear();
  cachedBytes = 0;
}

/**
 * Fetch cross-origin image bytes from the extension service worker so the
 * content script can classify CDN assets without CORS headers.
 * Credentials and referrers are always omitted; private/intranet targets are
 * rejected before and after redirects; nothing leaves the browser.
 */
export async function relayImageFetch(
  message: FetchImageMessage,
  sender: chrome.runtime.MessageSender,
): Promise<FetchImageResponse | null> {
  if (sender.tab?.id == null || !sender.url) return null;
  const senderUrl = parseHttpUrl(sender.url);
  if (!senderUrl) return null;
  if (!(await isHostEnabled(senderUrl.host))) return null;

  const allowLoopback = classifyHost(senderUrl.hostname) === 'loopback';
  const targetUrl = parseAllowedTargetUrl(message.url, allowLoopback);
  if (!targetUrl) return null;

  const scope = allowLoopback ? 'loopback' : 'public';
  const cacheKey = `${scope}:${targetUrl.href}`;
  const hit = cache.get(cacheKey);
  if (hit) {
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    return hit.response;
  }

  const pending = inFlight.get(cacheKey);
  if (pending) return pending;

  const job = executeBoundedFetch(targetUrl.href, allowLoopback, cacheKey);
  inFlight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    if (inFlight.get(cacheKey) === job) inFlight.delete(cacheKey);
  }
}

async function isHostEnabled(host: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.storage?.local?.get !== 'function') {
    return false;
  }
  try {
    const key = configStorageKey(host);
    const record = await chrome.storage.local.get(key);
    const config = normalizeThemeConfig(record[key] as Partial<ThemeConfig> | undefined);
    return config.mode !== 'off';
  } catch {
    return false;
  }
}

async function acquireFetchSlot(): Promise<boolean> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches++;
    return true;
  }
  if (waitQueue.length >= MAX_QUEUED_FETCHES) return false;
  await new Promise<void>((resolve) => waitQueue.push(resolve));
  activeFetches++;
  return true;
}

function releaseFetchSlot(): void {
  activeFetches = Math.max(0, activeFetches - 1);
  const next = waitQueue.shift();
  if (next) next();
}

async function executeBoundedFetch(
  initialUrl: string,
  allowLoopback: boolean,
  cacheKey: string,
): Promise<FetchImageResponse | null> {
  if (!(await acquireFetchSlot())) return null;
  try {
    const response = await fetchFollowingSafeRedirects(initialUrl, allowLoopback);
    if (!response || !response.ok) return null;

    // Also validate final response.url in case the runtime resolved a redirect.
    if (response.url && !parseAllowedTargetUrl(response.url, allowLoopback)) return null;

    const rawType = response.headers.get('content-type') ?? '';
    const mimeType = rawType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!mimeType.startsWith('image/')) return null;

    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) return null;

    const bytes = await readBoundedBytes(response, MAX_IMAGE_BYTES);
    if (!bytes || bytes.byteLength === 0) return null;

    const payload: FetchImageResponse = {
      mimeType,
      base64: bytesToBase64(bytes),
    };
    remember(cacheKey, payload, bytes.byteLength);
    return payload;
  } catch {
    return null;
  } finally {
    releaseFetchSlot();
  }
}

async function fetchFollowingSafeRedirects(
  initialUrl: string,
  allowLoopback: boolean,
): Promise<Response | null> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(currentUrl, {
      method: 'GET',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) return null;
      let resolved: string;
      try { resolved = new URL(location, currentUrl).href; } catch { return null; }
      const next = parseAllowedTargetUrl(resolved, allowLoopback);
      if (!next) return null;
      currentUrl = next.href;
      continue;
    }
    return response;
  }
  return null;
}

function parseHttpUrl(input: unknown): URL | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

export function parseAllowedTargetUrl(input: unknown, allowLoopback = false): URL | null {
  const url = parseHttpUrl(input);
  if (!url || url.username || url.password) return null;
  const hostClass = classifyHost(url.hostname);
  if (hostClass === 'private') return null;
  if (hostClass === 'loopback' && !allowLoopback) return null;
  return url;
}

export function classifyHost(rawHostname: string): 'loopback' | 'private' | 'public' {
  const host = rawHostname.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (!host) return 'private';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.arpa')) return 'private';

  const ipv4 = parseIpv4(host);
  if (ipv4) return classifyIpv4(ipv4);

  if (host.includes(':')) return classifyIpv6(host);

  // Single-label hostnames (e.g. "intranet") are never public internet hosts.
  if (!host.includes('.')) return 'private';
  return 'public';
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function classifyIpv4([a, b]: [number, number, number, number]): 'loopback' | 'private' | 'public' {
  if (a === 127) return 'loopback';
  if (a === 0 || a === 10 || a >= 224) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  if (a === 169 && b === 254) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  return 'public';
}

function classifyIpv6(host: string): 'loopback' | 'private' | 'public' {
  const withoutZone = host.split('%', 1)[0] ?? host;
  if (withoutZone === '::1' || withoutZone === '0:0:0:0:0:0:0:1') return 'loopback';
  if (withoutZone === '::' || withoutZone === '0:0:0:0:0:0:0:0') return 'private';

  // IPv4-mapped IPv6 in dotted form (`::ffff:127.0.0.1`) or hex form (`::ffff:7f00:1`).
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(withoutZone);
  if (mappedDotted) {
    const ipv4 = parseIpv4(mappedDotted[1]!);
    return ipv4 ? classifyIpv4(ipv4) : 'private';
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(withoutZone);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1]!, 16);
    const lo = Number.parseInt(mappedHex[2]!, 16);
    return classifyIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }

  const firstHextet = withoutZone.split(':', 1)[0] ?? '';
  if (firstHextet) {
    const value = Number.parseInt(firstHextet, 16);
    if (Number.isFinite(value)) {
      // fc00::/7 (unique local), fe80::/10 (link-local), ff00::/8 (multicast)
      if ((value & 0xfe00) === 0xfc00) return 'private';
      if ((value & 0xffc0) === 0xfe80) return 'private';
      if ((value & 0xff00) === 0xff00) return 'private';
    }
  }
  return 'public';
}

async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array | null> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    return buffer.byteLength <= limit ? new Uint8Array(buffer) : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function remember(key: string, response: FetchImageResponse, bytes: number): void {
  if (bytes > MAX_CACHE_BYTES) return;
  const existing = cache.get(key);
  if (existing) {
    cachedBytes -= existing.bytes;
    cache.delete(key);
  }
  while (cache.size >= MAX_CACHE_ENTRIES || cachedBytes + bytes > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) cachedBytes -= oldest.bytes;
  }
  cache.set(key, {response, bytes});
  cachedBytes += bytes;
}
