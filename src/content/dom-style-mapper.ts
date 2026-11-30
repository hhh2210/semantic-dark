import {mapColor, mapCssGradient, parseCssColor, formatRgba8CssColor, relativeLuminance} from '../color/index';
import {darkenGradientForText, type GradientMapResult} from '../color/gradient';
import {textColorForBackdrops} from '../color/text-contrast';
import type {ThemeConfig} from '../types';
import {classifyPreservedDarkSurface} from './dark-island';
import {ACTIVE_ATTRIBUTE, DOM_ATTRIBUTE as ATTR, DOM_VARIABLE as VAR} from './dom-style-contract';

type PseudoKind = 'before' | 'after';
type BorderSide = 'top' | 'right' | 'bottom' | 'left';

interface PaintSnapshot {
  display: string;
  visibility: string;
  content: string;
  color: string;
  backgroundColor: string;
  backgroundImage: string;
  backgroundSize: string;
  backgroundRepeat: string;
  textDecorationLine: string;
  textDecorationColor: string;
  caretColor: string;
  border: Record<BorderSide, {color: string; style: string; width: number}>;
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const;
// Authored backgrounds recorded when an element was last mapped. Remapping
// happens in place, so while an override is in effect this is the only way to
// read the authored value; it can be stale until the element is remapped.
const mappedBackdrops = new WeakMap<Element, readonly string[]>();
const authoredBackgrounds = new WeakMap<Element, string>();
const preservedDarkSurfaces = new WeakSet<Element>();

export function authoredBackgroundColor(element: Element): string {
  const recorded = authoredBackgrounds.get(element);
  // Shadow-root overrides are not scoped to the document marker.
  const overridden = recorded !== undefined && (element.getRootNode() instanceof ShadowRoot ||
    document.documentElement.hasAttribute(ACTIVE_ATTRIBUTE));
  return overridden ? recorded : getComputedStyle(element).backgroundColor;
}

const SUPPORTS_PSEUDO_STYLES = typeof CSS !== 'undefined' &&
  CSS.supports('selector(::before)');

function snapshot(style: CSSStyleDeclaration): PaintSnapshot {
  return {
    display: style.display,
    visibility: style.visibility,
    content: style.content,
    color: style.color,
    backgroundColor: style.backgroundColor,
    backgroundImage: style.backgroundImage,
    backgroundSize: style.backgroundSize,
    backgroundRepeat: style.backgroundRepeat,
    textDecorationLine: style.textDecorationLine,
    textDecorationColor: style.textDecorationColor,
    caretColor: style.caretColor,
    border: Object.fromEntries(SIDES.map((side) => [side, {
      color: style.getPropertyValue(`border-${side}-color`),
      style: style.getPropertyValue(`border-${side}-style`),
      width: Number.parseFloat(style.getPropertyValue(`border-${side}-width`)),
    }])) as PaintSnapshot['border'],
  };
}

function pseudoSnapshot(element: HTMLElement, pseudo: '::before' | '::after'): PaintSnapshot | null {
  if (!SUPPORTS_PSEUDO_STYLES) return null;
  const style = getComputedStyle(element, pseudo);
  if (style.display === 'none' || style.visibility === 'hidden' ||
      style.content === 'none' || style.content === 'normal') return null;
  return snapshot(style);
}

function isTransparent(color: string): boolean {
  if (color.trim().toLowerCase() === 'transparent') return true;
  const parsed = parseCssColor(color);
  return parsed !== null && parsed.a <= 1e-6;
}

function ownsRenderedText(element: HTMLElement): boolean {
  if (element.matches('input, textarea, select, option, button')) return true;
  if ([...element.childNodes].some((node) =>
    node.nodeType === Node.TEXT_NODE && (node.textContent?.trim().length ?? 0) > 0
  )) return true;
  // Containers can paint inherited text through nested spans/strong/links. Mapping
  // only direct text nodes leaves the container's own text color black after its
  // background is converted to dark. Descendants are processed afterwards and
  // can override this inherited fallback with their own mapped/accent colors.
  return element.childElementCount > 0 &&
    (element.textContent?.trim().length ?? 0) > 0;
}

function hasVisibleBorder(style: PaintSnapshot): boolean {
  return SIDES.some((side) => {
    const border = style.border[side];
    return border.width > 0 && border.style !== 'none' && border.style !== 'hidden';
  });
}

function mappedBackground(element: HTMLElement | null, fallback: string): string {
  let current = element;
  while (current) {
    const mapped = current.style.getPropertyValue(VAR.background);
    if (mapped) return mapped;
    current = current.parentElement;
  }
  return fallback;
}

function authoredParentBackdrop(element: HTMLElement | null): string {
  for (let current = element; current; current = current.parentElement) {
    const color = authoredBackgroundColor(current);
    if (!isTransparent(color)) return color;
  }
  return 'rgb(255 255 255)';
}

function inheritedBackdrops(element: HTMLElement | null, fallback: string): readonly string[] {
  for (let current = element; current; current = current.parentElement) {
    const known = mappedBackdrops.get(current);
    if (known) return known;
  }
  return [fallback];
}

function hasMappedTextAncestor(element: HTMLElement): boolean {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.hasAttribute(ATTR.color)) return true;
  }
  return false;
}

