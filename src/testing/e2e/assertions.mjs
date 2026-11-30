import assert from 'node:assert/strict';

import {
  colorsNear,
  contrastRatio,
  parseRgb,
  parseRgbColors,
  relativeLuminance,
} from './colors.mjs';
import {
  readDomEffectState,
  verifyBaselineDomEffects,
  verifyTransformedDomEffects,
} from './dom-effects.mjs';

const DARK_BACKGROUND = [17, 20, 22];
const SOURCE_FILL = [74, 79, 87];
const SOURCE_STROKE = [255, 255, 255];

export async function readPageState(page) {
  const state = await page.evaluate(() => {
    const required = (selector) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`Fixture element is missing: ${selector}`);
      return element;
    };
    const svg = required('#semantic-halo-figure');
    const haloText = required('#halo-text');
    const card = required('#dom-card');
    const title = required('#dom-title');
    const image = required('#vision-icon');
    const diagram = required('#vision-diagram');
    const category = required('#benchmark-category');
    const haloStyle = getComputedStyle(haloText);
    const cardStyle = getComputedStyle(card);
    const titleStyle = getComputedStyle(title);
    const diagramSrc = diagram.getAttribute('src');
    const diagramCurrentSrc = diagram.currentSrc;
    let diagramPixels;
    if (diagramCurrentSrc.startsWith('blob:') && diagram.complete && diagram.naturalWidth) {
      const canvas = document.createElement('canvas');
      canvas.width = diagram.naturalWidth;
      canvas.height = diagram.naturalHeight;
      const ctx = canvas.getContext('2d', {willReadFrequently: true});
      ctx.drawImage(diagram, 0, 0);
      const rgb = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3);
      diagramPixels = {paper: rgb(5, 5), axis: rgb(72, 60), bar: rgb(135, 155)};
    }
    const categoryStyle = getComputedStyle(category);
    const categoryCells = [...document.querySelectorAll('.benchmark-category-cell')];
    if (categoryCells.length !== 2) {
      throw new Error(`Expected two benchmark category cells, received ${categoryCells.length}`);
    }
    return {
      matrixSamples: ['white', 'gray', 'deep-gray', 'red', 'blue'].map((name) => {
        const node = required(`#matrix-${name}`);
        const style = getComputedStyle(node);
        return {name, background: style.backgroundColor, color: style.color,
          processed: node.hasAttribute('data-semantic-dark-background')};
      }),
      svgProcessed: svg.hasAttribute('data-semantic-dark-svg'),
      svgHaloCount: svg.getAttribute('data-semantic-dark-halos'),
      svgFill: haloStyle.fill,
      svgStroke: haloStyle.stroke,
      domBackgroundProcessed: card.hasAttribute('data-semantic-dark-background'),
      domTextProcessed: title.hasAttribute('data-semantic-dark-color'),
      domBackground: cardStyle.backgroundColor,
      domText: titleStyle.color,
      imageAction: image.getAttribute('data-semantic-dark-image-action'),
      diagramAction: diagram.getAttribute('data-semantic-dark-image-action'),
      imageKind: image.getAttribute('data-semantic-dark-image-kind'),
      imageFilter: image.getAttribute('data-semantic-dark-image-filter'),
      diagramKind: diagram.getAttribute('data-semantic-dark-image-kind'),
      diagramRasterStatus: diagram.getAttribute('data-semantic-dark-raster-status'),
      diagramRasterMs: diagram.getAttribute('data-semantic-dark-raster-ms'),
      diagramRasterMainMs: diagram.getAttribute('data-semantic-dark-raster-main-ms'),
      diagramRasterDispatchMs: diagram.getAttribute('data-semantic-dark-raster-dispatch-ms'),
      diagramRasterWorkerMs: diagram.getAttribute('data-semantic-dark-raster-worker-ms'),
      diagramRasterWorker: diagram.getAttribute('data-semantic-dark-raster-worker'),
      diagramSrc,
      diagramCurrentSrc,
      diagramUsesBlob: diagramCurrentSrc.startsWith('blob:'),
      diagramPixels,
      categoryGradientProcessed: category.hasAttribute('data-semantic-dark-background-image'),
      categoryGradient: categoryStyle.backgroundImage,
      categoryGradientVariable: category.style.getPropertyValue('--semantic-dark-background-image'),
      categoryText: categoryStyle.color,
      categoryCells: categoryCells.map((cell) => ({
        processed: cell.hasAttribute('data-semantic-dark-background'),
        background: getComputedStyle(cell).backgroundColor,
        variable: cell.style.getPropertyValue('--semantic-dark-background'),
      })),
    };
  });
  return {...state, domEffects: await readDomEffectState(page)};
}

