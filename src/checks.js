const MAX_PAGE_NUMBER = 10000;
const MAX_POINT_VALUE = 100;
const STROKE_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

export function isValidStrokeId(id) {
  return typeof id === 'string' && STROKE_ID_PATTERN.test(id);
}

export function isValidPosition(message) {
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

export function isValidStroke(stroke) {
  if (stroke === null || typeof stroke !== 'object') {
    return false;
  }
  if (!isValidStrokeId(stroke.id)) {
    return false;
  }
  if (!Number.isInteger(stroke.page) || stroke.page < 1 || stroke.page > MAX_PAGE_NUMBER) {
    return false;
  }
  return isValidPoints(stroke.points);
}

export function findStroke(strokes, id) {
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (strokes[i].id === id) {
      return strokes[i];
    }
  }
  return null;
}
