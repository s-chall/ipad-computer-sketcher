const test = require('node:test');
const assert = require('node:assert');
const { server } = require('../server');

test('serves the viewer and PDF.js files, nothing else', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const base = 'http://localhost:' + server.address().port;

  async function get(pathname) {
    const response = await fetch(base + pathname);
    await response.arrayBuffer();
    return response;
  }

  const viewer = await get('/pdf-viewer.js');
  assert.strictEqual(viewer.status, 200);
  assert.strictEqual(viewer.headers.get('content-type'), 'text/javascript');

  const ink = await get('/ink.js');
  assert.strictEqual(ink.status, 200);
  assert.strictEqual(ink.headers.get('content-type'), 'text/javascript');

  const grid = await get('/class-grid.js');
  assert.strictEqual(grid.status, 200);
  assert.strictEqual(grid.headers.get('content-type'), 'text/javascript');

  const styles = await get('/app.css');
  assert.strictEqual(styles.status, 200);
  assert.strictEqual(styles.headers.get('content-type'), 'text/css');

  const appFont = await get('/fonts/Newsreader-Variable.woff2');
  assert.strictEqual(appFont.status, 200);
  assert.strictEqual(appFont.headers.get('content-type'), 'font/woff2');

  const uiFont = await get('/fonts/BricolageGrotesque-Variable.woff');
  assert.strictEqual(uiFont.status, 200);
  assert.strictEqual(uiFont.headers.get('content-type'), 'font/woff');

  assert.strictEqual((await get('/fonts/..%2F..%2Fserver.js')).status, 404);
  assert.strictEqual((await get('/fonts/../server.js')).status, 404);
  assert.strictEqual((await get('/fonts/Newsreader-LICENSE.txt')).status, 404);
  assert.strictEqual((await get('/fonts/missing.woff2')).status, 404);

  const pdfjs = await get('/vendor/pdfjs/build/pdf.mjs');
  assert.strictEqual(pdfjs.status, 200);
  assert.strictEqual(pdfjs.headers.get('content-type'), 'text/javascript');

  const worker = await get('/vendor/pdfjs/build/pdf.worker.mjs');
  assert.strictEqual(worker.status, 200);

  const font = await get('/vendor/pdfjs/standard_fonts/FoxitFixed.pfb');
  assert.strictEqual(font.status, 200);

  const wasm = await get('/vendor/pdfjs/wasm/openjpeg.wasm');
  assert.strictEqual(wasm.status, 200);
  assert.strictEqual(wasm.headers.get('content-type'), 'application/wasm');

  assert.strictEqual((await get('/vendor/pdfjs/build/missing.mjs')).status, 404);
  assert.strictEqual((await get('/vendor/pdfjs/web/viewer.mjs')).status, 404);
  assert.strictEqual((await get('/vendor/pdfjs/constructor/x')).status, 404);
  assert.strictEqual((await get('/vendor/pdfjs/build/..%2F..%2Fpackage.json')).status, 404);
  assert.strictEqual((await get('/vendor/pdfjs/build/.hidden')).status, 404);
  assert.strictEqual((await get('/vendor/pdfjs/build/sub/pdf.mjs')).status, 404);
  assert.strictEqual((await get('/vendor/pdfjs/../../server.js')).status, 404);
});