export async function waitForProcessedState(page, timeout = 15_000) {
  // New contrast fixtures push the lazy diagram below the initial viewport.
  await page.locator('#vision-diagram').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('#vision-diagram')?.hasAttribute('data-semantic-dark-raster-status'), undefined, {timeout});
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => {
    const svg = document.querySelector('#semantic-halo-figure');
    const card = document.querySelector('#dom-card');
    const title = document.querySelector('#dom-title');
    const image = document.querySelector('#vision-icon');
    const diagram = document.querySelector('#vision-diagram');
    const category = document.querySelector('#benchmark-category');
    const categoryCells = [...document.querySelectorAll('.benchmark-category-cell')];
    return svg?.hasAttribute('data-semantic-dark-svg') &&
      card?.hasAttribute('data-semantic-dark-background') &&
      title?.hasAttribute('data-semantic-dark-color') &&
      image?.hasAttribute('data-semantic-dark-image-kind') &&
      diagram?.hasAttribute('data-semantic-dark-raster-status') &&
      diagram.complete && diagram.currentSrc === diagram.src &&
      diagram?.hasAttribute('data-semantic-dark-raster-ms') &&
      diagram?.hasAttribute('data-semantic-dark-raster-main-ms') &&
      diagram?.hasAttribute('data-semantic-dark-raster-dispatch-ms') &&
      diagram?.hasAttribute('data-semantic-dark-raster-worker-ms') &&
      diagram?.getAttribute('data-semantic-dark-raster-worker') === 'dedicated' &&
      category?.hasAttribute('data-semantic-dark-background-image') &&
      categoryCells.length === 2 &&
      categoryCells.every((cell) => cell.hasAttribute('data-semantic-dark-background'));
  }, undefined, {timeout});
}

export async function waitForRestoredState(page, timeout = 15_000) {
  await page.waitForFunction(() => {
    const svg = document.querySelector('#semantic-halo-figure');
    const card = document.querySelector('#dom-card');
    const title = document.querySelector('#dom-title');
    const image = document.querySelector('#vision-icon');
    const diagram = document.querySelector('#vision-diagram');
    const category = document.querySelector('#benchmark-category');
    const categoryCells = [...document.querySelectorAll('.benchmark-category-cell')];
    return svg && card && title && image && diagram && category &&
      !svg.hasAttribute('data-semantic-dark-svg') &&
      !svg.hasAttribute('data-semantic-dark-halos') &&
      !card.hasAttribute('data-semantic-dark-background') &&
      !title.hasAttribute('data-semantic-dark-color') &&
      !image.hasAttribute('data-semantic-dark-image-kind') &&
      !diagram.hasAttribute('data-semantic-dark-image-kind') &&
      !diagram.hasAttribute('data-semantic-dark-raster-status') &&
      !diagram.hasAttribute('data-semantic-dark-raster-ms') &&
      !diagram.hasAttribute('data-semantic-dark-raster-main-ms') &&
      !diagram.hasAttribute('data-semantic-dark-raster-dispatch-ms') &&
      !diagram.hasAttribute('data-semantic-dark-raster-worker-ms') &&
      !diagram.hasAttribute('data-semantic-dark-raster-worker') &&
      !category.hasAttribute('data-semantic-dark-background-image') &&
      categoryCells.length === 2 &&
      categoryCells.every((cell) => !cell.hasAttribute('data-semantic-dark-background')) &&
      diagram.getAttribute('src') === '/raster-diagram.svg' &&
      !diagram.currentSrc.startsWith('blob:');
  }, undefined, {timeout});
}

