const test = require('node:test');
const assert = require('node:assert');
const { server, cleanName } = require('../server');

test('cleanName tidies names and rejects bad ones', () => {
  assert.strictEqual(cleanName('  Ada   Lovelace '), 'Ada Lovelace');
  assert.strictEqual(cleanName('Ad\u200Ba\u0007'), 'Ada');
  assert.strictEqual(cleanName('   '), null);
  assert.strictEqual(cleanName('x'.repeat(41)), null);
  assert.strictEqual(cleanName(42), null);
});

test('student joins, rejoins with token, duplicates rejected', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const base = 'http://localhost:' + server.address().port;

  function join(code, body) {
    return fetch(base + '/api/rooms/' + code + '/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body,
    });
  }

  async function whoAmIStatus(code, token) {
    const response = await fetch(base + '/api/rooms/' + code + '/me', {
      headers: { authorization: 'Bearer ' + token },
    });
    return response.status;
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();

  const page = await fetch(base + '/j/' + room.code);
  assert.strictEqual(page.headers.get('content-type'), 'text/html');

  const codePage = await fetch(base + '/join');
  assert.strictEqual(codePage.status, 200);
  assert.strictEqual(codePage.headers.get('content-type'), 'text/html');

  const joinResponse = await join(room.code, JSON.stringify({ name: ' Ada ' }));
  assert.strictEqual(joinResponse.status, 201);
  const ada = await joinResponse.json();
  assert.strictEqual(ada.name, 'Ada');
  assert.ok(ada.id);
  assert.ok(ada.studentToken);

  const me = await fetch(base + '/api/rooms/' + room.code + '/me', {
    headers: { authorization: 'Bearer ' + ada.studentToken },
  });
  assert.deepStrictEqual(await me.json(), { id: ada.id, name: 'Ada', joinedAt: ada.joinedAt });

  assert.strictEqual(await whoAmIStatus(room.code, 'wrong-token'), 401);
  assert.strictEqual(await whoAmIStatus(room.code, room.teacherToken), 401);

  assert.strictEqual((await join(room.code, JSON.stringify({ name: 'ADA' }))).status, 409);
  assert.strictEqual((await join(room.code, JSON.stringify({ name: '' }))).status, 400);
  assert.strictEqual((await join(room.code, '{bad json')).status, 400);
  assert.strictEqual((await join(room.code, 'null')).status, 400);
  assert.strictEqual((await join(room.code, JSON.stringify({ name: 'a'.repeat(2000) }))).status, 400);
  assert.strictEqual((await join('ZZZZZZ', JSON.stringify({ name: 'Bob' }))).status, 404);
});
