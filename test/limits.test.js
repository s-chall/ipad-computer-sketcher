const test = require('node:test');
const assert = require('node:assert');
const { server, rooms, removeOldRooms, isRateLimited, MAX_STUDENTS, ROOM_IDLE_MS } = require('../server');

test('isRateLimited counts requests per key in a time window', () => {
  assert.strictEqual(isRateLimited('test:a', 3, 1000, 0), false);
  assert.strictEqual(isRateLimited('test:a', 3, 1000, 0), false);
  assert.strictEqual(isRateLimited('test:a', 3, 1000, 0), false);
  assert.strictEqual(isRateLimited('test:a', 3, 1000, 0), true);
  assert.strictEqual(isRateLimited('test:b', 3, 1000, 0), false);
  assert.strictEqual(isRateLimited('test:a', 3, 1000, 1000), false);
});

test('room limits, cleanup, rate limit and headers', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => server.close());
  const base = 'http://localhost:' + server.address().port;

  function createRoom() {
    return fetch(base + '/api/rooms', { method: 'POST' });
  }

  const response = await createRoom();
  assert.strictEqual(response.headers.get('x-content-type-options'), 'nosniff');
  const data = await response.json();
  const fullRoom = rooms.get(data.code);

  for (let i = 0; i < MAX_STUDENTS; i++) {
    fullRoom.students.set('token' + i, { id: i, name: 'Student ' + i });
  }
  const lateJoin = await fetch(base + '/api/rooms/' + data.code + '/join', {
    method: 'POST',
    body: JSON.stringify({ name: 'Late' }),
  });
  assert.strictEqual(lateJoin.status, 403);

  const watchedData = await (await createRoom()).json();
  const watchedRoom = rooms.get(watchedData.code);
  watchedRoom.connections.add({ role: 'teacher' });

  removeOldRooms(Date.now() + ROOM_IDLE_MS + 1);
  assert.strictEqual(rooms.has(data.code), false);
  assert.strictEqual(rooms.has(watchedData.code), true);
  assert.strictEqual((await fetch(base + '/api/rooms/' + data.code)).status, 404);

  const statuses = [];
  for (let i = 0; i < 31; i++) {
    const result = await createRoom();
    statuses.push(result.status);
  }
  assert.strictEqual(statuses[29], 201);
  assert.strictEqual(statuses[30], 429);

  const health = await fetch(base + '/healthz');
  assert.deepStrictEqual(await health.json(), { ok: true, rooms: rooms.size });
});
