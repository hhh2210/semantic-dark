import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PNG} from 'pngjs';

import {
  readPageState,
  readNativeDarkState,
  readOfficialThemeState,
  verifyBaselineState,
  verifyNativeDarkState,
  verifyOfficialThemeState,
  verifyPopupMetrics,
  verifyRestoredState,
  verifyTransformedState,
  waitForProcessedState,
  waitForRestoredState,
} from '../src/testing/e2e/assertions.mjs';
import {contrastRatio, parseRgb, relativeLuminance} from '../src/testing/e2e/colors.mjs';
import {exerciseOfficialTheme} from '../src/testing/e2e/official-theme.mjs';
import {exerciseInteractiveDomEffects} from '../src/testing/e2e/dom-effects.mjs';
import {
  installPrepaintRecorder,
  readPrepaintRecord,
  verifyPrepaintCascade,
  verifyPrepaintedDocument,
  waitForPrepaintExclusion,
  waitForPrepaintReleased,
} from '../src/testing/e2e/prepaint.mjs';
import {verifyMatrixContrast} from '../src/testing/e2e/matrix-contrast.mjs';
import {exerciseDynamicClickEffects} from '../src/testing/e2e/dynamic-effects.mjs';
import {verifyRgba8Quantization} from '../src/testing/e2e/rgba8-quantization.mjs';
import {
  captureBaseline,
  inspectCurrentPopup,
  openExtensionSession,
  resetCurrentHostAutomatic,
  sessionDiagnostics,
  setCurrentHostEnabled,
} from '../src/testing/e2e/chrome-session.mjs';
import {assertE2eInputs, createFixtureServer} from '../src/testing/e2e/server.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const CONFIG = {
  fixtureDir: path.join(ROOT, 'fixtures', 'integration'),
  extensionDir: path.join(ROOT, 'dist'),
  artifactDir: path.join(ROOT, 'artifacts'),
  chromePath: process.env.CHROME_PATH ??
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: process.env.HEADED !== '1',
  viewport: {width: 1280, height: 900},
  timeout: 15_000,
  routes: new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/favicon.ico', (_request, response) => { response.writeHead(204); response.end(); }],
    ['/index.html', ['index.html', 'text/html; charset=utf-8']],
    ['/fixture.css', ['fixture.css', 'text/css; charset=utf-8']],
    ['/icon.svg', ['icon.svg', 'image/svg+xml; charset=utf-8']],
    ['/raster-diagram.svg', ['raster-diagram.svg', 'image/svg+xml; charset=utf-8']],
    ['/native-dark.html', ['native-dark.html', 'text/html; charset=utf-8']],
    ['/native-dark.css', ['native-dark.css', 'text/css; charset=utf-8']],
    ['/official-theme.html', ['official-theme.html', 'text/html; charset=utf-8']],
    ['/official-theme.css', ['official-theme.css', 'text/css; charset=utf-8']],
    ['/quirks.html', ['quirks.html', 'text/html; charset=utf-8']],
  ]),
};

