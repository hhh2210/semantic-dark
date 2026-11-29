import {afterEach, describe, expect, it, vi} from 'vitest';
import {allowedAssetActions, decideAsset, type AssetObservation} from '../../src/vision/action-policy';
import {classifyVisualResource} from '../../src/vision';

const pixels = {width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255])};
function observation(): AssetObservation {
  return {schema: 'semantic-dark.asset-decision.v1', source: 'local.png', pixels,
    classification: {...classifyVisualResource(pixels), kind: 'diagram', policy: 'diagram', confidence: 0.9},
    canvasBackground: '#111416', elementBackground: 'transparent', parentBackground: '#333'};
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('asset action decision boundary', () => {
  it('keeps the current router as the default and explicitly identifies its authority', async () => {
    const result = await decideAsset(observation(), undefined, new AbortController().signal);
    expect(result).toEqual({action: 'diagram', authority: 'heuristic', reason: 'existing-feature-router'});
  });

  it('allows a provider to preserve an otherwise recolored asset', async () => {
    const provider = {decide: vi.fn(async () => ({action: 'keep'}))};
    expect(await decideAsset(observation(), provider, new AbortController().signal))
      .toMatchObject({action: 'keep', authority: 'provider'});
    expect(provider.decide.mock.calls[0]).toEqual([observation(), ['keep', 'dim', 'diagram'], expect.any(AbortSignal)]);
  });

  it.each([null, {}, {action: 'invert-page'}, {action: 'monochrome'}, {action: 1}])(
    'rejects invalid or inadmissible provider response %j', async (answer) => {
      expect(await decideAsset(observation(), {decide: async () => answer}, new AbortController().signal))
        .toMatchObject({action: 'keep', authority: 'fallback', reason: 'invalid-or-disallowed-action'});
    });

  it('offers a white backing only for eligible transparent artwork', () => {
    const classification = observation().classification;
    expect(allowedAssetActions(classification)).not.toContain('backplate');
    classification.features.transparentRatio = 0.5;
    expect(allowedAssetActions(classification)).toContain('backplate');
    classification.kind = 'icon'; classification.policy = 'keep';
    expect(allowedAssetActions(classification)).toEqual(['keep', 'dim', 'backplate']);
  });

  it('never lets a photo decision select monochrome or diagram recoloring', () => {
    expect(allowedAssetActions({...observation().classification, kind: 'photo'})).toEqual(['keep', 'dim']);
  });

  it('allows diagram action on flat white-paper screenshots for System 1 while blocking shaded products on white', () => {
    const base = observation().classification;
    const flatWhitePaperScreenshot = {
      ...base,
      kind: 'screenshot' as const,
      policy: 'dim' as const,
      features: {
        ...base.features,
        borderLightRatio: 0.85,
        nearWhiteRatio: 0.7,
        foregroundBucketCount: 4,
        foregroundLuminanceLevels: 3,
      },
    };
    expect(allowedAssetActions(flatWhitePaperScreenshot)).toEqual(['keep', 'dim', 'diagram']);
    expect(allowedAssetActions({
      ...flatWhitePaperScreenshot,
      features: {...flatWhitePaperScreenshot.features, foregroundBucketCount: 24, foregroundLuminanceLevels: 8},
    })).toEqual(['keep', 'dim']);
    expect(allowedAssetActions({
      ...flatWhitePaperScreenshot,
      features: {...flatWhitePaperScreenshot.features, borderLightRatio: 0.2, nearWhiteRatio: 0.2},
    })).toEqual(['keep', 'dim']);
  });

  it.each([0.57, NaN, Infinity])('does not call a model below the existing eligibility gate (%s)', async confidence => {
    const input = observation(); input.classification.confidence = confidence;
    const provider = {decide: vi.fn()};
    expect(await decideAsset(input, provider, new AbortController().signal)).toMatchObject({action: 'keep'});
    expect(provider.decide).not.toHaveBeenCalled();
  });

  it('does not let the provider mutate its action allowlist', async () => {
    const input = observation(); input.classification.kind = 'photo';
    const result = await decideAsset(input, {decide: async (_input, allowed) => {
      try { (allowed as string[]).push('diagram'); } catch { /* frozen */ }
      return {action: 'diagram'};
    }}, new AbortController().signal);
    expect(result).toMatchObject({action: 'keep', authority: 'fallback'});
  });

  it('rejects a result past the monotonic deadline even before the timer can fire', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const result = await decideAsset(observation(), {decide: async () => {
      now.mockReturnValue(501);
      return {action: 'diagram'};
    }}, new AbortController().signal, 500);
    expect(result).toMatchObject({action: 'keep', reason: 'timeout'});
  });

  it('bounds a hung provider and aborts its request', async () => {
    vi.useFakeTimers();
    let requestSignal!: AbortSignal;
    const result = decideAsset(observation(), {decide: async (_input, _allowed, signal) => {
      requestSignal = signal;
      return new Promise(() => {});
    }}, new AbortController().signal, 50);
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toMatchObject({action: 'keep', reason: 'timeout'});
    expect(requestSignal.aborted).toBe(true);
  });

  it('cancels without waiting for a provider that ignores abort', async () => {
    const abort = new AbortController();
    const result = decideAsset(observation(), {decide: async () => new Promise(() => {})}, abort.signal);
    abort.abort();
    expect(await result).toMatchObject({action: 'keep', reason: 'cancelled'});
  });

  it('preserves the source on backend failure', async () => {
    expect(await decideAsset(observation(), {decide: async () => { throw Error('unavailable'); }},
      new AbortController().signal)).toMatchObject({action: 'keep', reason: 'provider-error'});
  });
});
