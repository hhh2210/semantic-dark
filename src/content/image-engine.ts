import {compositeSrgb, formatRgba8CssColor, DEFAULT_DARK_BACKGROUND, parseCssColor, relativeLuminance} from '../color';

/** Below this source-background luminance a uniform inversion would brighten the image. */
const MIN_INVERTIBLE_BACKGROUND_LUMINANCE = 0.5;
import {recolorRasterDiagram} from '../raster/index';
import {decideAsset, type AssetDecision, type AssetDecisionProvider, type AssetObservation} from '../vision/action-policy';
import {
  classifyVisualResource,
  refineVisualResourceClassification,
  type VisualResourceClassification,
} from '../vision/index';
import type {FetchImageResponse} from '../image-fetch-relay';
import type {ThemeConfig} from '../types';
import {transformDiagramImage} from './raster-image';
import {RasterWorkerClient} from './raster-worker-client';
import {upgradeInsecureMedia} from './upgrade-insecure';

const FILTER_ATTRIBUTE = 'data-semantic-dark-image-filter';
const REASON_ATTRIBUTE = 'data-semantic-dark-image-reason';
const ACTION_ATTRIBUTE = 'data-semantic-dark-image-action';
const KIND_ATTRIBUTE = 'data-semantic-dark-image-kind';
const RASTER_ATTRIBUTE = 'data-semantic-dark-raster-status';
const RASTER_TIME_ATTRIBUTE = 'data-semantic-dark-raster-ms';
const RASTER_MAIN_TIME_ATTRIBUTE = 'data-semantic-dark-raster-main-ms';
const RASTER_DISPATCH_TIME_ATTRIBUTE = 'data-semantic-dark-raster-dispatch-ms';
const RASTER_WORKER_TIME_ATTRIBUTE = 'data-semantic-dark-raster-worker-ms';
const RASTER_WORKER_ATTRIBUTE = 'data-semantic-dark-raster-worker';
const READ_ATTRIBUTE = 'data-semantic-dark-image-reading';
const GUARD_ATTRIBUTE = 'data-semantic-dark-image-guard';
const STYLE_ID = 'semantic-dark-image-sheet';
const DIAGRAM_INVERT = 0.88;
const DIAGRAM_CONTRAST = 1.04;
const DIAGRAM_FILTER = `invert(${DIAGRAM_INVERT}) hue-rotate(180deg) contrast(${DIAGRAM_CONTRAST})`;
const IMAGE_STYLE = `
img[${GUARD_ATTRIBUTE}] { transition: none !important; }
img[${FILTER_ATTRIBUTE}="dim"]:not([${READ_ATTRIBUTE}]) { filter: brightness(.82) contrast(1.04) !important; }
img[${FILTER_ATTRIBUTE}="recolor"]:not([${READ_ATTRIBUTE}]) { filter: brightness(0) invert(.92) !important; }
img[${FILTER_ATTRIBUTE}="diagram-filter"]:not([${READ_ATTRIBUTE}]) { filter: ${DIAGRAM_FILTER} !important; }
:root[data-semantic-dark-active] img[${FILTER_ATTRIBUTE}="backplate"]:not([data-semantic-dark-updating]):not([${READ_ATTRIBUTE}]) { background-color: white !important; }
`;