async function main() {
  await assertE2eInputs(CONFIG);
  await verifyRgba8Quantization(CONFIG);
  await mkdir(CONFIG.artifactDir, {recursive: true});
  const beforePath = path.join(CONFIG.artifactDir, 'e2e-before.png');
  const afterPath = path.join(CONFIG.artifactDir, 'e2e-after.png');
  const popupLightPath = path.join(CONFIG.artifactDir, 'popup-light.png');
  const popupDarkPath = path.join(CONFIG.artifactDir, 'popup-dark.png');
  const popupNativePath = path.join(CONFIG.artifactDir, 'popup-native-dark.png');
  const popupOfficialPath = path.join(CONFIG.artifactDir, 'popup-official-dark.png');
  const profilePath = await mkdtemp(path.join(tmpdir(), 'semantic-dark-e2e-'));
  const fixture = await createFixtureServer(CONFIG);
  const crossOriginPng = buildCrossOriginDiagramPng();
  const crossOriginPhotoPng = buildCrossOriginPhotoPng();
  const crossOriginFixture = await createFixtureServer({
    fixtureDir: CONFIG.fixtureDir,
    routes: new Map([
      ['/cross-origin-diagram.png', (_request, response) => {
        response.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'image/png',
          'content-length': crossOriginPng.byteLength,
        });
        response.end(crossOriginPng);
      }],
      ['/cross-origin-photo.png', (_request, response) => {
        response.writeHead(200, {
          'cache-control': 'no-store',
          'content-type': 'image/png',
          'content-length': crossOriginPhotoPng.byteLength,
        });
        response.end(crossOriginPhotoPng);
      }],
    ]),
  });
  let session;
  console.error(`Disposable E2E profile: ${profilePath}`);
  let deadline;
  const abort = new AbortController();
  const overallTimeout = Number(process.env.E2E_TIMEOUT_MS ?? 120_000);

  const run = async () => {
    const baseline = await captureBaseline({
      ...CONFIG,
      signal: abort.signal,
      url: fixture.url,
      screenshotPath: beforePath,
      readState: readPageState,
    });
    verifyBaselineState(baseline.state);

    session = await openExtensionSession({
      ...CONFIG,
      signal: abort.signal,
      profilePath,
      url: fixture.url,
      colorScheme: 'dark',
    });
    const expectedHost = new URL(fixture.url).host;
    // The first document can load before the worker registers the
    // document_start script; reload once it is registered.
    await installPrepaintRecorder(session.page);
    await waitForPrepaintExclusion({session, host: expectedHost, excluded: false, timeout: CONFIG.timeout});
    await session.page.reload({waitUntil: 'networkidle'});
    try {
      await waitForProcessedState(session.page, CONFIG.timeout);
    } catch (error) {
      const state = await readPageState(session.page);
      throw new Error(
        `Extension did not produce all runtime markers:\n${JSON.stringify(sessionDiagnostics(session, state), null, 2)}`,
        {cause: error},
      );
    }

    await waitForPrepaintReleased(session.page, CONFIG.timeout);
    const lightPrepaint = await readPrepaintRecord(session.page);
    verifyPrepaintedDocument(lightPrepaint, 'light fixture');
    const prepaintCascade = await verifyPrepaintCascade(session.page);
    const transformed = await readPageState(session.page);
    const initialMetrics = verifyTransformedState(transformed);
    const matrixContrast = await verifyMatrixContrast(session.page);
    const interactionMetrics = await exerciseInteractiveDomEffects(session.page, CONFIG.timeout);
    const dynamicClickMetrics = await exerciseDynamicClickEffects(session.page, CONFIG.timeout);

    await session.page.emulateMedia({colorScheme: 'light'});
    await waitForRestoredState(session.page, CONFIG.timeout);
    const popupLight = await inspectCurrentPopup({
      session,
      expectedHost,
      expectedDecision: 'system-light',
      expectedEnabled: false,
      screenshotPath: popupLightPath,
      colorScheme: 'light',
      timeout: CONFIG.timeout,
    });
    verifyPopupMetrics(popupLight, {appearanceHidden: true});
    assert.equal(popupLight.badge, 'System light');

    await session.page.emulateMedia({colorScheme: 'dark'});
    await waitForProcessedState(session.page, CONFIG.timeout);
    const popupDark = await inspectCurrentPopup({
      session,
      expectedHost,
      expectedDecision: 'applied-light',
      expectedEnabled: true,
      screenshotPath: popupDarkPath,
      colorScheme: 'dark',
      timeout: CONFIG.timeout,
    });
    verifyPopupMetrics(popupDark, {appearanceHidden: false});
    assert.equal(popupDark.badge, 'On');
    await session.page.screenshot({path: afterPath, fullPage: true});

    const disableTransition = await setCurrentHostEnabled({
      session,
      enabled: false,
      expectedInitial: true,
      expectedHost,
      timeout: CONFIG.timeout,
    });
    await waitForRestoredState(session.page, CONFIG.timeout);
    const restored = await readPageState(session.page);
    verifyRestoredState(restored);
    // A disabled host must never get the dark base, not even for one frame.
    await waitForPrepaintExclusion({session, host: expectedHost, excluded: true, timeout: CONFIG.timeout});
    await session.page.reload({waitUntil: 'networkidle'});
    await waitForRestoredState(session.page, CONFIG.timeout);
    const disabledPrepaint = await readPrepaintRecord(session.page);
    assert.equal(disabledPrepaint.painted, null, 'A disabled host was painted with the dark base');

    const enableTransition = await setCurrentHostEnabled({
      session,
      enabled: true,
      expectedInitial: false,
      expectedHost,
      timeout: CONFIG.timeout,
    });
    await waitForProcessedState(session.page, CONFIG.timeout);
    const reprocessed = await readPageState(session.page);
    const reprocessedMetrics = verifyTransformedState(reprocessed);

    const crossOriginImageUrl = new URL('/cross-origin-diagram.png', crossOriginFixture.url).href;
    const crossOriginPhotoUrl = new URL('/cross-origin-photo.png', crossOriginFixture.url).href;
    const crossOriginImage = await verifyCrossOriginImageRelay(
      session.page,
      crossOriginImageUrl,
      crossOriginPhotoUrl,
      CONFIG.timeout,
    );

    const automaticTransition = await resetCurrentHostAutomatic({
      session,
      expectedHost,
      timeout: CONFIG.timeout,
    });
    const quirksUrl = new URL('/quirks.html', fixture.url).href;
    await session.page.goto(quirksUrl, {waitUntil: 'networkidle'});
    const readQuirksState = () => session.page.evaluate(() => {
      const surface = document.querySelector('#quirks-main');
      if (!surface) throw new Error('Quirks fixture surface is missing');
      return {
        compatMode: document.compatMode,
        rootClientHeight: document.documentElement.clientHeight,
        innerHeight: window.innerHeight,
        active: document.documentElement.hasAttribute('data-semantic-dark-active'),
        surfaceBackground: getComputedStyle(surface).backgroundColor,
        surfaceText: getComputedStyle(surface.querySelector('p')).color,
      };
    });
    try {
      await session.page.waitForFunction(() =>
        document.documentElement.hasAttribute('data-semantic-dark-active') &&
        document.querySelector('#quirks-main')?.hasAttribute('data-semantic-dark-background'),
      undefined, {timeout: CONFIG.timeout});
    } catch (error) {
      throw new Error(`Quirks-mode page was not transformed:\n${JSON.stringify(await readQuirksState(), null, 2)}`,
        {cause: error});
    }
    const quirksState = await readQuirksState();
    assert.equal(quirksState.compatMode, 'BackCompat');
    assert.ok(quirksState.rootClientHeight > quirksState.innerHeight * 10,
      'Quirks fixture should be many viewports tall');
    assert.ok(relativeLuminance(parseRgb(quirksState.surfaceBackground)) < 0.1,
      'Quirks-mode light surface was not darkened');
    assert.ok(contrastRatio(parseRgb(quirksState.surfaceText), parseRgb(quirksState.surfaceBackground)) >= 4.5,
      'Quirks-mode text is unreadable after darkening');
    const nativeUrl = new URL('/native-dark.html', fixture.url).href;
    await waitForPrepaintExclusion({session, host: expectedHost, excluded: false, timeout: CONFIG.timeout});
    await session.page.goto(nativeUrl, {waitUntil: 'networkidle'});
    const nativePopup = await inspectCurrentPopup({
      session,
      expectedHost,
      expectedDecision: 'native-dark',
      expectedEnabled: false,
      screenshotPath: popupNativePath,
      colorScheme: 'dark',
      timeout: CONFIG.timeout,
    });
    verifyPopupMetrics(nativePopup, {appearanceHidden: true});
    assert.equal(nativePopup.badge, 'Already dark');
    assert.equal(nativePopup.enabledDisabled, false,
      'Native-dark state should retain a manual force-on escape hatch');
    const nativeState = await readNativeDarkState(session.page);
    verifyNativeDarkState(nativeState);
    const nativePrepaint = await readPrepaintRecord(session.page);
    verifyPrepaintedDocument(nativePrepaint, 'native-dark fixture');
    await session.page.waitForTimeout(250);
    const animationBefore = await animationCurrentTime(session.page);

    await replaceRuntimeTheme(session.page, 'light');
    await session.page.waitForFunction(() => {
      const card = document.querySelector('#native-dark-card');
      return document.documentElement.hasAttribute('data-semantic-dark-active') &&
        card?.hasAttribute('data-semantic-dark-background') &&
        getComputedStyle(document.documentElement).backgroundColor === 'rgb(17, 20, 22)';
    }, undefined, {timeout: CONFIG.timeout});
    const cssomLightState = await session.page.evaluate(() => {
      const card = document.querySelector('#native-dark-card');
      if (!card) throw new Error('Native dark fixture card is missing');
      return {
        active: document.documentElement.hasAttribute('data-semantic-dark-active'),
        rootBackground: getComputedStyle(document.documentElement).backgroundColor,
        cardBackground: getComputedStyle(card).backgroundColor,
        headingText: getComputedStyle(card.querySelector('h1')).color,
      };
    });
    assert.ok(contrastRatio(
      parseRgb(cssomLightState.headingText),
      parseRgb(cssomLightState.cardBackground),
    ) >= 4.5, 'CSSOM light-to-dark transition produced unreadable card text');
    const animationAfterLight = await animationCurrentTime(session.page);
    assert.ok(animationAfterLight >= animationBefore - 50,
      'Source probing restarted a running CSS animation');

    await replaceRuntimeTheme(session.page, 'dark');
    await session.page.waitForFunction(() =>
      !document.documentElement.hasAttribute('data-semantic-dark-active') &&
      !document.querySelector('[data-semantic-dark-background]'), undefined, {timeout: CONFIG.timeout});
    const cssomDarkState = await readNativeDarkState(session.page);
    verifyNativeDarkState(cssomDarkState);
    const animationAfterDark = await animationCurrentTime(session.page);
    assert.ok(animationAfterDark >= animationAfterLight - 50,
      'Theme deactivation restarted a running CSS animation');

    const officialUrl = new URL('/official-theme.html', fixture.url).href;
    await session.page.goto(officialUrl, {waitUntil: 'networkidle'});
    await session.page.waitForFunction(() =>
      document.documentElement.getAttribute('data-theme') === 'dark' &&
      !document.documentElement.hasAttribute('data-semantic-dark-active'),
    undefined, {timeout: CONFIG.timeout});
    const officialPopup = await inspectCurrentPopup({
      session,
      expectedHost,
      expectedDecision: 'official-dark',
      expectedEnabled: false,
      screenshotPath: popupOfficialPath,
      colorScheme: 'dark',
      timeout: CONFIG.timeout,
    });
    verifyPopupMetrics(officialPopup, {appearanceHidden: true});
    assert.equal(officialPopup.badge, 'Site dark');
    const officialState = await readOfficialThemeState(session.page);
    verifyOfficialThemeState(officialState);
    const officialPrepaint = await readPrepaintRecord(session.page);
    verifyPrepaintedDocument(officialPrepaint, 'official-theme fixture');

    await session.page.emulateMedia({colorScheme: 'light'});
    await session.page.waitForFunction(() =>
      document.documentElement.getAttribute('data-theme') === 'light' &&
      !document.documentElement.hasAttribute('data-semantic-dark-active'),
    undefined, {timeout: CONFIG.timeout});
    await session.page.emulateMedia({colorScheme: 'dark'});

    const officialRegression = await exerciseOfficialTheme({
      session, fixtureUrl: fixture.url, fixtureDir: CONFIG.fixtureDir, artifactDir: CONFIG.artifactDir, routes: CONFIG.routes, timeout: CONFIG.timeout,
    });

    const [beforeStats, afterStats, popupLightStats, popupDarkStats, popupNativeStats, popupOfficialStats] =
      await Promise.all([
        stat(beforePath),
        stat(afterPath),
        stat(popupLightPath),
        stat(popupDarkPath),
        stat(popupNativePath),
        stat(popupOfficialPath),
      ]);
    console.log(JSON.stringify({
      ok: true,
      chromePath: CONFIG.chromePath,
      chromeVersion: baseline.browserVersion,
      fixtureUrl: fixture.url,
      extensionId: session.extensionId,
      serviceWorkerUrl: session.serviceWorkerUrl,
      baseline: baseline.state,
      transformed,
      restored,
      reprocessed,
      transitions: {
        disable: disableTransition,
        enable: enableTransition,
        automatic: automaticTransition,
      },
      quirks: {url: quirksUrl, state: quirksState},
      nativeDark: {
        url: nativeUrl,
        state: nativeState,
        popup: nativePopup,
        cssomTransition: {
          light: cssomLightState,
          restoredDark: cssomDarkState,
          animationCurrentTime: {before: animationBefore, light: animationAfterLight, dark: animationAfterDark},
        },
      },
      officialRegression,
      prepaint: {
        light: lightPrepaint,
        disabled: disabledPrepaint,
        nativeDark: nativePrepaint,
        official: officialPrepaint,
        cascade: prepaintCascade,
      },
      officialTheme: {
        url: officialUrl,
        state: officialState,
        popup: officialPopup,
      },
      popup: {light: popupLight, dark: popupDark},
      metrics: {initial: initialMetrics, reprocessed: reprocessedMetrics},
      interactionMetrics,
      matrixContrast,
      crossOriginImage,
      dynamicClickMetrics,
      rasterTimingsMs: {
        initial: {
          wall: initialMetrics.rasterMs,
          mainThread: initialMetrics.rasterMainMs,
          dispatch: initialMetrics.rasterDispatchMs,
          worker: initialMetrics.rasterWorkerMs,
        },
        reprocessed: {
          wall: reprocessedMetrics.rasterMs,
          mainThread: reprocessedMetrics.rasterMainMs,
          dispatch: reprocessedMetrics.rasterDispatchMs,
          worker: reprocessedMetrics.rasterWorkerMs,
        },
      },
      screenshots: {
        before: {path: beforePath, bytes: beforeStats.size},
        after: {path: afterPath, bytes: afterStats.size},
        popupLight: {path: popupLightPath, bytes: popupLightStats.size},
        popupDark: {path: popupDarkPath, bytes: popupDarkStats.size},
        popupNative: {path: popupNativePath, bytes: popupNativeStats.size},
        popupOfficial: {path: popupOfficialPath, bytes: popupOfficialStats.size},
      },
      consoleMessages: session.consoleMessages,
      pageErrors: session.pageErrors,
    }, null, 2));
  };
  const running = run();
  try {
    await Promise.race([running, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error(`E2E exceeded ${overallTimeout} milliseconds`)), overallTimeout);
    })]);
  } finally {
    clearTimeout(deadline);
    abort.abort(new Error('E2E finished or timed out'));
    // Await late browser acquisition/closure before deleting its profile.
    await running.catch(() => {});
    try {
      await session?.close();
    } finally {
      await Promise.allSettled([fixture.close(), crossOriginFixture.close()]);
      await rm(profilePath, {recursive: true, force: true});
    }
    console.error(`Removed E2E profile: ${profilePath}`);
  }
}

