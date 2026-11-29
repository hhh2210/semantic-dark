import {afterEach, describe, expect, it, vi} from 'vitest';
import {ImageThemeEngine} from '../../src/content/image-engine';
import {localModelProvider} from '../../src/content/local-model-provider';
import {SvgThemeEngine} from '../../src/content/svg-engine';
import {DEFAULT_THEME} from '../../src/types';
import type {AssetObservation} from '../../src/vision/action-policy';
import {classifyVisualResource} from '../../src/vision/index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.innerHTML = '<head></head><body></body>';
  document.documentElement.removeAttribute('data-semantic-dark-active');
});

function diagramPixels(background: number[], ink: number[]) {
  const width = 64;
  const height = 36;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const line = x > 14 && x < 50 && (y === 10 || y === 24);
      data.set(line ? ink : background, (y * width + x) * 4);
    }
  }
  return {width, height, data};
}

function observationFor(image: HTMLImageElement, pixels: ReturnType<typeof diagramPixels>): AssetObservation {
  return {
    schema: 'semantic-dark.asset-decision.v1', source: image.src, pixels,
    naturalWidth: 640, naturalHeight: 360,
    classification: {...classifyVisualResource(pixels), kind: 'diagram', policy: 'diagram', confidence: 0.9},
    canvasBackground: DEFAULT_THEME.background,
    elementBackground: getComputedStyle(image).backgroundColor,
    parentBackground: image.parentElement ? getComputedStyle(image.parentElement).backgroundColor : '',
  };
}

function attachImage(src: string): HTMLImageElement {
  document.documentElement.setAttribute('data-semantic-dark-active', '');
  const image = document.createElement('img');
  image.src = src;
  document.body.append(image);
  Object.defineProperties(image, {
    complete: {value: true}, naturalWidth: {value: 640}, naturalHeight: {value: 360},
  });
  return image;
}

describe('relayed cross-origin diagrams', () => {
  it('keeps an already-dark diagram unchanged instead of inverting it to light', async () => {
    vi.stubGlobal('chrome', {runtime: {
      getURL: (path: string) => `chrome-extension://fixture/${path}`,
      sendMessage: vi.fn(async () => ({mimeType: 'image/png', base64: Buffer.from([137, 80]).toString('base64')})),
    }});
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({close: vi.fn()})));
    const image = attachImage('https://cdn.example/dark-chart.png');
    const observation = observationFor(image, diagramPixels([18, 20, 24, 255], [235, 235, 230, 255]));
    const engine = new ImageThemeEngine(DEFAULT_THEME);
    vi.spyOn(
      engine as unknown as {observe(img: HTMLImageElement, decoded?: CanvasImageSource): AssetObservation},
      'observe',
    ).mockImplementation((_img, decoded) => {
      if (!decoded) throw Object.assign(new Error('tainted'), {name: 'SecurityError'});
      return observation;
    });
    try {
      engine.start();
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe('fallback:keep'));
      expect(image.hasAttribute('data-semantic-dark-image-filter')).toBe(false);
      expect(image.getAttribute('data-semantic-dark-raster-status')).toBe('abstained:not-light-background');
    } finally { engine.stop(); }
  });

  it('does not offer the model a diagram recolor that the page can only render as a CSS filter', async () => {
    const sendMessage = vi.fn(async (_message: unknown) => ({action: 'keep'}));
    vi.stubGlobal('chrome', {runtime: {sendMessage}});
    const image = document.createElement('img');
    document.body.append(image);
    const base = observationFor(image, diagramPixels([252, 252, 250, 255], [24, 28, 34, 255]));
    const allowed = ['keep', 'dim', 'diagram'] as const;

    await localModelProvider.decide({...base, diagramRendering: 'css-filter'}, allowed, new AbortController().signal);
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({allowed: ['keep', 'dim']});

    await localModelProvider.decide({...base, diagramRendering: 'raster'}, allowed, new AbortController().signal);
    expect(sendMessage.mock.calls[1]?.[0]).toMatchObject({allowed: ['keep', 'dim', 'diagram']});
  });
});

describe('provider decisions follow their backdrop', () => {
  it('asks the provider again when the parent background of a non-icon figure changes', async () => {
    vi.stubGlobal('chrome', {runtime: {getURL: (path: string) => `chrome-extension://fixture/${path}`}});
    const image = attachImage('/figure.png');
    const pixels = diagramPixels([252, 252, 250, 255], [24, 28, 34, 255]);
    const provider = {decide: vi.fn(async () => ({action: 'dim'}))};
    const engine = new ImageThemeEngine(DEFAULT_THEME, provider);
    vi.spyOn(engine as unknown as {observe(img: HTMLImageElement): AssetObservation}, 'observe')
      .mockImplementation((current) => observationFor(current, pixels));
    try {
      engine.start();
      await vi.waitFor(() => expect(image.getAttribute('data-semantic-dark-image-action')).toBe('provider:dim'));
      expect(provider.decide).toHaveBeenCalledOnce();

      engine.rescan(false);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(provider.decide).toHaveBeenCalledOnce();

      document.body.style.backgroundColor = 'rgb(20, 20, 20)';
      engine.rescan(false);
      await vi.waitFor(() => expect(provider.decide).toHaveBeenCalledTimes(2));
    } finally { engine.stop(); }
  });
});

describe('inline SVG inside an authored dark surface', () => {
  const icon = '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 2h12v12H2z" fill="#ffffff"></path></svg>';

  it('keeps authored paints in a preserved dark navbar and still maps icons on light surfaces', () => {
    document.body.innerHTML = `
      <nav id="dark" style="background-color:#555555;color:#ffffff"><a style="color:#ffffff">Home</a>${icon}</nav>
      <div id="light" style="background-color:#ffffff;color:#111111"><span>Text</span>${icon}</div>`;
    const darkSvg = document.querySelector<SVGSVGElement>('#dark svg')!;
    const lightSvg = document.querySelector<SVGSVGElement>('#light svg')!;
    const engine = new SvgThemeEngine(DEFAULT_THEME);
    try {
      engine.start();
      expect(darkSvg.hasAttribute('data-semantic-dark-svg')).toBe(false);
      expect(darkSvg.querySelector('path')!.getAttribute('fill')).toBe('#ffffff');
      expect(darkSvg.querySelector('path')!.getAttribute('style') ?? '').toBe('');
      expect(lightSvg.hasAttribute('data-semantic-dark-svg')).toBe(true);
    } finally { engine.stop(); }
  });
});
