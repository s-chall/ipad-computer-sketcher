import { getPagePicture, getPdfId } from '/pdf-viewer.js';
import { drawLayerOnCanvas } from '/ink.js';

const TILE_PICTURE_WIDTH = 320;
const TILE_PICTURE_HEIGHT = 148;
const BIG_PICTURE_WIDTH = 480;
const MOVE_TILES_EVERY_MS = 2000;
const GLIDE_MS = 300;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const tiles = new Map();
const tileForBox = new Map();
const onScreenWatcher = new IntersectionObserver(onScreenChanged, { rootMargin: '300px' });
let spotlightId = null;
let previewId = null;
let tapListener = null;
let bigTile = null;
let groups = null;
let lastMovedAt = 0;
let moveTimer = null;
let latestStudents = [];
let latestTeacherPage = null;

export function setTapListener(listener) {
  tapListener = listener;
}

export function setSpotlightedStudent(studentId) {
  spotlightId = studentId;
}

export function setPreviewedStudent(studentId) {
  previewId = studentId;
}

function makeTile(isSmall) {
  let box;
  if (isSmall) {
    box = document.createElement('button');
    box.type = 'button';
    box.className = 'tile';
  } else {
    box = document.createElement('div');
    box.className = 'big-tile';
  }

  const pictureFrame = document.createElement('span');
  pictureFrame.className = 'tile-picture';
  const canvas = document.createElement('canvas');
  canvas.hidden = true;
  pictureFrame.appendChild(canvas);
  box.appendChild(pictureFrame);

  const footer = document.createElement('span');
  footer.className = 'tile-footer';
  const name = document.createElement('strong');
  const pageText = document.createElement('span');
  pageText.className = 'muted';
  footer.appendChild(name);
  footer.appendChild(pageText);
  if (isSmall) {
    box.appendChild(footer);
  }

  let width = BIG_PICTURE_WIDTH;
  if (isSmall) {
    width = TILE_PICTURE_WIDTH;
  }
  return {
    box: box,
    pictureFrame: pictureFrame,
    canvas: canvas,
    name: name,
    pageText: pageText,
    isSmall: isSmall,
    studentId: null,
    student: null,
    onScreen: !isSmall,
    width: width,
    drawnKey: null,
    page: 0,
    picture: null,
    paintWaiting: false,
  };
}

function onScreenChanged(entries) {
  for (const entry of entries) {
    const tile = tileForBox.get(entry.target);
    tile.onScreen = entry.isIntersecting;
    if (tile.onScreen && tile.student !== null) {
      drawTilePicture(tile, tile.student);
      askToPaint(tile);
    }
  }
}

function cropAroundStudent(tile) {
  if (!tile.isSmall || tile.student === null || tile.student.position === null) {
    return;
  }
  const height = tile.canvas.offsetHeight;
  let shift = tile.student.position.offset * height - TILE_PICTURE_HEIGHT / 2;
  if (shift > height - TILE_PICTURE_HEIGHT) {
    shift = height - TILE_PICTURE_HEIGHT;
  }
  if (shift < 0) {
    shift = 0;
  }
  tile.canvas.style.marginTop = -shift + 'px';
}

function paintTile(tile) {
  tile.paintWaiting = false;
  if (tile.picture === null || !tile.onScreen) {
    return;
  }
  const context = tile.canvas.getContext('2d');
  context.drawImage(tile.picture, 0, 0);
  drawLayerOnCanvas(tile.canvas, tile.studentId, tile.page);
  cropAroundStudent(tile);
}

function askToPaint(tile) {
  if (tile.paintWaiting || !tile.onScreen) {
    return;
  }
  tile.paintWaiting = true;
  requestAnimationFrame(() => paintTile(tile));
}

function hidePicture(tile) {
  tile.drawnKey = null;
  tile.picture = null;
  tile.canvas.hidden = true;
}

async function drawTilePicture(tile, student) {
  tile.student = student;
  if (!tile.onScreen) {
    return;
  }
  if (student.position === null || getPdfId() === 0) {
    hidePicture(tile);
    return;
  }

  const key = getPdfId() + ':' + student.position.page;
  if (key === tile.drawnKey) {
    cropAroundStudent(tile);
    return;
  }
  tile.drawnKey = key;

  const pixelRatio = window.devicePixelRatio || 1;
  const picture = await getPagePicture(student.position.page, Math.floor(tile.width * pixelRatio));
  if (tile.drawnKey !== key) {
    return;
  }
  if (picture === null) {
    hidePicture(tile);
    return;
  }

  tile.canvas.width = picture.width;
  tile.canvas.height = picture.height;
  tile.picture = picture;
  tile.page = student.position.page;
  tile.canvas.hidden = false;
  askToPaint(tile);
}

function makeGroup(container, title) {
  const section = document.createElement('section');
  section.className = 'tile-group';
  const heading = document.createElement('h2');
  heading.textContent = title;
  const list = document.createElement('div');
  list.className = 'tile-list';
  section.appendChild(heading);
  section.appendChild(list);
  container.appendChild(section);
  return { section: section, list: list };
}

function makeGroups(container) {
  return {
    yourPage: makeGroup(container, 'On your page'),
    otherPages: makeGroup(container, 'On other pages'),
  };
}

function isOnTeacherPage(student, teacherPage) {
  return student.online && student.position !== null && student.position.page === teacherPage;
}

function sortRank(student) {
  if (!student.online) {
    return 2000000;
  }
  if (student.position === null) {
    return 1000000;
  }
  return student.position.page;
}