function assertSourceSvg(state, label) {
  assert.ok(colorsNear(parseRgb(state.svgStroke), SOURCE_STROKE),
    `${label} SVG stroke is ${state.svgStroke}, not white`);
  assert.ok(colorsNear(parseRgb(state.svgFill), SOURCE_FILL),
    `${label} SVG fill is ${state.svgFill}, not #4A4F57`);
}

export function verifyBaselineState(state) {
  assertSourceSvg(state, 'Baseline');
  verifyMatrixSamples(state.matrixSamples, false);
  assert.equal(state.diagramSrc, '/raster-diagram.svg',
    `Baseline raster src changed unexpectedly: ${state.diagramSrc}`);
  assert.equal(state.diagramUsesBlob, false, 'Baseline raster image unexpectedly uses a Blob URL');
  expectLightSourceGradient(state, 'Baseline');
  verifySourceCategoryCells(state, 'Baseline');
  verifyBaselineDomEffects(state.domEffects);
}

export function verifyTransformedState(state) {
  const stroke = parseRgb(state.svgStroke);
  const fill = parseRgb(state.svgFill);
  const background = parseRgb(state.domBackground);
  const text = parseRgb(state.domText);
  const rasterMs = Number(state.diagramRasterMs);
  const rasterMainMs = Number(state.diagramRasterMainMs);
  const rasterDispatchMs = Number(state.diagramRasterDispatchMs);
  const rasterWorkerMs = Number(state.diagramRasterWorkerMs);
  const gradientStops = parseRgbColors(state.categoryGradientVariable);

  assert.ok(state.svgProcessed, 'Inline SVG is missing data-semantic-dark-svg');
  assert.ok(Number(state.svgHaloCount) >= 1,
    `Expected at least one SVG background halo, received ${state.svgHaloCount}`);
  assert.ok(colorsNear(stroke, DARK_BACKGROUND),
    `SVG halo stroke ${state.svgStroke} is not the configured dark background rgb(17, 20, 22)`);
  assert.ok(contrastRatio(fill, stroke) >= 4.5,
    `SVG fill/stroke contrast is ${contrastRatio(fill, stroke).toFixed(2)}, below WCAG 4.5:1`);

  assert.ok(state.domBackgroundProcessed,
    'Ordinary DOM card is missing data-semantic-dark-background');
  assert.ok(state.domTextProcessed, 'Ordinary DOM title is missing data-semantic-dark-color');
  assert.ok(relativeLuminance(background) < 0.2,
    `DOM card background remained too light: ${state.domBackground}`);
  assert.ok(contrastRatio(text, background) >= 4.5,
    `DOM text/background contrast is ${contrastRatio(text, background).toFixed(2)}, below 4.5:1`);

  assert.match(state.imageKind ?? '', /^(photo|icon|diagram|unknown):0\.\d{2}$/,
    `Visual classifier debug attribute is missing or malformed: ${state.imageKind}`);
  assert.match(state.diagramKind ?? '', /^diagram:0\.\d{2}$/,
    `Raster fixture was not classified as a diagram: ${state.diagramKind}`);
  assert.equal(state.diagramAction, 'heuristic:diagram', 'Default asset policy did not select the diagram executor');
  assert.equal(state.diagramRasterStatus, 'recolored',
    `Raster diagram transform did not complete: ${state.diagramRasterStatus}`);
  assert.equal(state.diagramUsesBlob, true, 'Raster diagram did not install a local Blob result');
  const {paper, axis, bar} = state.diagramPixels;
  assert.ok(relativeLuminance(paper) < 0.15, `Raster paper remained light: ${paper}`);
  assert.ok(contrastRatio(axis, paper) >= 3, `Raster axis lost contrast: ${axis} on ${paper}`);
  assert.ok(contrastRatio(bar, paper) >= 3, `Raster bar lost contrast: ${bar} on ${paper}`);
  assert.equal(state.diagramRasterWorker, 'dedicated',
    `Raster diagram did not use its dedicated worker: ${state.diagramRasterWorker}`);
  for (const [name, raw, value] of [
    ['wall', state.diagramRasterMs, rasterMs],
    ['main-thread', state.diagramRasterMainMs, rasterMainMs],
    ['dispatch', state.diagramRasterDispatchMs, rasterDispatchMs],
    ['worker', state.diagramRasterWorkerMs, rasterWorkerMs],
  ]) {
    assert.notEqual(raw, null, `Raster ${name} timing attribute is missing`);
    assert.ok(Number.isFinite(value) && value >= 0,
      `Raster ${name} timing must be finite and nonnegative, received ${raw}`);
  }
  assert.ok(rasterMainMs < 40,
    `Raster main-thread synchronous work was ${rasterMainMs}ms, expected <40ms after worker migration`);
  assert.ok(rasterDispatchMs <= rasterMainMs + 0.1,
    `Raster dispatch ${rasterDispatchMs}ms exceeded total main-thread work ${rasterMainMs}ms`);
  assert.equal(state.categoryGradientProcessed, true,
    'Gradient-backed category label was not mapped');
  assert.ok(gradientStops.length >= 1,
    `Mapped category gradient has no readable RGB stop: ${state.categoryGradientVariable}`);
  const categoryText = parseRgb(state.categoryText);
  const brightestStop = gradientStops.reduce((brightest, stop) =>
    relativeLuminance(stop) > relativeLuminance(brightest) ? stop : brightest
  );
  assert.ok(relativeLuminance(brightestStop) < 0.2,
    `Category gradient remained too light: ${state.categoryGradientVariable}`);
  assert.ok(contrastRatio(categoryText, brightestStop) >= 4.5,
    `Category text/gradient contrast is ${contrastRatio(categoryText, brightestStop).toFixed(2)}`);
  assert.equal(state.categoryCells.length, 2, 'Expected two mapped category cells');
  for (const [index, cell] of state.categoryCells.entries()) {
    assert.equal(cell.processed, true, `Category cell ${index} was not mapped`);
    assert.notEqual(cell.variable, '', `Category cell ${index} is missing its mapped variable`);
    assert.ok(relativeLuminance(parseRgb(cell.background)) < 0.2,
      `Category cell ${index} remained too light: ${cell.background}`);
  }
  assert.ok(colorsNear(
    parseRgb(state.categoryCells[0].background),
    parseRgb(state.categoryCells[1].background),
  ), 'Mapped category cells no longer form one continuous surface');
  verifyTransformedDomEffects(state.domEffects);
  verifyMatrixSamples(state.matrixSamples, true);

  return {
    svgFillStrokeContrast: Number(contrastRatio(fill, stroke).toFixed(2)),
    domTextBackgroundContrast: Number(contrastRatio(text, background).toFixed(2)),
    rasterMs,
    rasterMainMs,
    rasterDispatchMs,
    rasterWorkerMs,
  };
}

