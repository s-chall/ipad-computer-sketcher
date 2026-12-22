const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const { server } = require('../server');

function welcome(role, pdfVersion) {
  return {
    type: 'welcome',
    role: role,
    pdfVersion: pdfVersion,
    settings: { freeScroll: true, studentsCanWrite: true },
    position: { page: 1, offset: 0 },
    ink: {},
    spotlight: null,
  };
}

function openSocket(port) {
  const socket = new WebSocket('ws://localhost:' + port + '/ws');
  const waiting = [];
  const received = [];

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (waiting.length > 0) {
      const resolve = waiting.shift();
      resolve(message);
    } else {
      received.push(message);
    }
  });

  function nextMessage() {
    if (received.length > 0) {
      return Promise.resolve(received.shift());
    }
    return new Promise((resolve) => waiting.push(resolve));
  }

  function waitForClose() {
    return new Promise((resolve) => socket.addEventListener('close', (event) => resolve(event.code)));
  }

  function sayHello(room, token) {
    socket.send(JSON.stringify({ type: 'hello', room: room, token: token }));
  }

  const opened = new Promise((resolve) => socket.addEventListener('open', resolve));
  return { socket, opened, nextMessage, waitForClose, sayHello };
}

test('teacher sees students join and go online/offline over WebSocket', async (t) => {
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
  });

  function connect() {
    const connection = openSocket(port);
    openSockets.push(connection.socket);
    return connection;
  }

  function joinAs(code, name) {
    return fetch(base + '/api/rooms/' + code + '/join', {
      method: 'POST',
      body: JSON.stringify({ name: name }),
    });
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();

  const stranger = connect();
  await stranger.opened;
  stranger.sayHello(room.code, 'wrong-token');
  assert.strictEqual(await stranger.waitForClose(), 4001);

  const garbage = connect();
  await garbage.opened;
  garbage.socket.send('not json');
  assert.strictEqual(await garbage.waitForClose(), 4000);

  const ada = await (await joinAs(room.code, 'Ada')).json();

  const teacher = connect();
  await teacher.opened;
  teacher.sayHello(room.code.toLowerCase(), room.teacherToken);
  assert.deepStrictEqual(await teacher.nextMessage(), welcome('teacher', 0));

  const firstRoster = await teacher.nextMessage();
  assert.strictEqual(firstRoster.type, 'roster');
  assert.strictEqual(firstRoster.students.length, 1);
  assert.strictEqual(firstRoster.students[0].name, 'Ada');
  assert.strictEqual(firstRoster.students[0].online, false);
  assert.strictEqual(firstRoster.students[0].studentToken, undefined);

  const student = connect();
  await student.opened;
  student.sayHello(room.code, ada.studentToken);
  assert.deepStrictEqual(await student.nextMessage(), welcome('student', 0));
  assert.strictEqual((await teacher.nextMessage()).students[0].online, true);

  await joinAs(room.code, 'Grace');
  const withGrace = await teacher.nextMessage();
  assert.deepStrictEqual(withGrace.students.map((s) => s.name), ['Ada', 'Grace']);

  student.socket.close();
  const afterLeaving = await teacher.nextMessage();
  assert.strictEqual(afterLeaving.students[0].online, false);
});

test('uploading a PDF tells everyone, and only room members can download it', async (t) => {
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
    const connection = openSocket(port);
    openSockets.push(connection.socket);
    await connection.opened;
    connection.sayHello(code, token);
    return connection;
  }

  function download(code, token) {
    return fetch(base + '/api/rooms/' + code + '/pdf', {
      headers: { authorization: 'Bearer ' + token },
    });
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await (await fetch(base + '/api/rooms/' + room.code + '/join', {
    method: 'POST',
    body: JSON.stringify({ name: 'Ada' }),
  })).json();

  assert.strictEqual((await download(room.code, ada.studentToken)).status, 404);

  const teacher = await connectAs(room.code, room.teacherToken);
  await teacher.nextMessage();
  await teacher.nextMessage();

  const student = await connectAs(room.code, ada.studentToken);
  await student.nextMessage();
  await teacher.nextMessage();

  const pdf = Buffer.from('%PDF-1.7\nhello class');
  const upload = await fetch(base + '/api/rooms/' + room.code + '/pdf', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + room.teacherToken },
    body: pdf,
  });
  assert.strictEqual(upload.status, 201);

  assert.deepStrictEqual(await student.nextMessage(), { type: 'pdf', version: 1 });
  assert.deepStrictEqual(await student.nextMessage(), { type: 'position', position: { page: 1, offset: 0 } });
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'pdf', version: 1 });

  const studentDownload = await download(room.code, ada.studentToken);
  assert.strictEqual(studentDownload.status, 200);
  assert.strictEqual(studentDownload.headers.get('content-type'), 'application/pdf');
  assert.strictEqual(studentDownload.headers.get('x-pdf-version'), '1');
  assert.strictEqual(studentDownload.headers.get('cache-control'), 'private, no-store');
  assert.deepStrictEqual(Buffer.from(await studentDownload.arrayBuffer()), pdf);

  assert.strictEqual((await download(room.code, room.teacherToken)).status, 200);
  assert.strictEqual((await download(room.code, 'wrong-token')).status, 401);
  assert.strictEqual((await download('ZZZZZZ', room.teacherToken)).status, 404);

  const lateStudent = await connectAs(room.code, ada.studentToken);
  assert.deepStrictEqual(await lateStudent.nextMessage(), welcome('student', 1));
});

