import {compositeSrgb, formatRgba8CssColor, parseCssColor} from '../color';
import type {AssetAction, AssetDecisionProvider, AssetObservation} from '../vision/action-policy';
import type {VisualResourceKind} from '../vision/types';

export interface AssetDecisionHints {
  kind: VisualResourceKind;
  lightPixelRatio: number;
  borderLightRatio: number;
  nearWhiteRatio: number;
  transparentRatio: number;
}

const RELAY_ACTIONS: readonly AssetAction[] = ['keep', 'dim', 'monochrome', 'diagram', 'backplate'];
const MIN_BRIGHT_GRAPHIC_PIXELS = 16_384;

function isTransparentColoredLogo(observation: AssetObservation): boolean {
  const {classification} = observation;
  return observation.simpleBackdrop === true &&
    classification.kind === 'icon' &&
    classification.policy === 'keep' &&
    classification.features.transparentRatio > 0.01;
}

function naturalPixelCount(observation: AssetObservation): number {
  const {naturalWidth, naturalHeight} = observation;
  if (typeof naturalWidth === 'number' && naturalWidth > 0 &&
      typeof naturalHeight === 'number' && naturalHeight > 0) {
    return naturalWidth * naturalHeight;
  }
  return observation.classification.features.pixelCount;
}

function isBrightRasterCandidate(observation: AssetObservation): boolean {
  const {classification} = observation;
  const {features} = classification;
  if (naturalPixelCount(observation) < MIN_BRIGHT_GRAPHIC_PIXELS || features.lightPixelRatio < 0.45) {
    return false;
  }
  if (classification.kind === 'diagram' || classification.kind === 'screenshot') {
    return true;
  }
  // Borderline bright photos with strong white paper margins may still benefit
  // from choosing between `keep` and `dim` (never `diagram`, enforced upstream).
  return classification.kind === 'photo' &&
    features.borderLightRatio >= 0.65 &&
    features.nearWhiteRatio >= 0.45;
}

function buildHints(observation: AssetObservation): AssetDecisionHints {
  const {kind, features} = observation.classification;
  return {
    kind,
    lightPixelRatio: Number(features.lightPixelRatio.toFixed(3)),
    borderLightRatio: Number(features.borderLightRatio.toFixed(3)),
    nearWhiteRatio: Number(features.nearWhiteRatio.toFixed(3)),
    transparentRatio: Number(features.transparentRatio.toFixed(3)),
  };
}

/**
 * Opt-in System 1 local companion. Covers transparent colored logos as well as
 * bright raster figures/screenshots where deterministic pixel heuristics have
 * high ambiguity. Never sends URLs, DOM text, or cookies.
 */
export const localModelProvider: AssetDecisionProvider = {
  requiresOptIn: true,
  isApplicable(observation) {
    return isTransparentColoredLogo(observation) || isBrightRasterCandidate(observation);
  },
  async decide(observation, allowed, signal) {
    if (signal.aborted) return null;
    const element = parseCssColor(observation.elementBackground);
    const parent = parseCssColor(observation.parentBackground);
    const canvas = parseCssColor(observation.canvasBackground);
    const fallbackBackdrop = canvas ?? {r: 17 / 255, g: 20 / 255, b: 22 / 255, a: 1};
    const effectiveBackdrop = element && parent
      ? compositeSrgb(element, parent)
      : element
        ? compositeSrgb(element, fallbackBackdrop)
        : parent
          ? compositeSrgb(parent, fallbackBackdrop)
          : fallbackBackdrop;
    // The companion previews `diagram` as a palette recolor. When the page can
    // only get the uniform CSS filter, that preview is not what would be shown.
    const relayedAllowed = allowed.filter((action) => RELAY_ACTIONS.includes(action) &&
      !(action === 'diagram' && observation.diagramRendering === 'css-filter'));
    if (!relayedAllowed.includes('keep') || relayedAllowed.length < 2) return null;
    return chrome.runtime.sendMessage({
      type: 'semantic-dark:asset-decision',
      pixels: {
        width: observation.pixels.width,
        height: observation.pixels.height,
        data: Array.from(observation.pixels.data),
      },
      background: formatRgba8CssColor(effectiveBackdrop),
      canvasBackground: observation.canvasBackground,
      allowed: relayedAllowed,
      hints: buildHints(observation),
    });
  },
};
