const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const {
  server,
  rooms,
  removeOldRooms,
  inkUsage,
  ROOM_IDLE_MS,
  MAX_POINTS_PER_STROKE,
  MAX_POINTS_PER_LAYER,
  MAX_POINTS_PER_ROOM,
  MAX_TOTAL_INK_POINTS,
} = require('../server');

function makePoints(count) {
  const points = [];
  for (let i = 0; i < count; i++) {
    points.push(0.1, 0.2);
  }
  return points;
}

test('ink limits reject strokes and the point counts stay correct', async (t) => {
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
      if (message.type === 'roster') {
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

    function send(message, pdfVersion = 1) {
      message.pdfVersion = pdfVersion;
      socket.send(JSON.stringify(message));
    }

    await nextMessage();
    return { nextMessage, send };
  }

  function uploadPdf(room) {
    return fetch(base + '/api/rooms/' + room.code + '/pdf', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + room.teacherToken },
      body: Buffer.from('%PDF-1.7\nhello'),
    });
  }

  const startingTotal = inkUsage.totalPoints;
  const roomInfo = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await (await fetch(base + '/api/rooms/' + roomInfo.code + '/join', {
    method: 'POST',
    body: JSON.stringify({ name: 'Ada' }),
  })).json();
  await uploadPdf(roomInfo);
  const room = rooms.get(roomInfo.code);

  const teacher = await connectAs(roomInfo.code, roomInfo.teacherToken);
  const student = await connectAs(roomInfo.code, ada.studentToken);

  const half = MAX_POINTS_PER_STROKE / 2;
  student.send({ type: 'stroke', stroke: { id: 'long', page: 1, points: makePoints(half) } });
  student.send({ type: 'stroke', stroke: { id: 'long', page: 1, points: makePoints(half) } });
  assert.strictEqual((await teacher.nextMessage()).type, 'stroke');
  assert.strictEqual((await teacher.nextMessage()).type, 'stroke');
  assert.strictEqual(room.inkPointCount, MAX_POINTS_PER_STROKE);
  student.send({ type: 'stroke', stroke: { id: 'long', page: 1, points: makePoints(1) } });
  assert.deepStrictEqual(await student.nextMessage(), { type: 'ink-full', id: 'long' });
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'erase', layer: ada.id, id: 'long' });
  assert.strictEqual(room.inkPointCount, 0);
  assert.strictEqual(inkUsage.totalPoints, startingTotal);

  room.inkLayerPoints.set(ada.id, MAX_POINTS_PER_LAYER);
  student.send({ type: 'stroke', stroke: { id: 'layer-full', page: 1, points: makePoints(1) } });
  assert.deepStrictEqual(await student.nextMessage(), { type: 'ink-full', id: 'layer-full' });
  room.inkLayerPoints.set(ada.id, 0);

  room.inkPointCount = MAX_POINTS_PER_ROOM;
  teacher.send({ type: 'stroke', stroke: { id: 'room-full', page: 1, points: makePoints(1) } });
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'ink-full', id: 'room-full' });
  room.inkPointCount = 0;

  inkUsage.totalPoints = inkUsage.totalPoints + MAX_TOTAL_INK_POINTS;
  teacher.send({ type: 'stroke', stroke: { id: 'server-full', page: 1, points: makePoints(1) } });
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'ink-full', id: 'server-full' });
  inkUsage.totalPoints = inkUsage.totalPoints - MAX_TOTAL_INK_POINTS;
  assert.strictEqual(inkUsage.totalPoints, startingTotal);

  student.send({ type: 'stroke', stroke: { id: 'a', page: 1, points: makePoints(3) } });
  await teacher.nextMessage();
  teacher.send({ type: 'stroke', stroke: { id: 't', page: 1, points: makePoints(2) } });
  await student.nextMessage();
  assert.strictEqual(room.inkPointCount, 5);
  assert.strictEqual(inkUsage.totalPoints, startingTotal + 5);

  student.send({ type: 'erase', id: 'a' });
  await teacher.nextMessage();
  assert.strictEqual(room.inkPointCount, 2);

  student.send({ type: 'stroke', stroke: { id: 'b', page: 1, points: makePoints(4) } });
  await teacher.nextMessage();
  student.send({ type: 'clear' });
  await teacher.nextMessage();
  assert.strictEqual(room.inkPointCount, 2);
  assert.strictEqual(room.inkLayerPoints.get('teacher'), 2);
  assert.strictEqual(room.inkLayerPoints.has(ada.id), false);

  await uploadPdf(roomInfo);
  assert.strictEqual(room.inkPointCount, 0);
  assert.strictEqual(inkUsage.totalPoints, startingTotal);

  teacher.send({ type: 'stroke', stroke: { id: 't2', page: 1, points: makePoints(2) } }, 2);
  await student.nextMessage();
  await student.nextMessage();
  await student.nextMessage();
  assert.strictEqual(inkUsage.totalPoints, startingTotal + 2);
  room.connections.clear();
  room.lastActive = Date.now() - ROOM_IDLE_MS - 1;
  removeOldRooms();
  assert.strictEqual(rooms.has(roomInfo.code), false);
  assert.strictEqual(inkUsage.totalPoints, startingTotal);
});
