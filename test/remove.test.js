const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const { server } = require('../server');

test('teacher removes a student and their writing', async (t) => {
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
    const messages = [];
    socket.addEventListener('message', (event) => {
      messages.push(JSON.parse(event.data));
    });
    const closed = new Promise((resolve) => {
      socket.addEventListener('close', (event) => resolve(event.code));
    });
    await new Promise((resolve) => socket.addEventListener('open', resolve));
    socket.send(JSON.stringify({ type: 'hello', room: code, token: token }));
    function send(message) {
      socket.send(JSON.stringify(message));
    }
    return { messages, send, closed };
  }

  function joinAs(code, name) {
    return fetch(base + '/api/rooms/' + code + '/join', {
      method: 'POST',
      body: JSON.stringify({ name: name }),
    }).then((response) => response.json());
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function lastRoster(connection) {
    let roster = null;
    for (const message of connection.messages) {
      if (message.type === 'roster') {
        roster = message;
      }
    }
    return roster.students.map((student) => student.name);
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
  adaTablet.send({ type: 'stroke', pdfVersion: 1, stroke: { id: 'a1', page: 1, points: [0.1, 0.1] } });
  await wait(100);
  teacher.send({ type: 'spotlight', studentId: ada.id, anonymous: false });
  await wait(100);

  bobTablet.send({ type: 'remove-student', studentId: ada.id });
  await wait(100);
  assert.deepStrictEqual(lastRoster(teacher), ['Ada', 'Bob']);

  teacher.send({ type: 'remove-student', studentId: ada.id });
  assert.strictEqual(await adaTablet.closed, 4007);
  await wait(100);

  assert.deepStrictEqual(lastRoster(teacher), ['Bob']);
  const teacherTypes = teacher.messages.map((message) => message.type);
  assert.ok(teacherTypes.includes('clear'));
  const lastBobMessage = bobTablet.messages[bobTablet.messages.length - 1];
  assert.deepStrictEqual(lastBobMessage, { type: 'spotlight', spotlight: null });

  const again = await connectAs(room.code, ada.studentToken);
  assert.strictEqual(await again.closed, 4001);

  const lateTeacher = await connectAs(room.code, room.teacherToken);
  await wait(100);
  assert.deepStrictEqual(lateTeacher.messages[0].ink, {});

  const rejoin = await joinAs(room.code, 'Ada');
  assert.strictEqual(rejoin.name, 'Ada');
});
