const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const QRCode = require('qrcode');

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_NAME_LENGTH = 40;
const MAX_ROOMS = 5000;
const MAX_STUDENTS = 200;
const MAX_BODY_SIZE = 1024;

const ONE_MINUTE = 60 * 1000;
const ONE_HOUR = 60 * ONE_MINUTE;
const ROOM_IDLE_MS = 12 * ONE_HOUR;
const CLEANUP_EVERY_MS = 10 * ONE_MINUTE;
const PING_EVERY_MS = 25 * 1000;

const rooms = new Map();
const requestCounts = new Map();

function makeRoomCode() {
  while (true) {
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) {
      const index = crypto.randomInt(CODE_LETTERS.length);
      code = code + CODE_LETTERS[index];
    }
    if (!rooms.has(code)) {
      return code;
    }
  }
}

function makeToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function createRoom() {
  const now = Date.now();
  const room = {
    code: makeRoomCode(),
    teacherToken: makeToken(),
    createdAt: now,
    lastActive: now,
    students: new Map(),
    teacherConnections: new Set(),
  };
  rooms.set(room.code, room);
  return room;
}

function removeOldRooms(now = Date.now()) {
  for (const [code, room] of rooms) {
    const teacherIsWatching = room.teacherConnections.size > 0;
    const idleTime = now - room.lastActive;
    if (!teacherIsWatching && idleTime > ROOM_IDLE_MS) {
      rooms.delete(code);
    }
  }

  for (const [key, count] of requestCounts) {
    if (count.resetAt <= now) {
      requestCounts.delete(key);
    }
  }
}

function isRateLimited(key, maxRequests, windowMs, now = Date.now()) {
  let count = requestCounts.get(key);

  if (count === undefined || count.resetAt <= now) {
    count = { total: 0, resetAt: now + windowMs };
    requestCounts.set(key, count);
  }

  count.total = count.total + 1;
  return count.total > maxRequests;
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY) {
    const forwardedFor = req.headers['x-forwarded-for'];
    if (forwardedFor) {
      const firstIp = forwardedFor.split(',')[0];
      return firstIp.trim();
    }
  }
  return req.socket.remoteAddress;
}

function cleanName(name) {
  if (typeof name !== 'string') {
    return null;
  }

  let cleaned = name.replace(/\p{C}/gu, '');
  cleaned = cleaned.replace(/\s+/g, ' ');
  cleaned = cleaned.trim();

  if (cleaned.length < 1 || cleaned.length > MAX_NAME_LENGTH) {
    return null;
  }
  return cleaned;
}

function isNameTaken(room, name) {
  for (const student of room.students.values()) {
    if (student.name.toLowerCase() === name.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function getJoinUrl(req, code) {
  let siteUrl = process.env.PUBLIC_URL;
  if (!siteUrl) {
    siteUrl = 'http://' + req.headers.host;
  }
  if (siteUrl.endsWith('/')) {
    siteUrl = siteUrl.slice(0, -1);
  }
  return siteUrl + '/j/' + code;
}

function getBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return '';
  }
  return header.slice('Bearer '.length);
}

function isTeacher(req, room) {
  const given = Buffer.from(getBearerToken(req));
  const real = Buffer.from(room.teacherToken);
  if (given.length !== real.length) {
    return false;
  }
  return crypto.timingSafeEqual(given, real);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sendHtmlFile(res, fileName) {
  res.writeHead(200, { 'content-type': 'text/html' });
  const filePath = path.join(__dirname, 'public', fileName);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.end());
  stream.pipe(res);
}

async function readJsonBody(req) {
  let body = '';
  for await (const chunk of req) {
    body = body + chunk;
    if (body.length > MAX_BODY_SIZE) {
      throw new Error('Body too large');
    }
  }
  return JSON.parse(body);
}

function sendRosterTo(connection, room) {
  const students = Array.from(room.students.values());
  connection.write('data: ' + JSON.stringify(students) + '\n\n');
}

function sendRosterToTeacher(room) {
  for (const connection of room.teacherConnections) {
    sendRosterTo(connection, room);
  }
}

function handleCreateRoom(req, res) {
  const ip = getClientIp(req);
  if (isRateLimited('create:' + ip, 30, ONE_HOUR)) {
    return sendJson(res, 429, { error: 'Too many rooms created, try again later' });
  }
  if (rooms.size >= MAX_ROOMS) {
    return sendJson(res, 503, { error: 'Server is full, try again later' });
  }

  const room = createRoom();
  sendJson(res, 201, {
    code: room.code,
    teacherToken: room.teacherToken,
    joinUrl: getJoinUrl(req, room.code),
  });
}

function handleGetRoom(req, res, room) {
  sendJson(res, 200, { code: room.code });
}

async function handleQrCode(req, res, room) {
  const svg = await QRCode.toString(getJoinUrl(req, room.code), { type: 'svg', margin: 2 });
  res.writeHead(200, { 'content-type': 'image/svg+xml' });
  res.end(svg);
}

async function handleJoin(req, res, room) {
  const ip = getClientIp(req);
  if (isRateLimited('join:' + ip, 300, ONE_MINUTE)) {
    return sendJson(res, 429, { error: 'Too many requests, try again shortly' });
  }
  if (room.students.size >= MAX_STUDENTS) {
    return sendJson(res, 403, { error: 'This room is full' });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: 'Bad request' });
  }
  if (body === null || typeof body !== 'object') {
    return sendJson(res, 400, { error: 'Bad request' });
  }

  const name = cleanName(body.name);
  if (name === null) {
    return sendJson(res, 400, { error: 'Name must be 1-' + MAX_NAME_LENGTH + ' characters' });
  }
  if (isNameTaken(room, name)) {
    return sendJson(res, 409, { error: 'That name is already in this room' });
  }

  const student = {
    id: crypto.randomUUID(),
    name: name,
    joinedAt: Date.now(),
  };
  const studentToken = makeToken();
  room.students.set(studentToken, student);
  room.lastActive = Date.now();
  sendRosterToTeacher(room);

  sendJson(res, 201, {
    id: student.id,
    name: student.name,
    joinedAt: student.joinedAt,
    studentToken: studentToken,
  });
}