// Compare common, opaque source colors under the same sRGB filter used by the page.
// Exact output collisions are actionable without a perceptual distance calibration.
function collapsesDiagramColors(pixels: AssetObservation['pixels']): boolean {
  const counts = new Map<number, number>();
  const {data} = pixels;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 255) continue;
    const rgb = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
    counts.set(rgb, (counts.get(rgb) ?? 0) + 1);
  }
  const minimum = Math.max(8, pixels.width * pixels.height * 0.005);
  const sourcesByPaint = new Map<number, number[][]>();
  for (const [rgb, count] of counts) {
    if (count < minimum) continue;
    const source = [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
    const inverted = source.map(byte => DIAGRAM_INVERT * 255 + (1 - 2 * DIAGRAM_INVERT) * byte);
    // The CSS 180-degree hue rotation reflects each sRGB channel around this luma.
    const luma = 0.213 * inverted[0]! + 0.715 * inverted[1]! + 0.072 * inverted[2]!;
    const painted = inverted.map(channel => {
      const rotated = Math.min(255, Math.max(0, 2 * luma - channel));
      return Math.round(Math.min(255, Math.max(0, 127.5 + DIAGRAM_CONTRAST * (rotated - 127.5))));
    });
    const key = (painted[0]! << 16) | (painted[1]! << 8) | painted[2]!;
    const others = sourcesByPaint.get(key) ?? [];
    // Ignore neighboring antialias shades. The 32-step margin and frequency
    // cutoff are conservative sampling heuristics, not visibility thresholds.
    if (others.some(other => source.some((v, i) => Math.abs(v - other[i]!) >= 32))) return true;
    others.push(source);
    sourcesByPaint.set(key, others);
  }
  return false;
}

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.setAttribute('data-semantic-dark-sheet', '');
  style.textContent = IMAGE_STYLE;
  (document.head ?? document.documentElement).append(style);
}