async function replaceRuntimeTheme(page, theme) {
  await page.evaluate((nextTheme) => {
    if (!(globalThis.runtimeThemeSheet instanceof CSSStyleSheet)) {
      globalThis.runtimeThemeSheet = new CSSStyleSheet();
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, globalThis.runtimeThemeSheet];
    }
    globalThis.runtimeThemeSheet.replaceSync(nextTheme === 'light' ? `
      :root { color-scheme: light; background: #ffffff; color: #171a1f; }
      body, #native-dark-canvas { background: #ffffff; color: #171a1f; }
      #native-dark-card { background: #f2f4f7; border-color: #d2d6dc; }
      #native-dark-card h1, #native-dark-card p { color: #22262d; }
    ` : '');
  }, theme);
}

async function animationCurrentTime(page) {
  return page.evaluate(() => {
    const animation = document.querySelector('#animation-probe')?.getAnimations()[0];
    if (typeof animation?.currentTime !== 'number') throw new Error('Animation probe is not running');
    return animation.currentTime;
  });
}

function buildCrossOriginDiagramPng() {
  const width = 320;
  const height = 180;
  const png = new PNG({width, height});
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let rgba = [252, 252, 250, 255];
      if (x % 32 === 0 || y % 32 === 0) rgba = [55, 60, 68, 255];
      else if (y > 60 && y < 155 && x > 42 && x < 92) rgba = [30, 105, 180, 255];
      else if (y > 90 && y < 155 && x > 122 && x < 172) rgba = [175, 95, 35, 255];
      else if (y > 42 && y < 155 && x > 202 && x < 252) rgba = [65, 145, 85, 255];
      png.data.set(rgba, (y * width + x) * 4);
    }
  }
  return PNG.sync.write(png);
}

