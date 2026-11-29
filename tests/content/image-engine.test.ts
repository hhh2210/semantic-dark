import {afterEach, describe, expect, it, vi} from 'vitest';
import {ImageThemeEngine, hasSimpleImageBackdrop} from '../../src/content/image-engine';
import {classifyVisualResource} from '../../src/vision';
import type {AssetObservation} from '../../src/vision/action-policy';
import {transformDiagramImage, type RasterImageTransform} from '../../src/content/raster-image';
vi.mock('../../src/content/raster-image', () => ({transformDiagramImage: vi.fn()}));
import {DEFAULT_THEME} from '../../src/types';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-semantic-dark-active');
  document.documentElement.innerHTML = '<head></head><body></body>';
});

describe('ImageThemeEngine cancellation', () => {
  it('does not write late classification markers after disable', async () => {
    vi.stubGlobal('chrome', {
      runtime: {getURL: (path: string) => `chrome-extension://fixture/${path}`},
    });
    const image = document.createElement('img');
    document.body.append(image);
    Object.defineProperties(image, {
      complete: {configurable: true, value: false},
      naturalWidth: {configurable: true, value: 64},
      naturalHeight: {configurable: true, value: 64},
    });
    let finishDecode = (): void => {};
    const decoded = new Promise<void>((resolve) => { finishDecode = resolve; });
    image.decode = vi.fn(() => decoded);

    const engine = new ImageThemeEngine(DEFAULT_THEME);
    engine.start();
    await Promise.resolve();
    engine.update({...DEFAULT_THEME, mode: 'off', enabled: false});
    finishDecode();
    await decoded;
    await Promise.resolve();

    expect(image.hasAttribute('data-semantic-dark-image-kind')).toBe(false);
    expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
    expect(image.hasAttribute('data-semantic-dark-raster-status')).toBe(false);
    engine.stop();
  });
});