export function verifyRestoredState(state) {
  assert.equal(state.svgProcessed, false, 'Inline SVG marker remained after disabling the host');
  assert.equal(state.svgHaloCount, null, 'Inline SVG halo marker remained after disabling the host');
  assertSourceSvg(state, 'Restored');
  verifyMatrixSamples(state.matrixSamples, false);
  assert.equal(state.domBackgroundProcessed, false,
    'DOM background marker remained after disabling the host');
  assert.equal(state.domTextProcessed, false,
    'DOM text marker remained after disabling the host');
  assert.equal(state.imageKind, null, 'Image classifier marker remained after disabling the host');
  assert.equal(state.imageAction, null, 'Image decision marker remained after disable');
  assert.equal(state.diagramAction, null, 'Diagram decision marker remained after disable');
  assert.equal(state.imageFilter, null, 'Image filter marker remained after disabling the host');
  assert.equal(state.diagramKind, null, 'Raster classifier marker remained after disabling the host');
  assert.equal(state.diagramRasterStatus, null, 'Raster status remained after disabling the host');
  assert.equal(state.diagramRasterMs, null, 'Raster timing remained after disabling the host');
  assert.equal(state.diagramRasterMainMs, null,
    'Raster main-thread timing remained after disabling the host');
  assert.equal(state.diagramRasterDispatchMs, null,
    'Raster dispatch timing remained after disabling the host');
  assert.equal(state.diagramRasterWorkerMs, null,
    'Raster worker timing remained after disabling the host');
  assert.equal(state.diagramRasterWorker, null,
    'Raster worker marker remained after disabling the host');
  assert.equal(state.diagramSrc, '/raster-diagram.svg',
    `Raster src was not restored: ${state.diagramSrc}`);
  assert.equal(state.diagramUsesBlob, false, 'Raster image still uses a Blob URL after restoration');
  assert.equal(state.categoryGradientProcessed, false,
    'Gradient category marker remained after disabling the host');
  assert.equal(state.categoryGradientVariable, '',
    'Gradient category variable remained after disabling the host');
  expectLightSourceGradient(state, 'Restored');
  verifySourceCategoryCells(state, 'Restored');
  verifyBaselineDomEffects(state.domEffects, 'Restored');
}