function sortOtherPages(students) {
  const sorted = students.slice();
  sorted.sort((first, second) => sortRank(first) - sortRank(second));
  return sorted;
}

function putInOrder(list, studentsInOrder) {
  const wanted = [];
  for (const student of studentsInOrder) {
    wanted.push(tiles.get(student.id).box);
  }
  let sameOrder = list.children.length === wanted.length;
  for (let i = 0; sameOrder && i < wanted.length; i++) {
    if (list.children[i] !== wanted[i]) {
      sameOrder = false;
    }
  }
  if (sameOrder) {
    return;
  }
  for (const box of wanted) {
    list.appendChild(box);
  }
}

function rememberTilePositions() {
  const positions = new Map();
  for (const tile of tiles.values()) {
    positions.set(tile.box, tile.box.getBoundingClientRect());
  }
  return positions;
}

function glideTiles(oldPositions) {
  if (reducedMotion.matches) {
    return;
  }
  for (const tile of tiles.values()) {
    const oldPosition = oldPositions.get(tile.box);
    if (oldPosition === undefined || oldPosition.width === 0) {
      continue;
    }
    const newPosition = tile.box.getBoundingClientRect();
    const moveX = oldPosition.left - newPosition.left;
    const moveY = oldPosition.top - newPosition.top;
    if (moveX === 0 && moveY === 0) {
      continue;
    }
    tile.box.animate([
      { transform: 'translate(' + moveX + 'px, ' + moveY + 'px)' },
      { transform: 'none' },
    ], { duration: GLIDE_MS, easing: 'cubic-bezier(.2, .7, .3, 1)' });
  }
}

function fadeInTile(tile) {
  if (reducedMotion.matches) {
    return;
  }
  tile.box.animate([
    { opacity: 0, transform: 'scale(.96)' },
    { opacity: 1, transform: 'none' },
  ], { duration: 200, easing: 'ease-out' });
}

function moveTilesIntoGroups() {
  moveTimer = null;
  const oldPositions = rememberTilePositions();
  lastMovedAt = Date.now();
  const onYourPage = [];
  const onOtherPages = [];
  for (const student of latestStudents) {
    if (isOnTeacherPage(student, latestTeacherPage)) {
      onYourPage.push(student);
    } else {
      onOtherPages.push(student);
    }
  }
  putInOrder(groups.yourPage.list, onYourPage);
  putInOrder(groups.otherPages.list, sortOtherPages(onOtherPages));
  groups.yourPage.section.hidden = onYourPage.length === 0;
  groups.otherPages.section.hidden = onOtherPages.length === 0;
  glideTiles(oldPositions);
}

function askToMoveTiles(hasNewTile) {
  const waited = Date.now() - lastMovedAt;
  if (hasNewTile || waited >= MOVE_TILES_EVERY_MS) {
    clearTimeout(moveTimer);
    moveTilesIntoGroups();
    return;
  }
  if (moveTimer === null) {
    moveTimer = setTimeout(moveTilesIntoGroups, MOVE_TILES_EVERY_MS - waited);
  }
}

function describePlace(student, teacherPage) {
  if (!student.online) {
    return 'Offline';
  }
  if (student.position === null) {
    return 'No page yet';
  }
  if (student.position.page === teacherPage) {
    return '';
  }
  return 'Page ' + student.position.page;
}

function addTile(student) {
  const tile = makeTile(true);
  tile.studentId = student.id;
  tile.box.addEventListener('click', () => {
    if (tapListener !== null) {
      tapListener(tile.studentId);
    }
  });
  tiles.set(student.id, tile);
  tileForBox.set(tile.box, tile);
  onScreenWatcher.observe(tile.box);
  fadeInTile(tile);
}

export function updateGrid(container, students, teacherPage) {
  if (groups === null) {
    groups = makeGroups(container);
  }
  latestStudents = students;
  latestTeacherPage = teacherPage;

  let hasNewTile = false;
  for (const student of students) {
    if (!tiles.has(student.id)) {
      addTile(student);
      hasNewTile = true;
    }
    const tile = tiles.get(student.id);
    tile.name.textContent = student.name;
    tile.pageText.textContent = describePlace(student, teacherPage);
    const isShown = student.id === spotlightId;
    tile.box.classList.toggle('tile-shown', isShown);
    tile.box.setAttribute('aria-pressed', String(student.id === previewId));
    tile.box.classList.toggle('tile-previewed', student.id === previewId && !isShown);
    tile.box.classList.toggle('tile-offline', !student.online);
    drawTilePicture(tile, student);
  }
  askToMoveTiles(hasNewTile);
}

export function updateSpotlightView(container, student) {
  if (student === null) {
    return;
  }
  if (bigTile === null) {
    bigTile = makeTile(false);
    container.appendChild(bigTile.box);
  }
  const width = Math.max(container.clientWidth, BIG_PICTURE_WIDTH);
  if (bigTile.width !== width) {
    bigTile.width = width;
    bigTile.drawnKey = null;
  }
  if (bigTile.studentId !== student.id) {
    bigTile.studentId = student.id;
    askToPaint(bigTile);
  }
  drawTilePicture(bigTile, student);
}

export function inkChanged(layer) {
  if (bigTile !== null && (layer === null || layer === bigTile.studentId)) {
    askToPaint(bigTile);
  }
  if (layer === null) {
    for (const tile of tiles.values()) {
      askToPaint(tile);
    }
    return;
  }
  const tile = tiles.get(layer);
  if (tile !== undefined) {
    askToPaint(tile);
  }
}