test('teacher controls free scroll and students follow the teacher position', async (t) => {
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
  });

  async function connectAs(code, token) {
    const connection = openSocket(port);
    openSockets.push(connection.socket);
    await connection.opened;
    connection.sayHello(code, token);
    return connection;
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await (await fetch(base + '/api/rooms/' + room.code + '/join', {
    method: 'POST',
    body: JSON.stringify({ name: 'Ada' }),
  })).json();

  const teacher = await connectAs(room.code, room.teacherToken);
  await teacher.nextMessage();
  await teacher.nextMessage();
  const student = await connectAs(room.code, ada.studentToken);
  await student.nextMessage();
  await teacher.nextMessage();

  function teacherSends(message) {
    teacher.socket.send(JSON.stringify(message));
  }

  teacherSends({ type: 'settings', freeScroll: false });
  const lockedMessage = { type: 'settings', settings: { freeScroll: false, studentsCanWrite: true } };
  assert.deepStrictEqual(await student.nextMessage(), lockedMessage);
  assert.deepStrictEqual(await teacher.nextMessage(), lockedMessage);

  teacherSends({ type: 'position', page: 0, offset: 0 });
  teacherSends({ type: 'position', page: 2.5, offset: 0 });
  teacherSends({ type: 'position', page: 3, offset: 1.5 });
  teacherSends({ type: 'position', page: 3, offset: 'half' });
  teacherSends({ type: 'settings', freeScroll: 'no' });
  teacherSends({ type: 'position', page: 3, offset: 0.25 });
  assert.deepStrictEqual(await student.nextMessage(), { type: 'position', position: { page: 3, offset: 0.25 } });

  student.socket.send(JSON.stringify({ type: 'settings', freeScroll: true }));
  student.socket.send(JSON.stringify({ type: 'position', page: 9, offset: 0 }));
  teacherSends({ type: 'position', page: 4, offset: 0 });
  assert.deepStrictEqual(await student.nextMessage(), { type: 'position', position: { page: 4, offset: 0 } });

  const lateStudent = await connectAs(room.code, ada.studentToken);
  const lateWelcome = await lateStudent.nextMessage();
  assert.deepStrictEqual(lateWelcome.settings, { freeScroll: false, studentsCanWrite: true });
  assert.deepStrictEqual(lateWelcome.position, { page: 4, offset: 0 });

  teacherSends({ type: 'settings', freeScroll: true });
  assert.deepStrictEqual(await student.nextMessage(), { type: 'settings', settings: { freeScroll: true, studentsCanWrite: true } });
});

