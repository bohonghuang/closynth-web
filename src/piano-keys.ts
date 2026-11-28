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
