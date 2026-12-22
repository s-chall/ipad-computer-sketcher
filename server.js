const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_NAME_LENGTH = 40;
const MAX_ROOMS = 5000;
const MAX_STUDENTS = 200;
const MAX_BODY_SIZE = 1024;
const MAX_PDF_SIZE = 25 * 1024 * 1024;
const MAX_TOTAL_PDF_SIZE = 5 * 1024 * 1024 * 1024;
const MAX_UPLOADS_PER_ROOM = 20;
const MAX_CONNECTIONS_PER_ROOM = 400;
const MAX_MESSAGES_PER_CONNECTION = 300;
const MAX_SPOTLIGHT_CHANGES = 10;
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
const UPLOADED_FILE_PATTERN = /^[A-Z2-9]{6}\.pdf(\.[0-9a-f-]+\.tmp)?$/;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const PDFJS_DIR = path.join(__dirname, 'node_modules', 'pdfjs-dist');
const PDFJS_FOLDERS = {
  build: path.join(PDFJS_DIR, 'legacy', 'build'),
  cmaps: path.join(PDFJS_DIR, 'cmaps'),
  standard_fonts: path.join(PDFJS_DIR, 'standard_fonts'),
  wasm: path.join(PDFJS_DIR, 'wasm'),
  iccs: path.join(PDFJS_DIR, 'iccs'),
};
const CONTENT_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};
const FONTS_DIR = path.join(__dirname, 'public', 'fonts');

const ONE_MINUTE = 60 * 1000;
const ONE_HOUR = 60 * ONE_MINUTE;
const ROOM_IDLE_MS = 12 * ONE_HOUR;
const CLEANUP_EVERY_MS = 10 * ONE_MINUTE;
const PING_EVERY_MS = 30 * 1000;
const HELLO_TIMEOUT_MS = 5 * 1000;
const MAX_MESSAGE_SIZE = 16 * 1024;
const MAX_PAGE_NUMBER = 10000;
const MAX_POINT_VALUE = 100;
const STROKE_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_POINTS_PER_STROKE = 2000;
const MAX_POINTS_PER_LAYER = 100000;
const MAX_POINTS_PER_ROOM = 1000000;
const MAX_TOTAL_INK_POINTS = 10000000;
const TEN_SECONDS = 10 * 1000;
const TEN_MINUTES = 10 * ONE_MINUTE;

const rooms = new Map();
const inkUsage = { totalPoints: 0 };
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
    connections: new Set(),
    pdfVersion: 0,
    pdfSize: 0,
    settings: { freeScroll: true, studentsCanWrite: true },
    teacherPosition: { page: 1, offset: 0 },
    ink: new Map(),
    inkLayerPoints: new Map(),
    inkPointCount: 0,
    spotlight: null,
  };
  rooms.set(room.code, room);
  return room;
}

function isTeacherConnected(room) {
  for (const connection of room.connections) {
    if (connection.role === 'teacher') {
      return true;
    }
  }
  return false;
}

