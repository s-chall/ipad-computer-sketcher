const PEN_WIDTH = 0.003;
const TEACHER_COLOR = '#D5281B';
const STUDENT_COLOR = '#1F55D0';
const SEND_EVERY_MS = 50;
const MAX_NUMBERS_PER_STROKE = 2000 * 2;
const MAX_NUMBERS_PER_QUEUED_MESSAGE = 1000;
const MAX_QUEUED_MESSAGES = 200;

let myLayer = null;
let visibleLayers = null;
let sendToServer = null;
let strokesByPage = new Map();
let strokeCount = 0;
let queuedMessages = [];
let changeListener = null;
let drawingAllowed = true;
const inkCanvases = new Map();

export function setDrawingAllowed(allowed) {
  drawingAllowed = allowed;
}

export function replaceMyInk(strokes) {
  replaceLayer(myLayer, strokes);
}

export function replaceLayer(layer, strokes) {
  removeLayer(layer);
  for (const stroke of strokes) {
    saveStroke(layer, stroke);
  }
  redrawAllPages();
  tellListener(layer);
}

export function setChangeListener(listener) {
  changeListener = listener;
}

function tellListener(layer) {
  if (changeListener !== null) {
    changeListener(layer);
  }
}

export function drawLayerOnCanvas(canvas, layer, pageNumber) {
  const context = canvas.getContext('2d');
  for (const stroke of getStrokes(pageNumber)) {
    if (stroke.layer === layer) {
      drawSegment(context, canvas, stroke, 0);
    }
  }
}

function canMergeIntoLastMessage(message) {
  if (queuedMessages.length === 0 || message.type !== 'stroke') {
    return false;
  }
  const lastMessage = queuedMessages[queuedMessages.length - 1];
  if (lastMessage.type !== 'stroke' || lastMessage.stroke.id !== message.stroke.id) {
    return false;
  }
  const totalNumbers = lastMessage.stroke.points.length + message.stroke.points.length;
  return totalNumbers <= MAX_NUMBERS_PER_QUEUED_MESSAGE;
}

function queueMessage(message) {
  if (canMergeIntoLastMessage(message)) {
    const lastMessage = queuedMessages[queuedMessages.length - 1];
    for (const value of message.stroke.points) {
      lastMessage.stroke.points.push(value);
    }
    return;
  }
  if (queuedMessages.length < MAX_QUEUED_MESSAGES) {
    queuedMessages.push(message);
  }
}

function sendOrQueue(message) {
  if (sendToServer === null) {
    return;
  }
  const sent = sendToServer(message);
  if (!sent) {
    queueMessage(message);
  }
}

function applyMyMessage(message) {
  if (message.type === 'stroke') {
    addStroke(myLayer, message.stroke);
  }
  if (message.type === 'erase') {
    removeStroke(myLayer, message.id);
  }
  if (message.type === 'clear') {
    removeLayer(myLayer);
  }
}

function sendQueuedMessages(pdfVersion) {
  const waitingMessages = queuedMessages;
  queuedMessages = [];
  for (const message of waitingMessages) {
    if (message.pdfVersion === pdfVersion) {
      applyMyMessage(message);
      sendOrQueue(message);
    }
  }
}

export function setUp(layer, onlyShowLayers, messageSender) {
  myLayer = layer;
  visibleLayers = onlyShowLayers;
  sendToServer = messageSender;
}

export function showLayers(layers) {
  visibleLayers = layers;
  redrawAllPages();
}

function isVisible(stroke) {
  if (visibleLayers === null) {
    return true;
  }
  return visibleLayers.includes(stroke.layer);
}

function getColor(stroke) {
  if (stroke.layer === 'teacher') {
    return TEACHER_COLOR;
  }
  return STUDENT_COLOR;
}

function makeStrokeId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let id = '';
  for (const byte of bytes) {
    id = id + byte.toString(16).padStart(2, '0');
  }
  return id;
}

function getLiveCanvas(pageNumber) {
  const canvas = inkCanvases.get(pageNumber);
  if (canvas === undefined || !canvas.isConnected) {
    return null;
  }
  return canvas;
}

function redrawAllPages() {
  for (const pageNumber of inkCanvases.keys()) {
    const canvas = getLiveCanvas(pageNumber);
    if (canvas !== null) {
      drawAllStrokes(canvas, pageNumber);
    }
  }
}