function insidePreservedDarkSurface(element: HTMLElement | null): boolean {
  for (let current = element; current; current = current.parentElement) {
    if (preservedDarkSurfaces.has(current)) return true;
    // Stop at the nearest opaque mapped surface; it replaces the inherited dark island.
    if (current.hasAttribute(ATTR.background)) return false;
  }
  return false;
}

function normalizedColor(value: string): string {
  const parsed = parseCssColor(value);
  return parsed ? formatRgba8CssColor(parsed) : value;
}

// A sized, non-tiling gradient may only paint a banner; text elsewhere in the
// same box (including descendants) sees the exposed surface.
function gradientBackdrops(gradient: GradientMapResult, uncovered: readonly string[]) {
  return [...gradient.readabilityBackgrounds, ...uncovered];
}

function exposedBackdrops(style: PaintSnapshot, underlying: readonly string[]) {
  return style.backgroundSize && !['auto', 'auto auto', 'cover', '100% 100%'].includes(style.backgroundSize) &&
    /no-repeat|space/.test(style.backgroundRepeat) ? underlying : [];
}

function readableText(color: string, alreadyMapped: boolean, backdrops: readonly string[],
  gradient: GradientMapResult | null, config: ThemeConfig, uncovered: readonly string[] = []) {
  const mapped = alreadyMapped ? color : mapColor(color, {role: 'text', minContrast: 1});
  const foreground = parseCssColor(mapped);
  if (!foreground) return {color: mapped, gradient};
  const solve = (values: readonly string[]) => textColorForBackdrops(foreground,
    values.map(value => parseCssColor(value)!).filter(Boolean), config.minimumTextContrast);
  let repaired = solve(backdrops);
  if (!repaired && gradient) {
    gradient = darkenGradientForText(gradient, config.minimumTextContrast);
    repaired = solve(gradientBackdrops(gradient, uncovered));
  }
  return {color: formatRgba8CssColor(repaired ?? foreground), gradient};
}

function mapBorder(
  element: HTMLElement,
  style: PaintSnapshot,
  attribute: string,
  variables: Record<BorderSide, string>,
  background: string,
  preserveDarkContext = false,
): boolean {
  if (!hasVisibleBorder(style)) return false;
  for (const side of SIDES) {
    const raw = style.border[side].color;
    const parsed = preserveDarkContext ? parseCssColor(raw) : null;
    const mapped = parsed && relativeLuminance(parsed) <= 0.35
      ? formatRgba8CssColor(parsed)
      : mapColor(raw, {role: 'border', background, minContrast: 3, preserveHue: true});
    element.style.setProperty(variables[side], mapped);
  }
  element.setAttribute(attribute, '');
  return true;
}

