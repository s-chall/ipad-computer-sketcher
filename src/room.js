import { DurableObject } from 'cloudflare:workers';
import QRCode from 'qrcode';
import { isValidStrokeId, isValidPosition, isValidStroke, findStroke } from './checks.js';

const MAX_NAME_LENGTH = 40;
const MAX_STUDENTS = 200;
const MAX_BODY_SIZE = 1024;
const ONE_MINUTE = 60 * 1000;
const ONE_HOUR = 60 * ONE_MINUTE;
const TEN_SECONDS = 10 * 1000;
const TEN_MINUTES = 10 * ONE_MINUTE;
const MAX_PDF_SIZE = 25 * 1024 * 1024;
const MAX_UPLOADS_PER_ROOM = 20;
const PDF_CHUNK_SIZE = 1024 * 1024;
const MAX_CONNECTIONS_PER_ROOM = 400;
const MAX_MESSAGES_PER_CONNECTION = 300;
const MAX_SPOTLIGHT_CHANGES = 10;
const MAX_MESSAGE_SIZE = 16 * 1024;
const HELLO_TIMEOUT_MS = 5 * 1000;
const MAX_POINTS_PER_STROKE = 2000;
const MAX_POINTS_PER_LAYER = 100000;
const MAX_POINTS_PER_ROOM = 1000000;
const ROOM_IDLE_MS = 12 * ONE_HOUR;
const SAVE_DELAY_MS = 5 * 1000;

function sendJson(status, data) {
  return Response.json(data, { status: status });
}

function makeToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let text = '';
  for (const byte of bytes) {
    text = text + String.fromCharCode(byte);
  }
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_');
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

function getBearerToken(request) {
  const header = request.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    return '';
  }
  return header.slice('Bearer '.length);
}

function getClientIp(request) {
  return request.headers.get('cf-connecting-ip') || 'unknown';
}