export async function readNativeDarkState(page) {
  return page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    const card = document.querySelector('#native-dark-card');
    if (!card) throw new Error('Native dark fixture card is missing');
    const cardStyle = getComputedStyle(card);
    const ownedAttributes = [];
    for (const element of document.querySelectorAll('*')) {
      for (const attribute of element.getAttributeNames()) {
        if (attribute.startsWith('data-semantic-dark-')) {
          ownedAttributes.push(`${element.tagName.toLowerCase()}:${attribute}`);
        }
      }
    }
    return {
      initialActive: globalThis.nativeInitialState?.semanticDarkActive ?? null,
      active: document.documentElement.hasAttribute('data-semantic-dark-active'),
      ownedAttributes,
      rootBackground: rootStyle.backgroundColor,
      bodyBackground: bodyStyle.backgroundColor,
      cardBackground: cardStyle.backgroundColor,
      cardText: cardStyle.color,
    };
  });
}

export function verifyNativeDarkState(state) {
  assert.equal(state.initialActive, false,
    'Native-dark page received the prepaint active marker before its inline probe');
  assert.equal(state.active, false, 'Native-dark page remained extension-active');
  assert.deepEqual(state.ownedAttributes, [],
    `Native-dark page was touched: ${state.ownedAttributes.join(', ')}`);
  assert.ok(colorsNear(parseRgb(state.rootBackground), [15, 17, 21]),
    `Native root background changed: ${state.rootBackground}`);
  assert.ok(colorsNear(parseRgb(state.bodyBackground), [15, 17, 21]),
    `Native body background changed: ${state.bodyBackground}`);
  assert.ok(colorsNear(parseRgb(state.cardBackground), [28, 32, 39]),
    `Native card background changed: ${state.cardBackground}`);
  assert.ok(contrastRatio(parseRgb(state.cardText), parseRgb(state.cardBackground)) >= 4.5,
    'Native card text no longer meets 4.5:1 contrast');
}

export async function readOfficialThemeState(page) {
  return page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const bodyStyle = getComputedStyle(document.body);
    const card = document.querySelector('#official-theme-card');
    if (!card) throw new Error('Official theme fixture card is missing');
    const cardStyle = getComputedStyle(card);
    const ownedAttributes = [];
    for (const element of document.querySelectorAll('*')) {
      for (const attribute of element.getAttributeNames()) {
        if (attribute.startsWith('data-semantic-dark-')) {
          ownedAttributes.push(`${element.tagName.toLowerCase()}:${attribute}`);
        }
      }
    }
    return {
      initialActive: globalThis.officialInitialState?.semanticDarkActive ?? null,
      initialTheme: globalThis.officialInitialState?.theme ?? null,
      active: document.documentElement.hasAttribute('data-semantic-dark-active'),
      theme: document.documentElement.getAttribute('data-theme'),
      ownedAttributes,
      rootBackground: rootStyle.backgroundColor,
      bodyBackground: bodyStyle.backgroundColor,
      cardBackground: cardStyle.backgroundColor,
      cardText: cardStyle.color,
    };
  });
}

export function verifyOfficialThemeState(state) {
  assert.equal(state.initialActive, false,
    'Official-theme page received the prepaint active marker before its inline probe');
  assert.equal(state.initialTheme, 'light', 'Official-theme fixture did not start in light mode');
  assert.equal(state.active, false, 'Official-theme page remained extension-active');
  assert.equal(state.theme, 'dark', `Official data-theme was ${state.theme}, expected dark`);
  assert.deepEqual(state.ownedAttributes, [],
    `Official-theme page was transformed: ${state.ownedAttributes.join(', ')}`);
  assert.ok(colorsNear(parseRgb(state.rootBackground), [15, 17, 21]),
    `Official root background was not the site dark canvas: ${state.rootBackground}`);
  assert.ok(colorsNear(parseRgb(state.bodyBackground), [15, 17, 21]),
    `Official body background was not the site dark canvas: ${state.bodyBackground}`);
  assert.ok(colorsNear(parseRgb(state.cardBackground), [28, 32, 39]),
    `Official card background was not the site dark surface: ${state.cardBackground}`);
  assert.ok(contrastRatio(parseRgb(state.cardText), parseRgb(state.cardBackground)) >= 4.5,
    'Official card text no longer meets 4.5:1 contrast');
}