function removeOldRooms(now = Date.now()) {
  for (const [code, room] of rooms) {
    const idleTime = now - room.lastActive;
    if (!isTeacherConnected(room) && idleTime > ROOM_IDLE_MS) {
      for (const connection of room.connections) {
        connection.socket.close(4004, 'Room closed');
      }
      deletePdf(code);
      forgetRoomInk(room);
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

function isTeacherToken(room, token) {
  const given = Buffer.from(token);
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

function getContentType(filePath) {
  const extension = path.extname(filePath);
  const contentType = CONTENT_TYPES[extension];
  if (contentType) {
    return contentType;
  }
  return 'application/octet-stream';
}

function sendFile(res, filePath, headers) {
  const stream = fs.createReadStream(filePath);

  stream.on('open', () => {
    res.writeHead(200, headers);
    stream.pipe(res);
  });

  stream.on('error', () => {
    if (res.headersSent) {
      res.destroy();
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
  });
}

function sendPublicFile(res, fileName) {
  const filePath = path.join(__dirname, 'public', fileName);
  sendFile(res, filePath, { 'content-type': getContentType(filePath) });
}

function handlePdfjsFile(res, pathname) {
  const parts = pathname.split('/');
  if (parts.length !== 5) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const folder = PDFJS_FOLDERS[parts[3]];
  const fileName = parts[4];
  const isSafeFileName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(fileName);
  if (!Object.hasOwn(PDFJS_FOLDERS, parts[3]) || !isSafeFileName) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const filePath = path.join(folder, fileName);
  sendFile(res, filePath, {
    'content-type': getContentType(filePath),
    'cache-control': 'public, max-age=86400',
  });
}

function handleFontFile(res, pathname) {
  const fileName = pathname.slice('/fonts/'.length);
  const isSafeFontName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.woff2?$/.test(fileName);
  if (!isSafeFontName) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  sendFile(res, path.join(FONTS_DIR, fileName), {
    'content-type': CONTENT_TYPES[path.extname(fileName)],
    'cache-control': 'public, max-age=86400',
  });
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

async function readPdfBody(req) {
  const chunks = [];
  let totalSize = 0;
  for await (const chunk of req) {
    totalSize = totalSize + chunk.length;
    if (totalSize > MAX_PDF_SIZE) {
      throw new Error('PDF too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function looksLikePdf(fileBytes) {
  const start = fileBytes.subarray(0, 1024);
  return start.indexOf('%PDF-') !== -1;
}

function getPdfPath(code) {
  return path.join(UPLOAD_DIR, code + '.pdf');
}

async function savePdf(code, fileBytes) {
  await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
  const finalPath = getPdfPath(code);
  const tempPath = finalPath + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.promises.writeFile(tempPath, fileBytes);
    await fs.promises.rename(tempPath, finalPath);
  } catch (error) {
    await fs.promises.rm(tempPath, { force: true });
    throw error;
  }
}

function deletePdf(code) {
  try {
    fs.rmSync(getPdfPath(code), { force: true });
  } catch (error) {
    console.error(error);
  }
}

function deleteLeftoverUploads() {
  let fileNames;
  try {
    fileNames = fs.readdirSync(UPLOAD_DIR);
  } catch (error) {
    return;
  }
  for (const fileName of fileNames) {
    if (UPLOADED_FILE_PATTERN.test(fileName)) {
      fs.rmSync(path.join(UPLOAD_DIR, fileName), { force: true });
    }
  }
}

function hasRoomForPdf(room, newSize) {
  let totalSize = 0;
  for (const otherRoom of rooms.values()) {
    if (otherRoom !== room) {
      totalSize = totalSize + otherRoom.pdfSize;
    }
  }
  return totalSize + newSize <= MAX_TOTAL_PDF_SIZE;
}

function isStudentOnline(room, studentId) {
  for (const connection of room.connections) {
    if (connection.studentId === studentId) {
      return true;
    }
  }
  return false;
}

function getRoster(room) {
  const roster = [];
  for (const student of room.students.values()) {
    roster.push({
      id: student.id,
      name: student.name,
      joinedAt: student.joinedAt,
      online: isStudentOnline(room, student.id),
      position: student.position,
    });
  }
  return roster;
}

function sendText(socket, text) {
  if (socket.bufferedAmount > MAX_WAITING_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(text);
}

function sendMessage(socket, message) {
  sendText(socket, JSON.stringify(message));
}

function sendToEveryone(room, message) {
  for (const connection of room.connections) {
    sendMessage(connection.socket, message);
  }
}

function sendToStudents(room, message) {
  for (const connection of room.connections) {
    if (connection.role === 'student') {
      sendMessage(connection.socket, message);
    }
  }
}

function sendToEveryoneElse(room, sender, message) {
  for (const connection of room.connections) {
    if (connection !== sender) {
      sendMessage(connection.socket, message);
    }
  }
}

function sendToStudentAndTeachers(room, sender, message) {
  for (const connection of room.connections) {
    if (connection === sender) {
      continue;
    }
    const isTeacher = connection.role === 'teacher';
    const isSameStudent = connection.studentId === sender.studentId;
    if (isTeacher || isSameStudent) {
      sendMessage(connection.socket, message);
    }
  }
}

function sendToTeachers(room, message) {
  for (const connection of room.connections) {
    if (connection.role === 'teacher') {
      sendMessage(connection.socket, message);
    }
  }
}

function sendRosterToTeachers(room) {
  sendToTeachers(room, { type: 'roster', students: getRoster(room) });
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
    position: null,
  };
  const studentToken = makeToken();
  room.students.set(studentToken, student);
  room.lastActive = Date.now();
  sendRosterToTeachers(room);

  sendJson(res, 201, {
    id: student.id,
    name: student.name,
    joinedAt: student.joinedAt,
    studentToken: studentToken,
  });
}

async function handleUploadPdf(req, res, room) {
  if (!isTeacherToken(room, getBearerToken(req))) {
    return sendJson(res, 401, { error: 'Teacher only' });
  }

  if (isRateLimited('upload:' + room.code, MAX_UPLOADS_PER_ROOM, TEN_MINUTES)) {
    return sendJson(res, 429, { error: 'Too many uploads, wait a few minutes' });
  }

  const tooLargeMessage = { error: 'PDF must be under ' + MAX_PDF_SIZE / (1024 * 1024) + ' MB' };
  const declaredSize = Number(req.headers['content-length']);
  if (declaredSize > MAX_PDF_SIZE) {
    res.setHeader('connection', 'close');
    return sendJson(res, 413, tooLargeMessage);
  }

  let fileBytes;
  try {
    fileBytes = await readPdfBody(req);
  } catch (error) {
    res.setHeader('connection', 'close');
    return sendJson(res, 413, tooLargeMessage);
  }

  if (!looksLikePdf(fileBytes)) {
    return sendJson(res, 400, { error: 'That file is not a PDF' });
  }
  if (!hasRoomForPdf(room, fileBytes.length)) {
    return sendJson(res, 507, { error: 'The server is out of space, try again later' });
  }

  await savePdf(room.code, fileBytes);
  room.pdfVersion = room.pdfVersion + 1;
  room.pdfSize = fileBytes.length;
  room.lastActive = Date.now();
  room.teacherPosition = { page: 1, offset: 0 };
  const hadSpotlight = room.spotlight !== null;
  room.spotlight = null;
  for (const student of room.students.values()) {
    student.position = null;
  }
  forgetRoomInk(room);
  sendToEveryone(room, { type: 'pdf', version: room.pdfVersion });
  sendToStudents(room, { type: 'position', position: room.teacherPosition });
  if (hadSpotlight) {
    sendSpotlightToEveryone(room);
  }

  sendJson(res, 201, { version: room.pdfVersion, size: room.pdfSize });
}

function isInRoom(room, token) {
  if (isTeacherToken(room, token)) {
    return true;
  }
  return room.students.has(token);
}

function handleDownloadPdf(req, res, room) {
  if (!isInRoom(room, getBearerToken(req))) {
    return sendJson(res, 401, { error: 'Join the room first' });
  }
  if (room.pdfVersion === 0) {
    return sendJson(res, 404, { error: 'No PDF uploaded yet' });
  }

  sendFile(res, getPdfPath(room.code), {
    'content-type': 'application/pdf',
    'cache-control': 'private, no-store',
    'x-pdf-version': String(room.pdfVersion),
  });
}

function handleWhoAmI(req, res, room) {
  const student = room.students.get(getBearerToken(req));
  if (!student) {
    return sendJson(res, 401, { error: 'Not in this room' });
  }
  room.lastActive = Date.now();
  sendJson(res, 200, { id: student.id, name: student.name, joinedAt: student.joinedAt });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const method = req.method;
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, rooms: rooms.size });
  }
  if (method === 'GET' && pathname === '/') {
    return sendPublicFile(res, 'teacher.html');
  }
  if (method === 'GET' && /^\/j\/[A-Za-z0-9]+$/.test(pathname)) {
    return sendPublicFile(res, 'student.html');
  }
  if (method === 'GET' && pathname === '/join') {
    return sendPublicFile(res, 'student.html');
  }
  if (method === 'GET' && pathname === '/pdf-viewer.js') {
    return sendPublicFile(res, 'pdf-viewer.js');
  }
  if (method === 'GET' && pathname === '/ink.js') {
    return sendPublicFile(res, 'ink.js');
  }
  if (method === 'GET' && pathname === '/class-grid.js') {
    return sendPublicFile(res, 'class-grid.js');
  }
  if (method === 'GET' && pathname === '/app.css') {
    return sendPublicFile(res, 'app.css');
  }
  if (method === 'GET' && pathname.startsWith('/fonts/')) {
    return handleFontFile(res, pathname);
  }
  if (method === 'GET' && pathname.startsWith('/vendor/pdfjs/')) {
    return handlePdfjsFile(res, pathname);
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
  if (method === 'GET' && action === 'pdf') {
    return handleDownloadPdf(req, res, room);
  }
  if (method === 'POST' && action === 'pdf') {
    return handleUploadPdf(req, res, room);
  }
  if (method === 'GET' && action === 'me') {
    return handleWhoAmI(req, res, room);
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

function forgetRoomInk(room) {
  inkUsage.totalPoints = inkUsage.totalPoints - room.inkPointCount;
  room.ink = new Map();
  room.inkLayerPoints = new Map();
  room.inkPointCount = 0;
}

function getLayerPointCount(room, layerId) {
  if (!room.inkLayerPoints.has(layerId)) {
    return 0;
  }
  return room.inkLayerPoints.get(layerId);
}

function changePointCounts(room, layerId, change) {
  room.inkLayerPoints.set(layerId, getLayerPointCount(room, layerId) + change);
  room.inkPointCount = room.inkPointCount + change;
  inkUsage.totalPoints = inkUsage.totalPoints + change;
}

function hasRoomForPoints(room, layerId, existingStroke, newPoints) {
  let strokePoints = 0;
  if (existingStroke !== null) {
    strokePoints = existingStroke.points.length / 2;
  }
  if (strokePoints + newPoints > MAX_POINTS_PER_STROKE) {
    return false;
  }
  if (getLayerPointCount(room, layerId) + newPoints > MAX_POINTS_PER_LAYER) {
    return false;
  }
  if (room.inkPointCount + newPoints > MAX_POINTS_PER_ROOM) {
    return false;
  }
  if (inkUsage.totalPoints + newPoints > MAX_TOTAL_INK_POINTS) {
    return false;
  }
  return true;
}

function removeStroke(room, layerId, stroke) {
  const strokes = room.ink.get(layerId);
  strokes.splice(strokes.indexOf(stroke), 1);
  changePointCounts(room, layerId, -stroke.points.length / 2);
}

function rejectStroke(connection, layerId, existingStroke, id) {
  if (existingStroke !== null) {
    removeStroke(connection.room, layerId, existingStroke);
    sendInkMessage(connection, { type: 'erase', layer: layerId, id: id });
  }
  sendMessage(connection.socket, { type: 'ink-full', id: id });
}

function isWritingLocked(connection) {
  return connection.role === 'student' && !connection.room.settings.studentsCanWrite;
}

function refuseLockedInk(connection) {
  if (connection.toldWritingLocked) {
    return;
  }
  connection.toldWritingLocked = true;
  let ink = [];
  if (connection.room.ink.has(connection.studentId)) {
    ink = connection.room.ink.get(connection.studentId);
  }
  sendMessage(connection.socket, { type: 'ink-locked', ink: ink });
}

function findStudentById(room, studentId) {
  for (const student of room.students.values()) {
    if (student.id === studentId) {
      return student;
    }
  }
  return null;
}

function isSpotlighted(connection) {
  const spotlight = connection.room.spotlight;
  return spotlight !== null && connection.studentId === spotlight.studentId;
}

function getSpotlightFor(connection) {
  const room = connection.room;
  const spotlight = room.spotlight;
  if (spotlight === null) {
    return null;
  }
  if (connection.role === 'teacher') {
    return { studentId: spotlight.studentId, anonymous: spotlight.anonymous };
  }
  if (isSpotlighted(connection)) {
    return null;
  }

  const student = findStudentById(room, spotlight.studentId);
  let name = null;
  if (!spotlight.anonymous) {
    name = student.name;
  }
  let ink = [];
  if (room.ink.has(spotlight.studentId)) {
    ink = room.ink.get(spotlight.studentId);
  }
  return { name: name, position: student.position, ink: ink };
}

function sendSpotlightToEveryone(room) {
  let viewerText = null;
  for (const connection of room.connections) {
    const isViewer = connection.role === 'student' && room.spotlight !== null && !isSpotlighted(connection);
    if (isViewer) {
      if (viewerText === null) {
        viewerText = JSON.stringify({ type: 'spotlight', spotlight: getSpotlightFor(connection) });
      }
      sendText(connection.socket, viewerText);
    } else if (connection.role === 'teacher' || connection.seesSpotlight) {
      sendMessage(connection.socket, { type: 'spotlight', spotlight: getSpotlightFor(connection) });
    }
    connection.seesSpotlight = isViewer;
  }
}

function sendToSpotlightViewers(room, message) {
  for (const connection of room.connections) {
    const isViewer = connection.role === 'student' && connection.studentId !== room.spotlight.studentId;
    if (isViewer) {
      sendMessage(connection.socket, message);
    }
  }
}

function getLayerId(connection) {
  if (connection.role === 'teacher') {
    return 'teacher';
  }
  return connection.studentId;
}

function getInkFor(connection) {
  const room = connection.room;
  const ink = {};
  for (const [layerId, strokes] of room.ink) {
    const isTeacherLayer = layerId === 'teacher';
    const isOwnLayer = layerId === connection.studentId;
    if (connection.role === 'teacher' || isTeacherLayer || isOwnLayer) {
      ink[layerId] = strokes;
    }
  }
  return ink;
}

function handleHello(socket, message) {
  if (message === null || typeof message !== 'object' || message.type !== 'hello') {
    return null;
  }
  if (typeof message.room !== 'string' || typeof message.token !== 'string') {
    return null;
  }

  const room = rooms.get(message.room.toUpperCase());
  if (!room) {
    return null;
  }

  let connection;
  if (isTeacherToken(room, message.token)) {
    connection = { socket: socket, room: room, role: 'teacher', studentId: null };
  } else {
    const student = room.students.get(message.token);
    if (!student) {
      return null;
    }
    connection = { socket: socket, room: room, role: 'student', studentId: student.id, student: student };
  }

  if (room.connections.size >= MAX_CONNECTIONS_PER_ROOM) {
    socket.close(4005, 'Too many connections in this room');
    return null;
  }

  room.connections.add(connection);
  room.lastActive = Date.now();
  sendMessage(socket, {
    type: 'welcome',
    role: connection.role,
    pdfVersion: room.pdfVersion,
    settings: room.settings,
    position: room.teacherPosition,
    ink: getInkFor(connection),
    spotlight: getSpotlightFor(connection),
  });
  connection.seesSpotlight = getSpotlightFor(connection) !== null;
  sendRosterToTeachers(room);
  return connection;
}

function isValidPosition(message) {
  if (!Number.isInteger(message.page) || message.page < 1 || message.page > MAX_PAGE_NUMBER) {
    return false;
  }
  if (typeof message.offset !== 'number' || !(message.offset >= 0 && message.offset <= 1)) {
    return false;
  }
  return true;
}

function isValidPoints(points) {
  if (!Array.isArray(points) || points.length < 2 || points.length % 2 !== 0) {
    return false;
  }
  for (const value of points) {
    if (typeof value !== 'number' || !(value >= 0 && value <= MAX_POINT_VALUE)) {
      return false;
    }
  }
  return true;
}

function isValidStroke(stroke) {
  if (stroke === null || typeof stroke !== 'object') {
    return false;
  }
  if (typeof stroke.id !== 'string' || !STROKE_ID_PATTERN.test(stroke.id)) {
    return false;
  }
  if (!Number.isInteger(stroke.page) || stroke.page < 1 || stroke.page > MAX_PAGE_NUMBER) {
    return false;
  }
  return isValidPoints(stroke.points);
}

function findStroke(strokes, id) {
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (strokes[i].id === id) {
      return strokes[i];
    }
  }
  return null;
}

function isForCurrentPdf(room, message) {
  return room.pdfVersion !== 0 && message.pdfVersion === room.pdfVersion;
}

function sendInkMessage(connection, message) {
  if (connection.role === 'teacher') {
    sendToEveryoneElse(connection.room, connection, message);
  } else {
    sendToStudentAndTeachers(connection.room, connection, message);
  }
  if (isSpotlighted(connection)) {
    const messageForClass = Object.assign({}, message);
    messageForClass.layer = 'spotlight';
    sendToSpotlightViewers(connection.room, messageForClass);
  }
}

function handleStroke(connection, message) {
  const room = connection.room;
  if (!isForCurrentPdf(room, message)) {
    return;
  }
  if (isWritingLocked(connection)) {
    refuseLockedInk(connection);
    return;
  }
  if (!isValidStroke(message.stroke)) {
    return;
  }

  const stroke = {
    id: message.stroke.id,
    page: message.stroke.page,
    points: message.stroke.points,
  };
  const layerId = getLayerId(connection);
  if (!room.ink.has(layerId)) {
    room.ink.set(layerId, []);
  }
  const strokes = room.ink.get(layerId);
  const existingStroke = findStroke(strokes, stroke.id);
  if (existingStroke !== null && existingStroke.page !== stroke.page) {
    return;
  }

  const newPoints = stroke.points.length / 2;
  if (!hasRoomForPoints(room, layerId, existingStroke, newPoints)) {
    rejectStroke(connection, layerId, existingStroke, stroke.id);
    return;
  }

  if (existingStroke === null) {
    strokes.push({ id: stroke.id, page: stroke.page, points: stroke.points.slice() });
  } else {
    for (const value of stroke.points) {
      existingStroke.points.push(value);
    }
  }
  changePointCounts(room, layerId, newPoints);
  room.lastActive = Date.now();

  sendInkMessage(connection, { type: 'stroke', layer: layerId, stroke: stroke });
}

function handleErase(connection, message) {
  const room = connection.room;
  if (!isForCurrentPdf(room, message)) {
    return;
  }
  if (isWritingLocked(connection)) {
    refuseLockedInk(connection);
    return;
  }
  if (typeof message.id !== 'string' || !STROKE_ID_PATTERN.test(message.id)) {
    return;
  }

  const layerId = getLayerId(connection);
  const strokes = room.ink.get(layerId);
  if (strokes === undefined) {
    return;
  }
  const stroke = findStroke(strokes, message.id);
  if (stroke === null) {
    return;
  }
  removeStroke(room, layerId, stroke);
  room.lastActive = Date.now();

  sendInkMessage(connection, { type: 'erase', layer: layerId, id: message.id });
}

function handleClear(connection, message) {
  const room = connection.room;
  if (!isForCurrentPdf(room, message)) {
    return;
  }
  if (isWritingLocked(connection)) {
    refuseLockedInk(connection);
    return;
  }

  const layerId = getLayerId(connection);
  if (!room.ink.has(layerId)) {
    return;
  }
  changePointCounts(room, layerId, -getLayerPointCount(room, layerId));
  room.ink.delete(layerId);
  room.inkLayerPoints.delete(layerId);
  room.lastActive = Date.now();

  sendInkMessage(connection, { type: 'clear', layer: layerId });
}

function findStudentToken(room, studentId) {
  for (const [token, student] of room.students) {
    if (student.id === studentId) {
      return token;
    }
  }
  return null;
}

function removeStudent(room, studentId) {
  const token = findStudentToken(room, studentId);
  if (token === null) {
    return;
  }
  room.students.delete(token);
  room.lastActive = Date.now();

  if (room.ink.has(studentId)) {
    changePointCounts(room, studentId, -getLayerPointCount(room, studentId));
    room.ink.delete(studentId);
    room.inkLayerPoints.delete(studentId);
    sendToTeachers(room, { type: 'clear', layer: studentId });
  }

  if (room.spotlight !== null && room.spotlight.studentId === studentId) {
    room.spotlight = null;
    sendSpotlightToEveryone(room);
  }

  for (const other of room.connections) {
    if (other.studentId === studentId) {
      room.connections.delete(other);
      other.socket.close(4007, 'Removed from the room');
    }
  }
  sendRosterToTeachers(room);
}

function handleTeacherMessage(connection, message) {
  const room = connection.room;

  if (message.type === 'settings') {
    const hasFreeScroll = typeof message.freeScroll === 'boolean';
    const hasStudentsCanWrite = typeof message.studentsCanWrite === 'boolean';
    if (!hasFreeScroll && !hasStudentsCanWrite) {
      return;
    }
    if (hasFreeScroll) {
      room.settings.freeScroll = message.freeScroll;
    }
    if (hasStudentsCanWrite) {
      room.settings.studentsCanWrite = message.studentsCanWrite;
      for (const other of room.connections) {
        other.toldWritingLocked = false;
      }
    }
    sendToEveryone(room, { type: 'settings', settings: room.settings });
    return;
  }

  if (message.type === 'position' && isValidPosition(message)) {
    room.teacherPosition = { page: message.page, offset: message.offset };
    sendToStudents(room, { type: 'position', position: room.teacherPosition });
    return;
  }

  if (message.type === 'spotlight') {
    if (typeof message.studentId !== 'string' || typeof message.anonymous !== 'boolean') {
      return;
    }
    if (findStudentById(room, message.studentId) === null) {
      return;
    }
    const current = room.spotlight;
    if (current !== null && current.studentId === message.studentId && current.anonymous === message.anonymous) {
      return;
    }
    if (isRateLimited('spotlight:' + room.code, MAX_SPOTLIGHT_CHANGES, TEN_SECONDS)) {
      return;
    }
    room.spotlight = { studentId: message.studentId, anonymous: message.anonymous };
    sendSpotlightToEveryone(room);
    return;
  }

  if (message.type === 'remove-student' && typeof message.studentId === 'string') {
    removeStudent(room, message.studentId);
    return;
  }

  if (message.type === 'stop-spotlight' && room.spotlight !== null) {
    room.spotlight = null;
    sendSpotlightToEveryone(room);
  }
}

function handleStudentMessage(connection, message) {
  const room = connection.room;
  if (message.type !== 'position' || !isForCurrentPdf(room, message) || !isValidPosition(message)) {
    return;
  }
  const position = { page: message.page, offset: message.offset };
  connection.student.position = position;
  sendToTeachers(room, { type: 'student-position', studentId: connection.studentId, position: position });
  if (isSpotlighted(connection)) {
    sendToSpotlightViewers(room, { type: 'spotlight-position', position: position });
  }
}

function handleMessage(connection, message) {
  if (message === null || typeof message !== 'object') {
    return;
  }
  if (message.type === 'stroke') {
    handleStroke(connection, message);
    return;
  }
  if (message.type === 'erase') {
    handleErase(connection, message);
    return;
  }
  if (message.type === 'clear') {
    handleClear(connection, message);
    return;
  }
  if (connection.role === 'teacher') {
    handleTeacherMessage(connection, message);
  } else {
    handleStudentMessage(connection, message);
  }
}

function handleDisconnect(connection) {
  const room = connection.room;
  room.connections.delete(connection);
  room.lastActive = Date.now();
  sendRosterToTeachers(room);
}

const socketServer = new WebSocketServer({ server: server, path: '/ws', maxPayload: MAX_MESSAGE_SIZE });

socketServer.on('connection', (socket) => {
  let connection = null;
  const socketId = crypto.randomUUID();
  socket.isAlive = true;

  const helloTimer = setTimeout(() => {
    socket.close(4000, 'No hello received');
  }, HELLO_TIMEOUT_MS);

  socket.on('pong', () => {
    socket.isAlive = true;
  });

  socket.on('message', (data) => {
    if (isRateLimited('socket:' + socketId, MAX_MESSAGES_PER_CONNECTION, TEN_SECONDS)) {
      socket.close(4008, 'Too many messages');
      return;
    }

    let message;
    try {
      message = JSON.parse(data);
    } catch (error) {
      socket.close(4000, 'Bad message');
      return;
    }

    if (connection === null) {
      clearTimeout(helloTimer);
      connection = handleHello(socket, message);
      if (connection === null && socket.readyState === socket.OPEN) {
        socket.close(4001, 'Not allowed in this room');
      }
      return;
    }

    handleMessage(connection, message);
  });

  socket.on('close', () => {
    clearTimeout(helloTimer);
    requestCounts.delete('socket:' + socketId);
    if (connection !== null) {
      handleDisconnect(connection);
    }
  });
});

function checkConnectionsAreAlive() {
  for (const socket of socketServer.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}

if (require.main === module) {
  deleteLeftoverUploads();
  const port = process.env.PORT || 3000;
  server.listen(port, () => {
    console.log('Server running at http://localhost:' + port);
  });
  setInterval(removeOldRooms, CLEANUP_EVERY_MS);
  setInterval(checkConnectionsAreAlive, PING_EVERY_MS);
}

module.exports = {
  server,
  rooms,
  cleanName,
  removeOldRooms,
  isRateLimited,
  MAX_STUDENTS,
  MAX_PDF_SIZE,
  MAX_TOTAL_PDF_SIZE,
  MAX_UPLOADS_PER_ROOM,
  MAX_CONNECTIONS_PER_ROOM,
  MAX_MESSAGES_PER_CONNECTION,
  MAX_POINTS_PER_STROKE,
  MAX_POINTS_PER_LAYER,
  MAX_POINTS_PER_ROOM,
  MAX_TOTAL_INK_POINTS,
  inkUsage,
  getPdfPath,
  deleteLeftoverUploads,
  ROOM_IDLE_MS,
};
