const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const { server } = require('../server');

test('teacher can stop students from writing and the server enforces it', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const base = 'http://localhost:' + port;
  const openSockets = [];
  t.after(() => {
    for (const socket of openSockets) {
      socket.close();
    }
    server.closeAllConnections();
    server.close();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  async function connectAs(code, token) {
    const socket = new WebSocket('ws://localhost:' + port + '/ws');
    openSockets.push(socket);
    const received = [];
    const waiting = [];
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'roster' || message.type === 'student-position') {
        return;
      }
      if (waiting.length > 0) {
        const resolve = waiting.shift();
        resolve(message);
      } else {
        received.push(message);
      }
    });
    await new Promise((resolve) => socket.addEventListener('open', resolve));
    socket.send(JSON.stringify({ type: 'hello', room: code, token: token }));

    function nextMessage() {
      if (received.length > 0) {
        return Promise.resolve(received.shift());
      }
      return new Promise((resolve) => waiting.push(resolve));
    }

    function send(message) {
      socket.send(JSON.stringify(message));
    }

    const welcome = await nextMessage();
    return { nextMessage, send, welcome };
  }

  function joinAs(code, name) {
    return fetch(base + '/api/rooms/' + code + '/join', {
      method: 'POST',
      body: JSON.stringify({ name: name }),
    }).then((response) => response.json());
  }

  function stroke(id, points) {
    return { type: 'stroke', pdfVersion: 1, stroke: { id: id, page: 1, points: points } };
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await joinAs(room.code, 'Ada');
  const bob = await joinAs(room.code, 'Bob');
  await fetch(base + '/api/rooms/' + room.code + '/pdf', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + room.teacherToken },
    body: Buffer.from('%PDF-1.7\nhello class'),
  });

  const teacher = await connectAs(room.code, room.teacherToken);
  const adaTablet = await connectAs(room.code, ada.studentToken);
  const bobTablet = await connectAs(room.code, bob.studentToken);
  assert.deepStrictEqual(adaTablet.welcome.settings, { freeScroll: true, studentsCanWrite: true });

  adaTablet.send(stroke('ada-1', [0.1, 0.1]));
  assert.strictEqual((await teacher.nextMessage()).stroke.id, 'ada-1');
  const adaFirstStroke = { id: 'ada-1', page: 1, points: [0.1, 0.1] };

  bobTablet.send({ type: 'settings', studentsCanWrite: false });
  teacher.send({ type: 'settings', studentsCanWrite: 'no' });
  teacher.send({ type: 'settings', studentsCanWrite: false });
  const lockedMessage = { type: 'settings', settings: { freeScroll: true, studentsCanWrite: false } };
  assert.deepStrictEqual(await teacher.nextMessage(), lockedMessage);
  assert.deepStrictEqual(await adaTablet.nextMessage(), lockedMessage);
  assert.deepStrictEqual(await bobTablet.nextMessage(), lockedMessage);

  adaTablet.send(stroke('ada-2', [0.2, 0.2]));
  assert.deepStrictEqual(await adaTablet.nextMessage(), { type: 'ink-locked', ink: [adaFirstStroke] });
  adaTablet.send({ type: 'erase', pdfVersion: 1, id: 'ada-1' });
  adaTablet.send({ type: 'clear', pdfVersion: 1 });
  adaTablet.send(stroke('ada-3', [0.3, 0.3]));

  teacher.send(stroke('teacher-1', [0.5, 0.5]));
  assert.strictEqual((await adaTablet.nextMessage()).stroke.id, 'teacher-1');
  assert.strictEqual((await bobTablet.nextMessage()).stroke.id, 'teacher-1');

  const adaAgain = await connectAs(room.code, ada.studentToken);
  assert.strictEqual(adaAgain.welcome.settings.studentsCanWrite, false);
  assert.deepStrictEqual(adaAgain.welcome.ink[ada.id], [adaFirstStroke]);

  teacher.send({ type: 'settings', studentsCanWrite: true });
  assert.strictEqual((await teacher.nextMessage()).settings.studentsCanWrite, true);
  await adaTablet.nextMessage();
  await adaAgain.nextMessage();

  adaTablet.send(stroke('ada-4', [0.4, 0.4]));
  assert.strictEqual((await teacher.nextMessage()).stroke.id, 'ada-4');
  await adaAgain.nextMessage();

  teacher.send({ type: 'settings', studentsCanWrite: false });
  await teacher.nextMessage();
  await adaTablet.nextMessage();
  await adaAgain.nextMessage();
  adaTablet.send(stroke('ada-4', [0.45, 0.45]));
  const told = await adaTablet.nextMessage();
  assert.deepStrictEqual(told, {
    type: 'ink-locked',
    ink: [adaFirstStroke, { id: 'ada-4', page: 1, points: [0.4, 0.4] }],
  });
});