function pseudoExists(style: PaintSnapshot): boolean {
  return style.display !== 'none' && style.visibility !== 'hidden' &&
    style.content !== 'none' && style.content !== 'normal';
}

function pseudoHasText(content: string): boolean {
  const normalized = content.trim();
  return normalized !== '""' && normalized !== "''";
}

function mapPseudo(
  element: HTMLElement,
  kind: PseudoKind,
  style: PaintSnapshot,
  config: ThemeConfig,
  hostColor: string,
  hostColorIsMapped: boolean,
  hostPreservedDark: boolean,
): boolean {
  if (!pseudoExists(style)) return false;
  const prefix = kind === 'before' ? 'before' : 'after';
  const transparentBg = isTransparent(style.backgroundColor);
  const background = transparentBg
    ? mappedBackground(element, config.background)
    : mapColor(style.backgroundColor, {role: 'surface', background: config.background});
  let gradient = mapCssGradient(style.backgroundImage, background);
  let touched = false;

  if (!transparentBg) {
    element.style.setProperty(VAR[`${prefix}Background`], background);
    element.setAttribute(ATTR[`${prefix}Background`], '');
    touched = true;
  }
  if (gradient) {
    element.style.setProperty(VAR[`${prefix}BackgroundImage`], gradient.css);
    element.setAttribute(ATTR[`${prefix}BackgroundImage`], '');
    touched = true;
  }

  const inheritsMappedHostColor = hostColorIsMapped && style.color === hostColor &&
    getComputedStyle(element, `::${kind}`).color === getComputedStyle(element).color;
  const preservePseudoText = inheritsMappedHostColor || (transparentBg && hostPreservedDark);
  if (pseudoHasText(style.content) && !isTransparent(style.color)) {
    const foreground = inheritsMappedHostColor ? getComputedStyle(element).color : style.color;
    const underlying = transparentBg ? inheritedBackdrops(element, background) : [background];
    const uncovered = exposedBackdrops(style, underlying);
    const backdrops = gradient ? gradientBackdrops(gradient, uncovered) : underlying;
    const readable = readableText(foreground, preservePseudoText, backdrops, gradient, config, uncovered);
    if (!inheritsMappedHostColor || readable.color !== normalizedColor(foreground)) {
      element.style.setProperty(VAR[`${prefix}Color`], readable.color);
      element.setAttribute(ATTR[`${prefix}Color`], '');
      touched = true;
    }
    gradient = readable.gradient;
    if (gradient) element.style.setProperty(VAR[`${prefix}BackgroundImage`], gradient.css);
  }
  const readabilityBackground = gradient?.readabilityBackground ?? background;

  const borderVariables = Object.fromEntries(SIDES.map((side) => [
    side,
    VAR[`${prefix}Border${side.charAt(0).toUpperCase()}${side.slice(1)}` as
      `${PseudoKind}Border${Capitalize<BorderSide>}`],
  ])) as Record<BorderSide, string>;
  return mapBorder(
    element,
    style,
    ATTR[`${prefix}Border`],
    borderVariables,
    readabilityBackground,
    transparentBg && hostPreservedDark,
  ) || touched;
}