export class ImageThemeEngine {
  private config: ThemeConfig;
  private processed = new WeakSet<HTMLImageElement>();
  private readonly touched = new Set<HTMLImageElement>();
  private readonly replacements = new Map<HTMLImageElement, {
    src: string | null;
    srcset: string | null;
    sizes: string | null;
    objectUrl: string;
  }>();
  private readonly rasterWorker = new RasterWorkerClient();
  private rasterAbort = new AbortController();
  private generation = 0;
  private readonly contexts = new Map<HTMLImageElement, string>();
  private watchedAncestors = new WeakSet<Element>();
  private contextRefresh: ReturnType<typeof setTimeout> | null = null;
  private mappingPaused = false;
  private pictureSources = new WeakMap<HTMLImageElement, string>();
  private readonly onPictureLoad = (event: Event): void => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !this.pictureSources.has(image) ||
        this.pictureSources.get(image) === image.currentSrc) return;
    image.removeAttribute(FILTER_ATTRIBUTE);
    image.removeAttribute(RASTER_ATTRIBUTE);
    this.processed.delete(image);
    this.queue(image);
  };
  private readonly pendingImages = new Set<HTMLImageElement>();
  private readonly retryTimers = new Map<HTMLImageElement, ReturnType<typeof setTimeout>>();
  private intersection: IntersectionObserver | null = null;
  private mutations: MutationObserver | null = null;

  constructor(config: ThemeConfig, private readonly decisionProvider?: AssetDecisionProvider) {
    this.config = config;
  }

  start(): void {
    if (!this.config.enabled) return;
    this.generation += 1;
    if (this.rasterAbort.signal.aborted) this.rasterAbort = new AbortController();
    ensureStyle();
    if ('IntersectionObserver' in globalThis) {
      this.intersection = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting || !(entry.target instanceof HTMLImageElement)) continue;
          this.intersection?.unobserve(entry.target);
          void this.analyze(entry.target, this.generation);
        }
      }, {rootMargin: '300px'});
    }
    document.addEventListener('load', this.onPictureLoad, true);
    this.scan(document);
    this.mutations = new MutationObserver((records) => {
      if (records.length) this.scheduleContextRefresh();
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLImageElement) this.queue(node);
          else if (node instanceof Element) this.scan(node);
        }
      }
    });
    this.mutations.observe(document, {subtree: true, childList: true});
  }

  update(config: ThemeConfig): void {
    const wasEnabled = this.config.enabled;
    const modelChanged = config.localModel !== this.config.localModel;
    const paletteChanged = config.background !== this.config.background;
    this.config = config;
    if (!config.enabled) this.stop();
    else if (!wasEnabled) this.start();
    else if (paletteChanged || modelChanged) {
      this.stop();
      this.start();
    }
  }

  setMappingPaused(paused: boolean): void {
    this.mappingPaused = paused;
    if (!paused && this.config.enabled) {
      this.scheduleContextRefresh();
      const pending = [...this.pendingImages];
      this.pendingImages.clear();
      for (const image of pending) {
        if (!image.isConnected) continue;
        this.processed.delete(image);
        this.queue(image);
      }
    }
  }

  stop(): void {
    this.generation += 1;
    this.mappingPaused = false;
    document.removeEventListener('load', this.onPictureLoad, true);
    this.pictureSources = new WeakMap();
    this.pendingImages.clear();
    this.contexts.clear();
    this.watchedAncestors = new WeakSet<Element>();
    if (this.contextRefresh !== null) clearTimeout(this.contextRefresh);
    this.contextRefresh = null;
    this.rasterAbort.abort();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.rasterWorker.stop();
    this.intersection?.disconnect();
    this.intersection = null;
    this.mutations?.disconnect();
    this.mutations = null;
    document.getElementById(STYLE_ID)?.remove();
    for (const image of this.touched) {
      image.removeAttribute(FILTER_ATTRIBUTE);
      image.removeAttribute(KIND_ATTRIBUTE);
      image.removeAttribute(ACTION_ATTRIBUTE);
      image.removeAttribute(REASON_ATTRIBUTE);
      image.removeAttribute(RASTER_ATTRIBUTE);
      image.removeAttribute(RASTER_TIME_ATTRIBUTE);
      image.removeAttribute(RASTER_MAIN_TIME_ATTRIBUTE);
      image.removeAttribute(RASTER_DISPATCH_TIME_ATTRIBUTE);
      image.removeAttribute(RASTER_WORKER_TIME_ATTRIBUTE);
      image.removeAttribute(RASTER_WORKER_ATTRIBUTE);
    }
    for (const image of this.replacements.keys()) this.restoreSource(image);
    this.touched.clear();
    this.processed = new WeakSet<HTMLImageElement>();
  }

  private restoreSource(image: HTMLImageElement): boolean {
    const replacement = this.replacements.get(image);
    if (!replacement) return false;
    // Preserve any attributes the page has since supplied.
    if (image.getAttribute('src') === replacement.objectUrl) restoreAttribute(image, 'src', replacement.src);
    if (!image.hasAttribute('srcset')) restoreAttribute(image, 'srcset', replacement.srcset);
    if (!image.hasAttribute('sizes')) restoreAttribute(image, 'sizes', replacement.sizes);
    this.replacements.delete(image);
    URL.revokeObjectURL(replacement.objectUrl);
    image.removeAttribute(RASTER_ATTRIBUTE);
    return true;
  }

  private contextKey(image: HTMLImageElement): string {
    const owned = this.replacements.get(image)?.objectUrl;
    // Chromium updates currentSrc and decode dimensions asynchronously after a swap.
    const resource = owned && image.getAttribute('src') === owned
      ? JSON.stringify([owned, image.getAttribute('srcset'), image.getAttribute('sizes')])
      : imageIdentity(image);
    return this.withActionHidden(image, () => imageContextKey(image, resource));
  }

  private scan(root: ParentNode): void {
    if (root instanceof HTMLImageElement) this.queue(root);
    for (const image of root.querySelectorAll<HTMLImageElement>('img')) this.queue(image);
  }

  private queue(image: HTMLImageElement): void {
    if (this.processed.has(image)) return;
    upgradeInsecureMedia(image);
    this.processed.add(image);
    if (this.intersection) this.intersection.observe(image);
    else void this.analyze(image, this.generation);
  }

  private async analyze(image: HTMLImageElement, generation: number): Promise<void> {
    let fetched: DecodedImageSource | null = null;
    try {
      if (this.restoreSource(image) || !image.complete) await image.decode();
      if (!this.config.enabled || generation !== this.generation || this.rasterAbort.signal.aborted) return;
      if (image.naturalWidth === 0 || image.naturalHeight === 0) return;
      if (this.mappingPaused) { this.pendingImages.add(image); return; }
      const picture = image.parentElement?.localName === 'picture';
      if (picture) this.pictureSources.set(image, image.currentSrc);
      const identity = imageIdentity(image);
      const context = this.contextKey(image);
      let observation: AssetObservation;
      try {
        observation = this.withActionHidden(image, () => this.observe(image));
      } catch (observeError) {
        if (!isTaintedCanvasError(observeError)) throw observeError;
        fetched = await fetchCrossOriginImageSource(image, this.rasterAbort.signal);
        if (!fetched) return;
        if (!this.config.enabled || generation !== this.generation || this.rasterAbort.signal.aborted) return;
        if (this.mappingPaused) { this.pendingImages.add(image); return; }
        if (imageIdentity(image) !== identity) { this.retryStaleImage(image, generation); return; }
        const decodedSource = fetched.source;
        observation = this.withActionHidden(image, () => this.observe(image, decodedSource));
      }
      // Leave responsive source selection under browser control, including media changes.
      const cssFallback = fetched ? 'cross-origin' : picture ? 'picture' : undefined;
      if (cssFallback) observation.diagramRendering = 'css-filter';
      // Contextual logo decisions must not consume the temporary transparent base.
      if (document.documentElement.hasAttribute('data-semantic-dark-prepaint') &&
          observation.classification.kind === 'icon' && observation.classification.features.transparentRatio > 0.01) {
        this.retryStaleImage(image, generation);
        return;
      }
      const provider = (this.decisionProvider?.requiresOptIn && !this.config.localModel) ||
        this.decisionProvider?.isApplicable?.(observation) === false ? undefined : this.decisionProvider;
      const decision = await decideAsset(observation, provider, this.rasterAbort.signal);
      const current = () => this.config.enabled && !this.mappingPaused && generation === this.generation &&
        image.isConnected && imageIdentity(image) === identity &&
        // The shipped feature router depends on source pixels and configured canvas,
        // not on transient pre-paint colors. Only a contextual provider consumes these.
        ((!provider && decision.authority !== 'constraint') || this.contextKey(image) === context);
      if (!current()) { this.retryStaleImage(image, generation); return; }
      let effectiveDecision = decision;
      let rasterStatus: string | undefined;
      if (decision.action === 'diagram' && cssFallback) {
        const darkBackground = parseCssColor(this.config.background) ?? DEFAULT_DARK_BACKGROUND;
        const probe = recolorRasterDiagram(observation.pixels, darkBackground);
        // The probe also accepts dark-background diagrams (it maps them onto the
        // dark canvas), but the CSS filter would turn those light.
        const sourceBackground = probe.report.palette.find((entry) => entry.primaryBackground)?.source;
        const lightSource = sourceBackground !== undefined &&
          relativeLuminance(sourceBackground) >= MIN_INVERTIBLE_BACKGROUND_LUMINANCE;
        if (probe.report.status === 'recolored' && lightSource && collapsesDiagramColors(observation.pixels)) {
          effectiveDecision = {action: 'keep', authority: 'fallback', reason: 'diagram-filter-palette-collision'};
          rasterStatus = 'abstained:palette-collision';
        } else if (probe.report.status === 'recolored' && lightSource) {
          rasterStatus = `css-fallback:${cssFallback}`;
        } else if (probe.report.status === 'recolored') {
          effectiveDecision = {action: 'keep', authority: 'fallback', reason: `${cssFallback}-diagram-not-light`};
          rasterStatus = 'abstained:not-light-background';
        } else {
          // Raster safety gate abstained: never apply blind CSS inversion;
          // fall back to dim only when the underlying policy is dim, else keep.
          const fallbackAction = observation.classification.policy === 'dim' ? 'dim' : 'keep';
          effectiveDecision = {
            action: fallbackAction,
            authority: 'fallback',
            reason: `${cssFallback}-raster-abstained:${probe.report.reason ?? 'unknown'}`,
          };
          rasterStatus = `abstained:${probe.report.reason ?? 'unknown'}`;
        }
      }
      this.apply(image, observation.classification, effectiveDecision, rasterStatus);
      // Never write relayed cross-origin bytes back into a page-origin blob URL
      // where page script could read them; relayed diagrams use the gated CSS filter.
      if (effectiveDecision.action === 'diagram' && !cssFallback) {
        await this.applyRasterDiagram(image, current, generation);
        if (!this.config.enabled || generation !== this.generation) return;
      }
      // Any decision that read the backdrop must be refreshed when it changes:
      // transparent logos (numeric constraint) and every provider decision.
      if (provider !== undefined ||
          (observation.classification.kind === 'icon' && observation.classification.features.transparentRatio > 0.01)) {
        this.contexts.set(image, this.contextKey(image));
        this.watchAncestors(image);
      }
    } catch {
      // Unreachable/tainted and undecodable resources are intentionally kept.
    } finally {
      fetched?.dispose();
    }
  }

  /** CSSOM changes use force; ancestor mutations only requeue changed observations. */
  rescan(force = true): void {
    if (!this.config.enabled || this.mappingPaused) return;
    for (const [image, context] of this.contexts) {
      if (!image.isConnected) {
        this.restoreSource(image);
        this.contexts.delete(image); this.processed.delete(image); this.touched.delete(image);
        for (const attribute of [FILTER_ATTRIBUTE, KIND_ATTRIBUTE, ACTION_ATTRIBUTE, REASON_ATTRIBUTE]) image.removeAttribute(attribute);
        continue;
      }
      this.watchAncestors(image);
      if (!force && this.contextKey(image) === context) continue;
      this.contexts.delete(image);
      this.processed.delete(image);
      this.queue(image);
    }
  }

  private scheduleContextRefresh(): void {
    this.contextRefresh ??= setTimeout(() => {
      this.contextRefresh = null;
      this.rescan(false);
    }, 50);
  }

  private watchAncestors(image: HTMLImageElement): void {
    for (let element: Element | null = image; element; element = element.parentElement) {
      if (this.watchedAncestors.has(element)) continue;
      this.watchedAncestors.add(element);
      this.mutations?.observe(element, {attributes: true, attributeFilter: ['class', 'style', 'src', 'srcset', 'sizes']});
    }
  }

  private withActionHidden<T>(image: HTMLImageElement, read: () => T): T {
    if (!image.hasAttribute(FILTER_ATTRIBUTE)) return read();
    image.setAttribute(GUARD_ATTRIBUTE, '');
    void getComputedStyle(image).transitionDuration;
    image.setAttribute(READ_ATTRIBUTE, '');
    try { return read(); }
    finally {
      image.removeAttribute(READ_ATTRIBUTE);
      void getComputedStyle(image).backgroundColor;
      image.removeAttribute(GUARD_ATTRIBUTE);
    }
  }

  private retryStaleImage(image: HTMLImageElement, generation: number): void {
    if (!this.config.enabled || generation !== this.generation || !image.isConnected || this.retryTimers.has(image)) return;
    if (this.mappingPaused) { this.pendingImages.add(image); return; }
    this.retryTimers.set(image, setTimeout(() => {
      this.retryTimers.delete(image);
      if (!this.config.enabled || generation !== this.generation || !image.isConnected) return;
      this.processed.delete(image);
      this.queue(image);
    }, 100));
  }

  private observe(image: HTMLImageElement, decodedSource?: CanvasImageSource): AssetObservation {
    const scale = Math.min(1, 128 / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', {willReadFrequently: true});
    if (!context) throw new Error('2D canvas unavailable');
    context.drawImage(decodedSource ?? image, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height);
    const classification = refineVisualResourceClassification(
      classifyVisualResource(pixels, {
        maxSamples: 4096,
        sourceWidth: image.naturalWidth,
        sourceHeight: image.naturalHeight,
      }),
      {
        alternativeText: image.alt,
        title: image.title,
        url: image.currentSrc || image.src,
        ...(image.getAttribute('role') == null ? {} : {role: image.getAttribute('role')!}),
      },
    );
    return {
      schema: 'semantic-dark.asset-decision.v1', source: image.currentSrc || image.src,
      pixels, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
      classification, canvasBackground: this.config.background,
      elementBackground: getComputedStyle(image).backgroundColor,
      parentBackground: ancestorBackground(image, this.config.background),
      simpleBackdrop: classification.kind === 'icon' && hasSimpleImageBackdrop(image),
    };
  }

  private apply(
    image: HTMLImageElement,
    classification: VisualResourceClassification,
    decision: AssetDecision,
    rasterStatus?: string,
  ): void {
    image.removeAttribute(FILTER_ATTRIBUTE);
    image.removeAttribute(RASTER_ATTRIBUTE);
    image.setAttribute(KIND_ATTRIBUTE, `${classification.kind}:${classification.confidence.toFixed(2)}`);
    this.touched.add(image);
    image.setAttribute(REASON_ATTRIBUTE, decision.reason);
    image.setAttribute(ACTION_ATTRIBUTE, `${decision.authority}:${decision.action}`);
    if (decision.action === 'dim' || decision.action === 'monochrome' || decision.action === 'backplate') {
      image.setAttribute(FILTER_ATTRIBUTE, decision.action === 'monochrome' ? 'recolor' : decision.action);
    } else if (decision.action === 'diagram' && rasterStatus?.startsWith('css-fallback:')) {
      image.setAttribute(FILTER_ATTRIBUTE, 'diagram-filter');
    }
    if (rasterStatus) {
      image.setAttribute(RASTER_ATTRIBUTE, rasterStatus);
    }
  }

  private async applyRasterDiagram(
    image: HTMLImageElement,
    isCurrent: () => boolean,
    generation: number,
  ): Promise<void> {
    const signal = this.rasterAbort.signal;
    const transformed = await transformDiagramImage(
      image,
      this.config.background,
      this.rasterWorker,
      signal,
    );
    if (signal.aborted) return;
    if (!isCurrent()) { this.retryStaleImage(image, generation); return; }
    if (!transformed) {
      image.setAttribute(RASTER_ATTRIBUTE, 'abstained:pixel-budget');
      return;
    }
    setRasterMetrics(image, transformed);
    if (transformed.failureReason) {
      image.setAttribute(RASTER_ATTRIBUTE, `abstained:${transformed.failureReason}`);
      return;
    }
    if (!transformed.blob || !transformed.report) {
      image.setAttribute(RASTER_ATTRIBUTE, `abstained:${transformed.report?.reason ?? 'unknown'}`);
      return;
    }
    const objectUrl = URL.createObjectURL(transformed.blob);
    this.replacements.set(image, {
      src: image.getAttribute('src'),
      srcset: image.getAttribute('srcset'),
      sizes: image.getAttribute('sizes'),
      objectUrl,
    });
    image.removeAttribute('srcset');
    image.removeAttribute('sizes');
    image.setAttribute('src', objectUrl);
    image.setAttribute(RASTER_ATTRIBUTE, 'recolored');
  }
}