test('teacher ink goes to everyone, student ink only to that student and the teacher', async (t) => {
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
    const connection = openSocket(port);
    openSockets.push(connection.socket);
    await connection.opened;
    connection.sayHello(code, token);
    return connection;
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

  function sendStroke(connection, stroke, pdfVersion = 1) {
    connection.socket.send(JSON.stringify({ type: 'stroke', pdfVersion: pdfVersion, stroke: stroke }));
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await joinAs(room.code, 'Ada');
  const bob = await joinAs(room.code, 'Bob');
  assert.strictEqual((await uploadPdf(room)).status, 201);

  const teacher = await connectAs(room.code, room.teacherToken);
  await teacher.nextMessage();
  await teacher.nextMessage();
  const adaTablet = await connectAs(room.code, ada.studentToken);
  await adaTablet.nextMessage();
  await teacher.nextMessage();
  const adaLaptop = await connectAs(room.code, ada.studentToken);
  await adaLaptop.nextMessage();
  await teacher.nextMessage();
  const bobTablet = await connectAs(room.code, bob.studentToken);
  await bobTablet.nextMessage();
  await teacher.nextMessage();

  const adaStroke = { id: 'ada-1', page: 1, points: [0.1, 0.1, 0.2, 0.2] };
  sendStroke(adaTablet, adaStroke);
  const adaMessage = { type: 'stroke', layer: ada.id, stroke: adaStroke };
  assert.deepStrictEqual(await teacher.nextMessage(), adaMessage);
  assert.deepStrictEqual(await adaLaptop.nextMessage(), adaMessage);

  const teacherStroke = { id: 'teacher-1', page: 2, points: [0.5, 0.5] };
  sendStroke(teacher, teacherStroke);
  const teacherMessage = { type: 'stroke', layer: 'teacher', stroke: teacherStroke };
  assert.deepStrictEqual(await bobTablet.nextMessage(), teacherMessage);
  assert.deepStrictEqual(await adaTablet.nextMessage(), teacherMessage);
  assert.deepStrictEqual(await adaLaptop.nextMessage(), teacherMessage);

  sendStroke(adaTablet, adaStroke, 2);
  sendStroke(adaTablet, { id: 'bad id!', page: 1, points: [0.1, 0.1] });
  sendStroke(adaTablet, { id: 'ada-x', page: 0, points: [0.1, 0.1] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1.5, points: [0.1, 0.1] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1, points: [0.1] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1, points: [] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1, points: [0.1, '0.2'] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1, points: [0.1, -1] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1, points: [0.1, 101] });
  sendStroke(adaTablet, { id: 'ada-x', page: 1, points: 'lots' });
  sendStroke(adaTablet, null);
  const adaSecondStroke = { id: 'ada-2', page: 1, points: [0.3, 0.3, 0.4, 0.4], color: 'green' };
  sendStroke(adaTablet, adaSecondStroke);
  const savedSecondStroke = { id: 'ada-2', page: 1, points: [0.3, 0.3, 0.4, 0.4] };
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'stroke', layer: ada.id, stroke: savedSecondStroke });

  sendStroke(adaTablet, { id: 'ada-3', page: 2, points: [0.5, 0.5, 0.6, 0.6] });
  sendStroke(adaTablet, { id: 'ada-3', page: 2, points: [0.7, 0.7] });
  sendStroke(adaTablet, { id: 'ada-3', page: 3, points: [0.9, 0.9] });
  sendStroke(adaTablet, { id: 'ada-3', page: 2, points: [0.8, 0.8] });
  const firstPart = { id: 'ada-3', page: 2, points: [0.5, 0.5, 0.6, 0.6] };
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'stroke', layer: ada.id, stroke: firstPart });
  const secondPart = { id: 'ada-3', page: 2, points: [0.7, 0.7] };
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'stroke', layer: ada.id, stroke: secondPart });
  const thirdPart = { id: 'ada-3', page: 2, points: [0.8, 0.8] };
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'stroke', layer: ada.id, stroke: thirdPart });
  const wholeStroke = { id: 'ada-3', page: 2, points: [0.5, 0.5, 0.6, 0.6, 0.7, 0.7, 0.8, 0.8] };

  function sendInk(connection, message, pdfVersion = 1) {
    message.pdfVersion = pdfVersion;
    connection.socket.send(JSON.stringify(message));
  }

  async function nextInkMessage(connection) {
    while (true) {
      const message = await connection.nextMessage();
      if (message.type !== 'roster') {
        return message;
      }
    }
  }

  sendInk(bobTablet, { type: 'erase', id: 'ada-1' });
  sendInk(adaTablet, { type: 'erase', id: 'ada-2' }, 2);
  sendInk(adaTablet, { type: 'erase', id: 'bad id!' });
  sendInk(adaTablet, { type: 'erase', id: 'not-there' });
  sendInk(adaTablet, { type: 'erase', id: 'ada-2' });
  assert.deepStrictEqual(await teacher.nextMessage(), { type: 'erase', layer: ada.id, id: 'ada-2' });

  const bobAgain = await connectAs(room.code, bob.studentToken);
  assert.deepStrictEqual((await bobAgain.nextMessage()).ink, { teacher: [teacherStroke] });

  const adaAgain = await connectAs(room.code, ada.studentToken);
  const adaInk = { teacher: [teacherStroke] };
  adaInk[ada.id] = [adaStroke, wholeStroke];
  assert.deepStrictEqual((await adaAgain.nextMessage()).ink, adaInk);

  const teacherAgain = await connectAs(room.code, room.teacherToken);
  const teacherInk = { teacher: [teacherStroke] };
  teacherInk[ada.id] = [adaStroke, wholeStroke];
  assert.deepStrictEqual((await teacherAgain.nextMessage()).ink, teacherInk);

  sendInk(bobTablet, { type: 'clear' });
  sendInk(adaTablet, { type: 'clear' }, 2);
  sendInk(adaTablet, { type: 'clear' });
  assert.deepStrictEqual(await nextInkMessage(teacher), { type: 'clear', layer: ada.id });
  const adaAfterClear = await connectAs(room.code, ada.studentToken);
  assert.deepStrictEqual((await adaAfterClear.nextMessage()).ink, { teacher: [teacherStroke] });

  sendInk(teacher, { type: 'clear' });
  assert.deepStrictEqual(await bobTablet.nextMessage(), { type: 'clear', layer: 'teacher' });
  const bobAfterClear = await connectAs(room.code, bob.studentToken);
  assert.deepStrictEqual((await bobAfterClear.nextMessage()).ink, {});

  assert.strictEqual((await uploadPdf(room)).status, 201);
  const afterNewPdf = await connectAs(room.code, ada.studentToken);
  const newWelcome = await afterNewPdf.nextMessage();
  assert.strictEqual(newWelcome.pdfVersion, 2);
  assert.deepStrictEqual(newWelcome.ink, {});
});

