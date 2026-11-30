import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright';

// Exercise Chromium image selection, decoding, the raster worker and model payload.
// Only the extension URL lookup and the companion's answer are supplied by the fixture.
const origin = 'http://semantic-dark.test';
const bundle = await build({
  stdin: {contents: `
    import {ImageThemeEngine} from './src/content/image-engine';
    import {localModelProvider} from './src/content/local-model-provider';
    import {DEFAULT_THEME} from './src/types';
    window.engine = new ImageThemeEngine({...DEFAULT_THEME, localModel: true}, localModelProvider);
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
  await page.route(origin + '/**', async route => {
    const file = files.get(new URL(route.request().url()).pathname);
    if (file) {
      let body = await readFile(file[1]);
      // Leave a transparent strip along the right edge of the chart.
      if (file[0] === 'image/svg+xml') body = body.toString().replace('<rect width="640"', '<rect width="620"');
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
  console.log('Passed contextual raster refresh and rollback on Chromium', browser.version());
} finally {
  await browser.close();
}