function setRasterMetrics(
  image: HTMLImageElement,
  transformed: NonNullable<Awaited<ReturnType<typeof transformDiagramImage>>>,
): void {
  image.setAttribute(RASTER_TIME_ATTRIBUTE, transformed.durationMs.toFixed(1));
  image.setAttribute(RASTER_MAIN_TIME_ATTRIBUTE, transformed.mainThreadDurationMs.toFixed(1));
  image.setAttribute(RASTER_DISPATCH_TIME_ATTRIBUTE, transformed.dispatchDurationMs.toFixed(1));
  image.setAttribute(RASTER_WORKER_TIME_ATTRIBUTE, transformed.workerDurationMs.toFixed(1));
  image.setAttribute(RASTER_WORKER_ATTRIBUTE, transformed.workerMode);
}

function restoreAttribute(element: Element, name: string, value: string | null): void {
  if (value === null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

// Bind async decisions to the same resource selection and decode dimensions.
function imageIdentity(image: HTMLImageElement): string {
  return JSON.stringify([image.currentSrc, image.getAttribute('src'), image.getAttribute('srcset'),
    image.getAttribute('sizes'), image.naturalWidth, image.naturalHeight]);
}

/** Numeric stroke contrast is valid only without extra compositing in its ancestor chain. */
export function hasSimpleImageBackdrop(image: HTMLImageElement): boolean {
  if (!image.parentElement || parseCssColor(getComputedStyle(image.parentElement).backgroundColor)?.a !== 1) return false;
  for (let element: Element | null = image; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (Number(style.opacity || 1) !== 1 || (style.filter && style.filter !== 'none') ||
        (style.backdropFilter && style.backdropFilter !== 'none') ||
        (style.mixBlendMode && style.mixBlendMode !== 'normal')) return false;
    if ((element === image || element === image.parentElement) && style.backgroundImage && style.backgroundImage !== 'none') return false;
  }
  return true;
}

function ancestorBackground(image: HTMLImageElement, canvas: string): string {
  let accumulated = {r: 0, g: 0, b: 0, a: 0};
  for (let element = image.parentElement; element && accumulated.a < 1; element = element.parentElement) {
    const color = parseCssColor(getComputedStyle(element).backgroundColor);
    if (color) accumulated = compositeSrgb(accumulated, color);
  }
  return formatRgba8CssColor(compositeSrgb(accumulated, parseCssColor(canvas) ?? DEFAULT_DARK_BACKGROUND));
}

// Own filter/backplate attributes do not enter this key; it is recorded after paint.
function imageContextKey(image: HTMLImageElement, resource: string): string {
  const ancestors: string[] = [];
  for (let element: Element | null = image; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    ancestors.push(style.backgroundColor, style.backgroundImage, style.opacity, style.filter, style.backdropFilter, style.mixBlendMode);
  }
  return JSON.stringify([resource, image.className, ...ancestors]);
}

interface DecodedImageSource {
  source: CanvasImageSource;
  dispose(): void;
}

function isTaintedCanvasError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('name' in error && error.name === 'SecurityError') return true;
  if ('message' in error && typeof error.message === 'string') {
    return /tainted|cross-origin|SecurityError/i.test(error.message);
  }
  return false;
}

async function fetchCrossOriginImageSource(
  image: HTMLImageElement,
  signal: AbortSignal,
): Promise<DecodedImageSource | null> {
  if (signal.aborted) return null;
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return null;
  const rawUrl = image.currentSrc || image.src;
  if (!rawUrl) return null;
  let parsed: URL;
  try { parsed = new URL(rawUrl, location.href); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const response = await chrome.runtime.sendMessage({
    type: 'semantic-dark:fetch-image',
    url: parsed.href,
  }) as FetchImageResponse | null | undefined;
  if (signal.aborted || !response || typeof response.base64 !== 'string' || typeof response.mimeType !== 'string') {
    return null;
  }
  const binary = atob(response.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], {type: response.mimeType});

  if (typeof createImageBitmap === 'function' && response.mimeType !== 'image/svg+xml') {
    const bitmap = await createImageBitmap(blob);
    if (signal.aborted) { bitmap.close(); return null; }
    return {source: bitmap, dispose: () => bitmap.close()};
  }

  const objectUrl = URL.createObjectURL(blob);
  const decoded = new Image();
  decoded.src = objectUrl;
  try {
    await decoded.decode();
    if (signal.aborted) { URL.revokeObjectURL(objectUrl); return null; }
    return {source: decoded, dispose: () => URL.revokeObjectURL(objectUrl)};
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}