test('students report their page to the teacher and nobody else', async (t) => {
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
    const connection = openSocket(port);
    openSockets.push(connection.socket);
    await connection.opened;
    connection.sayHello(code, token);
    return connection;
  }

  async function nextNonRoster(connection) {
    while (true) {
      const message = await connection.nextMessage();
      if (message.type !== 'roster') {
        return message;
      }
    }
  }

  async function nextRoster(connection) {
    while (true) {
      const message = await connection.nextMessage();
      if (message.type === 'roster') {
        return message;
      }
    }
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

  function send(connection, message) {
    connection.socket.send(JSON.stringify(message));
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ada = await joinAs(room.code, 'Ada');
  const bob = await joinAs(room.code, 'Bob');
  await uploadPdf(room);

  const teacher = await connectAs(room.code, room.teacherToken);
  await teacher.nextMessage();
  const firstRoster = await nextRoster(teacher);
  assert.strictEqual(firstRoster.students[0].position, null);
  const adaTablet = await connectAs(room.code, ada.studentToken);
  await adaTablet.nextMessage();
  const bobTablet = await connectAs(room.code, bob.studentToken);
  await bobTablet.nextMessage();

  send(adaTablet, { type: 'position', pdfVersion: 2, page: 2, offset: 0 });
  send(adaTablet, { type: 'position', pdfVersion: 1, page: 0, offset: 0 });
  send(adaTablet, { type: 'position', pdfVersion: 1, page: 2, offset: 7 });
  send(adaTablet, { type: 'position', pdfVersion: 1, page: 3, offset: 0.5 });
  const adaPosition = { type: 'student-position', studentId: ada.id, position: { page: 3, offset: 0.5 } };
  assert.deepStrictEqual(await nextNonRoster(teacher), adaPosition);

  send(teacher, { type: 'stroke', pdfVersion: 1, stroke: { id: 'after', page: 1, points: [0.1, 0.1] } });
  assert.strictEqual((await bobTablet.nextMessage()).type, 'stroke');
  assert.strictEqual((await adaTablet.nextMessage()).type, 'stroke');

  const teacherAgain = await connectAs(room.code, room.teacherToken);
  await teacherAgain.nextMessage();
  const laterRoster = await nextRoster(teacherAgain);
  assert.deepStrictEqual(laterRoster.students[0].position, { page: 3, offset: 0.5 });
  assert.strictEqual(laterRoster.students[1].position, null);

  await uploadPdf(room);
  const teacherAfterPdf = await connectAs(room.code, room.teacherToken);
  await teacherAfterPdf.nextMessage();
  const rosterAfterPdf = await nextRoster(teacherAfterPdf);
  assert.strictEqual(rosterAfterPdf.students[0].position, null);
});
