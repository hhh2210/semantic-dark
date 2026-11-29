import {afterEach, describe, expect, it, vi} from 'vitest';
import {ImageThemeEngine} from '../../src/content/image-engine';
import {localModelProvider} from '../../src/content/local-model-provider';
import {DEFAULT_THEME} from '../../src/types';
import {classifyVisualResource} from '../../src/vision';
import type {AssetObservation} from '../../src/vision/action-policy';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.innerHTML = '<head></head><body></body>';
});

function makeWhitePaperSchematic(width: number, height: number): {width: number; height: number; data: Uint8ClampedArray} {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const ny = y / height;
      const box1 = (nx >= 0.12 && nx <= 0.42 && (Math.abs(ny - 0.25) < 0.025 || Math.abs(ny - 0.65) < 0.025)) ||
        (ny >= 0.25 && ny <= 0.65 && (Math.abs(nx - 0.12) < 0.015 || Math.abs(nx - 0.42) < 0.015));
      const box2 = (nx >= 0.58 && nx <= 0.88 && (Math.abs(ny - 0.25) < 0.025 || Math.abs(ny - 0.65) < 0.025)) ||
        (ny >= 0.25 && ny <= 0.65 && (Math.abs(nx - 0.58) < 0.015 || Math.abs(nx - 0.88) < 0.015));
      const arrow = Math.abs(ny - 0.45) < 0.025 && nx > 0.42 && nx < 0.58;
      const lines = (Math.abs(ny - 0.38) < 0.02 || Math.abs(ny - 0.52) < 0.02) &&
        ((nx > 0.16 && nx < 0.38) || (nx > 0.62 && nx < 0.84));
      const rgba = box1 || box2 || arrow || lines ? [24, 28, 34, 255] : [253, 253, 253, 255];
      data.set(rgba, (y * width + x) * 4);
    }
  }
  return {width, height, data};
}

describe('localModelProvider', () => {
  it('composites the image background over its parent, forwards allowed actions and numeric hints, and sends no source URL', async () => {
    const send = vi.fn(async () => ({action: 'diagram'}));
    vi.stubGlobal('chrome', {runtime: {sendMessage: send}});
    const pixels = {width: 1, height: 1, data: [30, 40, 80, 255]};
    const classification = classifyVisualResource(pixels);
    const observation: AssetObservation = {
      schema: 'semantic-dark.asset-decision.v1',
      source: 'https://private.example/secret-figure.png',
      pixels,
      naturalWidth: 1600,
      naturalHeight: 900,
      classification,
      elementBackground: 'rgba(255,255,255,0.5)',
      parentBackground: '#000',
      canvasBackground: '#111416',
    };
    expect(localModelProvider.requiresOptIn).toBe(true);
    await localModelProvider.decide(observation, ['keep', 'dim', 'diagram', 'backplate'], new AbortController().signal);
    expect(send).toHaveBeenCalledWith({
      type: 'semantic-dark:asset-decision',
      pixels,
      background: 'rgb(128 128 128)',
      canvasBackground: '#111416',
      allowed: ['keep', 'dim', 'diagram', 'backplate'],
      hints: {
        kind: classification.kind,
        lightPixelRatio: Number(classification.features.lightPixelRatio.toFixed(3)),
        borderLightRatio: Number(classification.features.borderLightRatio.toFixed(3)),
        nearWhiteRatio: Number(classification.features.nearWhiteRatio.toFixed(3)),
        transparentRatio: Number(classification.features.transparentRatio.toFixed(3)),
      },
    });
    expect(JSON.stringify(send.mock.calls[0])).not.toContain('private.example');
  });

  it('classifies a real observe()-downsized 1600x900 schematic as diagram and triggers localModelProvider', () => {
    // Exercise the actual ImageThemeEngine.observe() downsizing path (1600x900 -> 128x72 = 9216 px).
    vi.stubGlobal('chrome', {runtime: {getURL: (path: string) => `chrome-extension://fixture/${path}`}});
    const image = document.createElement('img');
    image.src = 'https://arxiv.example/fig1.png';
    document.body.append(image);
    Object.defineProperties(image, {
      naturalWidth: {value: 1600},
      naturalHeight: {value: 900},
    });
    const downsized = makeWhitePaperSchematic(128, 72);
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: vi.fn(),
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          expect(w).toBe(128);
          expect(h).toBe(72);
          return downsized;
        },
      }),
    };
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) =>
      tag === 'canvas' ? fakeCanvas as unknown as HTMLCanvasElement : originalCreateElement(tag)
    ) as typeof document.createElement);

    const engine = new ImageThemeEngine(DEFAULT_THEME);
    const observation = (engine as unknown as {observe(img: HTMLImageElement): AssetObservation}).observe(image);

    expect(observation.pixels.width * observation.pixels.height).toBe(9216);
    expect(observation.naturalWidth).toBe(1600);
    expect(observation.naturalHeight).toBe(900);
    expect(observation.classification.kind).toBe('diagram');
    expect(observation.classification.policy).toBe('diagram');
    expect(localModelProvider.isApplicable?.(observation)).toBe(true);
  });

  it('applies to transparent colored logos and bright large figures, but skips ordinary dark photos', () => {
    const basePixels = {width: 128, height: 72, data: new Uint8ClampedArray(128 * 72 * 4)};
    const base = classifyVisualResource(basePixels);
    const makeObs = (
      overrides: Omit<Partial<typeof base>, 'features'> & {features?: Partial<typeof base.features>},
      naturalWidth: number,
      naturalHeight: number,
      simpleBackdrop = true,
    ): AssetObservation => ({
      schema: 'semantic-dark.asset-decision.v1',
      source: 'https://cdn.example/a.png',
      pixels: basePixels,
      naturalWidth,
      naturalHeight,
      classification: {
        ...base,
        ...overrides,
        features: {...base.features, ...overrides.features},
      },
      elementBackground: 'transparent',
      parentBackground: '#111416',
      canvasBackground: '#111416',
      simpleBackdrop,
    });

    expect(localModelProvider.isApplicable?.(makeObs({
      kind: 'icon', policy: 'keep', features: {transparentRatio: 0.4},
    }, 64, 64))).toBe(true);

    // Non-square 1600x900 figure arrives with 128x72=9216 downsized pixels.
    expect(localModelProvider.isApplicable?.(makeObs({
      kind: 'diagram', policy: 'diagram', features: {pixelCount: 9216, lightPixelRatio: 0.72},
    }, 1600, 900, false))).toBe(true);

    expect(localModelProvider.isApplicable?.(makeObs({
      kind: 'screenshot', policy: 'dim', features: {pixelCount: 9216, lightPixelRatio: 0.65},
    }, 1200, 675, false))).toBe(true);

    expect(localModelProvider.isApplicable?.(makeObs({
      kind: 'photo', policy: 'keep', features: {pixelCount: 9216, lightPixelRatio: 0.15, borderLightRatio: 0.1},
    }, 800, 600, false))).toBe(false);
  });
});
