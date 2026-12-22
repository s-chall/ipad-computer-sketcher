import * as pdfjsLib from '/vendor/pdfjs/build/pdf.mjs';
import { makeInkCanvas } from '/ink.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/build/pdf.worker.mjs';

const RENDER_DISTANCE = '1500px';
const RESIZE_WAIT_MS = 300;

let currentLoadingTask = null;
let currentPdfDocument = null;
let currentPdfId = 0;
let pictureCache = new Map();
let currentObserver = null;
let currentPages = [];
let resizeTimer = null;
let loadNumber = 0;

function closeCurrentPdf(container) {
  if (currentObserver !== null) {
    currentObserver.disconnect();
    currentObserver = null;
  }
  currentPages = [];
  currentPdfDocument = null;
  pictureCache = new Map();
  if (currentLoadingTask !== null) {
    currentLoadingTask.destroy();
    currentLoadingTask = null;
  }
  container.innerHTML = '';
}

function makePageBox(pageNumber, width, height) {
  const pageBox = document.createElement('div');
  pageBox.dataset.pageNumber = pageNumber;
  pageBox.style.position = 'relative';
  pageBox.style.width = '100%';
  pageBox.style.aspectRatio = width + ' / ' + height;
  pageBox.style.background = 'white';
  pageBox.style.marginBottom = '16px';
  return pageBox;
}

function drawPage(pageInfo) {
  if (pageInfo.canvas !== null) {
    return;
  }

  const pixelRatio = window.devicePixelRatio || 1;
  const baseViewport = pageInfo.page.getViewport({ scale: 1 });
  const scale = (pageInfo.box.clientWidth / baseViewport.width) * pixelRatio;
  const viewport = pageInfo.page.getViewport({ scale: scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  pageInfo.box.appendChild(canvas);
  pageInfo.canvas = canvas;
  pageInfo.drawnWidth = pageInfo.box.clientWidth;

  pageInfo.renderTask = pageInfo.page.render({
    canvasContext: canvas.getContext('2d'),
    viewport: viewport,
  });
  pageInfo.renderTask.promise.catch(() => {});

  pageInfo.inkCanvas = makeInkCanvas(pageInfo.box, pageInfo.pageNumber);
}

function clearPage(pageInfo) {
  if (pageInfo.renderTask !== null) {
    pageInfo.renderTask.cancel();
    pageInfo.renderTask = null;
  }
  if (pageInfo.canvas !== null) {
    pageInfo.canvas.width = 0;
    pageInfo.canvas.height = 0;
    pageInfo.canvas.remove();
    pageInfo.canvas = null;
  }
  if (pageInfo.inkCanvas !== null) {
    pageInfo.inkCanvas.width = 0;
    pageInfo.inkCanvas.height = 0;
    pageInfo.inkCanvas.remove();
    pageInfo.inkCanvas = null;
  }
}

export async function showPdf(container, pdfBytes) {
  loadNumber = loadNumber + 1;
  const thisLoad = loadNumber;
  closeCurrentPdf(container);

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes),
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    wasmUrl: '/vendor/pdfjs/wasm/',
    iccUrl: '/vendor/pdfjs/iccs/',
    enableScripting: false,
  });
  currentLoadingTask = loadingTask;

  let pdfDocument;
  try {
    pdfDocument = await loadingTask.promise;
  } catch (error) {
    if (thisLoad !== loadNumber) {
      return;
    }
    throw error;
  }
  if (thisLoad !== loadNumber) {
    return;
  }

  const pagePromises = [];
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber++) {
    pagePromises.push(pdfDocument.getPage(pageNumber));
  }
  const allPages = await Promise.all(pagePromises);
  if (thisLoad !== loadNumber) {
    return;
  }

  const pages = new Map();
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber++) {
    const page = allPages[pageNumber - 1];
    const size = page.getViewport({ scale: 1 });
    const pageBox = makePageBox(pageNumber, size.width, size.height);
    container.appendChild(pageBox);
    const pageInfo = {
      pageNumber: pageNumber,
      page: page,
      box: pageBox,
      canvas: null,
      inkCanvas: null,
      renderTask: null,
      drawnWidth: 0,
    };
    pages.set(pageBox, pageInfo);
    currentPages.push(pageInfo);
  }

  currentPdfDocument = pdfDocument;
  currentPdfId = thisLoad;

  currentObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const pageInfo = pages.get(entry.target);
      if (entry.isIntersecting) {
        drawPage(pageInfo);
      } else {
        clearPage(pageInfo);
      }
    }
  }, { rootMargin: RENDER_DISTANCE });

  for (const pageBox of pages.keys()) {
    currentObserver.observe(pageBox);
  }

  return pdfDocument.numPages;
}

export function getPdfId() {
  if (currentPdfDocument === null) {
    return 0;
  }
  return currentPdfId;
}

async function drawPagePicture(pdfDocument, pageNumber, width) {
  const page = await pdfDocument.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: width / baseViewport.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: viewport }).promise;
  return canvas;
}

export function getPagePicture(pageNumber, width) {
  if (currentPdfDocument === null) {
    return Promise.resolve(null);
  }
  if (pageNumber < 1 || pageNumber > currentPdfDocument.numPages) {
    return Promise.resolve(null);
  }
  const key = pageNumber + ':' + width;
  if (!pictureCache.has(key)) {
    const picture = drawPagePicture(currentPdfDocument, pageNumber, width).catch(() => null);
    pictureCache.set(key, picture);
  }
  return pictureCache.get(key);
}

export function getPosition(screenFraction = 0) {
  const lookAtY = window.innerHeight * screenFraction;
  for (let i = 0; i < currentPages.length; i++) {
    const box = currentPages[i].box;
    const rect = box.getBoundingClientRect();
    if (rect.bottom > lookAtY) {
      let offset = (lookAtY - rect.top) / rect.height;
      if (offset < 0) {
        offset = 0;
      }
      if (offset > 1) {
        offset = 1;
      }
      return { page: i + 1, offset: Math.round(offset * 1000) / 1000 };
    }
  }
  if (currentPages.length > 0 && screenFraction > 0) {
    return { page: currentPages.length, offset: 1 };
  }
  return null;
}

export function scrollToPosition(position, screenFraction = 0) {
  const pageInfo = currentPages[position.page - 1];
  if (!pageInfo) {
    return;
  }
  const rect = pageInfo.box.getBoundingClientRect();
  const pointOnPage = rect.top + window.scrollY + position.offset * rect.height;
  const top = pointOnPage - window.innerHeight * screenFraction;
  window.scrollTo(0, top);
}

function redrawResizedPages() {
  for (const pageInfo of currentPages) {
    const widthChanged = pageInfo.drawnWidth !== pageInfo.box.clientWidth;
    if (pageInfo.canvas !== null && widthChanged) {
      clearPage(pageInfo);
      drawPage(pageInfo);
    }
  }
}

window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redrawResizedPages, RESIZE_WAIT_MS);
});
