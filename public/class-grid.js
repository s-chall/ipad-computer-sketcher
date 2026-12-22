import { getPagePicture, getPdfId } from '/pdf-viewer.js';
import { drawLayerOnCanvas } from '/ink.js';

const TILE_WIDTH = 220;
const BIG_WIDTH = 900;

const tiles = new Map();
const tileForBox = new Map();
const onScreenWatcher = new IntersectionObserver(onScreenChanged, { rootMargin: '300px' });
let spotlightId = null;
let tapListener = null;
let bigTile = null;

export function setTapListener(listener) {
  tapListener = listener;
}

export function setSpotlightedStudent(studentId) {
  spotlightId = studentId;
}

function makeTile(container, width, canBeTapped) {
  let box;
  if (canBeTapped) {
    box = document.createElement('button');
    box.type = 'button';
    box.style.font = 'inherit';
    box.style.textAlign = 'left';
    box.style.background = 'white';
    box.style.cursor = 'pointer';
  } else {
    box = document.createElement('div');
  }
  box.style.border = '1px solid #ccc';
  box.style.padding = '6px';

  const label = document.createElement('div');
  label.style.marginBottom = '4px';
  box.appendChild(label);

  const placeholder = document.createElement('p');
  placeholder.textContent = 'Not on a page yet';
  box.appendChild(placeholder);

  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.display = 'none';
  canvas.style.boxShadow = '0 0 0 1px #ccc';
  box.appendChild(canvas);

  container.appendChild(box);
  return {
    box: box,
    label: label,
    placeholder: placeholder,
    canvas: canvas,
    studentId: null,
    student: null,
    onScreen: !canBeTapped,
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

function paintTile(tile) {
  tile.paintWaiting = false;
  if (tile.picture === null || !tile.onScreen) {
    return;
  }
  const context = tile.canvas.getContext('2d');
  context.drawImage(tile.picture, 0, 0);
  drawLayerOnCanvas(tile.canvas, tile.studentId, tile.page);
}

function askToPaint(tile) {
  if (tile.paintWaiting || !tile.onScreen) {
    return;
  }
  tile.paintWaiting = true;
  requestAnimationFrame(() => paintTile(tile));
}

function describeStudent(student) {
  let text = student.name;
  if (!student.online) {
    text = text + ' (offline)';
  }
  if (student.position !== null) {
    text = text + ' · page ' + student.position.page;
  }
  return text;
}

function showPlaceholder(tile) {
  tile.drawnKey = null;
  tile.picture = null;
  tile.placeholder.hidden = false;
  tile.canvas.style.display = 'none';
}

async function drawTilePicture(tile, student) {
  tile.student = student;
  if (!tile.onScreen) {
    return;
  }
  if (student.position === null || getPdfId() === 0) {
    showPlaceholder(tile);
    return;
  }

  const key = getPdfId() + ':' + student.position.page;
  if (key === tile.drawnKey) {
    return;
  }
  tile.drawnKey = key;

  const pixelRatio = window.devicePixelRatio || 1;
  const picture = await getPagePicture(student.position.page, Math.floor(tile.width * pixelRatio));
  if (tile.drawnKey !== key) {
    return;
  }
  if (picture === null) {
    showPlaceholder(tile);
    return;
  }

  tile.canvas.width = picture.width;
  tile.canvas.height = picture.height;
  tile.picture = picture;
  tile.page = student.position.page;
  askToPaint(tile);
  tile.placeholder.hidden = true;
  tile.canvas.style.display = 'block';
}

export function updateGrid(container, students) {
  container.style.display = 'grid';
  container.style.gridTemplateColumns = 'repeat(auto-fill, minmax(' + TILE_WIDTH + 'px, 1fr))';
  container.style.gap = '12px';

  for (const student of students) {
    if (!tiles.has(student.id)) {
      const newTile = makeTile(container, TILE_WIDTH, true);
      newTile.studentId = student.id;
      newTile.box.addEventListener('click', () => {
        if (tapListener !== null) {
          tapListener(newTile.studentId);
        }
      });
      tiles.set(student.id, newTile);
      tileForBox.set(newTile.box, newTile);
      onScreenWatcher.observe(newTile.box);
    }
    const tile = tiles.get(student.id);
    if (student.id === spotlightId) {
      tile.label.textContent = 'Spotlight · ' + describeStudent(student);
      tile.box.style.outline = '4px solid #1a7f37';
      tile.box.setAttribute('aria-pressed', 'true');
    } else {
      tile.label.textContent = describeStudent(student);
      tile.box.style.outline = 'none';
      tile.box.setAttribute('aria-pressed', 'false');
    }
    if (student.online) {
      tile.box.style.opacity = '1';
    } else {
      tile.box.style.opacity = '0.5';
    }
    drawTilePicture(tile, student);
  }
}

export function updateSpotlightView(container, student) {
  if (student === null) {
    container.hidden = true;
    return;
  }
  if (bigTile === null) {
    bigTile = makeTile(container, BIG_WIDTH, false);
    bigTile.box.style.maxWidth = BIG_WIDTH + 'px';
  }
  if (bigTile.studentId !== student.id) {
    bigTile.studentId = student.id;
    askToPaint(bigTile);
  }
  bigTile.label.textContent = 'Spotlight: ' + describeStudent(student);
  container.hidden = false;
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
