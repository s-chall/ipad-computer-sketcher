const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const { server } = require('../server');

test('spotlight shares one student with the class without telling that student', async (t) => {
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

  function uploadPdf(room) {
    return fetch(base + '/api/rooms/' + room.code + '/pdf', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + room.teacherToken },
      body: Buffer.from('%PDF-1.7\nhello class'),
    });
  }

  function stroke(id, points) {
    return { type: 'stroke', pdfVersion: 1, stroke: { id: id, page: 2, points: points } };
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await joinAs(room.code, 'Ada');
  const bob = await joinAs(room.code, 'Bob');
  const cleo = await joinAs(room.code, 'Cleo');
  await uploadPdf(room);

  const teacher = await connectAs(room.code, room.teacherToken);
  const adaTablet = await connectAs(room.code, ada.studentToken);
  const bobTablet = await connectAs(room.code, bob.studentToken);
  const cleoTablet = await connectAs(room.code, cleo.studentToken);

  adaTablet.send({ type: 'position', pdfVersion: 1, page: 2, offset: 0.25 });
  adaTablet.send(stroke('ada-1', [0.1, 0.1, 0.2, 0.2]));
  await teacher.nextMessage();
  cleoTablet.send(stroke('cleo-1', [0.5, 0.5]));
  await teacher.nextMessage();
  const adaFirstStroke = { id: 'ada-1', page: 2, points: [0.1, 0.1, 0.2, 0.2] };

  bobTablet.send({ type: 'spotlight', studentId: ada.id, anonymous: false });
  teacher.send({ type: 'spotlight', studentId: 'nobody', anonymous: true });
  teacher.send({ type: 'spotlight', studentId: ada.id, anonymous: 'yes' });
  teacher.send({ type: 'spotlight', studentId: ada.id, anonymous: true });

  assert.deepStrictEqual(await teacher.nextMessage(), {
    type: 'spotlight',
    spotlight: { studentId: ada.id, anonymous: true },
  });
  const anonymousView = {
    type: 'spotlight',
    spotlight: { name: null, position: { page: 2, offset: 0.25 }, ink: [adaFirstStroke] },
  };
  assert.deepStrictEqual(await bobTablet.nextMessage(), anonymousView);
  assert.deepStrictEqual(await cleoTablet.nextMessage(), anonymousView);

  teacher.send({ type: 'spotlight', studentId: ada.id, anonymous: false });
  await teacher.nextMessage();
  assert.strictEqual((await bobTablet.nextMessage()).spotlight.name, 'Ada');
  assert.strictEqual((await cleoTablet.nextMessage()).spotlight.name, 'Ada');

  adaTablet.send(stroke('ada-2', [0.3, 0.3]));
  const adaSecondStroke = { id: 'ada-2', page: 2, points: [0.3, 0.3] };
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'stroke', layer: ada.id, stroke: adaSecondStroke });
  const forClass = { type: 'stroke', layer: 'spotlight', stroke: adaSecondStroke };
  assert.deepStrictEqual(await bobTablet.nextMessage(), forClass);
  assert.deepStrictEqual(await cleoTablet.nextMessage(), forClass);

  adaTablet.send({ type: 'erase', pdfVersion: 1, id: 'ada-1' });
  await teacher.nextMessage();
  assert.deepStrictEqual(await bobTablet.nextMessage(), { type: 'erase', layer: 'spotlight', id: 'ada-1' });
  await cleoTablet.nextMessage();

  adaTablet.send({ type: 'position', pdfVersion: 1, page: 3, offset: 0 });
  const movedMessage = { type: 'spotlight-position', position: { page: 3, offset: 0 } };
  assert.deepStrictEqual(await bobTablet.nextMessage(), movedMessage);
  await cleoTablet.nextMessage();

  cleoTablet.send(stroke('cleo-2', [0.6, 0.6]));
  await teacher.nextMessage();

  teacher.send(stroke('teacher-1', [0.9, 0.9]));
  assert.strictEqual((await adaTablet.nextMessage()).stroke.id, 'teacher-1');
  assert.strictEqual((await bobTablet.nextMessage()).stroke.id, 'teacher-1');
  assert.strictEqual((await cleoTablet.nextMessage()).stroke.id, 'teacher-1');

  const bobAgain = await connectAs(room.code, bob.studentToken);
  assert.deepStrictEqual(bobAgain.welcome.spotlight, {
    name: 'Ada',
    position: { page: 3, offset: 0 },
    ink: [adaSecondStroke],
  });
  assert.strictEqual(bobAgain.welcome.ink[cleo.id], undefined);
  const adaAgain = await connectAs(room.code, ada.studentToken);
  assert.strictEqual(adaAgain.welcome.spotlight, null);

  teacher.send({ type: 'spotlight', studentId: bob.id, anonymous: true });
  await teacher.nextMessage();
  assert.deepStrictEqual(await bobTablet.nextMessage(), { type: 'spotlight', spotlight: null });
  const adaView = await adaTablet.nextMessage();
  assert.deepStrictEqual(adaView.spotlight, { name: null, position: null, ink: [] });
  await cleoTablet.nextMessage();
  await bobAgain.nextMessage();
  await adaAgain.nextMessage();

  teacher.send({ type: 'stop-spotlight' });
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'spotlight', spotlight: null });
  assert.deepStrictEqual(await adaTablet.nextMessage(), { type: 'spotlight', spotlight: null });
  assert.deepStrictEqual(await cleoTablet.nextMessage(), { type: 'spotlight', spotlight: null });

  adaTablet.send(stroke('ada-3', [0.4, 0.4]));
  await teacher.nextMessage();
  teacher.send(stroke('teacher-2', [0.8, 0.8]));
  assert.strictEqual((await cleoTablet.nextMessage()).stroke.id, 'teacher-2');

  teacher.send({ type: 'spotlight', studentId: ada.id, anonymous: true });
  await teacher.nextMessage();
  await cleoTablet.nextMessage();
  await uploadPdf(room);
  assert.strictEqual((await cleoTablet.nextMessage()).type, 'pdf');
  assert.strictEqual((await cleoTablet.nextMessage()).type, 'position');
  assert.deepStrictEqual(await cleoTablet.nextMessage(), { type: 'spotlight', spotlight: null });
});