describe('ImageThemeEngine action execution', () => {
  function fixture(transparentIcon = false, useProvider = true, initiallyPaused = false) {
    document.documentElement.setAttribute('data-semantic-dark-active', '');
    vi.stubGlobal('chrome', {runtime: {getURL: (path: string) => `chrome-extension://fixture/${path}`}});
    const image = document.createElement('img');
    image.src = '/original.png';
    document.body.append(image);
    Object.defineProperties(image, {
      complete: {value: true}, naturalWidth: {value: 64}, naturalHeight: {value: 64},
    });
    const pixels = {width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255])};
    const observation: AssetObservation = {
      schema: 'semantic-dark.asset-decision.v1', source: image.src, pixels,
      classification: {...classifyVisualResource(pixels), kind: 'photo', policy: 'keep', confidence: 0.9},
      canvasBackground: DEFAULT_THEME.background,
      elementBackground: getComputedStyle(image).backgroundColor,
      parentBackground: getComputedStyle(document.body).backgroundColor,
    };
    if (transparentIcon) {
      observation.classification.kind = 'icon';
      observation.classification.policy = 'recolor';
      observation.classification.features.transparentRatio = 0.5;
    }
    let answer!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { answer = resolve; });
    const provider = {decide: vi.fn(() => pending)};
    if (!useProvider) { observation.classification.kind = 'diagram'; observation.classification.policy = 'diagram'; }
    const engine = new ImageThemeEngine(DEFAULT_THEME, useProvider ? provider : undefined);
    vi.spyOn(engine as unknown as {observe(image: HTMLImageElement): AssetObservation}, 'observe')
      .mockImplementation(current => ({...observation, source: current.currentSrc || current.src,
        elementBackground: getComputedStyle(current).backgroundColor,
        parentBackground: current.parentElement ? getComputedStyle(current.parentElement).backgroundColor : '',
      }));
    engine.setMappingPaused(initiallyPaused);
    engine.start();
    return {image, engine, provider, answer};
  }

  it('defers image observations while an official candidate changes the source appearance', async () => {
    const {image, engine, provider, answer} = fixture(false, true, true);
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(provider.decide).not.toHaveBeenCalled();
      expect(image.hasAttribute('data-semantic-dark-image-action')).toBe(false);
      engine.setMappingPaused(false);
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledOnce());
      answer({action: 'dim'});
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe('provider:dim'));
    } finally { engine.stop(); }
  });

  it('executes an allowed provider action and restores its markers on stop', async () => {
    const {image, engine, provider, answer} = fixture();
    try {
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledOnce());
      answer({action: 'dim'});
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe('provider:dim'));
      expect(image.getAttribute('data-semantic-dark-image-filter')).toBe('dim');
    } finally { engine.stop(); }
    expect(image.hasAttribute('data-semantic-dark-image-action')).toBe(false);
    expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
  });

  it('executes a transparent-artwork backplate without modifying source pixels or inline styles', async () => {
    const {image, engine, provider, answer} = fixture(true);
    const original = image.getAttribute('src');
    const style = image.getAttribute('style');
    try {
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledOnce());
      answer({action: 'backplate'});
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-filter')).toBe('backplate'));
      expect(getComputedStyle(image).backgroundColor).toBe('rgb(255, 255, 255)');
      expect(image.getAttribute('src')).toBe(original);
      expect(image.getAttribute('style')).toBe(style);
    } finally { engine.stop(); }
    expect(image.getAttribute('src')).toBe(original);
    expect(image.getAttribute('style')).toBe(style);
    expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
  });

  it('keeps a default diagram result valid when prepaint changes only its parent background', async () => {
    let finish!: (value: RasterImageTransform) => void;
    vi.mocked(transformDiagramImage).mockImplementationOnce(async () => new Promise(resolve => { finish = resolve; }));
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:diagram-fixture'; }
      static revokeObjectURL = revoke;
    });
    const {image, engine} = fixture(false, false);
    const original = image.getAttribute('src');
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      document.body.style.backgroundColor = '#333';
      finish({blob: new Blob(['png']), failureReason: null, durationMs: 1, mainThreadDurationMs: 0,
        dispatchDurationMs: 0, workerDurationMs: 1, workerMode: 'dedicated', report: {
          status: 'recolored', reason: null, pixelCount: 1, sampledPixels: 1, opaqueSampleWeight: 1,
          transparentPixels: 0, recoloredPixels: 1, edgePixels: 0, backgroundShare: 1, backgroundBorderShare: 1,
          rolePixels: {background: 1, text: 0, accent: 0}, palette: [],
        }});
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-raster-status')).toBe('recolored'));
      expect(image.getAttribute('src')).toBe('blob:diagram-fixture');
    } finally { engine.stop(); }
    expect(image.getAttribute('src')).toBe(original);
    expect(revoke).toHaveBeenCalledWith('blob:diagram-fixture');
  });

  it.each(['background', 'reparent'])('recomputes a completed logo decision after %s changes', async change => {
    const {image, engine, provider, answer} = fixture(true);
    try {
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledOnce());
      answer({action: 'backplate'});
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-filter')).toBe('backplate'));
      provider.decide.mockImplementation(async () => ({action: 'keep'}));
      if (change === 'background') document.body.style.backgroundColor = '#fff';
      else { const parent = document.createElement('section'); parent.style.backgroundColor = '#fff'; parent.append(image); document.body.append(parent); }
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe('provider:keep'));
      expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
      expect(image.hasAttribute('data-semantic-dark-image-reading')).toBe(false);
      expect(image.hasAttribute('data-semantic-dark-image-guard')).toBe(false);
      const calls = provider.decide.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(provider.decide).toHaveBeenCalledTimes(calls);
    } finally { engine.stop(); }
  });

  it('reobserves the newest source after discarding an in-flight stale result', async () => {
    const {image, engine, provider, answer} = fixture();
    let fresh!: (value: unknown) => void;
    provider.decide.mockImplementationOnce(() => new Promise(resolve => { fresh = resolve; }));
    try {
      // The first request was queued before changing the provider mock; finish it,
      // then let the debounced retry create the new observation.
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledOnce());
      image.src = '/new-source.png';
      fresh({action: 'dim'});
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledTimes(2));
      expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
      expect(provider.decide).toHaveBeenLastCalledWith(expect.objectContaining({source: image.src}), expect.any(Array), expect.any(AbortSignal));
      answer({action: 'keep'});
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe('provider:keep'));
    } finally { engine.stop(); }
  });

  it.each(['source', 'background', 'disabled', 'detached'])('discards a late action when %s changes', async change => {
    const {image, engine, provider, answer} = fixture();
    try {
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledOnce());
      if (change === 'source') image.src = '/replacement.png';
      if (change === 'background') document.body.style.backgroundColor = '#fff';
      if (change === 'disabled') engine.update({...DEFAULT_THEME, enabled: false});
      if (change === 'detached') image.remove();
      answer({action: 'dim'});
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(image.hasAttribute('data-semantic-dark-image-action')).toBe(false);
      expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
    } finally { engine.stop(); }
  });
  it('applies diagram-filter to a cross-origin relayed diagram only when in-memory recolorRasterDiagram succeeds', async () => {
    document.documentElement.setAttribute('data-semantic-dark-active', '');
    vi.mocked(transformDiagramImage).mockClear();
    const fakeBitmap = {close: vi.fn()} as unknown as ImageBitmap;
    const sendMessage = vi.fn(async () => ({
      mimeType: 'image/png',
      base64: Buffer.from([137, 80, 78, 71]).toString('base64'),
    }));
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (path: string) => `chrome-extension://fixture/${path}`,
        sendMessage,
      },
    });
    vi.stubGlobal('createImageBitmap', vi.fn(async () => fakeBitmap));

    const image = document.createElement('img');
    image.src = 'https://cdn.example/figure.png';
    document.body.append(image);
    Object.defineProperties(image, {
      complete: {value: true}, naturalWidth: {value: 640}, naturalHeight: {value: 360},
    });

    // White-background diagram pixels pass recolorRasterDiagram's dominant-background gate.
    const width = 64;
    const height = 36;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dark = x > 14 && x < 50 && (y === 10 || y === 24);
        data.set(dark ? [24, 28, 34, 255] : [252, 252, 250, 255], (y * width + x) * 4);
      }
    }
    const pixels = {width, height, data};
    const observation: AssetObservation = {
      schema: 'semantic-dark.asset-decision.v1', source: image.src, pixels,
      naturalWidth: 640, naturalHeight: 360,
      classification: {...classifyVisualResource(pixels), kind: 'diagram', policy: 'diagram', confidence: 0.9},
      canvasBackground: DEFAULT_THEME.background,
      elementBackground: getComputedStyle(image).backgroundColor,
      parentBackground: getComputedStyle(document.body).backgroundColor,
    };
    const engine = new ImageThemeEngine(DEFAULT_THEME);
    const observeSpy = vi.spyOn(
      engine as unknown as {observe(img: HTMLImageElement, decoded?: CanvasImageSource): AssetObservation},
      'observe',
    ).mockImplementation((_img, decoded) => {
      if (!decoded) {
        const error = new Error('The canvas has been tainted by cross-origin data.');
        error.name = 'SecurityError';
        throw error;
      }
      return observation;
    });

    try {
      engine.start();
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-filter')).toBe('diagram-filter'));
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'semantic-dark:fetch-image',
        url: 'https://cdn.example/figure.png',
      });
      expect(image.getAttribute('data-semantic-dark-raster-status')).toBe('css-fallback:cross-origin');
      expect(image.getAttribute('src')).toBe('https://cdn.example/figure.png');
      expect(transformDiagramImage).not.toHaveBeenCalled();
      expect(observeSpy).toHaveBeenCalledTimes(2);
      expect(observeSpy.mock.calls[1]?.[1]).toBe(fakeBitmap);
      expect((fakeBitmap as unknown as {close: ReturnType<typeof vi.fn>}).close).toHaveBeenCalledOnce();
    } finally {
      engine.stop();
    }
    expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
    expect(image.hasAttribute('data-semantic-dark-raster-status')).toBe(false);
  });

  it.each([
    ['keep', 'diagram', null],
    ['dim', 'dim', 'dim'],
  ] as const)('falls back to %s without diagram-filter when in-memory recolorRasterDiagram abstains on relayed pixels (policy=%s)', async (expectedAction, policy, expectedFilter) => {
    document.documentElement.setAttribute('data-semantic-dark-active', '');
    vi.mocked(transformDiagramImage).mockClear();
    const fakeBitmap = {close: vi.fn()} as unknown as ImageBitmap;
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (path: string) => `chrome-extension://fixture/${path}`,
        sendMessage: vi.fn(async () => ({
          mimeType: 'image/png',
          base64: Buffer.from([137, 80, 78, 71]).toString('base64'),
        })),
      },
    });
    vi.stubGlobal('createImageBitmap', vi.fn(async () => fakeBitmap));

    const image = document.createElement('img');
    image.src = 'https://cdn.example/complex-photo.png';
    document.body.append(image);
    Object.defineProperties(image, {
      complete: {value: true}, naturalWidth: {value: 640}, naturalHeight: {value: 360},
    });

    // Multi-hue gradient with no dominant background causes recolorRasterDiagram to abstain.
    const width = 48;
    const height = 48;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        data.set([(x * 5) % 256, (y * 5) % 256, ((x + y) * 3) % 256, 255], (y * width + x) * 4);
      }
    }
    const pixels = {width, height, data};
    const observation: AssetObservation = {
      schema: 'semantic-dark.asset-decision.v1', source: image.src, pixels,
      naturalWidth: 640, naturalHeight: 360,
      classification: {...classifyVisualResource(pixels), kind: 'diagram', policy, confidence: 0.9},
      canvasBackground: DEFAULT_THEME.background,
      elementBackground: getComputedStyle(image).backgroundColor,
      parentBackground: getComputedStyle(document.body).backgroundColor,
    };
    const engine = new ImageThemeEngine(DEFAULT_THEME);
    vi.spyOn(
      engine as unknown as {observe(img: HTMLImageElement, decoded?: CanvasImageSource): AssetObservation},
      'observe',
    ).mockImplementation((_img, decoded) => {
      if (!decoded) {
        const error = new Error('Tainted canvas');
        error.name = 'SecurityError';
        throw error;
      }
      return observation;
    });

    try {
      engine.start();
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe(`fallback:${expectedAction}`));
      expect(image.getAttribute('data-semantic-dark-image-filter')).toBe(expectedFilter);
      expect(image.getAttribute('data-semantic-dark-raster-status')).toMatch(/^abstained:/);
      expect(image.getAttribute('src')).toBe('https://cdn.example/complex-photo.png');
      expect(transformDiagramImage).not.toHaveBeenCalled();
    } finally {
      engine.stop();
    }
  });
});


it('does not treat opacity, filters or blending as a known solid image backdrop', () => {
  document.body.innerHTML = '<article style="background:#333"><img></article>';
  const image = document.querySelector('img')!;
  expect(hasSimpleImageBackdrop(image)).toBe(true);
  document.body.style.opacity = '0.5';
  expect(hasSimpleImageBackdrop(image)).toBe(false);
  document.body.style.opacity = '1';
  image.style.filter = 'brightness(0.5)';
  expect(hasSimpleImageBackdrop(image)).toBe(false);
  image.style.filter = 'none';
  image.parentElement!.style.mixBlendMode = 'multiply';
  expect(hasSimpleImageBackdrop(image)).toBe(false);
});
