const test = require('node:test');
const assert = require('node:assert');
const { server, rooms } = require('../server');

test('teacher creates a room and can look it up', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const base = 'http://localhost:' + server.address().port;

  const response = await fetch(base + '/api/rooms', { method: 'POST' });
  assert.strictEqual(response.status, 201);
  const data = await response.json();

  assert.match(data.code, /^[A-HJKMNP-Z2-9]{6}$/);
  assert.ok(data.teacherToken.length >= 32);
  assert.strictEqual(data.joinUrl, base + '/j/' + data.code);
  assert.ok(rooms.has(data.code));

  const lookup = await fetch(base + '/api/rooms/' + data.code.toLowerCase());
  assert.strictEqual(lookup.status, 200);
  assert.deepStrictEqual(await lookup.json(), { code: data.code });

  const missing = await fetch(base + '/api/rooms/ZZZZZZ');
  assert.strictEqual(missing.status, 404);

  const qr = await fetch(base + '/api/rooms/' + data.code + '/qr.svg');
  assert.strictEqual(qr.headers.get('content-type'), 'image/svg+xml');
  assert.match(await qr.text(), /^<svg/);

  const missingQr = await fetch(base + '/api/rooms/ZZZZZZ/qr.svg');
  assert.strictEqual(missingQr.status, 404);
});
