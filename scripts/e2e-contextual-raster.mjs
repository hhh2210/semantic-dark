import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {PNG} from 'pngjs';
import {contrastRatio, relativeLuminance} from '../src/testing/e2e/colors.mjs';
import {chromium} from 'playwright';

// Exercise Chromium image selection, decoding, the raster worker and model payload.
// Only the extension URL lookup and the companion's answer are supplied by the fixture.
const origin = 'http://semantic-dark.test';
const bundle = await build({
  stdin: {contents: `
    import {ImageThemeEngine} from './src/content/image-engine';
    import {localModelProvider} from './src/content/local-model-provider';
    import {DEFAULT_THEME} from './src/types';
    window.newEngine = localModel => new ImageThemeEngine({...DEFAULT_THEME, localModel}, localModelProvider);
    window.engine = newEngine(true);
    engine.start();
  `, resolveDir: process.cwd()},
  bundle: true, write: false,
});
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
});
try {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.requests = [];
    window.choice = 'diagram';
    window.chrome ??= {};
    chrome.runtime = {
      getURL: name => location.origin + '/' + name,
      sendMessage: async ({background, pixels, allowed}) => {
        requests.push({background, pixel: pixels.data.slice(0, 4), edgeAlpha: pixels.data.at(-1), allowed});
        return {action: choice};
      },
    };
  });
  const files = new Map([
    ['/chart.svg', ['image/svg+xml', 'fixtures/integration/raster-diagram.svg']],
    ...['raster-worker-host.html', 'raster-worker-host.js', 'raster-worker.js']
      .map(name => ['/' + name, [name.endsWith('.js') ? 'text/javascript' : 'text/html', 'dist/' + name]]),
  ]);
  files.set('/series.svg', files.get('/chart.svg'));
  files.set('/dark.svg', files.get('/chart.svg'));
  await page.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const file = files.get(path);
    if (file) {
      let body = await readFile(file[1]);
      // Leave a transparent strip along the right edge of the chart.
      if (file[0] === 'image/svg+xml') body = body.toString().replace('<rect width="640"', '<rect width="620"');
      if (path === '/series.svg') body = body.replace('#155eef', '#191963').replace('#f79009', '#0000f7');
      if (path === '/dark.svg') body = body.replace('#fafafa', '#191919').replaceAll('#344054', '#ffffff');
      return route.fulfill({contentType: file[0], body});
    }
    return route.fulfill({contentType: 'text/html', body: `<!doctype html>
      <section style="background:#555"><div><img alt="bar chart" src="/chart.svg"
        srcset="/chart.svg 640w" sizes="640px"></div></section>`});
  });
  await page.goto(origin);
  await page.addScriptTag({content: bundle.outputFiles[0].text});
  const image = page.locator('img');
  await page.waitForFunction(() => document.querySelector('img').currentSrc.startsWith('blob:'));
  await page.waitForTimeout(250); // Give the extension's own mutation a full refresh cycle.
  assert.equal(await page.evaluate(() => requests.length), 1);
  await page.evaluate(() => {
    choice = 'keep';
    document.querySelector('section').style.backgroundColor = '#999';
    document.querySelector('div').style.backgroundColor = 'rgba(255,255,255,.5)';
  });
  await page.waitForFunction(() => document.querySelector('img').dataset.semanticDarkImageAction === 'provider:keep');
  assert.equal(await image.getAttribute('src'), '/chart.svg');
  assert.equal(await image.getAttribute('srcset'), '/chart.svg 640w');
  assert.equal(await image.getAttribute('sizes'), '640px');
  const calls = await page.evaluate(() => requests);
  assert.deepEqual(calls.map(call => call.background), ['rgb(85 85 85)', 'rgb(204 204 204)']);
  assert.equal(calls[0].edgeAlpha, 0);
  assert.deepEqual(calls[0].pixel, [250, 250, 250, 255]);
  assert.deepEqual(calls[1].pixel, calls[0].pixel);
  await page.evaluate(() => {
    choice = 'diagram';
    document.querySelector('section').style.backgroundColor = '#555';
  });
  await page.waitForFunction(() => document.querySelector('img').currentSrc.startsWith('blob:'));
  await page.evaluate(() => engine.stop());
  assert.equal(await image.getAttribute('src'), '/chart.svg');
  assert.equal(await image.getAttribute('srcset'), '/chart.svg 640w');
  // The source selected by <picture> may override img.src. Inspect the painted chart
  // as well as currentSrc so a successful worker result alone cannot pass the test.
  await page.setViewportSize({width: 900, height: 600});
  await page.setContent(`<picture><source media="(min-width:800px)" srcset="/chart.svg">
    <img src="/dark.svg" alt="bar chart" width="640" height="280"></picture>`);
  await image.evaluate(img => img.decode());
  const selected = () => image.evaluate(img => new URL(img.currentSrc).pathname);
  const sampleChart = async () => {
    const png = PNG.sync.read(await image.screenshot());
    const pixel = (x, y) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)];
    return {paper: pixel(5, 5), axis: pixel(72, 60), bar: pixel(135, 155), secondBar: pixel(325, 180)};
  };
  assert.equal(await selected(), '/chart.svg');
  const original = await sampleChart();
  assert.deepEqual(original.paper, [250, 250, 250]);
  await page.evaluate(() => { window.engine = newEngine(false); engine.start(); });
  await page.waitForFunction(() => !!document.querySelector('img').dataset.semanticDarkRasterStatus);
  const painted = await sampleChart();
  assert.equal(await selected(), '/chart.svg');
  assert.ok(relativeLuminance(painted.paper) < 0.15, JSON.stringify(painted));
  assert.ok(contrastRatio(painted.axis, painted.paper) >= 3, JSON.stringify(painted));
  assert.ok(contrastRatio(painted.bar, painted.paper) >= 3, JSON.stringify(painted));
  await page.setViewportSize({width: 720, height: 600});
  await page.waitForFunction(() => document.querySelector('img').currentSrc.endsWith('/dark.svg')
    && getComputedStyle(document.querySelector('img')).filter === 'none');
  assert.deepEqual((await sampleChart()).paper, [25, 25, 25]);
  await page.setViewportSize({width: 900, height: 600});
  await page.waitForFunction(() => document.querySelector('img').currentSrc.endsWith('/chart.svg')
    && getComputedStyle(document.querySelector('img')).filter !== 'none');
  assert.deepEqual(await sampleChart(), painted);
  await page.evaluate(() => engine.stop());
  assert.deepEqual(await sampleChart(), original);
  await page.setContent('<picture><source srcset="/series.svg"><img src="/chart.svg" width="640" height="280" alt="bar chart"></picture>');
  await image.evaluate(img => img.decode());
  const beforeSeries = await sampleChart();
  assert.notDeepEqual(beforeSeries.bar, beforeSeries.secondBar);
  await page.evaluate(() => { window.engine = newEngine(false); engine.start(); });
  await page.waitForFunction(() => !!document.querySelector('img').dataset.semanticDarkRasterStatus);
  const afterSeries = await sampleChart();
  assert.notDeepEqual(afterSeries.bar, afterSeries.secondBar, 'Distinct series painted identically');
  assert.equal(await image.getAttribute('data-semantic-dark-raster-status'), 'abstained:palette-collision');
  assert.deepEqual(afterSeries, beforeSeries);
  console.log({original, painted});
  console.log('Passed contextual raster refresh and rollback on Chromium', browser.version());
} finally {
  await browser.close();
}
