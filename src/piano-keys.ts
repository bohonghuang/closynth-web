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

const edges = [0];
for (let x = 1; x <= whites; x++) {
  if (blackKeys[x] !== undefined) edges.push(x - blackHalf);
  edges.push(x);
  if (blackKeys[x] !== undefined) edges.push(x + blackHalf);
}

export interface PianoPoint { x: number; y: number }

export function pianoKey(x: number, y: number) {
  if (x < 0 || x >= whites || y < 0 || y >= 1) return null;
  const left = Math.floor(x);
  if (y < blackHeightRatio) {
    const center = Math.round(x);
    if (Math.abs(x - center) < blackHalf && blackKeys[center] !== undefined) return blackKeys[center];
  }
  return whiteKeys[left];
}

export function pianoVelocity(key: number, y: number) {
  return Math.max(0, Math.min(1, y / (pianoKeys[key].black ? blackHeightRatio : 1)));
}

export function tracePiano(from: PianoPoint, to: PianoPoint, visit: (key: number | null, y: number) => void) {
  const dx = to.x - from.x, dy = to.y - from.y;
  if (dx === 0 && dy === 0) return;
  const direction = dx > 0 ? 1 : -1;
  let edge = dx > 0 ? 0 : edges.length - 1;
  if (dx !== 0) {
    while (edge >= 0 && edge < edges.length && direction * (edges[edge] - from.x) <= 0) edge += direction;
  }
  // Split at geometry boundaries. The midpoint identifies the occupied region;
  // velocity uses the entry coordinate, not the midpoint or the next mouse event.
  let band = dy > 0 ? 0 : 2;
  const vertical = dy > 0 ? 1 : -1;
  while (band >= 0 && band <= 2 && vertical * (band * blackHeightRatio - from.y) <= 0) band += vertical;
  for (let t = 0; t < 1;) {
    const tx = dx === 0 || edge < 0 || edge >= edges.length ? Infinity : (edges[edge] - from.x) / dx;
    const ty = dy === 0 || band < 0 || band > 2 ? Infinity : (band * blackHeightRatio - from.y) / dy;
    const next = Math.min(tx, ty, 1);
    if (next - t > 1e-10) {
      const mid = (t + next) / 2;
      visit(pianoKey(from.x + dx * mid, from.y + dy * mid), from.y + dy * t);
    }
    if (tx <= next) edge += direction;
    if (ty <= next) band += vertical;
    t = next;
  }
}