function buildCrossOriginPhotoPng() {
  const width = 240;
  const height = 180;
  const png = new PNG({width, height});
  let state = 987654321 >>> 0;
  const nextRand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - width / 2) / 62;
      const dy = (y - height / 2) / 62;
      const r2 = dx * dx + dy * dy;
      if (r2 <= 1) {
        const nz = Math.sqrt(1 - r2);
        const shade = Math.max(0.18, Math.min(1, 0.25 + 0.75 * Math.max(0, -0.4 * dx - 0.45 * dy + 0.78 * nz)));
        const grain = (nextRand() - 0.5) * 18;
        const r = Math.max(0, Math.min(255, Math.round(210 * shade + grain)));
        const g = Math.max(0, Math.min(255, Math.round(58 * shade + 24 * shade ** 4 + grain * 0.5)));
        const b = Math.max(0, Math.min(255, Math.round(48 * shade + 24 * shade ** 4 + grain * 0.5)));
        png.data.set([r, g, b, 255], (y * width + x) * 4);
      } else {
        png.data.set([254, 254, 254, 255], (y * width + x) * 4);
      }
    }
  }
  return PNG.sync.write(png);
}

async function verifyCrossOriginImageRelay(page, diagramUrl, photoUrl, timeout) {
  const checkTainted = async (id, url, width, height, alt) => page.evaluate(async (spec) => {
    const img = document.createElement('img');
    img.id = spec.id;
    img.width = spec.width;
    img.height = spec.height;
    img.alt = spec.alt;
    img.src = spec.url;
    document.body.append(img);
    await img.decode();
    img.scrollIntoView();
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, 16, 16);
    try {
      ctx.getImageData(0, 0, 16, 16);
      return false;
    } catch (error) {
      return error instanceof DOMException && error.name === 'SecurityError';
    }
  }, {id, url, width, height, alt});

  const diagramTainted = await checkTainted(
    'e2e-cross-origin-diagram', diagramUrl, 320, 180, 'Cross-origin diagram without CORS headers',
  );
  assert.equal(diagramTainted, true, 'Cross-origin diagram image must taint page canvas reads');

  await page.waitForFunction(() => {
    const img = document.querySelector('#e2e-cross-origin-diagram');
    return img?.getAttribute('data-semantic-dark-raster-status') === 'css-fallback:cross-origin';
  }, undefined, {timeout});

  const diagramState = await page.evaluate(() => {
    const img = document.querySelector('#e2e-cross-origin-diagram');
    if (!img) throw new Error('Cross-origin diagram image is missing');
    const result = {
      src: img.getAttribute('src'),
      kind: img.getAttribute('data-semantic-dark-image-kind'),
      action: img.getAttribute('data-semantic-dark-image-action'),
      filterAttr: img.getAttribute('data-semantic-dark-image-filter'),
      rasterStatus: img.getAttribute('data-semantic-dark-raster-status'),
      computedFilter: getComputedStyle(img).filter,
    };
    img.remove();
    return result;
  });

  assert.equal(diagramState.src, diagramUrl, 'Relayed cross-origin diagram must never be replaced with a page blob URL');
  assert.ok(diagramState.kind?.startsWith('diagram:'), `Expected diagram kind, got ${diagramState.kind}`);
  assert.equal(diagramState.action, 'heuristic:diagram');
  assert.equal(diagramState.filterAttr, 'diagram-filter');
  assert.equal(diagramState.rasterStatus, 'css-fallback:cross-origin');
  assert.ok(diagramState.computedFilter.includes('invert('), `Expected CSS invert fallback, got ${diagramState.computedFilter}`);

  const photoTainted = await checkTainted(
    'e2e-cross-origin-photo', photoUrl, 240, 180, 'Product on white backdrop without CORS headers',
  );
  assert.equal(photoTainted, true, 'Cross-origin photo image must taint page canvas reads');

  await page.waitForFunction(() => {
    const img = document.querySelector('#e2e-cross-origin-photo');
    return Boolean(img?.getAttribute('data-semantic-dark-image-action'));
  }, undefined, {timeout});

  const photoState = await page.evaluate(() => {
    const img = document.querySelector('#e2e-cross-origin-photo');
    if (!img) throw new Error('Cross-origin photo image is missing');
    const result = {
      src: img.getAttribute('src'),
      kind: img.getAttribute('data-semantic-dark-image-kind'),
      action: img.getAttribute('data-semantic-dark-image-action'),
      filterAttr: img.getAttribute('data-semantic-dark-image-filter'),
      rasterStatus: img.getAttribute('data-semantic-dark-raster-status'),
      computedFilter: getComputedStyle(img).filter,
    };
    img.remove();
    return result;
  });

  assert.equal(photoState.src, photoUrl, 'Relayed cross-origin photo must never be replaced with a page blob URL');
  assert.notEqual(photoState.filterAttr, 'diagram-filter', `Photo-like PNG must not get diagram-filter: ${JSON.stringify(photoState)}`);
  assert.ok(!photoState.computedFilter.includes('invert('), `Photo-like PNG must not be inverted: ${photoState.computedFilter}`);

  return {
    diagram: {taintedFromPage: diagramTainted, ...diagramState},
    photo: {taintedFromPage: photoTainted, ...photoState},
  };
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