export function mapElementStyles(element: HTMLElement, config: ThemeConfig): boolean {
  const style = snapshot(getComputedStyle(element));
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const before = pseudoSnapshot(element, '::before');
  const after = pseudoSnapshot(element, '::after');
  const canvasElement = element === document.documentElement || element === document.body;
  const transparentBg = isTransparent(style.backgroundColor);
  const parentBg = mappedBackground(element.parentElement, config.background);
  const preservedDark = !canvasElement && !transparentBg
    ? classifyPreservedDarkSurface(
        element,
        style.backgroundColor,
        style.color,
        authoredParentBackdrop(element.parentElement),
        parentBg,
      )
    : null;
  if (preservedDark) preservedDarkSurfaces.add(element);
  else preservedDarkSurfaces.delete(element);

  const inPreservedDark = preservedDark !== null ||
    (transparentBg && insidePreservedDarkSurface(element.parentElement));
  const background = transparentBg
    ? parentBg
    : canvasElement
      ? config.background
      : preservedDark
        ? normalizedColor(style.backgroundColor)
        : mapColor(style.backgroundColor, {role: 'surface', background: config.background});
  let gradient = mapCssGradient(style.backgroundImage, background);
  let touched = false;

  if (!transparentBg) {
    element.style.setProperty(VAR.background, background);
    element.setAttribute(ATTR.background, '');
    authoredBackgrounds.set(element, style.backgroundColor);
    touched = true;
  }
  if (gradient) {
    element.style.setProperty(VAR.backgroundImage, gradient.css);
    element.setAttribute(ATTR.backgroundImage, '');
    touched = true;
  }

  const parentColor = element.parentElement && hasMappedTextAncestor(element)
    ? getComputedStyle(element.parentElement).color : null;
  const inheritsMappedColor = parentColor != null && parentColor === style.color;
  let mapsOwnColor = false;
  const effectiveSurfaceBackdrop = preservedDark
    ? formatRgba8CssColor(preservedDark.effectiveBackdrop)
    : background;
  const underlying = transparentBg ? inheritedBackdrops(element.parentElement, background) : [effectiveSurfaceBackdrop];
  const uncovered = gradient ? exposedBackdrops(style, underlying) : [];
  let backdrops = gradient ? gradientBackdrops(gradient, uncovered) : underlying;
  if (ownsRenderedText(element) && !isTransparent(style.color)) {
    const readable = readableText(
      style.color,
      inheritsMappedColor || inPreservedDark,
      backdrops,
      gradient,
      config,
      uncovered,
    );
    // An authored a:visited span/h2 rule can paint a different color even
    // when CSSOM reports the same inherited color as the unvisited anchor.
    mapsOwnColor = !inheritsMappedColor || readable.color !== normalizedColor(style.color) ||
      element.closest('a[href]') !== null;
    if (mapsOwnColor) {
      element.style.setProperty(VAR.color, readable.color);
      element.setAttribute(ATTR.color, '');
      touched = true;
    }
    gradient = readable.gradient;
    if (gradient) {
      element.style.setProperty(VAR.backgroundImage, gradient.css);
      backdrops = gradientBackdrops(gradient, uncovered);
    }
  }
  mappedBackdrops.set(element, backdrops);
  const readabilityBackground = gradient?.readabilityBackground ?? effectiveSurfaceBackdrop;

  touched = mapBorder(element, style, ATTR.border, {
    top: VAR.borderTop,
    right: VAR.borderRight,
    bottom: VAR.borderBottom,
    left: VAR.borderLeft,
  }, readabilityBackground, inPreservedDark) || touched;

  if (style.textDecorationLine !== 'none' || style.caretColor !== 'auto') {
    element.style.setProperty(VAR.decoration, mapColor(style.textDecorationColor, {
      role: 'accent', background: readabilityBackground, minContrast: 3, preserveHue: true,
    }));
    element.style.setProperty(VAR.caret, mapColor(
      style.caretColor === 'auto' ? style.color : style.caretColor,
      {role: 'text', background: readabilityBackground,
        minContrast: config.minimumTextContrast, preserveHue: true},
    ));
    element.setAttribute(ATTR.decoration, '');
    touched = true;
  }

  const hostColorIsMapped = mapsOwnColor || inheritsMappedColor;
  const beforeTouched = before != null &&
    mapPseudo(element, 'before', before, config, style.color, hostColorIsMapped, inPreservedDark);
  const afterTouched = after != null &&
    mapPseudo(element, 'after', after, config, style.color, hostColorIsMapped, inPreservedDark);
  return beforeTouched || afterTouched || touched;
}

export function restoreElementStyles(element: HTMLElement): void {
  authoredBackgrounds.delete(element);
  mappedBackdrops.delete(element);
  preservedDarkSurfaces.delete(element);
  for (const attribute of Object.values(ATTR)) element.removeAttribute(attribute);
  for (const variable of Object.values(VAR)) element.style.removeProperty(variable);
}
