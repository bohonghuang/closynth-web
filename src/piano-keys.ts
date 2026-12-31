export const pressedBlack = '#ef45df';
export const pressedWhite = '#50dd8a';
export const blackHalf = 0.3;
export const blackHeightRatio = 0.5;
const whiteKeys: number[] = [];
const blackKeys: number[] = [];

// Horizontal coordinates are in white-key widths; vertical coordinates run from 0 to 1.
export const pianoKeys = Array.from({ length: 128 }, (_, key) => {
  const black = [1, 3, 6, 8, 10].includes(key % 12);
  const x = whiteKeys.length;
  if (black) blackKeys[x] = key;
  else whiteKeys.push(key);
  return { x, black };
});
export const whites = whiteKeys.length;

function windowOf(first: number, end: number) {
  const left = pianoKeys[first].x;
  return { first, end, left, whites: (pianoKeys[end]?.x ?? whites) - left };
}

export const fullPiano = windowOf(0, 128);
const splitKeys = 5 * 12;
const mediumPiano = windowOf(36, 36 + splitKeys);
const lowPiano = windowOf(0, splitKeys);
const highPiano = windowOf(60, 60 + splitKeys);
const splitWindows = [mediumPiano, lowPiano, highPiano];

export function pianoWindow(keys: readonly number[], extra?: number) {
  let first = extra ?? 128, last = extra ?? -1;
  for (let word = 0; word < keys.length; word++) {
    const bits = keys[word];
    if (!bits) continue;
    first = Math.min(first, word * 32 + 31 - Math.clz32(bits & -bits));
    last = Math.max(last, word * 32 + 31 - Math.clz32(bits));
  }
  for (const window of splitWindows) {
    if (first >= window.first && last < window.end) return window;
  }
  return mediumPiano;
}

export function pianoKey(x: number, y: number, window = fullPiano) {
  if (x < 0 || x >= window.whites || y < 0 || y >= 1) return null;
  x += window.left;
  const left = Math.floor(x);
  if (y < blackHeightRatio) {
    const center = Math.round(x);
    const black = blackKeys[center];
    if (Math.abs(x - center) < blackHalf && black >= window.first && black < window.end) return black;
  }
  return whiteKeys[left];
}

export function pianoVelocity(key: number, y: number) {
  return Math.max(0, Math.min(1, y / (pianoKeys[key].black ? blackHeightRatio : 1)));
}