function makeStroke(layer, id, pageNumber, points) {
  strokeCount = strokeCount + 1;
  return { id: id, page: pageNumber, points: points, layer: layer, order: strokeCount };
}

function saveStroke(layer, stroke) {
  const savedStroke = makeStroke(layer, stroke.id, stroke.page, stroke.points.slice());
  getStrokes(stroke.page).push(savedStroke);
  return savedStroke;
}

function redrawPage(pageNumber) {
  const canvas = getLiveCanvas(pageNumber);
  if (canvas !== null) {
    drawAllStrokes(canvas, pageNumber);
  }
}

function removeStroke(layer, id) {
  for (const [pageNumber, strokes] of strokesByPage) {
    for (let i = 0; i < strokes.length; i++) {
      if (strokes[i].id === id && strokes[i].layer === layer) {
        strokes.splice(i, 1);
        redrawPage(pageNumber);
        tellListener(layer);
        return;
      }
    }
  }
}

function removeLayer(layer) {
  for (const [pageNumber, strokes] of strokesByPage) {
    const keptStrokes = [];
    for (const stroke of strokes) {
      if (stroke.layer !== layer) {
        keptStrokes.push(stroke);
      }
    }
    strokesByPage.set(pageNumber, keptStrokes);
  }
  redrawAllPages();
  tellListener(layer);
}

function findMyLastStroke() {
  let lastStroke = null;
  for (const strokes of strokesByPage.values()) {
    for (const stroke of strokes) {
      const isMine = stroke.layer === myLayer;
      if (isMine && (lastStroke === null || stroke.order > lastStroke.order)) {
        lastStroke = stroke;
      }
    }
  }
  return lastStroke;
}

export function undo() {
  if (!drawingAllowed) {
    return;
  }
  const stroke = findMyLastStroke();
  if (stroke === null) {
    return;
  }
  removeStroke(myLayer, stroke.id);
  sendOrQueue({ type: 'erase', id: stroke.id });
}

export function clearMine() {
  if (!drawingAllowed) {
    return;
  }
  removeLayer(myLayer);
  sendOrQueue({ type: 'clear' });
}

export function receive(message) {
  if (message.type === 'stroke') {
    addStroke(message.layer, message.stroke);
  }
  if (message.type === 'erase') {
    removeStroke(message.layer, message.id);
  }
  if (message.type === 'clear') {
    removeLayer(message.layer);
  }
  if (message.type === 'ink-full') {
    removeStroke(myLayer, message.id);
  }
}

function findStroke(layer, pageNumber, id) {
  const strokes = getStrokes(pageNumber);
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (strokes[i].id === id && strokes[i].layer === layer) {
      return strokes[i];
    }
  }
  return null;
}

export function loadInk(inkByLayer, pdfVersion) {
  strokesByPage = new Map();
  for (const layer of Object.keys(inkByLayer)) {
    for (const stroke of inkByLayer[layer]) {
      saveStroke(layer, stroke);
    }
  }
  redrawAllPages();
  tellListener(null);
  sendQueuedMessages(pdfVersion);
}

function addStroke(layer, stroke) {
  let savedStroke = findStroke(layer, stroke.page, stroke.id);
  let drawFrom = 0;
  if (savedStroke === null) {
    savedStroke = saveStroke(layer, stroke);
  } else {
    drawFrom = savedStroke.points.length - 2;
    for (const value of stroke.points) {
      savedStroke.points.push(value);
    }
  }

  const canvas = getLiveCanvas(stroke.page);
  if (canvas !== null && isVisible(savedStroke)) {
    drawSegment(canvas.getContext('2d'), canvas, savedStroke, drawFrom);
  }
  tellListener(layer);
}

function getStrokes(pageNumber) {
  if (!strokesByPage.has(pageNumber)) {
    strokesByPage.set(pageNumber, []);
  }
  return strokesByPage.get(pageNumber);
}

function roundPoint(value) {
  return Math.round(value * 10000) / 10000;
}

function drawSegment(context, canvas, stroke, fromIndex) {
  const scale = canvas.width;
  context.strokeStyle = getColor(stroke);
  context.lineWidth = PEN_WIDTH * scale;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.beginPath();
  context.moveTo(stroke.points[fromIndex] * scale, stroke.points[fromIndex + 1] * scale);
  for (let i = fromIndex; i < stroke.points.length; i = i + 2) {
    context.lineTo(stroke.points[i] * scale, stroke.points[i + 1] * scale);
  }
  context.stroke();
}

