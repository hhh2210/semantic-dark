import {compositeSrgb, contrastRatio, parseCssColor, relativeLuminance} from '../color';
import type {SrgbColor} from '../color';

/**
 * Maximum relative luminance of an authored background to qualify as an
 * intentional dark surface (~#606060 or darker; keeps medium gray and brand
 * accents like #c62828 / #0066cc on the normal matrix path).
 */
export const DARK_SURFACE_MAX_LUMINANCE = 0.12;
export const SCRIM_MIN_ALPHA = 0.4;
const OPAQUE_SURFACE_MIN_ALPHA = 0.92;
const SCRIM_MAX_AUTHORED_COMPOSITE_LUMINANCE = 0.35;
const SCRIM_MIN_VIEWPORT_COVERAGE = 0.6;
const SCRIM_MIN_AREA_PX = 250_000;
const MIN_DARK_ISLAND_TEXT_CONTRAST = 3;
const MAX_DESCENDANT_SAMPLES = 8;

export type DarkSurfacePreservation = 'scrim' | 'dark-island' | null;

export interface DarkSurfaceCheck {
  kind: DarkSurfacePreservation;
  /** Effective opaque backdrop for contrast checks inside this surface under dark mode. */
  effectiveBackdrop: SrgbColor;
}

/**
 * Decide whether a non-canvas element is an authored dark modal/backdrop scrim
 * or an authored dark UI component (e.g. dark navbar, dark code block, dark
 * footer) that should stay dark instead of being inverted to light.
 */
export function classifyPreservedDarkSurface(
  element: HTMLElement,
  authoredBackground: string,
  authoredColor: string,
  authoredParentBackdropCss: string,
  mappedParentBackdropCss: string,
): DarkSurfaceCheck | null {
  const bg = parseCssColor(authoredBackground);
  if (!bg || bg.a < SCRIM_MIN_ALPHA) return null;

  const bgLuminance = relativeLuminance(bg);
  if (bgLuminance > DARK_SURFACE_MAX_LUMINANCE) return null;

  const mappedParent = parseCssColor(mappedParentBackdropCss) ?? {r: 17 / 255, g: 20 / 255, b: 22 / 255, a: 1};

  // Semi-transparent dark overlays (modal scrims) are preserved only when they
  // are genuine high-alpha overlays that visibly darken the authored parent
  // backdrop. Low-alpha tints, chips, hover rows, and dividers stay on the
  // normal inversion path so they remain visible against darkened cards.
  if (bg.a < OPAQUE_SURFACE_MIN_ALPHA) {
    if (!isOverlayScrimElement(element)) return null;
    const authoredParent = parseCssColor(authoredParentBackdropCss) ?? {r: 1, g: 1, b: 1, a: 1};
    const authoredComposite = compositeSrgb(bg, authoredParent);
    if (relativeLuminance(authoredComposite) > SCRIM_MAX_AUTHORED_COMPOSITE_LUMINANCE) return null;
    return {kind: 'scrim', effectiveBackdrop: compositeSrgb(bg, mappedParent)};
  }

  // Opaque dark surfaces are preserved when there is positive evidence that the
  // component was authored for light-on-dark readability (not an empty dark
  // wrapper or an unstyled image container).
  if (!hasReadableLightTextEvidence(element, bg, authoredColor)) return null;
  return {kind: 'dark-island', effectiveBackdrop: {...bg, a: 1}};
}

function isOverlayScrimElement(element: HTMLElement): boolean {
  const style = getComputedStyle(element);
  if (style.position !== 'fixed' && style.position !== 'absolute') return false;

  const rect = element.getBoundingClientRect();
  const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1280);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 800);
  if (rect.width > 0 || rect.height > 0) {
    const coversViewport = rect.width >= viewportWidth * SCRIM_MIN_VIEWPORT_COVERAGE &&
      rect.height >= viewportHeight * SCRIM_MIN_VIEWPORT_COVERAGE;
    return coversViewport || rect.width * rect.height >= SCRIM_MIN_AREA_PX;
  }

  // Fallback for layout-less test environments (jsdom) where getBoundingClientRect()
  // returns zeros: require explicit full-bleed positioning in authored CSS.
  const fullInset = isZeroInset(style.top) && isZeroInset(style.left) &&
    isZeroInset(style.right) && isZeroInset(style.bottom);
  if (fullInset) return true;
  const fullSize = isFullSpan(style.width, viewportWidth) && isFullSpan(style.height, viewportHeight);
  return fullSize;
}

function isZeroInset(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '0' || trimmed === '0px';
}

function isFullSpan(value: string, viewportSpan: number): boolean {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '100%' || trimmed === '100vw' || trimmed === '100vh' || trimmed === '100dvh') {
    return true;
  }
  if (trimmed.endsWith('px')) {
    const px = Number.parseFloat(trimmed);
    return Number.isFinite(px) && px >= viewportSpan * SCRIM_MIN_VIEWPORT_COVERAGE;
  }
  return false;
}

function hasReadableLightTextEvidence(
  element: HTMLElement,
  surface: SrgbColor,
  authoredColor: string,
): boolean {
  const opaqueSurface: SrgbColor = {...surface, a: 1};
  const surfaceLuma = relativeLuminance(opaqueSurface);
  const hasText = (element.textContent?.trim().length ?? 0) > 0 ||
    element.matches('input, textarea, select, option, button');
  if (!hasText) return false;

  const ownColor = parseCssColor(authoredColor);
  if (ownColor && ownColor.a > 0.1) {
    const effectiveFg = compositeSrgb(ownColor, opaqueSurface);
    if (relativeLuminance(effectiveFg) > surfaceLuma &&
        contrastRatio(effectiveFg, opaqueSurface) >= MIN_DARK_ISLAND_TEXT_CONTRAST) {
      return true;
    }
  }

  // Containers like `<nav style="background:#131921"><a style="color:#fff">...</a></nav>`
  // may inherit dark body text color while their text-bearing children explicitly
  // set light colors. Sample a bounded number of text-bearing descendants.
  let sampled = 0;
  let readableLight = 0;
  const queue: Element[] = [...element.children];
  for (let i = 0; i < queue.length && sampled < MAX_DESCENDANT_SAMPLES; i++) {
    const child = queue[i]!;
    if (!(child instanceof HTMLElement)) continue;
    const childStyle = getComputedStyle(child);
    if (childStyle.display === 'none' || childStyle.visibility === 'hidden') continue;
    // Skip nested opaque surfaces; they own their own backdrop.
    const childBg = parseCssColor(childStyle.backgroundColor);
    if (childBg && childBg.a >= OPAQUE_SURFACE_MIN_ALPHA &&
        relativeLuminance(childBg) > DARK_SURFACE_MAX_LUMINANCE) {
      continue;
    }
    const hasDirectText = [...child.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent?.trim().length ?? 0) > 0,
    );
    if (hasDirectText || child.matches('input, textarea, select, option, button')) {
      sampled++;
      const childFg = parseCssColor(childStyle.color);
      if (childFg && childFg.a > 0.1) {
        const effectiveFg = compositeSrgb(childFg, opaqueSurface);
        if (relativeLuminance(effectiveFg) > surfaceLuma &&
            contrastRatio(effectiveFg, opaqueSurface) >= MIN_DARK_ISLAND_TEXT_CONTRAST) {
          readableLight++;
        }
      }
    } else if (queue.length < MAX_DESCENDANT_SAMPLES * 4) {
      queue.push(...child.children);
    }
  }
  return sampled > 0 && readableLight === sampled;
}
