import {configStorageKey, normalizeThemeConfig, type ThemeConfig} from './types';
import type {AssetDecisionHints} from './content/local-model-provider';

export interface AssetDecisionMessage {
  type: 'semantic-dark:asset-decision';
  pixels: {width: number; height: number; data: number[]};
  background: string;
  canvasBackground: string;
  allowed: string[];
  hints?: AssetDecisionHints;
}

const VALID_ACTIONS = new Set(['keep', 'dim', 'monochrome', 'diagram', 'backplate']);
const VALID_KINDS = new Set(['photo', 'icon', 'diagram', 'screenshot', 'unknown']);

function sanitizeHints(raw: unknown): AssetDecisionHints | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.kind !== 'string' || !VALID_KINDS.has(record.kind)) return undefined;
  const ratio = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
  const lightPixelRatio = ratio(record.lightPixelRatio);
  const borderLightRatio = ratio(record.borderLightRatio);
  const nearWhiteRatio = ratio(record.nearWhiteRatio);
  const transparentRatio = ratio(record.transparentRatio);
  if (lightPixelRatio === null || borderLightRatio === null ||
      nearWhiteRatio === null || transparentRatio === null) {
    return undefined;
  }
  return {
    kind: record.kind as AssetDecisionHints['kind'],
    lightPixelRatio,
    borderLightRatio,
    nearWhiteRatio,
    transparentRatio,
  };
}

/** Fixed loopback destination; per-site opt-in is checked in the privileged process. */
export async function relayAssetDecision(message: AssetDecisionMessage, sender: chrome.runtime.MessageSender) {
  const keep = null;
  if (sender.tab?.id == null || !sender.url) return keep;
  let url: URL;
  try { url = new URL(sender.url); } catch { return keep; }
  if (!['http:', 'https:'].includes(url.protocol)) return keep;
  const key = configStorageKey(url.host);
  const record = await chrome.storage.local.get(key);
  const config = normalizeThemeConfig(record[key] as Partial<ThemeConfig> | undefined);
  if (!config.localModel || config.mode === 'off') return keep;
  const {width, height, data} = message.pixels ?? {};
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 128 || height > 128 || !Array.isArray(data) || data.length !== width * height * 4 ||
      data.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return keep;
  const allowed = message.allowed?.filter(action => VALID_ACTIONS.has(action));
  if (!allowed?.includes('keep')) return keep;
  const hints = sanitizeHints(message.hints);
  try {
    const response = await fetch('http://127.0.0.1:18949/decide', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        pixels: {width, height, data},
        background: message.background,
        canvasBackground: message.canvasBackground,
        allowed,
        ...(hints ? {hints} : {}),
      }),
      signal: AbortSignal.timeout(450),
    });
    if (!response.ok) return keep;
    const answer: unknown = await response.json();
    if (!answer || typeof answer !== 'object' || !('action' in answer) || !allowed.includes(String(answer.action))) return keep;
    return {action: String(answer.action), cached: 'cached' in answer && answer.cached === true};
  } catch { return keep; }
}