function drawAllStrokes(canvas, pageNumber) {
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, canvas.width, canvas.height);
  for (const stroke of getStrokes(pageNumber)) {
    if (isVisible(stroke)) {
      drawSegment(context, canvas, stroke, 0);
    }
  }
}

function isStylusTouch(event) {
  for (const touch of event.touches) {
    if (touch.touchType === 'stylus') {
      return true;
    }
  }
  return false;
}

function listenForDrawing(canvas, pageNumber) {
  const context = canvas.getContext('2d');
  let currentStroke = null;
  let sentPointCount = 0;
  let lastSentAt = 0;

  function sendNewPoints() {
    if (currentStroke.points.length === sentPointCount) {
      return;
    }
    const newPoints = currentStroke.points.slice(sentPointCount);
    sendOrQueue({ type: 'stroke', stroke: { id: currentStroke.id, page: currentStroke.page, points: newPoints } });
    sentPointCount = currentStroke.points.length;
    lastSentAt = Date.now();
  }

  function startNextStroke() {
    sendNewPoints();
    const points = currentStroke.points;
    const lastX = points[points.length - 2];
    const lastY = points[points.length - 1];
    currentStroke = makeStroke(myLayer, makeStrokeId(), pageNumber, [lastX, lastY]);
    getStrokes(pageNumber).push(currentStroke);
    sentPointCount = 0;
  }

  function addPoint(event) {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.width;
    currentStroke.points.push(roundPoint(x), roundPoint(y));
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch' || !drawingAllowed) {
      return;
    }
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    currentStroke = makeStroke(myLayer, makeStrokeId(), pageNumber, []);
    sentPointCount = 0;
    addPoint(event);
    getStrokes(pageNumber).push(currentStroke);
    drawSegment(context, canvas, currentStroke, 0);
    sendNewPoints();
  });

  function stopStrokeHere() {
    currentStroke.points.length = sentPointCount;
    currentStroke = null;
    redrawPage(pageNumber);
  }

  canvas.addEventListener('pointermove', (event) => {
    if (currentStroke === null) {
      return;
    }
    if (!drawingAllowed) {
      stopStrokeHere();
      return;
    }
    let lastIndex = currentStroke.points.length - 2;
    let events = [event];
    if (event.getCoalescedEvents && event.getCoalescedEvents().length > 0) {
      events = event.getCoalescedEvents();
    }
    for (const oneEvent of events) {
      if (currentStroke.points.length >= MAX_NUMBERS_PER_STROKE) {
        drawSegment(context, canvas, currentStroke, lastIndex);
        startNextStroke();
        lastIndex = 0;
      }
      addPoint(oneEvent);
    }
    drawSegment(context, canvas, currentStroke, lastIndex);
    if (Date.now() - lastSentAt >= SEND_EVERY_MS) {
      sendNewPoints();
    }
  });

  function finishStroke() {
    if (currentStroke === null) {
      return;
    }
    if (!drawingAllowed) {
      stopStrokeHere();
      return;
    }
    sendNewPoints();
    currentStroke = null;
  }
  canvas.addEventListener('pointerup', finishStroke);
  canvas.addEventListener('pointercancel', finishStroke);

  canvas.addEventListener('touchstart', (event) => {
    if (isStylusTouch(event)) {
      event.preventDefault();
    }
  }, { passive: false });
  canvas.addEventListener('touchmove', (event) => {
    if (isStylusTouch(event)) {
      event.preventDefault();
    }
  }, { passive: false });
}

export function makeInkCanvas(pageBox, pageNumber) {
  const pixelRatio = window.devicePixelRatio || 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(pageBox.clientWidth * pixelRatio);
  canvas.height = Math.floor(pageBox.clientHeight * pixelRatio);
  canvas.style.position = 'absolute';
  canvas.style.left = '0';
  canvas.style.top = '0';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.touchAction = 'manipulation';
  canvas.style.userSelect = 'none';
  canvas.style.webkitUserSelect = 'none';
  canvas.style.webkitTouchCallout = 'none';
  pageBox.appendChild(canvas);
  inkCanvases.set(pageNumber, canvas);
  drawAllStrokes(canvas, pageNumber);
  listenForDrawing(canvas, pageNumber);
  return canvas;
}