export function verifyPopupMetrics(metrics, {appearanceHidden}) {
  assert.ok(metrics.popup.width >= 320, `Popup width is only ${metrics.popup.width}px`);
  assert.ok(metrics.switch.width >= 28 && metrics.switch.height >= 28,
    `Switch target is ${metrics.switch.width}x${metrics.switch.height}px`);
  if (!appearanceHidden) {
    assert.ok(metrics.color.width >= 28 && metrics.color.height >= 28,
      `Color target is ${metrics.color.width}x${metrics.color.height}px`);
    assert.ok(metrics.range.width >= 200 && metrics.range.height >= 28,
      `Range target is ${metrics.range.width}x${metrics.range.height}px`);
  }
  assert.equal(metrics.appearanceHidden, appearanceHidden);
  assert.equal(metrics.errorHidden, true);
  const canvas = parseRgb(metrics.bodyStyle.background);
  for (const [label, style] of [
    ['heading', metrics.headingStyle],
    ['hostname', metrics.hostStyle],
  ]) {
    assert.ok(contrastRatio(parseRgb(style.color), canvas) >= 4.5,
      `Popup ${label} contrast is below 4.5:1`);
  }
  assert.ok(contrastRatio(
    parseRgb(metrics.controlStyle.color),
    parseRgb(metrics.surfaceStyle.background),
  ) >= 4.5, 'Popup switch label contrast is below 4.5:1');
}

function expectLightSourceGradient(state, label) {
  const stops = parseRgbColors(state.categoryGradient);
  assert.ok(stops.some((stop) => relativeLuminance(stop) > 0.8),
    `${label} category gradient is not the light authored gradient: ${state.categoryGradient}`);
}

function verifySourceCategoryCells(state, label) {
  assert.equal(state.categoryCells.length, 2, `${label} category cell count changed`);
  for (const [index, cell] of state.categoryCells.entries()) {
    assert.equal(cell.processed, false, `${label} category cell ${index} was already processed`);
    assert.equal(cell.variable, '', `${label} category cell ${index} retained a mapped variable`);
    assert.ok(colorsNear(parseRgb(cell.background), [243, 243, 243]),
      `${label} category cell ${index} is not the authored #f3f3f3 surface: ${cell.background}`);
  }
}

// Fixed expected outputs validate the installed extension, not a second call
// into its implementation. Palette tolerances cover WebKit float32 vs JS float64.
function verifyMatrixSamples(samples, transformed) {
  const backgrounds = transformed
    ? [[51, 51, 51], [78, 78, 78], [92, 92, 92], [218, 92, 92], [104, 186, 255]]
    : [[255, 255, 255], [221, 221, 221], [204, 204, 204], [198, 40, 40], [0, 102, 204]];
  const sourceText = [[102, 102, 102], [34, 34, 34], [34, 34, 34], [255, 255, 255], [255, 255, 255]];
  assert.equal(samples.length, backgrounds.length);
  samples.forEach((sample, index) => {
    assert.equal(sample.processed, transformed, `Matrix ${sample.name} processing state`);
    assert.ok(colorsNear(parseRgb(sample.background), backgrounds[index], 1),
      `Matrix ${sample.name} background: ${sample.background}`);
    if (transformed) {
      assert.ok(contrastRatio(parseRgb(sample.color), parseRgb(sample.background)) >= 4.5,
        `Matrix ${sample.name} text must stay readable after inversion`);
    } else {
      assert.ok(colorsNear(parseRgb(sample.color), sourceText[index], 1),
        `Matrix ${sample.name} text must restore its authored color`);
    }
  });
}