function handleWhoAmI(req, res, room) {
  const student = room.students.get(getBearerToken(req));
  if (!student) {
    return sendJson(res, 401, { error: 'Not in this room' });
  }
  room.lastActive = Date.now();
  sendJson(res, 200, student);
}

function handleRoster(req, res, room) {
  if (!isTeacher(req, room)) {
    return sendJson(res, 401, { error: 'Teacher only' });
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
  });

  room.teacherConnections.add(res);
  room.lastActive = Date.now();
  sendRosterTo(res, room);

  const pingTimer = setInterval(() => {
    res.write(': ping\n\n');
  }, PING_EVERY_MS);

  req.on('close', () => {
    clearInterval(pingTimer);
    room.teacherConnections.delete(res);
    room.lastActive = Date.now();
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const method = req.method;
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, rooms: rooms.size });
  }
  if (method === 'GET' && pathname === '/') {
    return sendHtmlFile(res, 'teacher.html');
  }
  if (method === 'GET' && /^\/j\/[A-Za-z0-9]+$/.test(pathname)) {
    return sendHtmlFile(res, 'student.html');
  }
  if (method === 'POST' && pathname === '/api/rooms') {
    return handleCreateRoom(req, res);
  }

  const parts = pathname.split('/');
  const isRoomUrl = parts[1] === 'api' && parts[2] === 'rooms' && parts.length >= 4 && parts.length <= 5;
  if (!isRoomUrl) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const code = parts[3].toUpperCase();
  const action = parts[4] || '';
  const room = rooms.get(code);
  if (!room) {
    return sendJson(res, 404, { error: 'Room not found' });
  }

  if (method === 'GET' && action === '') {
    return handleGetRoom(req, res, room);
  }
  if (method === 'GET' && action === 'qr.svg') {
    return handleQrCode(req, res, room);
  }
  if (method === 'POST' && action === 'join') {
    return handleJoin(req, res, room);
  }
  if (method === 'GET' && action === 'me') {
    return handleWhoAmI(req, res, room);
  }
  if (method === 'GET' && action === 'roster') {
    return handleRoster(req, res, room);
  }

  sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', "frame-ancestors 'none'");

  try {
    await handleRequest(req, res);
  } catch (error) {
    console.error(error);
    if (res.headersSent) {
      res.end();
    } else {
      sendJson(res, 500, { error: 'Server error' });
    }
  }
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  server.listen(port, () => {
    console.log('Server running at http://localhost:' + port);
  });
  setInterval(removeOldRooms, CLEANUP_EVERY_MS);
}

module.exports = {
  server,
  rooms,
  cleanName,
  removeOldRooms,
  isRateLimited,
  MAX_STUDENTS,
  ROOM_IDLE_MS,
};
