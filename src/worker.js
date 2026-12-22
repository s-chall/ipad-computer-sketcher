export { Room } from './room.js';

const ROOM_CODE_PATTERN = /^[A-Za-z0-9]{1,12}$/;
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_CODE_TRIES = 10;

function addSafetyHeaders(response) {
  const headers = new Headers(response.headers);
  let encodeBody = 'automatic';
  if (headers.get('x-pdf-packing') === 'gzip') {
    headers.delete('x-pdf-packing');
    headers.set('content-encoding', 'gzip');
    encodeBody = 'manual';
  }
  const safeResponse = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: headers,
    encodeBody: encodeBody,
  });
  safeResponse.headers.set('x-content-type-options', 'nosniff');
  safeResponse.headers.set('referrer-policy', 'no-referrer');
  safeResponse.headers.set('content-security-policy', "frame-ancestors 'none'");
  return safeResponse;
}

function notFound() {
  return Response.json({ error: 'Not found' }, { status: 404 });
}

async function sendPage(request, env, fileName) {
  const pageUrl = new URL('/' + fileName, request.url);
  const page = await env.ASSETS.fetch(new Request(pageUrl, request));
  const response = new Response(page.body, page);
  response.headers.set('cache-control', 'no-cache');
  return response;
}

function sendToRoom(request, env, code) {
  const roomId = env.ROOMS.idFromName(code.toUpperCase());
  const room = env.ROOMS.get(roomId);
  return room.fetch(request);
}

function makeRoomCode() {
  const numbers = new Uint32Array(CODE_LENGTH);
  crypto.getRandomValues(numbers);
  let code = '';
  for (const number of numbers) {
    code = code + CODE_LETTERS[number % CODE_LETTERS.length];
  }
  return code;
}

async function handleCreateRoom(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const limit = await env.CREATE_LIMITER.limit({ key: ip });
  if (!limit.success) {
    return Response.json({ error: 'Too many rooms created, try again later' }, { status: 429 });
  }

  for (let i = 0; i < MAX_CODE_TRIES; i++) {
    const code = makeRoomCode();
    const createUrl = new URL('/create', request.url);
    const createRequest = new Request(createUrl, {
      method: 'POST',
      body: JSON.stringify({ code: code }),
    });
    const response = await sendToRoom(createRequest, env, code);
    if (response.status !== 409) {
      return response;
    }
  }
  return Response.json({ error: 'Server is busy, try again' }, { status: 503 });
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method;

  if (method === 'GET' && pathname === '/') {
    return sendPage(request, env, 'teacher.html');
  }
  if (method === 'GET' && pathname === '/join') {
    return sendPage(request, env, 'student.html');
  }
  if (method === 'GET' && /^\/j\/[A-Za-z0-9]+$/.test(pathname)) {
    return sendPage(request, env, 'student.html');
  }

  if (method === 'POST' && pathname === '/api/rooms') {
    return handleCreateRoom(request, env);
  }

  if (pathname === '/ws') {
    const code = url.searchParams.get('room') || '';
    if (!ROOM_CODE_PATTERN.test(code)) {
      return notFound();
    }
    return sendToRoom(request, env, code);
  }

  const parts = pathname.split('/');
  const isRoomUrl = parts[1] === 'api' && parts[2] === 'rooms' && parts.length >= 4 && parts.length <= 5;
  if (isRoomUrl && ROOM_CODE_PATTERN.test(parts[3])) {
    const isLookup = method === 'GET' && parts.length === 4;
    if (isLookup) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const limit = await env.LOOKUP_LIMITER.limit({ key: ip });
      if (!limit.success) {
        return Response.json({ error: 'Too many tries, wait a minute' }, { status: 429 });
      }
    }
    return sendToRoom(request, env, parts[3]);
  }

  return notFound();
}

export default {
  async fetch(request, env) {
    const response = await handleRequest(request, env);
    if (response.webSocket) {
      return response;
    }
    return addSafetyHeaders(response);
  },
};
