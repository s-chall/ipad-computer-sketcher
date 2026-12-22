const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const { server } = require('../server');

const CLASS_SIZE = 200;

test('a full class of 200 students gets a spotlight and its live ink', async (t) => {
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
      if (message.type !== 'spotlight' && message.type !== 'stroke' && message.type !== 'welcome') {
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

    function countWaiting() {
      return received.length;
    }

    await nextMessage();
    return { nextMessage, send, countWaiting };
  }

  async function everyoneGets(tablets) {
    const messages = [];
    for (const tablet of tablets) {
      messages.push(await tablet.nextMessage());
    }
    return messages;
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const students = [];
  for (let i = 0; i < CLASS_SIZE; i++) {
    const response = await fetch(base + '/api/rooms/' + room.code + '/join', {
      method: 'POST',
      body: JSON.stringify({ name: 'Student ' + i }),
    });
    students.push(await response.json());
  }
  const tooMany = await fetch(base + '/api/rooms/' + room.code + '/join', {
    method: 'POST',
    body: JSON.stringify({ name: 'One too many' }),
  });
  assert.notStrictEqual(tooMany.status, 201);

  await fetch(base + '/api/rooms/' + room.code + '/pdf', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + room.teacherToken },
    body: Buffer.from('%PDF-1.7\nhello class'),
  });

  const teacher = await connectAs(room.code, room.teacherToken);
  const tablets = [];
  for (const student of students) {
    tablets.push(await connectAs(room.code, student.studentToken));
  }
  const spotlighted = tablets[0];
  const viewers = tablets.slice(1);

  const bigStroke = [];
  for (let i = 0; i < 1000; i++) {
    bigStroke.push(0.5, 0.5);
  }
  for (let i = 0; i < 50; i++) {
    spotlighted.send({ type: 'stroke', pdfVersion: 1, stroke: { id: 'old-' + i, page: 1, points: bigStroke } });
  }
  spotlighted.send({ type: 'position', pdfVersion: 1, page: 1, offset: 0 });
  for (let i = 0; i < 50; i++) {
    await teacher.nextMessage();
  }

  const startedAt = Date.now();
  teacher.send({ type: 'spotlight', studentId: students[0].id, anonymous: true });
  await teacher.nextMessage();
  const views = await everyoneGets(viewers);
  for (const view of views) {
    assert.strictEqual(view.spotlight.ink.length, 50);
  }

  spotlighted.send({ type: 'stroke', pdfVersion: 1, stroke: { id: 'live', page: 1, points: [0.1, 0.1] } });
  await teacher.nextMessage();
  const liveStrokes = await everyoneGets(viewers);
  for (const stroke of liveStrokes) {
    assert.deepStrictEqual(stroke, { type: 'stroke', layer: 'spotlight', stroke: { id: 'live', page: 1, points: [0.1, 0.1] } });
  }
  assert.strictEqual(spotlighted.countWaiting(), 0);
  t.diagnostic('spotlight with 100,000 points reached 199 students in ' + (Date.now() - startedAt) + ' ms');

  teacher.send({ type: 'spotlight', studentId: students[0].id, anonymous: true });
  for (let i = 1; i <= 15; i++) {
    teacher.send({ type: 'spotlight', studentId: students[i % 2 + 1].id, anonymous: true });
  }
  teacher.send({ type: 'stop-spotlight' });
  let changes = 1;
  while (true) {
    const message = await teacher.nextMessage();
    if (message.spotlight === null) {
      break;
    }
    changes = changes + 1;
  }
  assert.strictEqual(changes, 10);
});
