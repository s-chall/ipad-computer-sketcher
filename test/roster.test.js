const test = require('node:test');
const assert = require('node:assert');
const { server } = require('../server');

test('teacher sees the student list update live', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  const stopStream = new AbortController();
  t.after(() => {
    stopStream.abort();
    server.closeAllConnections();
    server.close();
  });
  const base = 'http://localhost:' + server.address().port;

  function joinAs(code, name) {
    return fetch(base + '/api/rooms/' + code + '/join', {
      method: 'POST',
      body: JSON.stringify({ name: name }),
    });
  }

  function openRoster(code, token, signal) {
    return fetch(base + '/api/rooms/' + code + '/roster', {
      headers: { authorization: 'Bearer ' + token },
      signal: signal,
    });
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();

  assert.strictEqual((await openRoster(room.code, 'wrong-token')).status, 401);

  const ada = await (await joinAs(room.code, 'Ada')).json();
  assert.strictEqual((await openRoster(room.code, ada.studentToken)).status, 401);

  const stream = await openRoster(room.code, room.teacherToken, stopStream.signal);
  assert.strictEqual(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();

  async function nextStudentList() {
    const result = await reader.read();
    const message = result.value.trim();
    return JSON.parse(message.slice('data: '.length));
  }

  const firstList = await nextStudentList();
  assert.deepStrictEqual(firstList.map((student) => student.name), ['Ada']);
  assert.strictEqual(firstList[0].studentToken, undefined);

  await joinAs(room.code, 'Grace');
  const secondList = await nextStudentList();
  assert.deepStrictEqual(secondList.map((student) => student.name), ['Ada', 'Grace']);
});
