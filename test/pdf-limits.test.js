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
  deleteLeftoverUploads,
  getPdfPath,
  ROOM_IDLE_MS,
  MAX_TOTAL_PDF_SIZE,
  MAX_UPLOADS_PER_ROOM,
  MAX_CONNECTIONS_PER_ROOM,
  MAX_MESSAGES_PER_CONNECTION,
} = require('../server');

const PDF = Buffer.from('%PDF-1.7\nhello');

test('deleteLeftoverUploads only removes files this app made', () => {
  fs.writeFileSync(path.join(uploadDir, 'ABC234.pdf'), PDF);
  fs.writeFileSync(path.join(uploadDir, 'ABC234.pdf.1b2c3d4e-0000-4000-8000-000000000000.tmp'), PDF);
  fs.writeFileSync(path.join(uploadDir, 'notes.txt'), 'keep me');
  fs.writeFileSync(path.join(uploadDir, 'homework.pdf'), PDF);

  deleteLeftoverUploads();

  assert.deepStrictEqual(fs.readdirSync(uploadDir).sort(), ['homework.pdf', 'notes.txt']);
  fs.rmSync(path.join(uploadDir, 'notes.txt'));
  fs.rmSync(path.join(uploadDir, 'homework.pdf'));
});

test('PDF limits and cleanup', async (t) => {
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

  async function createRoom() {
    const response = await fetch(base + '/api/rooms', { method: 'POST' });
    return response.json();
  }

  function upload(room, body) {
    return fetch(base + '/api/rooms/' + room.code + '/pdf', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + room.teacherToken },
      body: body,
    });
  }

  async function connectAndSayHello(code, token) {
    const socket = new WebSocket('ws://localhost:' + port + '/ws');
    openSockets.push(socket);
    await new Promise((resolve) => socket.addEventListener('open', resolve));
    const closed = new Promise((resolve) => socket.addEventListener('close', (event) => resolve(event.code)));
    socket.send(JSON.stringify({ type: 'hello', room: code, token: token }));
    return { socket, closed };
  }

  const oldRoom = await createRoom();
  assert.strictEqual((await upload(oldRoom, PDF)).status, 201);
  assert.ok(fs.existsSync(getPdfPath(oldRoom.code)));
  rooms.get(oldRoom.code).lastActive = Date.now() - ROOM_IDLE_MS - 1;
  removeOldRooms();
  assert.strictEqual(rooms.has(oldRoom.code), false);
  assert.strictEqual(fs.existsSync(getPdfPath(oldRoom.code)), false);

  const busyRoom = await createRoom();
  const statuses = [];
  for (let i = 0; i < MAX_UPLOADS_PER_ROOM + 1; i++) {
    statuses.push((await upload(busyRoom, PDF)).status);
  }
  assert.strictEqual(statuses[MAX_UPLOADS_PER_ROOM - 1], 201);
  assert.strictEqual(statuses[MAX_UPLOADS_PER_ROOM], 429);

  const bigRoom = await createRoom();
  const smallRoom = await createRoom();
  rooms.get(bigRoom.code).pdfSize = MAX_TOTAL_PDF_SIZE - 5;
  const noSpace = await upload(smallRoom, PDF);
  assert.strictEqual(noSpace.status, 507);
  assert.strictEqual(rooms.get(smallRoom.code).pdfVersion, 0);
  rooms.get(bigRoom.code).pdfSize = 0;
  assert.strictEqual((await upload(smallRoom, PDF)).status, 201);

  const chattyRoom = await createRoom();
  const teacher = await connectAndSayHello(chattyRoom.code, chattyRoom.teacherToken);
  for (let i = 0; i < MAX_MESSAGES_PER_CONNECTION + 1; i++) {
    teacher.socket.send(JSON.stringify({ type: 'position', page: 1, offset: 0 }));
  }
  assert.strictEqual(await teacher.closed, 4008);

  const crowdedRoom = await createRoom();
  const room = rooms.get(crowdedRoom.code);
  for (let i = 0; i < MAX_CONNECTIONS_PER_ROOM; i++) {
    room.connections.add({ role: 'student', studentId: 'fake' + i, socket: { send() {} } });
  }
  const latecomer = await connectAndSayHello(crowdedRoom.code, crowdedRoom.teacherToken);
  assert.strictEqual(await latecomer.closed, 4005);
  assert.strictEqual(room.connections.size, MAX_CONNECTIONS_PER_ROOM);
});
