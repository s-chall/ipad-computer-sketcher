const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-uploads-'));
process.env.UPLOAD_DIR = uploadDir;
const { server, rooms, MAX_PDF_SIZE, getPdfPath } = require('../server');

test('teacher uploads a PDF, others cannot', async (t) => {
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => {
    server.close();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });
  const base = 'http://localhost:' + server.address().port;

  function upload(code, token, body) {
    return fetch(base + '/api/rooms/' + code + '/pdf', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/pdf' },
      body: body,
    });
  }

  const room = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const student = await (await fetch(base + '/api/rooms/' + room.code + '/join', {
    method: 'POST',
    body: JSON.stringify({ name: 'Ada' }),
  })).json();

  const firstPdf = Buffer.from('%PDF-1.7\nfirst version');
  const firstUpload = await upload(room.code, room.teacherToken, firstPdf);
  assert.strictEqual(firstUpload.status, 201);
  assert.deepStrictEqual(await firstUpload.json(), { version: 1, size: firstPdf.length });
  assert.deepStrictEqual(fs.readFileSync(getPdfPath(room.code)), firstPdf);

  const secondPdf = Buffer.from('%PDF-1.4\nsecond version');
  const secondUpload = await upload(room.code, room.teacherToken, secondPdf);
  assert.strictEqual((await secondUpload.json()).version, 2);
  assert.deepStrictEqual(fs.readFileSync(getPdfPath(room.code)), secondPdf);
  assert.strictEqual(rooms.get(room.code).pdfVersion, 2);

  assert.strictEqual((await upload(room.code, student.studentToken, firstPdf)).status, 401);
  assert.strictEqual((await upload(room.code, 'wrong-token', firstPdf)).status, 401);
  assert.strictEqual((await upload('ZZZZZZ', room.teacherToken, firstPdf)).status, 404);

  const notPdf = await upload(room.code, room.teacherToken, Buffer.from('<html>hello</html>'));
  assert.strictEqual(notPdf.status, 400);

  const tooBigStatus = await new Promise((resolve, reject) => {
    const request = http.request(base + '/api/rooms/' + room.code + '/pdf', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + room.teacherToken,
        'content-length': MAX_PDF_SIZE + 1,
      },
    });
    request.on('response', (response) => resolve(response.statusCode));
    request.on('error', reject);
    request.flushHeaders();
  });
  assert.strictEqual(tooBigStatus, 413);

  assert.deepStrictEqual(fs.readFileSync(getPdfPath(room.code)), secondPdf);
  const leftoverTempFiles = fs.readdirSync(uploadDir).filter((name) => name.endsWith('.tmp'));
  assert.deepStrictEqual(leftoverTempFiles, []);
});