function looksLikePdf(fileBytes) {
  const marker = [37, 80, 68, 70, 45];
  const searchEnd = Math.min(fileBytes.length, 1024) - marker.length;
  for (let start = 0; start <= searchEnd; start++) {
    let matches = true;
    for (let i = 0; i < marker.length; i++) {
      if (fileBytes[start + i] !== marker[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return true;
    }
  }
  return false;
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_SIZE) {
    throw new Error('Body too large');
  }
  return JSON.parse(text);
}

function sendText(socket, text) {
  try {
    socket.send(text);
  } catch (error) {
    return;
  }
}

function sendMessage(socket, message) {
  sendText(socket, JSON.stringify(message));
}

function closeSocket(socket, code, reason) {
  try {
    socket.close(code, reason);
  } catch (error) {
    return;
  }
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null;
    this.students = new Map();
    this.ink = new Map();
    this.inkLayerPoints = new Map();
    this.inkPointCount = 0;
    this.changedStrokes = new Map();
    this.saveTimer = null;
    this.requestCounts = new Map();

    this.makeTables();

    ctx.blockConcurrencyWhile(async () => {
      this.room = (await ctx.storage.get('room')) || null;
      const savedStudents = (await ctx.storage.get('students')) || [];
      for (const [token, student] of savedStudents) {
        this.students.set(token, student);
      }
      this.loadInk();
    });
  }

  makeTables() {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS pdf_chunks (position INTEGER PRIMARY KEY, data BLOB)');
    sql.exec('CREATE TABLE IF NOT EXISTS ink_strokes (layer TEXT, id TEXT, page INTEGER, points TEXT, PRIMARY KEY (layer, id))');
  }

  async saveRoom() {
    await this.ctx.storage.put('room', this.room);
  }

  async saveStudents() {
    await this.ctx.storage.put('students', Array.from(this.students.entries()));
  }

  saveSoon() {
    if (this.saveTimer !== null) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveEverything();
    }, SAVE_DELAY_MS);
  }

  saveEverything() {
    if (this.room === null) {
      return;
    }
    this.ctx.storage.put('room', this.room);
    this.ctx.storage.put('students', Array.from(this.students.entries()));
    this.saveChangedStrokes();
  }

  saveChangedStrokes() {
    const sql = this.ctx.storage.sql;
    for (const change of this.changedStrokes.values()) {
      let stroke = null;
      if (this.ink.has(change.layer)) {
        stroke = findStroke(this.ink.get(change.layer), change.id);
      }
      if (stroke === null) {
        sql.exec('DELETE FROM ink_strokes WHERE layer = ? AND id = ?', change.layer, change.id);
      } else {
        sql.exec(
          'INSERT INTO ink_strokes (layer, id, page, points) VALUES (?, ?, ?, ?) ' +
            'ON CONFLICT (layer, id) DO UPDATE SET points = excluded.points',
          change.layer,
          change.id,
          stroke.page,
          JSON.stringify(stroke.points),
        );
      }
    }
    this.changedStrokes.clear();
  }

  markStrokeChanged(layerId, id) {
    this.changedStrokes.set(layerId + ' ' + id, { layer: layerId, id: id });
    this.saveSoon();
  }

  loadInk() {
    const rows = this.ctx.storage.sql.exec('SELECT layer, id, page, points FROM ink_strokes ORDER BY rowid');
    for (const row of rows) {
      if (!this.ink.has(row.layer)) {
        this.ink.set(row.layer, []);
      }
      const points = JSON.parse(row.points);
      this.ink.get(row.layer).push({ id: row.id, page: row.page, points: points });
      this.changePointCounts(row.layer, points.length / 2);
    }
  }

  forgetLayer(layerId) {
    this.changePointCounts(layerId, -this.getLayerPointCount(layerId));
    this.ink.delete(layerId);
    this.inkLayerPoints.delete(layerId);
    this.ctx.storage.sql.exec('DELETE FROM ink_strokes WHERE layer = ?', layerId);
  }

  forgetRoomInk() {
    this.ink = new Map();
    this.inkLayerPoints = new Map();
    this.inkPointCount = 0;
    this.changedStrokes.clear();
    this.ctx.storage.sql.exec('DELETE FROM ink_strokes');
  }

  savePdf(fileBytes) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM pdf_chunks');
      let position = 0;
      for (let start = 0; start < fileBytes.length; start = start + PDF_CHUNK_SIZE) {
        const chunk = fileBytes.slice(start, start + PDF_CHUNK_SIZE);
        sql.exec('INSERT INTO pdf_chunks (position, data) VALUES (?, ?)', position, chunk);
        position = position + 1;
      }
    });
  }

  loadPdf() {
    const rows = this.ctx.storage.sql.exec('SELECT data FROM pdf_chunks ORDER BY position');
    const chunks = [];
    for (const row of rows) {
      chunks.push(row.data);
    }
    return new Blob(chunks, { type: 'application/pdf' });
  }

  isInRoom(token) {
    if (this.isTeacherToken(token)) {
      return true;
    }
    return this.students.has(token);
  }

  isRateLimited(key, maxRequests, windowMs) {
    const now = Date.now();
    let count = this.requestCounts.get(key);

    if (count === undefined || count.resetAt <= now) {
      count = { total: 0, resetAt: now + windowMs };
      this.requestCounts.set(key, count);
    }

    count.total = count.total + 1;
    return count.total > maxRequests;
  }

  isTeacherToken(token) {
    const encoder = new TextEncoder();
    const given = encoder.encode(token);
    const real = encoder.encode(this.room.teacherToken);
    if (given.length !== real.length) {
      return false;
    }
    return crypto.subtle.timingSafeEqual(given, real);
  }

  isNameTaken(name) {
    for (const student of this.students.values()) {
      if (student.name.toLowerCase() === name.toLowerCase()) {
        return true;
      }
    }
    return false;
  }

  findStudentById(studentId) {
    for (const student of this.students.values()) {
      if (student.id === studentId) {
        return student;
      }
    }
    return null;
  }

  findStudentToken(studentId) {
    for (const [token, student] of this.students) {
      if (student.id === studentId) {
        return token;
      }
    }
    return null;
  }

  getJoinUrl(request) {
    let siteUrl = this.env.PUBLIC_URL;
    if (!siteUrl) {
      siteUrl = new URL(request.url).origin;
    }
    if (siteUrl.endsWith('/')) {
      siteUrl = siteUrl.slice(0, -1);
    }
    return siteUrl + '/j/' + this.room.code;
  }

  getConnections() {
    const connections = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      const details = socket.deserializeAttachment();
      if (!details || details.role === null) {
        continue;
      }
      connections.push(Object.assign({ socket: socket }, details));
    }
    return connections;
  }

  closeSilentSockets() {
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      const details = socket.deserializeAttachment();
      if (details && details.role === null && now - details.openedAt > HELLO_TIMEOUT_MS) {
        closeSocket(socket, 4000, 'No hello received');
      }
    }
  }

  saveConnection(connection) {
    connection.socket.serializeAttachment({
      socketId: connection.socketId,
      role: connection.role,
      studentId: connection.studentId,
      toldWritingLocked: connection.toldWritingLocked,
      seesSpotlight: connection.seesSpotlight,
    });
  }

  isTeacherConnected() {
    for (const connection of this.getConnections()) {
      if (connection.role === 'teacher') {
        return true;
      }
    }
    return false;
  }

  isStudentOnline(studentId, connections) {
    for (const connection of connections) {
      if (connection.studentId === studentId) {
        return true;
      }
    }
    return false;
  }

  getRoster() {
    const connections = this.getConnections();
    const roster = [];
    for (const student of this.students.values()) {
      roster.push({
        id: student.id,
        name: student.name,
        joinedAt: student.joinedAt,
        online: this.isStudentOnline(student.id, connections),
        position: student.position,
      });
    }
    return roster;
  }

  sendToEveryone(message) {
    for (const connection of this.getConnections()) {
      sendMessage(connection.socket, message);
    }
  }

  sendToStudents(message) {
    for (const connection of this.getConnections()) {
      if (connection.role === 'student') {
        sendMessage(connection.socket, message);
      }
    }
  }

  sendToTeachers(message) {
    for (const connection of this.getConnections()) {
      if (connection.role === 'teacher') {
        sendMessage(connection.socket, message);
      }
    }
  }

  sendToEveryoneElse(sender, message) {
    for (const connection of this.getConnections()) {
      if (connection.socketId !== sender.socketId) {
        sendMessage(connection.socket, message);
      }
    }
  }

  sendToStudentAndTeachers(sender, message) {
    for (const connection of this.getConnections()) {
      if (connection.socketId === sender.socketId) {
        continue;
      }
      const isTeacher = connection.role === 'teacher';
      const isSameStudent = connection.studentId === sender.studentId;
      if (isTeacher || isSameStudent) {
        sendMessage(connection.socket, message);
      }
    }
  }

  sendRosterToTeachers() {
    this.sendToTeachers({ type: 'roster', students: this.getRoster() });
  }

  getLayerPointCount(layerId) {
    if (!this.inkLayerPoints.has(layerId)) {
      return 0;
    }
    return this.inkLayerPoints.get(layerId);
  }

  changePointCounts(layerId, change) {
    this.inkLayerPoints.set(layerId, this.getLayerPointCount(layerId) + change);
    this.inkPointCount = this.inkPointCount + change;
  }

  hasRoomForPoints(layerId, existingStroke, newPoints) {
    let strokePoints = 0;
    if (existingStroke !== null) {
      strokePoints = existingStroke.points.length / 2;
    }
    if (strokePoints + newPoints > MAX_POINTS_PER_STROKE) {
      return false;
    }
    if (this.getLayerPointCount(layerId) + newPoints > MAX_POINTS_PER_LAYER) {
      return false;
    }
    if (this.inkPointCount + newPoints > MAX_POINTS_PER_ROOM) {
      return false;
    }
    return true;
  }

  removeStroke(layerId, stroke) {
    const strokes = this.ink.get(layerId);
    strokes.splice(strokes.indexOf(stroke), 1);
    this.changePointCounts(layerId, -stroke.points.length / 2);
    this.markStrokeChanged(layerId, stroke.id);
  }

  rejectStroke(connection, layerId, existingStroke, id) {
    if (existingStroke !== null) {
      this.removeStroke(layerId, existingStroke);
      this.sendInkMessage(connection, { type: 'erase', layer: layerId, id: id });
    }
    sendMessage(connection.socket, { type: 'ink-full', id: id });
  }

  isWritingLocked(connection) {
    return connection.role === 'student' && !this.room.settings.studentsCanWrite;
  }

  refuseLockedInk(connection) {
    if (connection.toldWritingLocked) {
      return;
    }
    connection.toldWritingLocked = true;
    this.saveConnection(connection);
    let ink = [];
    if (this.ink.has(connection.studentId)) {
      ink = this.ink.get(connection.studentId);
    }
    sendMessage(connection.socket, { type: 'ink-locked', ink: ink });
  }

  isSpotlighted(connection) {
    const spotlight = this.room.spotlight;
    return spotlight !== null && connection.studentId === spotlight.studentId;
  }

  getSpotlightFor(connection) {
    const spotlight = this.room.spotlight;
    if (spotlight === null) {
      return null;
    }
    if (connection.role === 'teacher') {
      return { studentId: spotlight.studentId, anonymous: spotlight.anonymous };
    }
    if (this.isSpotlighted(connection)) {
      return null;
    }

    const student = this.findStudentById(spotlight.studentId);
    let name = null;
    if (!spotlight.anonymous) {
      name = student.name;
    }
    let ink = [];
    if (this.ink.has(spotlight.studentId)) {
      ink = this.ink.get(spotlight.studentId);
    }
    return { name: name, position: student.position, ink: ink };
  }

  sendSpotlightToEveryone() {
    let viewerText = null;
    for (const connection of this.getConnections()) {
      const isViewer = connection.role === 'student' && this.room.spotlight !== null && !this.isSpotlighted(connection);
      if (isViewer) {
        if (viewerText === null) {
          viewerText = JSON.stringify({ type: 'spotlight', spotlight: this.getSpotlightFor(connection) });
        }
        sendText(connection.socket, viewerText);
      } else if (connection.role === 'teacher' || connection.seesSpotlight) {
        sendMessage(connection.socket, { type: 'spotlight', spotlight: this.getSpotlightFor(connection) });
      }
      if (connection.seesSpotlight !== isViewer) {
        connection.seesSpotlight = isViewer;
        this.saveConnection(connection);
      }
    }
  }

  sendToSpotlightViewers(message) {
    for (const connection of this.getConnections()) {
      const isViewer = connection.role === 'student' && connection.studentId !== this.room.spotlight.studentId;
      if (isViewer) {
        sendMessage(connection.socket, message);
      }
    }
  }

  getLayerId(connection) {
    if (connection.role === 'teacher') {
      return 'teacher';
    }
    return connection.studentId;
  }

  getInkFor(connection) {
    const ink = {};
    for (const [layerId, strokes] of this.ink) {
      const isTeacherLayer = layerId === 'teacher';
      const isOwnLayer = layerId === connection.studentId;
      if (connection.role === 'teacher' || isTeacherLayer || isOwnLayer) {
        ink[layerId] = strokes;
      }
    }
    return ink;
  }

  isForCurrentPdf(message) {
    return this.room.pdfVersion !== 0 && message.pdfVersion === this.room.pdfVersion;
  }

  sendInkMessage(connection, message) {
    if (connection.role === 'teacher') {
      this.sendToEveryoneElse(connection, message);
    } else {
      this.sendToStudentAndTeachers(connection, message);
    }
    if (this.isSpotlighted(connection)) {
      const messageForClass = Object.assign({}, message);
      messageForClass.layer = 'spotlight';
      this.sendToSpotlightViewers(messageForClass);
    }
  }

  touch() {
    this.room.lastActive = Date.now();
    this.saveSoon();
  }

  handleHello(socket, details, message) {
    if (message === null || typeof message !== 'object' || message.type !== 'hello') {
      return false;
    }
    if (typeof message.token !== 'string') {
      return false;
    }

    if (this.isTeacherToken(message.token)) {
      details.role = 'teacher';
      details.studentId = null;
    } else {
      const student = this.students.get(message.token);
      if (!student) {
        return false;
      }
      details.role = 'student';
      details.studentId = student.id;
    }

    if (this.getConnections().length >= MAX_CONNECTIONS_PER_ROOM) {
      closeSocket(socket, 4005, 'Too many connections in this room');
      return true;
    }

    const connection = Object.assign({ socket: socket }, details);
    connection.seesSpotlight = this.getSpotlightFor(connection) !== null;
    this.saveConnection(connection);
    this.touch();

    sendMessage(socket, {
      type: 'welcome',
      role: connection.role,
      pdfVersion: this.room.pdfVersion,
      settings: this.room.settings,
      position: this.room.teacherPosition,
      ink: this.getInkFor(connection),
      spotlight: this.getSpotlightFor(connection),
    });
    this.sendRosterToTeachers();
    return true;
  }

  handleStroke(connection, message) {
    if (!this.isForCurrentPdf(message)) {
      return;
    }
    if (this.isWritingLocked(connection)) {
      this.refuseLockedInk(connection);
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
    const layerId = this.getLayerId(connection);
    if (!this.ink.has(layerId)) {
      this.ink.set(layerId, []);
    }
    const strokes = this.ink.get(layerId);
    const existingStroke = findStroke(strokes, stroke.id);
    if (existingStroke !== null && existingStroke.page !== stroke.page) {
      return;
    }

    const newPoints = stroke.points.length / 2;
    if (!this.hasRoomForPoints(layerId, existingStroke, newPoints)) {
      this.rejectStroke(connection, layerId, existingStroke, stroke.id);
      return;
    }

    if (existingStroke === null) {
      strokes.push({ id: stroke.id, page: stroke.page, points: stroke.points.slice() });
    } else {
      for (const value of stroke.points) {
        existingStroke.points.push(value);
      }
    }
    this.changePointCounts(layerId, newPoints);
    this.markStrokeChanged(layerId, stroke.id);
    this.touch();

    this.sendInkMessage(connection, { type: 'stroke', layer: layerId, stroke: stroke });
  }

  handleErase(connection, message) {
    if (!this.isForCurrentPdf(message)) {
      return;
    }
    if (this.isWritingLocked(connection)) {
      this.refuseLockedInk(connection);
      return;
    }
    if (!isValidStrokeId(message.id)) {
      return;
    }

    const layerId = this.getLayerId(connection);
    const strokes = this.ink.get(layerId);
    if (strokes === undefined) {
      return;
    }
    const stroke = findStroke(strokes, message.id);
    if (stroke === null) {
      return;
    }
    this.removeStroke(layerId, stroke);
    this.touch();

    this.sendInkMessage(connection, { type: 'erase', layer: layerId, id: message.id });
  }

  handleClear(connection, message) {
    if (!this.isForCurrentPdf(message)) {
      return;
    }
    if (this.isWritingLocked(connection)) {
      this.refuseLockedInk(connection);
      return;
    }

    const layerId = this.getLayerId(connection);
    if (!this.ink.has(layerId)) {
      return;
    }
    this.forgetLayer(layerId);
    this.touch();

    this.sendInkMessage(connection, { type: 'clear', layer: layerId });
  }

  removeStudent(studentId) {
    const token = this.findStudentToken(studentId);
    if (token === null) {
      return;
    }
    this.students.delete(token);
    this.touch();

    if (this.ink.has(studentId)) {
      this.forgetLayer(studentId);
      this.sendToTeachers({ type: 'clear', layer: studentId });
    }

    if (this.room.spotlight !== null && this.room.spotlight.studentId === studentId) {
      this.room.spotlight = null;
      this.sendSpotlightToEveryone();
    }

    for (const other of this.getConnections()) {
      if (other.studentId === studentId) {
        closeSocket(other.socket, 4007, 'Removed from the room');
      }
    }
    this.sendRosterToTeachers();
  }

  handleTeacherMessage(connection, message) {
    if (message.type === 'settings') {
      const hasFreeScroll = typeof message.freeScroll === 'boolean';
      const hasStudentsCanWrite = typeof message.studentsCanWrite === 'boolean';
      if (!hasFreeScroll && !hasStudentsCanWrite) {
        return;
      }
      if (hasFreeScroll) {
        this.room.settings.freeScroll = message.freeScroll;
      }
      if (hasStudentsCanWrite) {
        this.room.settings.studentsCanWrite = message.studentsCanWrite;
        for (const other of this.getConnections()) {
          if (other.toldWritingLocked) {
            other.toldWritingLocked = false;
            this.saveConnection(other);
          }
        }
      }
      this.touch();
      this.sendToEveryone({ type: 'settings', settings: this.room.settings });
      return;
    }

    if (message.type === 'position' && isValidPosition(message)) {
      this.room.teacherPosition = { page: message.page, offset: message.offset };
      this.touch();
      this.sendToStudents({ type: 'position', position: this.room.teacherPosition });
      return;
    }

    if (message.type === 'spotlight') {
      if (typeof message.studentId !== 'string' || typeof message.anonymous !== 'boolean') {
        return;
      }
      if (this.findStudentById(message.studentId) === null) {
        return;
      }
      const current = this.room.spotlight;
      if (current !== null && current.studentId === message.studentId && current.anonymous === message.anonymous) {
        return;
      }
      if (this.isRateLimited('spotlight', MAX_SPOTLIGHT_CHANGES, TEN_SECONDS)) {
        return;
      }
      this.room.spotlight = { studentId: message.studentId, anonymous: message.anonymous };
      this.touch();
      this.sendSpotlightToEveryone();
      return;
    }

    if (message.type === 'remove-student' && typeof message.studentId === 'string') {
      this.removeStudent(message.studentId);
      return;
    }

    if (message.type === 'stop-spotlight' && this.room.spotlight !== null) {
      this.room.spotlight = null;
      this.touch();
      this.sendSpotlightToEveryone();
    }
  }

  handleStudentMessage(connection, message) {
    if (message.type !== 'position' || !this.isForCurrentPdf(message) || !isValidPosition(message)) {
      return;
    }
    const student = this.findStudentById(connection.studentId);
    if (student === null) {
      return;
    }
    const position = { page: message.page, offset: message.offset };
    student.position = position;
    this.saveSoon();
    this.sendToTeachers({ type: 'student-position', studentId: connection.studentId, position: position });
    if (this.isSpotlighted(connection)) {
      this.sendToSpotlightViewers({ type: 'spotlight-position', position: position });
    }
  }

  handleMessage(connection, message) {
    if (message === null || typeof message !== 'object') {
      return;
    }
    if (message.type === 'stroke') {
      this.handleStroke(connection, message);
      return;
    }
    if (message.type === 'erase') {
      this.handleErase(connection, message);
      return;
    }
    if (message.type === 'clear') {
      this.handleClear(connection, message);
      return;
    }
    if (connection.role === 'teacher') {
      this.handleTeacherMessage(connection, message);
    } else {
      this.handleStudentMessage(connection, message);
    }
  }

  async webSocketMessage(socket, data) {
    if (typeof data !== 'string' || data.length > MAX_MESSAGE_SIZE) {
      closeSocket(socket, 1009, 'Message too big');
      return;
    }

    const details = socket.deserializeAttachment();
    if (this.room === null) {
      closeSocket(socket, 4004, 'Room closed');
      return;
    }
    if (this.isRateLimited('socket:' + details.socketId, MAX_MESSAGES_PER_CONNECTION, TEN_SECONDS)) {
      closeSocket(socket, 4008, 'Too many messages');
      return;
    }

    let message;
    try {
      message = JSON.parse(data);
    } catch (error) {
      closeSocket(socket, 4000, 'Bad message');
      return;
    }

    if (details.role === null) {
      const allowed = this.handleHello(socket, details, message);
      if (!allowed) {
        closeSocket(socket, 4001, 'Not allowed in this room');
      }
      return;
    }

    if (details.role === 'student' && this.findStudentById(details.studentId) === null) {
      closeSocket(socket, 4007, 'Removed from the room');
      return;
    }

    const connection = Object.assign({ socket: socket }, details);
    this.handleMessage(connection, message);
  }

  async webSocketClose(socket) {
    closeSocket(socket, 1000, 'Closed');
    this.handleDisconnect(socket);
  }

  async webSocketError(socket) {
    this.handleDisconnect(socket);
  }

  handleDisconnect(socket) {
    const details = socket.deserializeAttachment();
    if (!details) {
      return;
    }
    this.requestCounts.delete('socket:' + details.socketId);
    if (details.role === null || this.room === null) {
      return;
    }
    this.touch();
    this.sendRosterToTeachers();
  }

  handleSocket(request) {
    if (request.headers.get('upgrade') !== 'websocket') {
      return sendJson(426, { error: 'Expected a WebSocket' });
    }

    this.closeSilentSockets();

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      socketId: crypto.randomUUID(),
      role: null,
      studentId: null,
      toldWritingLocked: false,
      seesSpotlight: false,
      openedAt: Date.now(),
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    if (this.room === null) {
      return;
    }

    this.closeSilentSockets();

    const now = Date.now();
    const idleTime = now - this.room.lastActive;
    if (this.isTeacherConnected() || idleTime < ROOM_IDLE_MS) {
      const nextCheck = Math.max(this.room.lastActive + ROOM_IDLE_MS, now + TEN_MINUTES);
      await this.ctx.storage.setAlarm(nextCheck);
      return;
    }

    for (const socket of this.ctx.getWebSockets()) {
      closeSocket(socket, 4004, 'Room closed');
    }
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.room = null;
    this.students = new Map();
    this.ink = new Map();
    this.inkLayerPoints = new Map();
    this.inkPointCount = 0;
    this.changedStrokes.clear();
    await this.ctx.storage.deleteAll();
    this.makeTables();
  }

  async handleCreate(request) {
    if (this.room !== null) {
      return sendJson(409, { error: 'Room code taken' });
    }

    const body = await request.json();
    const now = Date.now();
    this.room = {
      code: body.code,
      teacherToken: makeToken(),
      createdAt: now,
      lastActive: now,
      pdfVersion: 0,
      pdfSize: 0,
      settings: { freeScroll: true, studentsCanWrite: true },
      teacherPosition: { page: 1, offset: 0 },
      spotlight: null,
    };
    await this.saveRoom();
    await this.ctx.storage.setAlarm(now + ROOM_IDLE_MS);

    return sendJson(201, {
      code: this.room.code,
      teacherToken: this.room.teacherToken,
      joinUrl: this.getJoinUrl(request),
    });
  }

  async handleQrCode(request) {
    const svg = await QRCode.toString(this.getJoinUrl(request), { type: 'svg', margin: 2 });
    return new Response(svg, { headers: { 'content-type': 'image/svg+xml' } });
  }

  async handleJoin(request) {
    if (this.isRateLimited('join:' + getClientIp(request), 300, ONE_MINUTE)) {
      return sendJson(429, { error: 'Too many requests, try again shortly' });
    }
    if (this.students.size >= MAX_STUDENTS) {
      return sendJson(403, { error: 'This room is full' });
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      return sendJson(400, { error: 'Bad request' });
    }
    if (body === null || typeof body !== 'object') {
      return sendJson(400, { error: 'Bad request' });
    }

    const name = cleanName(body.name);
    if (name === null) {
      return sendJson(400, { error: 'Name must be 1-' + MAX_NAME_LENGTH + ' characters' });
    }
    if (this.isNameTaken(name)) {
      return sendJson(409, { error: 'That name is already in this room' });
    }

    const student = {
      id: crypto.randomUUID(),
      name: name,
      joinedAt: Date.now(),
      position: null,
    };
    const studentToken = makeToken();
    this.students.set(studentToken, student);
    this.room.lastActive = Date.now();
    await this.saveStudents();
    await this.saveRoom();
    this.sendRosterToTeachers();

    return sendJson(201, {
      id: student.id,
      name: student.name,
      joinedAt: student.joinedAt,
      studentToken: studentToken,
    });
  }

  async handleWhoAmI(request) {
    const student = this.students.get(getBearerToken(request));
    if (!student) {
      return sendJson(401, { error: 'Not in this room' });
    }
    this.touch();
    return sendJson(200, { id: student.id, name: student.name, joinedAt: student.joinedAt });
  }

  async handleUploadPdf(request) {
    if (!this.isTeacherToken(getBearerToken(request))) {
      return sendJson(401, { error: 'Teacher only' });
    }
    if (this.isRateLimited('upload', MAX_UPLOADS_PER_ROOM, TEN_MINUTES)) {
      return sendJson(429, { error: 'Too many uploads, wait a few minutes' });
    }

    const tooLargeMessage = { error: 'PDF must be under ' + MAX_PDF_SIZE / (1024 * 1024) + ' MB' };
    const declaredSize = Number(request.headers.get('content-length'));
    if (declaredSize > MAX_PDF_SIZE) {
      return sendJson(413, tooLargeMessage);
    }

    const fileBytes = new Uint8Array(await request.arrayBuffer());
    if (fileBytes.length > MAX_PDF_SIZE) {
      return sendJson(413, tooLargeMessage);
    }
    if (!looksLikePdf(fileBytes)) {
      return sendJson(400, { error: 'That file is not a PDF' });
    }

    this.savePdf(fileBytes);
    this.forgetRoomInk();
    this.room.pdfVersion = this.room.pdfVersion + 1;
    this.room.pdfSize = fileBytes.length;
    this.room.lastActive = Date.now();
    this.room.teacherPosition = { page: 1, offset: 0 };
    const hadSpotlight = this.room.spotlight !== null;
    this.room.spotlight = null;
    for (const student of this.students.values()) {
      student.position = null;
    }
    await this.saveRoom();
    await this.saveStudents();

    this.sendToEveryone({ type: 'pdf', version: this.room.pdfVersion });
    this.sendToStudents({ type: 'position', position: this.room.teacherPosition });
    if (hadSpotlight) {
      this.sendSpotlightToEveryone();
    }

    return sendJson(201, { version: this.room.pdfVersion, size: this.room.pdfSize });
  }

  handleDownloadPdf(request) {
    if (!this.isInRoom(getBearerToken(request))) {
      return sendJson(401, { error: 'Join the room first' });
    }
    if (this.room.pdfVersion === 0) {
      return sendJson(404, { error: 'No PDF uploaded yet' });
    }

    return new Response(this.loadPdf(), {
      headers: {
        'content-type': 'application/pdf',
        'cache-control': 'private, no-store',
        'x-pdf-version': String(this.room.pdfVersion),
      },
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const method = request.method;

    if (method === 'POST' && url.pathname === '/create') {
      return this.handleCreate(request);
    }

    if (this.room === null) {
      return sendJson(404, { error: 'Room not found' });
    }

    if (url.pathname === '/ws') {
      return this.handleSocket(request);
    }

    const parts = url.pathname.split('/');
    const action = parts[4] || '';

    if (method === 'GET' && action === '') {
      return sendJson(200, { code: this.room.code });
    }
    if (method === 'GET' && action === 'qr.svg') {
      return this.handleQrCode(request);
    }
    if (method === 'POST' && action === 'join') {
      return this.handleJoin(request);
    }
    if (method === 'GET' && action === 'pdf') {
      return this.handleDownloadPdf(request);
    }
    if (method === 'POST' && action === 'pdf') {
      return this.handleUploadPdf(request);
    }
    if (method === 'GET' && action === 'me') {
      return this.handleWhoAmI(request);
    }

    return sendJson(404, { error: 'Not found' });
  }
}
